import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { CN_OFFSET_MS, fmtBeijingDate } from '../../common/beijing-time';
import { PrismaService } from '../../common/prisma.service';
import { AiService } from '../ai/ai.service';

export type ScheduleIssueCode =
  | 'NO_SCHEDULE'
  | 'NO_PLAN_DATES'
  | 'OUTSIDE_PLAN'
  | 'OVERLAP'
  | 'GAP'
  | 'OVERDUE_PHASE'
  | 'SINGLE_WAVE_LONG'
  | 'EMPTY_WAVE';

type ProposedStage = {
  wave: number;
  waveName: string;
  name: string;
  startDate: string;
  endDate: string;
  status: string;
  note: string | null;
};

type ProposedProjectSchedule = {
  projectId: string;
  projectName: string;
  planStart: string | null;
  planEnd: string | null;
  updatePlanDates: boolean;
  items: ProposedStage[];
  degraded?: boolean;
  reason?: string;
};

/** AI 排期管理：扫描缺排期 / 不合理排期 + 一键 AI 排期 */
@Injectable()
export class AiScheduleAdminService {
  private readonly logger = new Logger(AiScheduleAdminService.name);

  constructor(
    private prisma: PrismaService,
    private ai: AiService,
  ) {}

  private bjDateStr(v: Date | null | undefined): string | null {
    if (!v) return null;
    return fmtBeijingDate(v);
  }

  private dayDiff(a: string, b: string) {
    const t1 = Date.parse(a + 'T00:00:00Z');
    const t2 = Date.parse(b + 'T00:00:00Z');
    if (Number.isNaN(t1) || Number.isNaN(t2)) return 0;
    return Math.round((t2 - t1) / 86400000);
  }

  private parseDate(input?: string | null): Date | null {
    if (!input) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(input).trim());
    if (!m) return null;
    const d = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00.000Z`);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  private addDays(a: string, n: number) {
    const t = Date.parse(a + 'T00:00:00Z');
    return new Date(t + n * 86400000).toISOString().slice(0, 10);
  }

  async overview(opts: { issue?: string; q?: string } = {}) {
    const today = fmtBeijingDate(new Date());
    const projects = await this.prisma.project.findMany({
      where: { deletedAt: null, archived: false, status: { in: ['ACTIVE', 'PENDING'] } },
      orderBy: { updatedAt: 'desc' },
      take: 300,
      select: {
        id: true,
        name: true,
        status: true,
        startDate: true,
        endDate: true,
        owner: { select: { id: true, name: true } },
        departments: { select: { department: { select: { id: true, name: true } } } },
        schedule: { orderBy: [{ wave: 'asc' }, { sortOrder: 'asc' }, { startDate: 'asc' }] },
      },
    });

    const rows = projects.map((p) => {
      const planStart = this.bjDateStr(p.startDate);
      const planEnd = this.bjDateStr(p.endDate);
      const items = p.schedule.map((s) => ({
        id: s.id,
        wave: s.wave || 1,
        waveName: s.waveName || `第${s.wave || 1}期`,
        name: s.name,
        startDate: this.bjDateStr(s.startDate)!,
        endDate: this.bjDateStr(s.endDate)!,
        status: s.status,
      }));
      const issues: Array<{ code: ScheduleIssueCode; message: string }> = [];

      if (!items.length) {
        issues.push({ code: 'NO_SCHEDULE', message: '尚未填写排期阶段' });
      }
      if (!planStart || !planEnd) {
        issues.push({ code: 'NO_PLAN_DATES', message: '项目未设定计划起止日期' });
      }

      const waves = new Map<number, typeof items>();
      for (const it of items) {
        const list = waves.get(it.wave) || [];
        list.push(it);
        waves.set(it.wave, list);
      }
      if (waves.size > 0) {
        for (const [w, list] of waves) {
          if (!list.length) {
            issues.push({ code: 'EMPTY_WAVE', message: `第${w}期没有阶段` });
            continue;
          }
          const sorted = [...list].sort((a, b) => a.startDate.localeCompare(b.startDate));
          for (let i = 0; i < sorted.length; i++) {
            const cur = sorted[i];
            if (planStart && cur.startDate < planStart) {
              issues.push({
                code: 'OUTSIDE_PLAN',
                message: `${cur.waveName}「${cur.name}」开始早于项目计划期`,
              });
            }
            if (planEnd && cur.endDate > planEnd) {
              issues.push({
                code: 'OUTSIDE_PLAN',
                message: `${cur.waveName}「${cur.name}」结束晚于项目计划期`,
              });
            }
            if (cur.status !== 'DONE' && today > cur.endDate) {
              issues.push({
                code: 'OVERDUE_PHASE',
                message: `${cur.waveName}「${cur.name}」已逾期未完成`,
              });
            }
            if (i > 0) {
              const prev = sorted[i - 1];
              if (cur.startDate < prev.endDate) {
                issues.push({
                  code: 'OVERLAP',
                  message: `${cur.waveName}「${prev.name}」与「${cur.name}」时间重叠`,
                });
              } else if (this.dayDiff(prev.endDate, cur.startDate) > 7) {
                issues.push({
                  code: 'GAP',
                  message: `${cur.waveName}「${prev.name}」到「${cur.name}」间隔超过 7 天`,
                });
              }
            }
          }
        }
        if (waves.size === 1 && planStart && planEnd && this.dayDiff(planStart, planEnd) + 1 >= 120) {
          issues.push({
            code: 'SINGLE_WAVE_LONG',
            message: '项目计划期超过约 4 个月且仅有一期，建议拆成多期排期',
          });
        }
      }

      const seen = new Set<string>();
      const uniq = issues.filter((x) => {
        const k = x.code + '|' + x.message;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });

      const severity = uniq.some((x) => x.code === 'NO_SCHEDULE' || x.code === 'OVERDUE_PHASE')
        ? 'high'
        : uniq.length
          ? 'medium'
          : 'ok';

      return {
        id: p.id,
        name: p.name,
        status: p.status,
        ownerName: p.owner?.name || '',
        departmentNames: p.departments.map((d) => d.department.name).filter(Boolean),
        planStart,
        planEnd,
        scheduleCount: items.length,
        waveCount: waves.size || 0,
        waves: [...waves.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([wave, list]) => ({
            wave,
            waveName: list[0]?.waveName || `第${wave}期`,
            stageCount: list.length,
          })),
        issues: uniq,
        severity,
        issueCodes: [...new Set(uniq.map((x) => x.code))],
      };
    });

    const q = String(opts.q || '').trim().toLowerCase();
    const issueFilter = String(opts.issue || '').trim().toUpperCase();
    let filtered = rows;
    if (q) {
      filtered = filtered.filter(
        (r) =>
          r.name.toLowerCase().includes(q) ||
          r.ownerName.toLowerCase().includes(q) ||
          r.departmentNames.some((d) => d.toLowerCase().includes(q)),
      );
    }
    if (issueFilter === 'HAS_ISSUE') {
      filtered = filtered.filter((r) => r.issues.length > 0);
    } else if (issueFilter === 'OK') {
      filtered = filtered.filter((r) => r.issues.length === 0);
    } else if (issueFilter === 'SCHEDULE_BAD') {
      // 已有排期，但存在不合理/逾期等问题
      filtered = filtered.filter((r) => r.scheduleCount > 0 && r.issues.some((x) => x.code !== 'NO_SCHEDULE'));
    } else if (issueFilter) {
      filtered = filtered.filter((r) => r.issueCodes.includes(issueFilter as ScheduleIssueCode));
    }

    filtered.sort((a, b) => {
      const rank = (s: string) => (s === 'high' ? 0 : s === 'medium' ? 1 : 2);
      return rank(a.severity) - rank(b.severity) || b.issues.length - a.issues.length;
    });

    const summary = {
      total: rows.length,
      withIssues: rows.filter((r) => r.issues.length).length,
      noSchedule: rows.filter((r) => r.issueCodes.includes('NO_SCHEDULE')).length,
      scheduleBad: rows.filter(
        (r) => r.scheduleCount > 0 && r.issues.some((x) => x.code !== 'NO_SCHEDULE'),
      ).length,
      overdue: rows.filter((r) => r.issueCodes.includes('OVERDUE_PHASE')).length,
      ok: rows.filter((r) => !r.issues.length).length,
      today,
      scannedAt: new Date(Date.now() + CN_OFFSET_MS).toISOString(),
    };

    return {
      summary,
      rows: filtered,
      issueOptions: [
        { value: 'NO_SCHEDULE', label: '无排期' },
        { value: 'SCHEDULE_BAD', label: '排期有问题' },
        { value: 'HAS_ISSUE', label: '全部有问题' },
        { value: 'OK', label: '正常' },
        { value: 'NO_PLAN_DATES', label: '无计划起止' },
        { value: 'OVERDUE_PHASE', label: '阶段逾期' },
        { value: 'OUTSIDE_PLAN', label: '超出计划期' },
        { value: 'OVERLAP', label: '阶段重叠' },
        { value: 'GAP', label: '阶段间隔过大' },
        { value: 'SINGLE_WAVE_LONG', label: '建议拆多期' },
      ],
    };
  }

  /** 规则兜底：标准 6 阶段均分到计划期（或 notes 推断的窗口） */
  private fallbackStages(planStart: string, planEnd: string): ProposedStage[] {
    const names = ['需求评审', '开发', '测试', '联调', '上线', '验收'];
    const total = Math.max(this.dayDiff(planStart, planEnd) + 1, names.length);
    const n = names.length;
    return names.map((name, i) => {
      const s = this.addDays(planStart, Math.floor((i * total) / n));
      const e =
        i === n - 1
          ? this.addDays(planStart, total - 1)
          : this.addDays(planStart, Math.floor(((i + 1) * total) / n) - 1);
      return {
        wave: 1,
        waveName: '第一期',
        name,
        startDate: s,
        endDate: e < s ? s : e,
        status: 'PLANNED',
        note: null,
      };
    });
  }

  private normalizeStages(
    raw: any[] | undefined,
    planStart: string,
    planEnd: string,
  ): { items: ProposedStage[]; degraded: boolean } {
    const list = Array.isArray(raw) ? raw : [];
    const items: ProposedStage[] = [];
    for (const it of list.slice(0, 60)) {
      const name = String(it?.name || '').trim().slice(0, 40);
      const startDate = String(it?.startDate || '').trim();
      const endDate = String(it?.endDate || '').trim();
      if (!name || !/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) continue;
      if (endDate < startDate) continue;
      const wave = Math.min(8, Math.max(1, Number(it?.wave) || 1));
      const status = String(it?.status || 'PLANNED').toUpperCase();
      items.push({
        wave,
        waveName: String(it?.waveName || `第${wave}期`).trim().slice(0, 20) || `第${wave}期`,
        name,
        startDate,
        endDate,
        status: ['PLANNED', 'DOING', 'DONE'].includes(status) ? status : 'PLANNED',
        note: it?.note ? String(it.note).trim().slice(0, 200) : null,
      });
    }
    if (!items.length) {
      return { items: this.fallbackStages(planStart, planEnd), degraded: true };
    }
    items.sort((a, b) => a.wave - b.wave || a.startDate.localeCompare(b.startDate));
    return { items, degraded: false };
  }

  /**
   * AI 一键排期预览：按勾选项目 + 补充说明生成阶段
   * replace=true 时覆盖原排期；false 时仅无排期项目生成（有排期则跳过）
   */
  async autoPreview(body: { projectIds?: string[]; notes?: string; replace?: boolean }) {
    const ids = [...new Set((body.projectIds || []).map(String).filter(Boolean))].slice(0, 30);
    if (!ids.length) throw new BadRequestException('请至少勾选一个项目');
    const notes = String(body.notes || '').trim().slice(0, 4000);
    const replace = body.replace !== false;
    const today = fmtBeijingDate(new Date());

    const projects = await this.prisma.project.findMany({
      where: { id: { in: ids }, deletedAt: null },
      select: {
        id: true,
        name: true,
        description: true,
        startDate: true,
        endDate: true,
        milestones: { orderBy: { dueDate: 'asc' }, select: { name: true, dueDate: true } },
        schedule: { orderBy: [{ wave: 'asc' }, { sortOrder: 'asc' }], select: { wave: true, waveName: true, name: true, startDate: true, endDate: true, status: true } },
      },
    });
    if (!projects.length) throw new BadRequestException('未找到可排期的项目');

    const proposals: ProposedProjectSchedule[] = [];
    for (const p of projects) {
      const hasSchedule = p.schedule.length > 0;
      if (!replace && hasSchedule) {
        proposals.push({
          projectId: p.id,
          projectName: p.name,
          planStart: this.bjDateStr(p.startDate),
          planEnd: this.bjDateStr(p.endDate),
          updatePlanDates: false,
          items: [],
          degraded: false,
          reason: '已有排期，未勾选覆盖，已跳过',
        });
        continue;
      }

      let planStart = this.bjDateStr(p.startDate);
      let planEnd = this.bjDateStr(p.endDate);
      let updatePlanDates = false;
      if (!planStart || !planEnd) {
        // 无计划期：默认从今天起 6 周，可由 AI / notes 改写
        planStart = today;
        planEnd = this.addDays(today, 41);
        updatePlanDates = true;
      }

      const milestonesText = p.milestones.length
        ? p.milestones.map((m) => `- ${m.name} ${this.bjDateStr(m.dueDate)}`).join('\n')
        : '（无）';
      const currentText = p.schedule.length
        ? p.schedule
            .map(
              (s) =>
                `${s.waveName || '第一期'} · ${s.name} ${this.bjDateStr(s.startDate)}~${this.bjDateStr(s.endDate)} [${s.status}]`,
            )
            .join('\n')
        : '（无）';

      let aiItems: any[] | undefined;
      try {
        const ai = await this.ai.generateJson<{
          planStart?: string;
          planEnd?: string;
          items?: any[];
        }>('project.schedule.auto', {
          today,
          projectName: p.name,
          description: (p.description || '').trim() || '（无描述）',
          planStart: planStart || today,
          planEnd: planEnd || this.addDays(today, 41),
          milestones: milestonesText,
          currentSchedule: currentText,
          notes: notes || '无补充说明',
        });
        if (ai?.planStart && ai?.planEnd && /^\d{4}-\d{2}-\d{2}$/.test(ai.planStart) && /^\d{4}-\d{2}-\d{2}$/.test(ai.planEnd) && ai.planEnd >= ai.planStart) {
          if (updatePlanDates || !p.startDate || !p.endDate) {
            planStart = ai.planStart;
            planEnd = ai.planEnd;
            updatePlanDates = true;
          }
        }
        aiItems = ai?.items;
      } catch (e: any) {
        this.logger.warn(`schedule auto AI fail ${p.id}: ${e?.message || e}`);
      }

      const { items, degraded } = this.normalizeStages(aiItems, planStart!, planEnd!);
      proposals.push({
        projectId: p.id,
        projectName: p.name,
        planStart,
        planEnd,
        updatePlanDates,
        items,
        degraded,
      });
    }

    return {
      notes,
      replace,
      today,
      proposals,
      projectCount: proposals.filter((p) => p.items.length).length,
      stageCount: proposals.reduce((n, p) => n + p.items.length, 0),
    };
  }

  /** 确认写入排期（全量替换该项目阶段；可选回写计划起止） */
  async autoCommit(body: { proposals?: ProposedProjectSchedule[] }) {
    const proposals = Array.isArray(body.proposals) ? body.proposals : [];
    if (!proposals.length) throw new BadRequestException('没有可写入的排期预览');

    let saved = 0;
    const results: Array<{ projectId: string; projectName: string; ok: boolean; stageCount: number; error?: string }> = [];

    for (const prop of proposals) {
      if (!prop?.projectId || !Array.isArray(prop.items) || !prop.items.length) {
        results.push({
          projectId: prop?.projectId || '',
          projectName: prop?.projectName || '',
          ok: false,
          stageCount: 0,
          error: prop?.reason || '无阶段',
        });
        continue;
      }
      try {
        const rows = prop.items.map((it, i) => {
          const startDate = this.parseDate(it.startDate);
          const endDate = this.parseDate(it.endDate);
          if (!startDate || !endDate) throw new BadRequestException(`阶段「${it.name}」日期非法`);
          if (endDate < startDate) throw new BadRequestException(`阶段「${it.name}」结束早于开始`);
          const wave = Math.min(8, Math.max(1, Number(it.wave) || 1));
          return {
            projectId: prop.projectId,
            wave,
            waveName: String(it.waveName || `第${wave}期`).slice(0, 20),
            name: String(it.name).trim().slice(0, 40),
            startDate,
            endDate,
            status: ['PLANNED', 'DOING', 'DONE'].includes(String(it.status || '').toUpperCase())
              ? String(it.status).toUpperCase()
              : 'PLANNED',
            note: it.note ? String(it.note).slice(0, 200) : null,
            sortOrder: i,
          };
        });
        await this.prisma.$transaction(async (tx) => {
          await tx.projectScheduleItem.deleteMany({ where: { projectId: prop.projectId } });
          await tx.projectScheduleItem.createMany({ data: rows });
          if (prop.updatePlanDates && prop.planStart && prop.planEnd) {
            const s = this.parseDate(prop.planStart);
            const e = this.parseDate(prop.planEnd);
            if (s && e && e >= s) {
              await tx.project.update({
                where: { id: prop.projectId },
                data: { startDate: s, endDate: e },
              });
            }
          }
        });
        saved += 1;
        results.push({
          projectId: prop.projectId,
          projectName: prop.projectName,
          ok: true,
          stageCount: rows.length,
        });
      } catch (e: any) {
        results.push({
          projectId: prop.projectId,
          projectName: prop.projectName,
          ok: false,
          stageCount: 0,
          error: e?.message || String(e),
        });
      }
    }

    return { saved, failed: results.filter((r) => !r.ok).length, results };
  }
}
