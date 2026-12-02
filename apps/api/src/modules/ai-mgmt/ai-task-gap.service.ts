import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { fmtBeijingDate } from '../../common/beijing-time';
import { CurrentUserPayload } from '../../common/current-user.decorator';
import { PrismaService } from '../../common/prisma.service';
import { AiService } from '../ai/ai.service';
import { DingtalkDmService } from '../integrations/dingtalk-dm.service';
import { AiTaskDecomposeService, ProposedTask } from './ai-task-decompose.service';

export const TASK_CHASE_KEY = 'task.chase.remind';

const DEFAULT_TASK_TEMPLATE = `【任务提醒】{{scope}}
以下项目/部门当前开放任务偏少或为空，请尽快补充可执行任务：
{{names}}

口径：开放任务 {{open}}，建议阈值 {{threshold}}。
请项目负责人在平台「任务看板」补充，或回复本群说明排期。`;

/** AI 任务缺口扫描 + 群催办 + 自然语言布置拆解 */
@Injectable()
export class AiTaskGapService {
  private readonly logger = new Logger(AiTaskGapService.name);

  constructor(
    private prisma: PrismaService,
    private ai: AiService,
    private dm: DingtalkDmService,
    private decompose: AiTaskDecomposeService,
  ) {}

  /** 按项目 / 部门看开放任务是否偏少 */
  async gaps(opts: {
    scope?: 'project' | 'department';
    threshold?: number;
    onlySparse?: boolean;
    q?: string;
  } = {}) {
    const scope = opts.scope === 'department' ? 'department' : 'project';
    const threshold = Math.min(Math.max(Number(opts.threshold) || 3, 0), 50);
    const today = fmtBeijingDate(new Date());

    if (scope === 'project') {
      const projects = await this.prisma.project.findMany({
        where: { deletedAt: null, archived: false, status: { in: ['ACTIVE', 'PENDING'] } },
        orderBy: { updatedAt: 'desc' },
        take: 300,
        select: {
          id: true,
          name: true,
          status: true,
          owner: { select: { id: true, name: true } },
          dingtalkConversationId: true,
          dingtalkGroupName: true,
          departments: { select: { department: { select: { id: true, name: true } } } },
          tasks: {
            where: { status: { not: 'DONE' } },
            select: { id: true, status: true, dueDate: true, assigneeId: true },
          },
          _count: { select: { tasks: true, members: true, schedule: true } },
        },
      });
      let rows = projects.map((p) => {
        const open = p.tasks.length;
        const overdue = p.tasks.filter((t) => t.dueDate && fmtBeijingDate(t.dueDate) < today).length;
        const sparse = open <= threshold;
        const level = open === 0 ? 'empty' : sparse ? 'sparse' : 'ok';
        return {
          id: p.id,
          name: p.name,
          status: p.status,
          ownerId: p.owner?.id || '',
          ownerName: p.owner?.name || '',
          departmentNames: p.departments.map((d) => d.department.name).filter(Boolean),
          departmentIds: p.departments.map((d) => d.department.id),
          openTasks: open,
          totalTasks: p._count.tasks,
          overdueTasks: overdue,
          memberCount: p._count.members + 1,
          scheduleCount: p._count.schedule,
          hasGroup: Boolean(p.dingtalkConversationId),
          conversationId: p.dingtalkConversationId || null,
          groupName: p.dingtalkGroupName || null,
          level,
          sparse,
          reason:
            open === 0
              ? '当前没有开放任务'
              : sparse
                ? `开放任务仅 ${open} 个（≤ 阈值 ${threshold}）`
                : '任务量正常',
        };
      });
      const q = String(opts.q || '').trim().toLowerCase();
      if (q) {
        rows = rows.filter(
          (r) =>
            r.name.toLowerCase().includes(q) ||
            r.ownerName.toLowerCase().includes(q) ||
            r.departmentNames.some((d) => d.toLowerCase().includes(q)),
        );
      }
      if (opts.onlySparse !== false) rows = rows.filter((r) => r.sparse);
      rows.sort((a, b) => a.openTasks - b.openTasks || a.name.localeCompare(b.name, 'zh'));
      return {
        scope,
        threshold,
        today,
        summary: {
          total: projects.length,
          sparse: projects.filter((p) => p.tasks.length <= threshold).length,
          empty: projects.filter((p) => p.tasks.length === 0).length,
        },
        rows,
      };
    }

    // department
    const depts = await this.prisma.department.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        meetingGroupConversationId: true,
        meetingGroupName: true,
        members: { where: { active: true }, select: { id: true } },
        projectLinks: {
          select: {
            project: {
              select: {
                id: true,
                name: true,
                deletedAt: true,
                archived: true,
                status: true,
                tasks: {
                  where: { status: { not: 'DONE' } },
                  select: { id: true },
                },
              },
            },
          },
        },
      },
    });
    let rows = depts.map((d) => {
      const projects = d.projectLinks
        .map((l) => l.project)
        .filter((p) => p && !p.deletedAt && !p.archived && (p.status === 'ACTIVE' || p.status === 'PENDING'));
      const openTasks = projects.reduce((n, p) => n + p.tasks.length, 0);
      const emptyProjects = projects.filter((p) => p.tasks.length === 0).length;
      const sparseProjects = projects.filter((p) => p.tasks.length <= threshold).length;
      const sparse = projects.length === 0 || openTasks <= threshold || emptyProjects > 0;
      return {
        id: d.id,
        name: d.name,
        memberCount: d.members.length,
        projectCount: projects.length,
        openTasks,
        emptyProjects,
        sparseProjects,
        hasGroup: Boolean(d.meetingGroupConversationId),
        conversationId: d.meetingGroupConversationId || null,
        groupName: d.meetingGroupName || null,
        level: projects.length === 0 ? 'empty' : openTasks === 0 ? 'empty' : sparse ? 'sparse' : 'ok',
        sparse,
        reason:
          projects.length === 0
            ? '部门尚未关联进行中项目'
            : openTasks === 0
              ? '关联项目均无开放任务'
              : emptyProjects
                ? `${emptyProjects} 个项目无开放任务`
                : sparse
                  ? `开放任务合计 ${openTasks}（偏少）`
                  : '任务量正常',
        projectIds: projects.map((p) => p.id),
        projectNames: projects.map((p) => p.name),
      };
    });
    const q = String(opts.q || '').trim().toLowerCase();
    if (q) rows = rows.filter((r) => r.name.toLowerCase().includes(q));
    if (opts.onlySparse !== false) rows = rows.filter((r) => r.sparse);
    rows.sort((a, b) => a.openTasks - b.openTasks || a.name.localeCompare(b.name, 'zh'));
    return {
      scope,
      threshold,
      today,
      summary: {
        total: depts.length,
        sparse: rows.length,
        empty: depts.filter((d) => {
          const ps = d.projectLinks
            .map((l) => l.project)
            .filter((p) => p && !p.deletedAt && !p.archived && (p.status === 'ACTIVE' || p.status === 'PENDING'));
          return !ps.length || ps.every((p) => !p.tasks.length);
        }).length,
      },
      rows,
    };
  }

  private async getChaseSettings() {
    const row = await this.prisma.setting.findUnique({ where: { key: TASK_CHASE_KEY } });
    const raw = (row?.value as any) || {};
    return {
      template: typeof raw.template === 'string' && raw.template.trim() ? raw.template : DEFAULT_TASK_TEMPLATE,
      conversationIds: Array.isArray(raw.conversationIds) ? raw.conversationIds.map(String) : [],
      departmentIds: Array.isArray(raw.departmentIds) ? raw.departmentIds.map(String) : [],
      projectIds: Array.isArray(raw.projectIds) ? raw.projectIds.map(String) : [],
      threshold: Number(raw.threshold) > 0 ? Number(raw.threshold) : 3,
    };
  }

  async getChase() {
    return this.getChaseSettings();
  }

  async saveChase(patch: {
    template?: string | null;
    conversationIds?: string[];
    departmentIds?: string[];
    projectIds?: string[];
    threshold?: number;
  }) {
    const cur = await this.getChaseSettings();
    const next = {
      template: patch.template === undefined ? cur.template : patch.template?.trim() || DEFAULT_TASK_TEMPLATE,
      conversationIds: patch.conversationIds ?? cur.conversationIds,
      departmentIds: patch.departmentIds ?? cur.departmentIds,
      projectIds: patch.projectIds ?? cur.projectIds,
      threshold: patch.threshold === undefined ? cur.threshold : Math.min(Math.max(Number(patch.threshold) || 3, 0), 50),
    };
    await this.prisma.setting.upsert({
      where: { key: TASK_CHASE_KEY },
      create: { key: TASK_CHASE_KEY, value: next },
      update: { value: next },
    });
    return next;
  }

  private applyTemplate(
    template: string,
    vars: { scope: string; names: string; open: number | string; threshold: number | string },
  ) {
    return template
      .replace(/\{\{\s*scope\s*\}\}/g, vars.scope)
      .replace(/\{\{\s*names\s*\}\}/g, vars.names)
      .replace(/\{\{\s*open\s*\}\}/g, String(vars.open))
      .replace(/\{\{\s*threshold\s*\}\}/g, String(vars.threshold));
  }

  async draftRemind(body: {
    scope?: 'project' | 'department';
    ids?: string[];
    threshold?: number;
    template?: string | null;
    conversationIds?: string[];
    departmentIds?: string[];
    projectIds?: string[];
  }) {
    const scope = body.scope === 'department' ? 'department' : 'project';
    const settings = await this.getChaseSettings();
    const threshold = body.threshold ?? settings.threshold;
    const gaps = await this.gaps({ scope, threshold, onlySparse: true });
    const idSet = new Set((body.ids || []).map(String).filter(Boolean));
    const rows = idSet.size ? gaps.rows.filter((r: any) => idSet.has(r.id)) : gaps.rows;
    if (!rows.length) throw new BadRequestException('当前没有需要提醒的缺口对象');

    const names = rows.map((r: any, i: number) => `${i + 1}. ${r.name}（${r.reason}）`).join('\n');
    const openSum = rows.reduce((n: number, r: any) => n + (r.openTasks || 0), 0);
    const template = body.template?.trim() || settings.template;
    const content = this.applyTemplate(template, {
      scope: scope === 'project' ? '项目任务缺口' : '部门任务缺口',
      names,
      open: openSum,
      threshold,
    });

    // 目标群：显式 conversation + 勾选部门/项目绑定群 + 缺口对象自身绑定群
    const conv = new Set<string>([
      ...(body.conversationIds || settings.conversationIds),
    ].filter(Boolean));
    const deptIds = [...new Set([...(body.departmentIds || settings.departmentIds), ...(scope === 'department' ? rows.map((r: any) => r.id) : [])])];
    const projIds = [...new Set([...(body.projectIds || settings.projectIds), ...(scope === 'project' ? rows.map((r: any) => r.id) : [])])];

    if (deptIds.length) {
      const depts = await this.prisma.department.findMany({
        where: { id: { in: deptIds } },
        select: { id: true, name: true, meetingGroupConversationId: true, meetingGroupName: true },
      });
      for (const d of depts) if (d.meetingGroupConversationId) conv.add(d.meetingGroupConversationId);
    }
    if (projIds.length) {
      const projects = await this.prisma.project.findMany({
        where: { id: { in: projIds } },
        select: { id: true, name: true, dingtalkConversationId: true, dingtalkGroupName: true },
      });
      for (const p of projects) if (p.dingtalkConversationId) conv.add(p.dingtalkConversationId);
    }

    const targets = [...conv];
    return {
      content,
      template,
      threshold,
      scope,
      targetCount: rows.length,
      rows: rows.map((r: any) => ({ id: r.id, name: r.name, reason: r.reason, openTasks: r.openTasks })),
      conversationIds: targets,
      projectIds: scope === 'project' ? rows.map((r: any) => r.id) : projIds,
    };
  }

  async remind(body: {
    content?: string;
    conversationIds?: string[];
    scope?: 'project' | 'department';
    ids?: string[];
    threshold?: number;
    template?: string | null;
  }) {
    const draft =
      body.content && body.conversationIds
        ? {
            content: body.content,
            conversationIds: body.conversationIds,
            rows: [] as any[],
          }
        : await this.draftRemind(body);
    const content = String(body.content || draft.content || '').trim();
    const conversationIds = [...new Set((body.conversationIds || draft.conversationIds || []).filter(Boolean))];
    if (!content) throw new BadRequestException('催办内容为空');
    if (!conversationIds.length) throw new BadRequestException('请至少选择一个部门/项目群或 AI 提醒群');

    const results: Array<{ conversationId: string; ok: boolean; error?: string }> = [];
    for (const cid of conversationIds) {
      try {
        const r = await this.dm.sendGroup(cid, content);
        if (r?.ok) results.push({ conversationId: cid, ok: true });
        else {
          this.logger.warn(`task chase send fail ${cid}: ${r?.error || 'unknown'}`);
          results.push({ conversationId: cid, ok: false, error: r?.error || 'send failed' });
        }
      } catch (e: any) {
        this.logger.warn(`task chase send fail ${cid}: ${e?.message || e}`);
        results.push({ conversationId: cid, ok: false, error: e?.message || String(e) });
      }
    }
    return {
      sent: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
      content,
    };
  }

  /**
   * 自然语言布置：一段话说明给哪些项目布置什么任务 → AI 拆解
   * assignMode=owner 默认项目负责人；
   * members=项目全员：同一任务内容给每位成员各生成一条（不是手动逐条选人）
   */
  async briefPreview(
    me: CurrentUserPayload,
    body: { brief?: string; assignMode?: 'owner' | 'members'; assignToOwner?: boolean; month?: string },
  ) {
    const brief = String(body.brief || '').trim();
    if (brief.length < 8) throw new BadRequestException('请写清楚要给哪些项目布置哪些任务');
    const assignMode: 'owner' | 'members' =
      body.assignMode === 'members' || body.assignToOwner === false ? 'members' : 'owner';
    const assignToOwner = assignMode === 'owner';
    const month = String(body.month || fmtBeijingDate(new Date()).slice(0, 7));

    const projects = await this.prisma.project.findMany({
      where: { deletedAt: null, archived: false, status: { in: ['ACTIVE', 'PENDING'] } },
      take: 200,
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        name: true,
        ownerId: true,
        owner: { select: { id: true, name: true } },
        members: { select: { user: { select: { id: true, name: true, active: true } } } },
      },
    });

    const projectMembers = (p: (typeof projects)[0]) => {
      const list = [
        { id: p.ownerId, name: p.owner?.name || '负责人' },
        ...p.members
          .filter((m) => m.user?.active !== false && m.user!.id !== p.ownerId)
          .map((m) => ({ id: m.user!.id, name: m.user!.name })),
      ];
      // 去重
      const seen = new Set<string>();
      return list.filter((m) => {
        if (seen.has(m.id)) return false;
        seen.add(m.id);
        return true;
      });
    };

    const catalog = projects
      .map((p) => {
        const mem = projectMembers(p)
          .map((m) => `${m.name}(${m.id})${m.id === p.ownerId ? '[负责人]' : ''}`)
          .join('、');
        return `- ${p.name} | id=${p.id} | 负责人=${p.owner?.name || ''}(${p.ownerId}) | 全员=${mem || '仅负责人'}`;
      })
      .join('\n');

    const assignHint =
      assignMode === 'owner'
        ? '指派规则：每条任务默认指派给该项目负责人（owner）；assigneeId/assigneeName 填负责人。'
        : '指派规则：只输出任务内容（title/description/dueDate/priority），assigneeId/assigneeName 一律留空。系统会把同一条任务复制给该项目每一位成员各一条，不要按人拆多条、也不要只写负责人。同一项目相同事项只输出一条任务模板即可。';

    let parsed: any = null;
    try {
      parsed = await this.ai.generateJson<{
        tasks?: any[];
        unmatched?: string[];
      }>('project.task.brief_decompose', {
        catalog,
        brief: brief.slice(0, 6000),
        assignHint,
      });
    } catch (e: any) {
      this.logger.warn(`brief decompose AI fail: ${e?.message || e}`);
    }

    const byId = new Map(projects.map((p) => [p.id, p]));
    const byName = new Map(projects.map((p) => [p.name.trim().toLowerCase(), p]));
    /** 任务模板（全员模式尚未按人展开） */
    const templates: ProposedTask[] = [];
    const aiTasks = Array.isArray(parsed?.tasks) ? parsed.tasks : [];
    const seenTemplate = new Set<string>();

    for (const t of aiTasks.slice(0, 80)) {
      let p = byId.get(String(t.projectId || ''));
      if (!p) {
        const nm = String(t.projectName || '').trim().toLowerCase();
        if (nm) p = byName.get(nm);
        if (!p && nm) {
          p = projects.find((x) => x.name.toLowerCase().includes(nm) || nm.includes(x.name.toLowerCase()));
        }
      }
      if (!p) continue;
      const members = projectMembers(p);
      const owner = members.find((m) => m.id === p!.ownerId) || members[0];
      const title = String(t.title || '').trim().slice(0, 80);
      if (!title) continue;
      // 全员模式：按 项目+标题 去重，避免 AI 按人重复输出同一事项
      const tplKey = `${p.id}::${title}`;
      if (assignMode === 'members' && seenTemplate.has(tplKey)) continue;
      seenTemplate.add(tplKey);

      let assigneeId = '';
      let assigneeName = '';
      if (assignToOwner) {
        assigneeId = owner?.id || '';
        assigneeName = owner?.name || '';
      }
      const pri = String(t.priority || 'MEDIUM').toUpperCase();
      templates.push({
        key: `brief-${p.id}-${templates.length}`,
        projectId: p.id,
        projectName: p.name,
        assigneeId,
        assigneeName,
        title,
        description: String(t.description || '').trim().slice(0, 2000),
        dueDate: /^\d{4}-\d{2}-\d{2}$/.test(String(t.dueDate || '')) ? String(t.dueDate) : null,
        priority: (['LOW', 'MEDIUM', 'HIGH', 'URGENT'].includes(pri) ? pri : 'MEDIUM') as any,
        fromPhase: '自然语言布置',
      });
    }

    // AI 失败时兜底：从 brief 里用项目名硬匹配
    if (!templates.length) {
      for (const p of projects) {
        if (!brief.includes(p.name)) continue;
        const ownerName = p.owner?.name || '负责人';
        templates.push({
          key: `brief-fallback-${p.id}`,
          projectId: p.id,
          projectName: p.name,
          assigneeId: assignToOwner ? p.ownerId : '',
          assigneeName: assignToOwner ? ownerName : '',
          title: `跟进：${p.name}相关工作`,
          description: `依据布置说明自动生成，请细化拆解。\n\n原文摘录：\n${brief.slice(0, 800)}`,
          dueDate: null,
          priority: 'MEDIUM',
          fromPhase: '自然语言布置·兜底',
        });
      }
    }

    if (!templates.length) {
      throw new BadRequestException('未能从说明中匹配到项目，请写清项目全名后再试');
    }

    // 全员模式：同一任务内容 → 每位成员各一条
    let tasks: ProposedTask[] = templates;
    if (assignMode === 'members') {
      const expanded: ProposedTask[] = [];
      for (const tpl of templates) {
        const p = byId.get(tpl.projectId);
        if (!p) continue;
        const members = projectMembers(p);
        if (!members.length) continue;
        for (const m of members) {
          expanded.push({
            ...tpl,
            key: `brief-${tpl.projectId}-${m.id}-${expanded.length}`,
            assigneeId: m.id,
            assigneeName: m.name,
          });
          if (expanded.length >= 300) break;
        }
        if (expanded.length >= 300) break;
      }
      tasks = expanded;
    }

    if (!tasks.length) {
      throw new BadRequestException('未能生成可指派任务（项目可能没有成员）');
    }

    const membersByProject: Record<string, Array<{ id: string; name: string }>> = {};
    for (const t of tasks) {
      if (membersByProject[t.projectId]) continue;
      const p = byId.get(t.projectId)!;
      membersByProject[t.projectId] = projectMembers(p);
    }

    return {
      month,
      assignMode,
      assignToOwner,
      /** 兼容旧前端字段：全员已自动展开，无需清空指派人 */
      clearAssignee: false,
      expandedPerMember: assignMode === 'members',
      templateCount: templates.length,
      unmatched: Array.isArray(parsed?.unmatched) ? parsed.unmatched : [],
      meta: {
        month,
        projectCount: new Set(tasks.map((t) => t.projectId)).size,
        taskCount: tasks.length,
        degradedCount: 0,
        source: 'brief',
      },
      tasks,
      membersByProject,
    };
  }

  /** 对缺口项目一键预览分解（包装现有 decompose） */
  async gapDecomposePreview(
    me: CurrentUserPayload,
    body: { projectIds?: string[]; month?: string; notes?: string; extraHint?: string },
  ) {
    const ids = [...new Set((body.projectIds || []).map(String).filter(Boolean))].slice(0, 30);
    if (!ids.length) throw new BadRequestException('请选择要补任务的项目');
    return this.decompose.preview(me, {
      mode: 'project',
      projectIds: ids,
      month: body.month,
      notes: body.notes || '针对任务偏少的项目补充可执行任务',
      extraHint: body.extraHint || '优先拆近两周可完成的任务；默认指派项目负责人',
    });
  }
}
