import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, Role } from '@prisma/client';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { CN_OFFSET_MS, fmtBeijingDate } from '../../common/beijing-time';
import { PrismaService } from '../../common/prisma.service';
import { AiService } from '../ai/ai.service';
import { FilesService } from '../files/files.service';
import { resolveDwsJs } from '../integrations/dingtalk-fetch.service';

const execFileAsync = promisify(execFile);

type BoundSource = {
  type: 'project' | 'department' | 'notify';
  id?: string;
  name: string;
  conversationId?: string | null;
  groupName?: string | null;
  confidential?: boolean;
};

type MinutesLite = {
  taskUuid: string;
  title: string;
  url?: string;
  startTime?: number;
  endTime?: number;
  status?: number;
};

type ShushuQuote = { nickName: string; text: string; startMs?: number };

const SHUSHU_RE = /书书|舒舒/i;

/** 老板分身：钉钉听记收录（元数据在库；摘要/书书摘录进 MinIO） */
@Injectable()
export class BossMinutesService {
  private readonly logger = new Logger(BossMinutesService.name);
  private readonly dwsJs: string;
  private syncing = false;

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private ai: AiService,
    private files: FilesService,
  ) {
    this.dwsJs = resolveDwsJs(this.config.get<string>('DINGTALK_DWS_JS', ''));
  }

  private assertAdmin(role: string) {
    if (role !== Role.ADMIN) throw new BadRequestException('仅管理员可使用老板分身·会议纪要');
  }

  private summaryObjectKey(taskUuid: string) {
    return `boss-minutes/${taskUuid}/summary.md`;
  }

  private quotesObjectKey(taskUuid: string) {
    return `boss-minutes/${taskUuid}/shushu-quotes.json`;
  }

  /** 长文写入 MinIO；失败时回退把短截断写入库字段（不抛，保证同步可继续） */
  private async putLongText(taskUuid: string, summary: string | null, quotes: ShushuQuote[]) {
    let summaryKey: string | null = null;
    let shushuQuotesKey: string | null = null;
    let summaryFallback: string | null = null;
    let quotesFallback: ShushuQuote[] | undefined;

    if (summary && this.files.ready) {
      try {
        summaryKey = this.summaryObjectKey(taskUuid);
        await this.files.putBuffer(summaryKey, Buffer.from(summary, 'utf8'), 'text/markdown; charset=utf-8');
      } catch (e: any) {
        this.logger.warn(`MinIO summary put fail ${taskUuid}: ${e?.message || e}`);
        summaryKey = null;
        summaryFallback = summary.slice(0, 20000);
      }
    } else if (summary) {
      summaryFallback = summary.slice(0, 20000);
    }

    if (quotes.length && this.files.ready) {
      try {
        shushuQuotesKey = this.quotesObjectKey(taskUuid);
        await this.files.putBuffer(
          shushuQuotesKey,
          Buffer.from(JSON.stringify(quotes), 'utf8'),
          'application/json; charset=utf-8',
        );
      } catch (e: any) {
        this.logger.warn(`MinIO quotes put fail ${taskUuid}: ${e?.message || e}`);
        shushuQuotesKey = null;
        quotesFallback = quotes.slice(0, 50);
      }
    } else if (quotes.length) {
      quotesFallback = quotes.slice(0, 50);
    }

    return { summaryKey, shushuQuotesKey, summaryFallback, quotesFallback };
  }

  private async loadSummaryText(row: {
    taskUuid: string;
    summary?: string | null;
    summaryKey?: string | null;
  }): Promise<string> {
    if (row.summaryKey && this.files.ready) {
      const buf = await this.files.download(row.summaryKey);
      if (buf) return buf.toString('utf8');
    }
    return String(row.summary || '');
  }

  private async loadQuotes(row: {
    taskUuid: string;
    shushuQuotes?: any;
    shushuQuotesKey?: string | null;
  }): Promise<ShushuQuote[]> {
    if (row.shushuQuotesKey && this.files.ready) {
      const buf = await this.files.download(row.shushuQuotesKey);
      if (buf) {
        try {
          const parsed = JSON.parse(buf.toString('utf8'));
          return Array.isArray(parsed) ? parsed : [];
        } catch {
          /* fallthrough */
        }
      }
    }
    return Array.isArray(row.shushuQuotes) ? (row.shushuQuotes as ShushuQuote[]) : [];
  }

  /** 把库内遗留长文迁到 MinIO 并清空库字段 */
  async migrateInlineToMinio() {
    // 宽查后在内存过滤（Json 字段的 null 过滤在 Prisma 类型上易踩坑）
    const rows = await this.prisma.bossMeetingMinutes.findMany({
      where: { OR: [{ summaryKey: null }, { shushuQuotesKey: null }] },
      take: 500,
    });
    let moved = 0;
    for (const row of rows) {
      const needSummary = !!row.summary && !row.summaryKey;
      const needQuotes = Array.isArray(row.shushuQuotes) && (row.shushuQuotes as any[]).length > 0 && !row.shushuQuotesKey;
      if (!needSummary && !needQuotes) continue;
      const summary = needSummary ? row.summary || null : null;
      const quotes = needQuotes
        ? (Array.isArray(row.shushuQuotes) ? (row.shushuQuotes as ShushuQuote[]) : [])
        : [];
      const put = await this.putLongText(row.taskUuid, summary, quotes);
      await this.prisma.bossMeetingMinutes.update({
        where: { id: row.id },
        data: {
          summaryKey: put.summaryKey || row.summaryKey,
          shushuQuotesKey: put.shushuQuotesKey || row.shushuQuotesKey,
          summary: put.summaryKey ? null : put.summaryFallback,
          shushuQuotes: put.shushuQuotesKey
            ? Prisma.DbNull
            : put.quotesFallback
              ? (put.quotesFallback as any)
              : undefined,
        },
      });
      moved++;
    }
    return { moved, scanned: rows.length };
  }

  private async dwsJson(args: string[]): Promise<any> {
    if (!this.dwsJs) throw new BadRequestException('未找到 dws CLI，无法拉取钉钉听记');
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [this.dwsJs, ...args, '--format', 'json'],
      {
        timeout: 180_000,
        maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env },
      },
    );
    const text = String(stdout || '').trim() || String(stderr || '').trim();
    if (!text) throw new Error(`dws 空返回: ${args.join(' ')}`);
    try {
      return JSON.parse(text);
    } catch (e: any) {
      this.logger.warn(`dws JSON 解析失败 ${args[0]}: ${e?.message}; head=${text.slice(0, 200)}`);
      throw e;
    }
  }

  /** 已关联群（项目含机密 + 部门会议群 + 登记群） */
  async listBoundSources(): Promise<BoundSource[]> {
    const [projects, depts, notifies] = await Promise.all([
      this.prisma.project.findMany({
        where: { deletedAt: null, dingtalkConversationId: { not: null } },
        select: {
          id: true,
          name: true,
          confidential: true,
          dingtalkConversationId: true,
          dingtalkGroupName: true,
        },
      }),
      this.prisma.department.findMany({
        where: { meetingGroupConversationId: { not: null } },
        select: {
          id: true,
          name: true,
          meetingGroupConversationId: true,
          meetingGroupName: true,
        },
      }),
      this.prisma.aiNotifyGroup.findMany({
        select: { id: true, alias: true, displayName: true, conversationId: true },
      }),
    ]);
    const out: BoundSource[] = [];
    for (const p of projects) {
      out.push({
        type: 'project',
        id: p.id,
        name: p.name,
        conversationId: p.dingtalkConversationId,
        groupName: p.dingtalkGroupName,
        confidential: !!p.confidential,
      });
    }
    for (const d of depts) {
      out.push({
        type: 'department',
        id: d.id,
        name: d.name,
        conversationId: d.meetingGroupConversationId,
        groupName: d.meetingGroupName,
      });
    }
    for (const n of notifies) {
      out.push({
        type: 'notify',
        id: n.id,
        name: n.alias || n.displayName,
        conversationId: n.conversationId,
        groupName: n.displayName,
      });
    }
    return out;
  }

  private matchSources(title: string, sources: BoundSource[]): { matched: BoundSource[]; confidence: string } {
    const t = String(title || '').trim().toLowerCase();
    if (!t) return { matched: [], confidence: 'unmatched' };
    const hit: BoundSource[] = [];
    for (const s of sources) {
      const names = [s.name, s.groupName].filter(Boolean).map((x) => String(x).trim().toLowerCase());
      for (const n of names) {
        if (!n || n.length < 2) continue;
        if (t.includes(n) || n.includes(t.replace(/[_\-【】\[\]\s]/g, '').slice(0, 12))) {
          hit.push(s);
          break;
        }
      }
    }
    // 去重
    const seen = new Set<string>();
    const uniq = hit.filter((s) => {
      const k = `${s.type}:${s.id || s.conversationId}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    if (!uniq.length) return { matched: [], confidence: 'unmatched' };
    // 标题明确包含项目/群全名 → confirmed；否则 suspected
    const confirmed = uniq.some((s) => {
      const n = (s.name || '').toLowerCase();
      return n.length >= 2 && t.includes(n);
    });
    return { matched: uniq, confidence: confirmed ? 'confirmed' : 'suspected' };
  }

  private sourceLabel(matched: BoundSource[]) {
    if (!matched.length) return '未匹配到关联群（待认领）';
    return matched
      .map((s) => {
        const g = s.groupName ? `（${s.groupName}）` : '';
        if (s.type === 'project') return `项目「${s.name}」群${g}${s.confidential ? '·机密' : ''}`;
        if (s.type === 'department') return `部门「${s.name}」群${g}`;
        return `登记群「${s.name}」${g}`;
      })
      .join(' · ');
  }

  private parseParticipants(summary: string): string {
    const m =
      /参与人[：:]\s*\*?\*?\s*([^\n<]+)/.exec(summary) ||
      /\*\*参与人\*\*[：:]\s*([^\n]+)/.exec(summary);
    return (m?.[1] || '').trim().slice(0, 500);
  }

  private parseActionItems(todos: any): string[] {
    const result = todos?.result || todos || {};
    const items: string[] = [];
    const ding = Array.isArray(result.dingtalkTodoList) ? result.dingtalkTodoList : [];
    for (const t of ding) {
      const title = String(t?.title || '').trim();
      if (title) items.push(title);
    }
    if (!items.length && Array.isArray(result.actions)) {
      for (const a of result.actions) {
        try {
          const o = typeof a === 'string' ? JSON.parse(a) : a;
          const v = String(o?.value || a || '').trim();
          if (v) items.push(v);
        } catch {
          const v = String(a || '').trim();
          if (v) items.push(v);
        }
      }
    }
    return [...new Set(items)].slice(0, 40);
  }

  private mentionsShushu(...texts: string[]) {
    return texts.some((t) => SHUSHU_RE.test(String(t || '')));
  }

  private extractShushuQuotes(paragraphList: any[]): ShushuQuote[] {
    const out: ShushuQuote[] = [];
    for (const p of paragraphList || []) {
      const nick = String(p?.nickName || p?.speakerDisplay?.nickName || '').trim();
      if (!SHUSHU_RE.test(nick)) continue;
      const text = String(p?.paragraph || '').trim();
      if (!text || text.length < 2) continue;
      out.push({
        nickName: nick,
        text: text.slice(0, 2000),
        startMs: typeof p?.startTime === 'number' ? p.startTime : undefined,
      });
    }
    return out.slice(0, 200);
  }

  private async listRecentMinutes(days: number): Promise<MinutesLite[]> {
    const since = Date.now() - days * 86400000;
    const all: MinutesLite[] = [];
    // 用 +list-all --page-all；失败则降级 limit 分页
    try {
      const raw = await this.dwsJson(['minutes', '+list-all', '--page-all']);
      const list = raw?.data?.minutes || raw?.minutes || [];
      for (const m of list) {
        if (m?.startTime && m.startTime < since) continue;
        if (m?.taskUuid) {
          all.push({
            taskUuid: String(m.taskUuid),
            title: String(m.title || ''),
            url: m.url,
            startTime: m.startTime,
            endTime: m.endTime,
            status: m.status,
          });
        }
      }
      return all;
    } catch (e: any) {
      this.logger.warn(`list-all page-all fail: ${e?.message || e}`);
    }
    // 降级：拉若干页
    let cursor: string | undefined;
    for (let page = 0; page < 8; page++) {
      const args = ['minutes', '+list-all', '--limit', '50'];
      if (cursor) args.push('--cursor', cursor);
      const raw = await this.dwsJson(args);
      const list = raw?.data?.minutes || [];
      for (const m of list) {
        if (m?.startTime && m.startTime < since) continue;
        if (m?.taskUuid) {
          all.push({
            taskUuid: String(m.taskUuid),
            title: String(m.title || ''),
            url: m.url,
            startTime: m.startTime,
            endTime: m.endTime,
            status: m.status,
          });
        }
      }
      cursor = raw?.meta?.pagination?.next_token || raw?.data?.next_token;
      if (!cursor || raw?.data?.complete) break;
      const oldest = list[list.length - 1]?.startTime;
      if (oldest && oldest < since) break;
    }
    return all;
  }

  private async fetchDetail(taskUuid: string) {
    const raw = await this.dwsJson([
      'minutes',
      '+detail',
      '--id',
      taskUuid,
      '--artifacts',
      'basic,summary,keywords,todos',
    ]);
    const basic = raw?.basic?.result || raw?.basic || {};
    const summaryObj = raw?.summary?.result || raw?.summary || {};
    const fullSummary = String(summaryObj.fullSummary || summaryObj.summary || '').trim();
    const keywords = raw?.keywords?.result?.keywords || raw?.keywords?.keywords || [];
    const actionItems = this.parseActionItems(raw?.todos);
    return {
      title: String(basic.title || ''),
      url: basic.url ? String(basic.url) : null,
      startAt: basic.startTime ? new Date(Number(basic.startTime)) : null,
      endAt: basic.endTime ? new Date(Number(basic.endTime)) : null,
      durationMs: typeof basic.duration === 'number' ? basic.duration : null,
      summary: fullSummary.slice(0, 100_000) || null,
      keywords: Array.isArray(keywords) ? keywords.map(String).slice(0, 30) : [],
      actionItems,
      participantsText: this.parseParticipants(fullSummary) || null,
    };
  }

  private async fetchShushuQuotes(taskUuid: string): Promise<{ quotes: ShushuQuote[]; pulled: boolean }> {
    try {
      const raw = await this.dwsJson(['minutes', '+transcript', '--id', taskUuid]);
      const list =
        raw?.data?.paragraphList ||
        raw?.paragraphList ||
        raw?.data?.result?.paragraphList ||
        [];
      return { quotes: this.extractShushuQuotes(list), pulled: true };
    } catch (e: any) {
      this.logger.warn(`transcript fail ${taskUuid}: ${e?.message || e}`);
      return { quotes: [], pulled: false };
    }
  }

  private async probeHasShushuSpeaker(taskUuid: string): Promise<boolean> {
    try {
      const raw = await this.dwsJson(['minutes', '+transcript', '--id', taskUuid, '--single-page']);
      const list = raw?.data?.paragraphList || [];
      return list.some((p: any) => SHUSHU_RE.test(String(p?.nickName || p?.speakerDisplay?.nickName || '')));
    } catch {
      return false;
    }
  }

  /** 手动/定时同步 */
  async sync(me: { id: string; role: string }, opts: { days?: number } = {}) {
    this.assertAdmin(me.role);
    if (this.syncing) throw new BadRequestException('同步进行中，请稍候');
    this.syncing = true;
    // 最长约 14 个月，便于「整年收录」（如 2026 全年）
    const days = Math.min(Math.max(Number(opts.days) || 14, 1), 420);
    const stats = {
      listed: 0,
      upserted: 0,
      withShushu: 0,
      skipped: 0,
      errors: 0,
      days,
      boundGroups: 0,
    };
    try {
      if (!this.dwsJs) throw new BadRequestException('未找到 dws CLI');
      // 先迁已有库内长文 → MinIO
      try {
        const mig = await this.migrateInlineToMinio();
        if (mig.moved) this.logger.log(`migrated ${mig.moved}/${mig.scanned} minutes blobs to MinIO`);
      } catch (e: any) {
        this.logger.warn(`migrateInlineToMinio: ${e?.message || e}`);
      }
      const sources = await this.listBoundSources();
      stats.boundGroups = sources.length;
      const list = await this.listRecentMinutes(days);
      stats.listed = list.length;

      for (const lite of list.slice(0, 500)) {
        try {
          const detail = await this.fetchDetail(lite.taskUuid);
          const title = detail.title || lite.title;
          const { matched, confidence } = this.matchSources(title, sources);
          let hasShushu =
            this.mentionsShushu(detail.summary || '', detail.participantsText || '', title) ||
            false;
          let shushuQuotes: ShushuQuote[] = [];
          let transcriptPulled = false;

          if (!hasShushu) {
            // 摘要未点名时，抽一页逐字稿看发言人
            hasShushu = await this.probeHasShushuSpeaker(lite.taskUuid);
          }
          if (hasShushu) {
            const tr = await this.fetchShushuQuotes(lite.taskUuid);
            shushuQuotes = tr.quotes;
            transcriptPulled = tr.pulled;
            stats.withShushu++;
          }

          const put = await this.putLongText(lite.taskUuid, detail.summary, shushuQuotes);
          const sourcesJson = matched.map((s) => ({
            type: s.type,
            id: s.id,
            name: s.name,
            conversationId: s.conversationId,
            groupName: s.groupName,
            confidential: s.confidential,
          }));
          const meta = {
            title,
            url: detail.url || lite.url || null,
            startAt: detail.startAt || (lite.startTime ? new Date(lite.startTime) : null),
            endAt: detail.endAt || (lite.endTime ? new Date(lite.endTime) : null),
            durationMs: detail.durationMs,
            summaryKey: put.summaryKey,
            summary: put.summaryKey ? null : put.summaryFallback,
            keywords: detail.keywords,
            actionItems: detail.actionItems,
            participantsText: detail.participantsText,
            sources: sourcesJson,
            sourceLabel: this.sourceLabel(matched),
            matchConfidence: confidence,
            hasShushu,
            shushuQuotesKey: put.shushuQuotesKey,
            shushuQuotes: put.shushuQuotesKey
              ? Prisma.DbNull
              : ((put.quotesFallback as any) ?? Prisma.DbNull),
            transcriptPulled,
            syncedAt: new Date(),
          };

          await this.prisma.bossMeetingMinutes.upsert({
            where: { taskUuid: lite.taskUuid },
            create: { taskUuid: lite.taskUuid, ...meta },
            update: meta,
          });
          stats.upserted++;
        } catch (e: any) {
          stats.errors++;
          this.logger.warn(`sync one fail ${lite.taskUuid}: ${e?.message || e}`);
        }
      }
      return { ok: true, ...stats, syncedAt: new Date(Date.now() + CN_OFFSET_MS).toISOString() };
    } finally {
      this.syncing = false;
    }
  }

  async list(
    me: { id: string; role: string },
    opts: { q?: string; hasShushu?: string; projectId?: string; limit?: number } = {},
  ) {
    this.assertAdmin(me.role);
    const rows = await this.prisma.bossMeetingMinutes.findMany({
      where: opts.hasShushu === '1' || opts.hasShushu === 'true' ? { hasShushu: true } : undefined,
      orderBy: [{ startAt: 'desc' }, { syncedAt: 'desc' }],
      take: Math.min(Math.max(Number(opts.limit) || 50, 1), 200),
      select: {
        id: true,
        taskUuid: true,
        title: true,
        url: true,
        startAt: true,
        endAt: true,
        durationMs: true,
        sourceLabel: true,
        matchConfidence: true,
        hasShushu: true,
        keywords: true,
        actionItems: true,
        aiBrief: true,
        aiBriefAt: true,
        syncedAt: true,
        sources: true,
      },
    });
    let filtered = rows;
    const q = String(opts.q || '').trim().toLowerCase();
    if (q) {
      filtered = filtered.filter(
        (r) =>
          r.title.toLowerCase().includes(q) ||
          String(r.sourceLabel || '')
            .toLowerCase()
            .includes(q),
      );
    }
    if (opts.projectId) {
      filtered = filtered.filter((r) =>
        Array.isArray(r.sources)
          ? (r.sources as any[]).some((s) => s?.type === 'project' && s?.id === opts.projectId)
          : false,
      );
    }
    return {
      today: fmtBeijingDate(new Date()),
      total: filtered.length,
      shushuCount: filtered.filter((r) => r.hasShushu).length,
      rows: filtered.map((r) => ({
        ...r,
        actionCount: Array.isArray(r.actionItems) ? (r.actionItems as any[]).length : 0,
        keywordCount: Array.isArray(r.keywords) ? (r.keywords as any[]).length : 0,
        hasAiBrief: !!r.aiBrief,
      })),
    };
  }

  async detail(me: { id: string; role: string }, id: string) {
    this.assertAdmin(me.role);
    const row = await this.prisma.bossMeetingMinutes.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('纪要不存在');
    const [summary, shushuQuotes] = await Promise.all([
      this.loadSummaryText(row),
      this.loadQuotes(row),
    ]);
    return {
      ...row,
      summary,
      shushuQuotes,
      storage: {
        summaryInMinio: !!row.summaryKey,
        quotesInMinio: !!row.shushuQuotesKey,
      },
    };
  }

  /** AI 速览：单条或批量 */
  async aiBrief(me: { id: string; role: string }, body: { ids?: string[] }) {
    this.assertAdmin(me.role);
    const ids = [...new Set((body.ids || []).map(String).filter(Boolean))].slice(0, 10);
    if (!ids.length) throw new BadRequestException('请选择要速览的纪要');
    const rows = await this.prisma.bossMeetingMinutes.findMany({ where: { id: { in: ids } } });
    if (!rows.length) throw new BadRequestException('未找到纪要');

    const packs: string[] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const actions = Array.isArray(r.actionItems) ? (r.actionItems as string[]).join('\n- ') : '';
      const [summary, quotesArr] = await Promise.all([this.loadSummaryText(r), this.loadQuotes(r)]);
      const quotes = quotesArr.map((q) => `书书：${q.text}`).join('\n');
      packs.push(
        [
          `### ${i + 1}. ${r.title}`,
          `出处：${r.sourceLabel || '未知'}`,
          `时间：${r.startAt ? fmtBeijingDate(r.startAt) : '—'}`,
          r.hasShushu ? '【含书书发言】' : '',
          `摘要：\n${summary.slice(0, 6000)}`,
          actions ? `行动项：\n- ${actions}` : '',
          quotes ? `书书发言摘录：\n${quotes.slice(0, 4000)}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      );
    }
    const pack = packs.join('\n\n');

    let brief = '';
    try {
      const text = await this.ai.generate('boss.minutes.brief', {
        today: fmtBeijingDate(new Date()),
        count: rows.length,
        pack,
      });
      brief = String(text || '').trim();
    } catch (e: any) {
      this.logger.warn(`ai brief fail: ${e?.message || e}`);
    }
    if (!brief) {
      brief = rows
        .map((r) => `· ${r.title}（${r.sourceLabel || '未知出处'}）${r.hasShushu ? ' 【含书书发言】' : ''}`)
        .join('\n');
      brief = `（AI 暂不可用，仅列标题）\n${brief}`;
    }

    const now = new Date();
    if (rows.length === 1) {
      await this.prisma.bossMeetingMinutes.update({
        where: { id: rows[0].id },
        data: { aiBrief: brief.slice(0, 20000), aiBriefAt: now },
      });
    }

    return {
      brief,
      ids: rows.map((r) => r.id),
      count: rows.length,
      generatedAt: new Date(Date.now() + CN_OFFSET_MS).toISOString(),
    };
  }
}
