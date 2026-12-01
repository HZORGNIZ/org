import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { CN_OFFSET_MS, fmtBeijingDate } from '../../common/beijing-time';
import { CurrentUserPayload } from '../../common/current-user.decorator';
import { PrismaService } from '../../common/prisma.service';
import { AiService } from '../ai/ai.service';
import { FilesService } from '../files/files.service';

export type DecomposeMode = 'project' | 'department' | 'all';

export type ProposedTask = {
  key: string;
  projectId: string;
  projectName: string;
  assigneeId: string;
  assigneeName: string;
  title: string;
  description: string;
  dueDate: string | null;
  priority: 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
  fromPhase?: string;
  fromPbc?: string;
};

type MemberLite = { id: string; name: string; role: string; departmentId: string | null };

type ProjectPack = {
  id: string;
  name: string;
  description: string;
  startDate: string | null;
  endDate: string | null;
  scheduleText: string;
  milestonesText: string;
  docsText: string;
  contentText: string;
  pbcText: string;
  members: MemberLite[];
  ownerId: string;
  pbcItemCount: number;
};

/** AI 任务管理：按项目排期 + 成员月度 PBC 一键分解任务，并可批量落到成员名下 */
@Injectable()
export class AiTaskDecomposeService {
  private readonly logger = new Logger(AiTaskDecomposeService.name);

  constructor(
    private prisma: PrismaService,
    private ai: AiService,
    private files: FilesService,
  ) {}

  private bjDateStr(v: Date | null | undefined): string | null {
    if (!v) return null;
    return fmtBeijingDate(v);
  }

  private currentMonth(): string {
    return fmtBeijingDate(new Date()).slice(0, 7);
  }

  /** 范围选项：部门 + 进行中项目（含排期/成员数） */
  async options() {
    const [departments, projects] = await Promise.all([
      this.prisma.department.findMany({
        orderBy: { name: 'asc' },
        select: {
          id: true,
          name: true,
          _count: { select: { members: true } },
        },
      }),
      this.prisma.project.findMany({
        where: { deletedAt: null, archived: false, status: { in: ['ACTIVE', 'PENDING'] } },
        orderBy: { updatedAt: 'desc' },
        take: 200,
        select: {
          id: true,
          name: true,
          status: true,
          startDate: true,
          endDate: true,
          owner: { select: { id: true, name: true } },
          departments: { select: { department: { select: { id: true, name: true } } } },
          _count: { select: { members: true, schedule: true, milestones: true } },
        },
      }),
    ]);
    return {
      month: this.currentMonth(),
      departments: departments.map((d) => ({
        id: d.id,
        name: d.name,
        memberCount: d._count.members,
      })),
      projects: projects.map((p) => ({
        id: p.id,
        name: p.name,
        status: p.status,
        startDate: this.bjDateStr(p.startDate),
        endDate: this.bjDateStr(p.endDate),
        ownerName: p.owner?.name ?? '',
        departmentNames: p.departments.map((x) => x.department.name).filter(Boolean),
        memberCount: p._count.members + 1,
        scheduleCount: p._count.schedule,
        milestoneCount: p._count.milestones,
      })),
    };
  }

  /** 解析目标项目 ID 列表；department/all 时同时返回可指派成员范围 */
  private async resolveScope(input: {
    mode: DecomposeMode;
    projectIds?: string[];
    departmentId?: string | null;
  }): Promise<{ projectIds: string[]; assigneeFilterIds: string[] | null }> {
    const mode = input.mode;
    if (mode === 'project') {
      const ids = [...new Set((input.projectIds || []).map((x) => String(x || '').trim()).filter(Boolean))];
      if (!ids.length) throw new BadRequestException('请至少选择一个项目');
      return { projectIds: ids.slice(0, 30), assigneeFilterIds: null };
    }

    let memberIds: string[] = [];
    if (mode === 'department') {
      const deptId = String(input.departmentId || '').trim();
      if (!deptId) throw new BadRequestException('请选择部门');
      const members = await this.prisma.user.findMany({
        where: { departmentId: deptId, active: true },
        select: { id: true },
      });
      memberIds = members.map((m) => m.id);
      if (!memberIds.length) throw new BadRequestException('该部门暂无在职成员');
    } else {
      const all = await this.prisma.user.findMany({
        where: { active: true },
        select: { id: true },
        take: 500,
      });
      memberIds = all.map((m) => m.id);
    }

    const rows = await this.prisma.project.findMany({
      where: {
        deletedAt: null,
        archived: false,
        status: { in: ['ACTIVE', 'PENDING'] },
        OR: [{ ownerId: { in: memberIds } }, { members: { some: { userId: { in: memberIds } } } }],
      },
      select: { id: true },
      take: 40,
      orderBy: { updatedAt: 'desc' },
    });
    if (!rows.length) throw new BadRequestException('所选范围内没有可分解的进行中项目');
    return {
      projectIds: rows.map((r) => r.id),
      assigneeFilterIds: mode === 'department' ? memberIds : null,
    };
  }

  /** 拉取单项目上下文（排期 + 项目内容 + 成员本月 PBC） */
  private async loadProjectPack(
    projectId: string,
    month: string,
    notes: string,
    assigneeFilterIds: string[] | null,
  ): Promise<ProjectPack | null> {
    const p = await this.prisma.project.findFirst({
      where: { id: projectId, deletedAt: null },
      select: {
        id: true,
        name: true,
        description: true,
        startDate: true,
        endDate: true,
        ownerId: true,
        requirementDocIds: true,
        owner: { select: { id: true, name: true, active: true, departmentId: true } },
        members: {
          select: {
            user: { select: { id: true, name: true, role: true, active: true, departmentId: true } },
          },
        },
        schedule: { orderBy: [{ sortOrder: 'asc' }, { startDate: 'asc' }] },
        milestones: { orderBy: { dueDate: 'asc' } },
      },
    });
    if (!p) return null;

    const filterSet = assigneeFilterIds ? new Set(assigneeFilterIds) : null;
    const membersMap = new Map<string, MemberLite>();
    const maybeAdd = (u: { id: string; name: string; role?: string; active?: boolean | null; departmentId: string | null }, role: string) => {
      if (!u || u.active === false) return;
      if (filterSet && !filterSet.has(u.id)) return;
      if (!membersMap.has(u.id)) {
        membersMap.set(u.id, {
          id: u.id,
          name: u.name,
          role,
          departmentId: u.departmentId,
        });
      }
    };
    if (p.owner) maybeAdd(p.owner, '负责人');
    for (const m of p.members) {
      if (m.user) maybeAdd(m.user, '成员');
    }
    const members = [...membersMap.values()];
    if (!members.length) return null;

    const scheduleText = p.schedule.length
      ? p.schedule
          .map(
            (s, i) =>
              `${i + 1}. ${s.name} ${this.bjDateStr(s.startDate)}~${this.bjDateStr(s.endDate)} [${s.status}]${s.note ? ' 备注:' + s.note : ''}`,
          )
          .join('\n')
      : '（暂无排期阶段）';

    const milestonesText = p.milestones.length
      ? p.milestones.map((m, i) => `${i + 1}. ${m.name} 到期 ${this.bjDateStr(m.dueDate)}${m.description ? ' · ' + m.description : ''}`).join('\n')
      : '（暂无里程碑）';

    const reqDocs = p.requirementDocIds.length
      ? await this.prisma.documentFile.findMany({
          where: { id: { in: p.requirementDocIds } },
          select: { id: true, name: true, mimeType: true, fileKey: true, note: true },
        })
      : [];
    const recentDocs = await this.prisma.documentFile.findMany({
      where: { projectId: p.id },
      take: 6,
      orderBy: { updatedAt: 'desc' },
      select: { id: true, name: true, mimeType: true, fileKey: true, note: true },
    });
    const docMap = new Map<string, (typeof reqDocs)[0]>();
    for (const d of [...reqDocs, ...recentDocs]) docMap.set(d.id, d);
    const docs = [...docMap.values()];
    const docsText = docs.length
      ? docs.map((d) => `- ${d.name}${d.note ? '（' + d.note + '）' : ''}`).join('\n')
      : '（无项目附件）';

    const extracted: string[] = [];
    for (const d of docs.slice(0, 4)) {
      const text = await this.extractDocText(d.fileKey, d.name, d.mimeType);
      if (text) extracted.push(`【${d.name}】\n${text}`);
    }
    if (notes.trim()) extracted.unshift(`【人工补充要点】\n${notes.trim().slice(0, 4000)}`);
    const contentText = extracted.length
      ? extracted.join('\n\n').slice(0, 6000)
      : '（暂无附件正文，主要依据项目描述、排期与成员 PBC）';

    // 成员本月 PBC
    const pbcs = await this.prisma.pbc.findMany({
      where: { month, ownerId: { in: members.map((m) => m.id) } },
      select: { ownerId: true, items: true, total: true, status: true },
    });
    const pbcByOwner = new Map(pbcs.map((r) => [r.ownerId, r]));
    const pbcBlocks: string[] = [];
    let pbcItemCount = 0;
    for (const m of members) {
      const row = pbcByOwner.get(m.id);
      const items = Array.isArray(row?.items) ? (row!.items as any[]) : [];
      if (!items.length) {
        pbcBlocks.push(`- ${m.name}(${m.id})[${m.role}]：本月尚未填写 PBC`);
        continue;
      }
      pbcItemCount += items.length;
      const lines = items
        .map((it, i) => `  ${i + 1}. ${String(it?.content || '').trim()}（${Number(it?.score) || 0}分）`)
        .filter((l) => !l.includes('. （'));
      pbcBlocks.push(
        `- ${m.name}(${m.id})[${m.role}] 状态=${row?.status || 'DRAFT'} 合计=${row?.total ?? 0}\n${lines.join('\n')}`,
      );
    }
    const pbcText = pbcBlocks.length ? pbcBlocks.join('\n') : '（范围内成员均无 PBC）';

    return {
      id: p.id,
      name: p.name,
      description: (p.description || '').trim() || '（无描述）',
      startDate: this.bjDateStr(p.startDate),
      endDate: this.bjDateStr(p.endDate),
      scheduleText,
      milestonesText,
      docsText,
      contentText,
      pbcText,
      members,
      ownerId: filterSet && !filterSet.has(p.ownerId) ? members[0].id : p.ownerId,
      pbcItemCount,
    };
  }

  /** 尽量抽取 docx / pptx 文本；失败则返回空 */
  private async extractDocText(fileKey: string, name: string, mimeType: string): Promise<string> {
    const lower = (name || '').toLowerCase();
    const isDocx = lower.endsWith('.docx') || mimeType.includes('wordprocessingml');
    const isPptx = lower.endsWith('.pptx') || mimeType.includes('presentationml');
    if (!isDocx && !isPptx) return '';
    const buf = await this.files.download(fileKey);
    if (!buf?.length) return '';
    try {
      if (isDocx) {
        const mammoth = require('mammoth');
        const { value } = await mammoth.extractRawText({ buffer: buf });
        return String(value || '')
          .replace(/\s+\n/g, '\n')
          .trim()
          .slice(0, 3000);
      }
      return await this.extractPptxText(buf);
    } catch (e: any) {
      this.logger.warn(`抽取文档文本失败 ${name}: ${e?.message || e}`);
      return '';
    }
  }

  private async extractPptxText(buf: Buffer): Promise<string> {
    const fs = await import('fs/promises');
    const os = await import('os');
    const path = await import('path');
    const { execFile } = await import('child_process');
    const { promisify } = await import('util');
    const execFileAsync = promisify(execFile);
    const tmp = path.join(os.tmpdir(), `ppt-${Date.now()}-${Math.random().toString(36).slice(2)}.pptx`);
    try {
      await fs.writeFile(tmp, buf);
      const { stdout } = await execFileAsync('unzip', ['-p', tmp, 'ppt/slides/*.xml'], {
        maxBuffer: 8 * 1024 * 1024,
        shell: false,
      }).catch(async () => {
        const { stdout: list } = await execFileAsync('unzip', ['-Z1', tmp], { maxBuffer: 2 * 1024 * 1024 });
        const slides = String(list)
          .split('\n')
          .map((s) => s.trim())
          .filter((s) => /^ppt\/slides\/slide\d+\.xml$/i.test(s))
          .slice(0, 30);
        let all = '';
        for (const s of slides) {
          const { stdout: xml } = await execFileAsync('unzip', ['-p', tmp, s], { maxBuffer: 2 * 1024 * 1024 });
          all += xml + '\n';
        }
        return { stdout: all };
      });
      const text = String(stdout || '')
        .replace(/<a:t[^>]*>/g, '')
        .replace(/<\/a:t>/g, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{2,}/g, '\n')
        .trim();
      return text.slice(0, 3000);
    } finally {
      await fs.unlink(tmp).catch(() => undefined);
    }
  }

  private memberListText(members: MemberLite[]) {
    return members.map((m) => `${m.name}(${m.id})[${m.role}]`).join('、') || '（无成员）';
  }

  private normalizeDue(raw: unknown, fallbackEnd: string | null, i: number, n: number): string | null {
    const s = String(raw ?? '').slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    if (fallbackEnd && /^\d{4}-\d{2}-\d{2}$/.test(fallbackEnd)) return fallbackEnd;
    const today = new Date(Date.now() + CN_OFFSET_MS);
    const add = Math.max(1, Math.round(((i + 1) / Math.max(1, n)) * 14));
    today.setUTCDate(today.getUTCDate() + add);
    return today.toISOString().slice(0, 10);
  }

  private pickAssignee(
    preferredName: string | undefined,
    preferredId: string | undefined,
    members: MemberLite[],
    ownerId: string,
  ) {
    if (preferredId && members.some((m) => m.id === preferredId)) {
      return members.find((m) => m.id === preferredId)!;
    }
    if (preferredName) {
      const name = preferredName.trim();
      const hit = members.find((m) => m.name === name || m.name.includes(name) || name.includes(m.name));
      if (hit) return hit;
    }
    return members.find((m) => m.id === ownerId) || members[0];
  }

  /** AI 预览：不落库 */
  async preview(
    _me: CurrentUserPayload,
    body: {
      mode?: DecomposeMode;
      projectIds?: string[];
      departmentId?: string | null;
      month?: string;
      notes?: string;
      /** @deprecated 兼容旧前端字段 */
      pptNotes?: string;
      extraHint?: string;
    },
  ) {
    const mode = (body.mode || 'project') as DecomposeMode;
    if (!['project', 'department', 'all'].includes(mode)) throw new BadRequestException('mode 无效');
    const monthRaw = String(body.month || this.currentMonth()).trim();
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(monthRaw)) throw new BadRequestException('月份格式须为 YYYY-MM');
    const { projectIds, assigneeFilterIds } = await this.resolveScope({
      mode,
      projectIds: body.projectIds,
      departmentId: body.departmentId,
    });
    const notes = String(body.notes || body.pptNotes || '').trim();
    const extraHint = String(body.extraHint || '').trim().slice(0, 1000);

    const packs: ProjectPack[] = [];
    for (const id of projectIds) {
      const pack = await this.loadProjectPack(id, monthRaw, notes, assigneeFilterIds);
      if (pack) packs.push(pack);
    }
    if (!packs.length) {
      throw new BadRequestException(
        mode === 'department'
          ? '该部门成员所在的进行中项目里，没有可指派的本部门成员'
          : '没有可分解的项目（需有在职成员）',
      );
    }

    const tasks: ProposedTask[] = [];
    let degradedCount = 0;
    const concurrency = 3;
    for (let i = 0; i < packs.length; i += concurrency) {
      const batch = packs.slice(i, i + concurrency);
      const parts = await Promise.all(batch.map((pack) => this.decomposeOne(pack, monthRaw, extraHint)));
      for (const part of parts) {
        if (part.degraded) degradedCount += 1;
        tasks.push(...part.tasks);
      }
    }

    return {
      mode,
      month: monthRaw,
      projectCount: packs.length,
      taskCount: tasks.length,
      degradedCount,
      tasks,
      projects: packs.map((p) => ({
        id: p.id,
        name: p.name,
        memberCount: p.members.length,
        hasSchedule: !p.scheduleText.includes('暂无'),
        pbcItemCount: p.pbcItemCount,
        members: p.members.map((m) => ({ id: m.id, name: m.name })),
      })),
    };
  }

  private async decomposeOne(pack: ProjectPack, month: string, extraHint: string) {
    const ai = await this.ai.generateJson<{
      tasks?: Array<{
        title?: string;
        description?: string;
        dueDate?: string;
        assigneeName?: string;
        assigneeId?: string;
        priority?: string;
        fromPhase?: string;
        fromPbc?: string;
      }>;
    }>('project.task.decompose', {
      projectName: pack.name,
      description: pack.description,
      startDate: pack.startDate || '未定',
      endDate: pack.endDate || '未定',
      month,
      schedule: pack.scheduleText,
      milestones: pack.milestonesText,
      docs: pack.docsText,
      content: pack.contentText,
      pbc: pack.pbcText,
      members: this.memberListText(pack.members),
      extraHint: extraHint || '无',
    });

    let degraded = false;
    let raw = ai?.tasks || [];
    if (!raw.length) {
      degraded = true;
      raw = this.fallbackTasks(pack);
    }

    const prios = new Set(['LOW', 'MEDIUM', 'HIGH', 'URGENT']);
    const tasks: ProposedTask[] = [];
    raw.forEach((t, idx) => {
      const title = String(t?.title || '').trim();
      if (!title) return;
      const who = this.pickAssignee(t?.assigneeName, t?.assigneeId, pack.members, pack.ownerId);
      if (!who) return;
      const prio = String(t?.priority || 'MEDIUM').toUpperCase();
      tasks.push({
        key: `${pack.id}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
        projectId: pack.id,
        projectName: pack.name,
        assigneeId: who.id,
        assigneeName: who.name,
        title: title.slice(0, 120),
        description: String(t?.description || '').trim().slice(0, 1000),
        dueDate: this.normalizeDue(t?.dueDate, pack.endDate, idx, raw.length),
        priority: (prios.has(prio) ? prio : 'MEDIUM') as ProposedTask['priority'],
        fromPhase: String(t?.fromPhase || '').trim() || undefined,
        fromPbc: String(t?.fromPbc || '').trim() || undefined,
      });
    });
    return { tasks, degraded };
  }

  /** AI 失败时：排期阶段 + 成员 PBC 事项兜底生成 */
  private fallbackTasks(pack: ProjectPack) {
    const out: Array<{
      title: string;
      description: string;
      dueDate?: string;
      assigneeId: string;
      priority: string;
      fromPhase?: string;
      fromPbc?: string;
    }> = [];

    const phaseLines = pack.scheduleText
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /^\d+\./.test(l));
    for (const line of phaseLines.slice(0, 8)) {
      const name = line.replace(/^\d+\.\s*/, '').split(/\s+\d{4}-/)[0] || '阶段任务';
      const endMatch = line.match(/(\d{4}-\d{2}-\d{2})(?!.*\d{4}-\d{2}-\d{2})/);
      out.push({
        title: `推进「${name.trim()}」`,
        description: `依据项目排期自动生成：${line}`,
        dueDate: endMatch?.[1] || pack.endDate || undefined,
        assigneeId: pack.ownerId,
        priority: 'MEDIUM',
        fromPhase: name.trim(),
      });
    }

    // 把有 PBC 的成员事项也落成任务（按成员轮转）
    const pbcBlocks = pack.pbcText.split('\n- ').filter(Boolean);
    for (const block of pbcBlocks) {
      const head = block.split('\n')[0] || '';
      const idMatch = head.match(/\(([a-z0-9]+)\)/i);
      const member = idMatch ? pack.members.find((m) => m.id === idMatch[1]) : null;
      if (!member) continue;
      if (head.includes('尚未填写')) continue;
      const itemLines = block
        .split('\n')
        .slice(1)
        .map((l) => l.trim())
        .filter((l) => /^\d+\./.test(l) || /^\s*\d+\./.test(l));
      for (const il of itemLines.slice(0, 4)) {
        const content = il.replace(/^\s*\d+\.\s*/, '').replace(/（\d+分）\s*$/, '').trim();
        if (!content) continue;
        out.push({
          title: content.slice(0, 40),
          description: `来自 ${member.name} 本月 PBC：${content}`,
          dueDate: pack.endDate || undefined,
          assigneeId: member.id,
          priority: 'MEDIUM',
          fromPbc: content.slice(0, 80),
        });
      }
    }

    if (!out.length) {
      out.push({
        title: `推进项目「${pack.name}」本期工作`,
        description: '暂无排期与可用 PBC，请按项目目标拆分执行并补充排期/PBC。',
        dueDate: pack.endDate || undefined,
        assigneeId: pack.ownerId,
        priority: 'MEDIUM',
      });
    }
    return out;
  }

  /** 确认创建：把预览任务落到看板并指派成员 */
  async commit(
    me: CurrentUserPayload,
    body: { tasks?: Array<Partial<ProposedTask>> },
  ) {
    const list = Array.isArray(body.tasks) ? body.tasks : [];
    if (!list.length) throw new BadRequestException('没有可创建的任务');
    if (list.length > 300) throw new BadRequestException('单次最多创建 300 条任务');

    const boardCache = new Map<string, { boardId: string | null; columnId: string | null }>();
    const resolveBoard = async (projectId: string) => {
      const hit = boardCache.get(projectId);
      if (hit) return hit;
      const board = await this.prisma.kanbanBoard.findFirst({
        where: { projectId },
        orderBy: { createdAt: 'asc' },
        include: { columns: { orderBy: { sortOrder: 'asc' }, take: 1 } },
      });
      const info = { boardId: board?.id ?? null, columnId: board?.columns?.[0]?.id ?? null };
      boardCache.set(projectId, info);
      return info;
    };

    const created: { id: string; title: string; projectId: string; assigneeId: string }[] = [];
    for (const t of list) {
      const title = String(t?.title || '').trim();
      const projectId = String(t?.projectId || '').trim();
      const assigneeId = String(t?.assigneeId || '').trim();
      if (!title || !projectId || !assigneeId) continue;

      const project = await this.prisma.project.findFirst({
        where: { id: projectId, deletedAt: null, archived: false },
        select: {
          id: true,
          ownerId: true,
          members: { select: { userId: true } },
        },
      });
      if (!project) continue;
      const ok =
        project.ownerId === assigneeId || project.members.some((m) => m.userId === assigneeId);
      if (!ok) {
        throw new BadRequestException(`「${title}」的负责人不是项目成员，请调整后再创建`);
      }

      const board = await resolveBoard(projectId);
      const due =
        t?.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(String(t.dueDate).slice(0, 10))
          ? new Date(`${String(t.dueDate).slice(0, 10)}T00:00:00`)
          : null;
      const prio = String(t?.priority || 'MEDIUM').toUpperCase();
      const priority = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'].includes(prio) ? prio : 'MEDIUM';
      const row = await this.prisma.task.create({
        data: {
          projectId,
          boardId: board.boardId,
          columnId: board.columnId,
          title: title.slice(0, 120),
          description: String(t?.description || '').trim() || null,
          assigneeId,
          creatorId: me.id,
          status: 'TODO',
          priority: priority as any,
          dueDate: due,
        },
      });
      created.push({ id: row.id, title: row.title, projectId, assigneeId });
    }

    if (!created.length) throw new BadRequestException('没有有效任务可创建');
    return { created: created.length, tasks: created };
  }
}
