import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { fmtBeijingDate, isPbcSelfReviewDue } from '../../common/beijing-time';
import { CurrentUserPayload } from '../../common/current-user.decorator';
import { PrismaService } from '../../common/prisma.service';
import { AiService } from '../ai/ai.service';
import { DingtalkDmService } from '../integrations/dingtalk-dm.service';
import { PbcChaseQueue } from './pbc-chase.queue';

export const PBC_CHASE_PLAN_KEY = 'pbc.chase.plan';
export const PBC_CHASE_SELF_KEY = 'pbc.chase.self';

export type PbcChaseSettings = {
  enabled: boolean;
  time: string;
  conversationIds: string[];
  departmentIds: string[];
  projectIds: string[];
  /** 可选模板；支持 {{month}} {{scope}} {{names}} {{filled}} {{missing}} */
  template: string | null;
};

type PbcItemLite = { content: string; score: number; selfScore?: number | null; selfReason?: string | null };

export type AiPbcRow = {
  userId: string;
  name: string;
  departmentId: string | null;
  departmentName: string;
  projectIds: string[];
  projectNames: string[];
  hasPbc: boolean;
  planStatus: 'MISSING' | 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'REJECTED';
  planLabel: string;
  itemCount: number;
  total: number;
  items: PbcItemLite[];
  reviewStatus: 'NOT_STARTED' | 'SELF_DONE' | 'LEADER_DONE';
  selfEvalLabel: string;
  selfSummary: string | null;
  selfTotal: number | null;
  leaderTotal: number | null;
  updatedAt: string | null;
};

/** AI 管理 · PBC：月底填写/自评视图、AI 总结、催填催评 */
@Injectable()
export class AiPbcAdminService {
  private readonly logger = new Logger(AiPbcAdminService.name);

  constructor(
    private prisma: PrismaService,
    private ai: AiService,
    private dm: DingtalkDmService,
    private chaseQueue: PbcChaseQueue,
  ) {}

  private currentMonth(): string {
    return fmtBeijingDate(new Date()).slice(0, 7);
  }

  private assertMonth(month?: string) {
    const m = String(month || this.currentMonth()).trim();
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new BadRequestException('月份格式须为 YYYY-MM');
    return m;
  }

  async options() {
    const [departments, projects] = await Promise.all([
      this.prisma.department.findMany({
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: {
          id: true,
          name: true,
          parentId: true,
          meetingGroupConversationId: true,
          meetingGroupName: true,
          _count: { select: { members: true } },
        },
      }),
      this.prisma.project.findMany({
        where: { deletedAt: null, archived: false },
        orderBy: { updatedAt: 'desc' },
        take: 200,
        select: {
          id: true,
          name: true,
          status: true,
          dingtalkConversationId: true,
          dingtalkGroupName: true,
        },
      }),
    ]);
    const nameById = new Map(departments.map((d) => [d.id, d.name]));
    return {
      month: this.currentMonth(),
      departments: departments.map((d) => ({
        id: d.id,
        name: d.name,
        parentId: d.parentId,
        parentName: d.parentId ? nameById.get(d.parentId) || null : null,
        level: d.parentId ? 2 : 1,
        memberCount: d._count.members,
        conversationId: d.meetingGroupConversationId,
        groupName: d.meetingGroupName,
      })),
      projects: projects.map((p) => ({
        id: p.id,
        name: p.name,
        status: p.status,
        conversationId: p.dingtalkConversationId,
        groupName: p.dingtalkGroupName,
      })),
    };
  }

  private planLabel(status: AiPbcRow['planStatus']) {
    return (
      (
        {
          MISSING: '未填写',
          DRAFT: '草稿',
          SUBMITTED: '已填写待审批',
          APPROVED: '已通过',
          REJECTED: '已退回',
        } as const
      )[status] || status
    );
  }

  private selfLabel(status: AiPbcRow['reviewStatus']) {
    return (
      (
        {
          NOT_STARTED: '未自评',
          SELF_DONE: '已自评待复核',
          LEADER_DONE: '已定稿',
        } as const
      )[status] || status
    );
  }

  /** 名单视图：可按部门 / 项目 / 全部 */
  async overview(query: { month?: string; departmentId?: string | null; projectId?: string | null }) {
    const month = this.assertMonth(query.month);
    const departmentId = String(query.departmentId || '').trim() || null;
    const projectId = String(query.projectId || '').trim() || null;

    let userWhere: any = { active: true };
    if (departmentId) userWhere.departmentId = departmentId;

    let projectMemberIds: string[] | null = null;
    let projectName = '';
    if (projectId) {
      const project = await this.prisma.project.findFirst({
        where: { id: projectId, deletedAt: null },
        select: {
          id: true,
          name: true,
          ownerId: true,
          members: { select: { userId: true } },
        },
      });
      if (!project) throw new BadRequestException('项目不存在');
      projectName = project.name;
      projectMemberIds = [
        ...new Set([project.ownerId, ...project.members.map((m) => m.userId)].filter(Boolean)),
      ];
      userWhere = { ...userWhere, id: { in: projectMemberIds } };
    }

    const users = await this.prisma.user.findMany({
      where: userWhere,
      orderBy: [{ departmentId: 'asc' }, { name: 'asc' }],
      take: 800,
      select: {
        id: true,
        name: true,
        departmentId: true,
        department: { select: { name: true } },
        ownedProjects: {
          where: { deletedAt: null, archived: false },
          select: { id: true, name: true },
          take: 20,
        },
        projectMembers: {
          where: { project: { deletedAt: null, archived: false } },
          select: { project: { select: { id: true, name: true } } },
          take: 20,
        },
      },
    });

    const pbcs = await this.prisma.pbc.findMany({
      where: { month, ownerId: { in: users.map((u) => u.id) } },
      select: {
        ownerId: true,
        items: true,
        total: true,
        status: true,
        reviewStatus: true,
        selfSummary: true,
        selfTotal: true,
        leaderTotal: true,
        updatedAt: true,
      },
    });
    const pbcMap = new Map(pbcs.map((p) => [p.ownerId, p]));

    const rows: AiPbcRow[] = users.map((u) => {
      const p = pbcMap.get(u.id);
      const items = (Array.isArray(p?.items) ? (p!.items as any[]) : []).map((it) => ({
        content: String(it?.content || '').trim(),
        score: Number(it?.score) || 0,
        selfScore: it?.selfScore ?? null,
        selfReason: it?.selfReason ?? null,
      }));
      const hasPbc = items.length > 0;
      const planStatus = (!p || !hasPbc ? 'MISSING' : p.status) as AiPbcRow['planStatus'];
      const reviewStatus = (p?.reviewStatus || 'NOT_STARTED') as AiPbcRow['reviewStatus'];
      const projMap = new Map<string, string>();
      for (const op of u.ownedProjects) projMap.set(op.id, op.name);
      for (const pm of u.projectMembers) {
        if (pm.project) projMap.set(pm.project.id, pm.project.name);
      }
      return {
        userId: u.id,
        name: u.name,
        departmentId: u.departmentId,
        departmentName: u.department?.name || '',
        projectIds: [...projMap.keys()],
        projectNames: [...projMap.values()],
        hasPbc,
        planStatus,
        planLabel: this.planLabel(planStatus),
        itemCount: items.length,
        total: p?.total ?? 0,
        items,
        reviewStatus: hasPbc ? reviewStatus : 'NOT_STARTED',
        selfEvalLabel: hasPbc ? this.selfLabel(reviewStatus) : '未填写计划',
        selfSummary: p?.selfSummary ?? null,
        selfTotal: p?.selfTotal ?? null,
        leaderTotal: p?.leaderTotal ?? null,
        updatedAt: p?.updatedAt ? p.updatedAt.toISOString() : null,
      };
    });

    const missingPlan = rows.filter((r) => r.planStatus === 'MISSING' || r.planStatus === 'DRAFT' || r.planStatus === 'REJECTED');
    const filledPlan = rows.filter((r) => r.planStatus === 'SUBMITTED' || r.planStatus === 'APPROVED');
    const missingSelf = rows.filter(
      (r) => (r.planStatus === 'SUBMITTED' || r.planStatus === 'APPROVED') && r.reviewStatus === 'NOT_STARTED',
    );
    const doneSelf = rows.filter((r) => r.reviewStatus === 'SELF_DONE' || r.reviewStatus === 'LEADER_DONE');

    return {
      month,
      departmentId,
      projectId,
      projectName,
      summary: {
        roster: rows.length,
        planFilled: filledPlan.length,
        planMissing: missingPlan.length,
        selfDone: doneSelf.length,
        selfMissing: missingSelf.length,
        leaderDone: rows.filter((r) => r.reviewStatus === 'LEADER_DONE').length,
      },
      missingPlanUsers: missingPlan.map((r) => ({ userId: r.userId, name: r.name, departmentName: r.departmentName })),
      missingSelfUsers: missingSelf.map((r) => ({ userId: r.userId, name: r.name, departmentName: r.departmentName })),
      rows,
    };
  }

  /** AI 总结：填写人员 + 文案摘要 */
  async aiSummary(
    _me: CurrentUserPayload,
    body: {
      month?: string;
      departmentId?: string | null;
      projectId?: string | null;
      focus?: 'plan' | 'self' | 'both';
    },
  ) {
    const focus = body.focus === 'plan' || body.focus === 'self' ? body.focus : 'both';
    const data = await this.overview(body);
    const filled = data.rows.filter((r) => r.planStatus === 'SUBMITTED' || r.planStatus === 'APPROVED');
    const selfDone = data.rows.filter((r) => r.reviewStatus === 'SELF_DONE' || r.reviewStatus === 'LEADER_DONE');

    const filledText = filled
      .slice(0, 80)
      .map((r) => {
        const items = r.items
          .slice(0, 6)
          .map((it, i) => `  ${i + 1}. ${it.content}（${it.score}分）`)
          .join('\n');
        return `【${r.name}/${r.departmentName || '无部门'}】${r.planLabel}\n${items || '  （无事项）'}`;
      })
      .join('\n\n');

    const selfText = selfDone
      .slice(0, 80)
      .map((r) => {
        const sum = (r.selfSummary || '').trim().slice(0, 200) || '（无自评综述）';
        return `【${r.name}】自评合计=${r.selfTotal ?? '-'} 上级=${r.leaderTotal ?? '-'}\n  ${sum}`;
      })
      .join('\n\n');

    const scopeLabel = data.projectName
      ? `项目「${data.projectName}」`
      : data.departmentId
        ? `指定部门`
        : '全公司';

    const ai = await this.ai.generateJson<{
      summary?: string;
      filledNames?: string[];
      missingPlanNames?: string[];
      missingSelfNames?: string[];
      highlights?: string[];
    }>('pbc.mgmt.summary', {
      month: data.month,
      scope: scopeLabel,
      focus,
      stats: JSON.stringify(data.summary),
      missingPlan: data.missingPlanUsers.map((u) => u.name).join('、') || '无',
      missingSelf: data.missingSelfUsers.map((u) => u.name).join('、') || '无',
      filledPlans: filledText || '（暂无已填写）',
      selfReviews: selfText || '（暂无已自评）',
    });

    let summaryMd = '';
    let degraded = false;
    if (ai?.summary) {
      summaryMd = String(ai.summary).trim();
      const highlights = Array.isArray(ai.highlights) ? ai.highlights.filter(Boolean) : [];
      if (highlights.length) {
        summaryMd += '\n\n### 要点\n' + highlights.map((h) => `- ${h}`).join('\n');
      }
    } else {
      degraded = true;
      summaryMd = [
        `## ${data.month} PBC 管理摘要（${scopeLabel}）`,
        '',
        `- 应关注人数：${data.summary.roster}`,
        `- 已填写计划：${data.summary.planFilled}；未填/草稿/退回：${data.summary.planMissing}`,
        `- 已自评：${data.summary.selfDone}；待自评：${data.summary.selfMissing}；已定稿：${data.summary.leaderDone}`,
        '',
        `### 未填写名单`,
        data.missingPlanUsers.length
          ? data.missingPlanUsers.map((u) => `- ${u.name}（${u.departmentName || '无部门'}）`).join('\n')
          : '- 无',
        '',
        `### 待自评名单`,
        data.missingSelfUsers.length
          ? data.missingSelfUsers.map((u) => `- ${u.name}（${u.departmentName || '无部门'}）`).join('\n')
          : '- 无',
        '',
        `### 已填写人员`,
        filled.length ? filled.map((u) => `- ${u.name}`).join('、') : '- 无',
      ].join('\n');
    }

    return {
      month: data.month,
      focus,
      degraded,
      summaryMd,
      stats: data.summary,
      filledNames: filled.map((r) => r.name),
      missingPlanUsers: data.missingPlanUsers,
      missingSelfUsers: data.missingSelfUsers,
      remindTextPlan: this.buildRemindPushText(data.month, 'plan', data.missingPlanUsers.map((u) => u.name), scopeLabel),
      remindTextSelf: this.buildRemindPushText(data.month, 'self', data.missingSelfUsers.map((u) => u.name), scopeLabel),
    };
  }

  private buildRemindPushText(
    month: string,
    kind: 'plan' | 'self',
    names: string[],
    scopeLabel: string,
    filledNames: string[] = [],
  ) {
    if (!names.length) {
      return kind === 'plan'
        ? `${month} ${scopeLabel} PBC 计划均已填写，无需催办。`
        : `${month} ${scopeLabel} 已填写人员均已自评，无需催办。`;
    }
    const list = names.slice(0, 40).join('、') + (names.length > 40 ? ` 等 ${names.length} 人` : '');
    const filled =
      filledNames.slice(0, 30).join('、') + (filledNames.length > 30 ? ` 等 ${filledNames.length} 人` : '');
    if (kind === 'plan') {
      return [
        `【PBC 填写催办｜${month}｜${scopeLabel}】`,
        `以下同事尚未完成月度 PBC 填写，请尽快登录 MyOrgniz → 工作管理 → PBC 提交：`,
        list,
        filled ? `\n已填写：${filled}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    }
    return [
      `【PBC 自评催办｜${month}｜${scopeLabel}】`,
      `以下同事已填写计划但尚未完成自评，请尽快提交自评：`,
      list,
      filled ? `\n已自评：${filled}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  private applyTemplate(
    template: string,
    vars: { month: string; scope: string; names: string; filled: string; missing: string },
  ) {
    return template
      .replace(/\{\{month\}\}/g, vars.month)
      .replace(/\{\{scope\}\}/g, vars.scope)
      .replace(/\{\{names\}\}/g, vars.names)
      .replace(/\{\{missing\}\}/g, vars.missing || vars.names)
      .replace(/\{\{filled\}\}/g, vars.filled);
  }

  private async resolveTargets(body: {
    conversationIds?: string[];
    departmentIds?: string[];
    projectIds?: string[];
  }) {
    const conversationIds = [
      ...new Set((body.conversationIds || []).map((x) => String(x || '').trim()).filter(Boolean)),
    ];
    const departmentIds = [
      ...new Set((body.departmentIds || []).map((x) => String(x || '').trim()).filter(Boolean)),
    ];
    const projectIds = [...new Set((body.projectIds || []).map((x) => String(x || '').trim()).filter(Boolean))];

    type DeptHit = {
      id: string;
      name: string;
      meetingGroupConversationId: string | null;
      meetingGroupName: string | null;
    };
    type ProjHit = {
      id: string;
      name: string;
      dingtalkConversationId: string | null;
      dingtalkGroupName: string | null;
    };
    const [depts, projects] = await Promise.all([
      departmentIds.length
        ? this.prisma.department.findMany({
            where: { id: { in: departmentIds } },
            select: {
              id: true,
              name: true,
              meetingGroupConversationId: true,
              meetingGroupName: true,
            },
          })
        : Promise.resolve([] as DeptHit[]),
      projectIds.length
        ? this.prisma.project.findMany({
            where: { id: { in: projectIds }, deletedAt: null },
            select: { id: true, name: true, dingtalkConversationId: true, dingtalkGroupName: true },
          })
        : Promise.resolve([] as ProjHit[]),
    ]);

    const targets: { conversationId: string; label: string; source: string; refId?: string }[] = [];
    const seen = new Set<string>();
    const push = (cid: string | null | undefined, label: string, source: string, refId?: string) => {
      const id = String(cid || '').trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      targets.push({ conversationId: id, label, source, refId });
    };

    for (const d of depts) {
      if (!d.meetingGroupConversationId) continue;
      push(d.meetingGroupConversationId, d.meetingGroupName || `${d.name}部门群`, 'department', d.id);
    }
    for (const p of projects) {
      if (!p.dingtalkConversationId) continue;
      push(p.dingtalkConversationId, p.dingtalkGroupName || `${p.name}项目群`, 'project', p.id);
    }
    for (const cid of conversationIds) {
      push(cid, cid, 'group');
    }

    const unboundDepts = depts.filter((d) => !d.meetingGroupConversationId).map((d) => d.name);
    const unboundProjects = projects.filter((p) => !p.dingtalkConversationId).map((p) => p.name);

    return { targets, depts, projects, unboundDepts, unboundProjects, departmentIds, projectIds };
  }

  private scopeLabelFrom(body: {
    departmentId?: string | null;
    projectId?: string | null;
    departmentIds?: string[];
    projectIds?: string[];
    projectName?: string | null;
  }) {
    if (body.projectName) return `项目「${body.projectName}」`;
    const dCount = (body.departmentIds || []).length + (body.departmentId ? 1 : 0);
    const pCount = (body.projectIds || []).length + (body.projectId ? 1 : 0);
    if (dCount && pCount) return `${dCount} 个部门 + ${pCount} 个项目`;
    if (dCount) return dCount === 1 ? '指定部门' : `${dCount} 个部门`;
    if (pCount) return pCount === 1 ? '指定项目' : `${pCount} 个项目`;
    return '全公司';
  }

  /** 生成可编辑催办文案（默认发群） */
  async draftRemind(
    _me: CurrentUserPayload,
    body: {
      month?: string;
      kind?: 'plan' | 'self';
      departmentId?: string | null;
      projectId?: string | null;
      departmentIds?: string[];
      projectIds?: string[];
      conversationIds?: string[];
      userIds?: string[];
      autoMissing?: boolean;
      template?: string | null;
    },
  ) {
    const month = this.assertMonth(body.month);
    const kind = body.kind === 'self' ? 'self' : 'plan';
    const departmentIds = [
      ...new Set(
        [...(body.departmentIds || []), body.departmentId]
          .map((x) => String(x || '').trim())
          .filter(Boolean),
      ),
    ];
    const projectIds = [
      ...new Set(
        [...(body.projectIds || []), body.projectId]
          .map((x) => String(x || '').trim())
          .filter(Boolean),
      ),
    ];

    // 多范围时先取并集名单（逐范围 overview）
    let missing: { userId: string; name: string; departmentName: string }[] = [];
    let filledNames: string[] = [];
    let scopeLabel = '全公司';

    if (departmentIds.length || projectIds.length) {
      const bags: { userId: string; name: string; departmentName: string }[][] = [];
      const filledSet = new Set<string>();
      const labels: string[] = [];
      for (const departmentId of departmentIds) {
        const data = await this.overview({ month, departmentId });
        bags.push(kind === 'plan' ? data.missingPlanUsers : data.missingSelfUsers);
        for (const r of data.rows) {
          if (kind === 'plan' && (r.planStatus === 'SUBMITTED' || r.planStatus === 'APPROVED')) filledSet.add(r.name);
          if (kind === 'self' && (r.reviewStatus === 'SELF_DONE' || r.reviewStatus === 'LEADER_DONE')) filledSet.add(r.name);
        }
        labels.push(data.rows[0]?.departmentName || departmentId);
      }
      for (const projectId of projectIds) {
        const data = await this.overview({ month, projectId });
        bags.push(kind === 'plan' ? data.missingPlanUsers : data.missingSelfUsers);
        for (const r of data.rows) {
          if (kind === 'plan' && (r.planStatus === 'SUBMITTED' || r.planStatus === 'APPROVED')) filledSet.add(r.name);
          if (kind === 'self' && (r.reviewStatus === 'SELF_DONE' || r.reviewStatus === 'LEADER_DONE')) filledSet.add(r.name);
        }
        if (data.projectName) labels.push(data.projectName);
      }
      const byId = new Map<string, { userId: string; name: string; departmentName: string }>();
      for (const bag of bags) for (const u of bag) byId.set(u.userId, u);
      missing = [...byId.values()];
      filledNames = [...filledSet];
      scopeLabel = this.scopeLabelFrom({ departmentIds, projectIds });
      if (labels.length && labels.length <= 3) scopeLabel = labels.join('、');
    } else {
      const data = await this.overview({
        month,
        departmentId: body.departmentId,
        projectId: body.projectId,
      });
      missing = kind === 'plan' ? data.missingPlanUsers : data.missingSelfUsers;
      filledNames = data.rows
        .filter((r) =>
          kind === 'plan'
            ? r.planStatus === 'SUBMITTED' || r.planStatus === 'APPROVED'
            : r.reviewStatus === 'SELF_DONE' || r.reviewStatus === 'LEADER_DONE',
        )
        .map((r) => r.name);
      scopeLabel = this.scopeLabelFrom({
        departmentId: body.departmentId,
        projectId: body.projectId,
        projectName: data.projectName,
      });
    }

    if (body.userIds?.length && !body.autoMissing) {
      const allow = new Set(body.userIds.map(String));
      missing = missing.filter((u) => allow.has(u.userId));
    }

    const names = missing.map((u) => u.name);
    const nameList = names.slice(0, 40).join('、') + (names.length > 40 ? ` 等 ${names.length} 人` : '');
    const filledList =
      filledNames.slice(0, 30).join('、') + (filledNames.length > 30 ? ` 等 ${filledNames.length} 人` : '');

    let content = this.buildRemindPushText(month, kind, names, scopeLabel, filledNames);
    if (body.template?.trim()) {
      content = this.applyTemplate(body.template.trim(), {
        month,
        scope: scopeLabel,
        names: nameList || '（无）',
        missing: nameList || '（无）',
        filled: filledList || '（无）',
      });
    }

    const resolved = await this.resolveTargets({
      conversationIds: body.conversationIds,
      departmentIds,
      projectIds,
    });

    return {
      month,
      kind,
      scopeLabel,
      content,
      missingUsers: missing,
      filledNames,
      targets: resolved.targets,
      unboundDepts: resolved.unboundDepts,
      unboundProjects: resolved.unboundProjects,
      stats: {
        missing: missing.length,
        filled: filledNames.length,
        groups: resolved.targets.length,
      },
    };
  }

  /**
   * 催填写 / 催自评
   * - channel: group（默认，发到部门/项目/提醒群）| dm | both
   * - content 可编辑；不传则按名单生成
   */
  async remindBatch(
    me: CurrentUserPayload,
    body: {
      month?: string;
      kind?: 'plan' | 'self';
      userIds?: string[];
      departmentId?: string | null;
      projectId?: string | null;
      departmentIds?: string[];
      projectIds?: string[];
      conversationIds?: string[];
      autoMissing?: boolean;
      content?: string | null;
      channel?: 'group' | 'dm' | 'both';
    },
  ) {
    const channel = body.channel === 'dm' || body.channel === 'both' ? body.channel : 'group';
    const draft = await this.draftRemind(me, { ...body, autoMissing: body.autoMissing ?? true });
    const month = draft.month;
    const kind = draft.kind;
    const content = (body.content || draft.content || '').trim();
    if (!content) throw new BadRequestException('催办文案不能为空');

    const userIds = draft.missingUsers.map((u) => u.userId);
    if (!userIds.length && channel !== 'group') {
      return { sent: 0, groupSent: 0, failed: [], message: '没有需要催办的成员' };
    }
    if (!draft.targets.length && channel !== 'dm') {
      if (draft.unboundDepts.length || draft.unboundProjects.length) {
        throw new BadRequestException(
          `所选范围尚未关联钉钉群：部门[${draft.unboundDepts.join('、') || '无'}] 项目[${draft.unboundProjects.join('、') || '无'}]。请先在「AI 提醒群 → AI部门群」或项目设置中绑定。`,
        );
      }
      if (channel === 'group') throw new BadRequestException('请选择要发送的部门群 / 项目群 / AI 提醒群');
    }

    let groupSent = 0;
    const groupFailed: { conversationId: string; label: string; error: string }[] = [];
    if (channel === 'group' || channel === 'both') {
      for (const t of draft.targets) {
        try {
          const r = await this.dm.sendGroup(t.conversationId, content);
          if (r.ok) groupSent += 1;
          else groupFailed.push({ conversationId: t.conversationId, label: t.label, error: r.error || '发送失败' });
        } catch (e: any) {
          groupFailed.push({ conversationId: t.conversationId, label: t.label, error: e?.message || '异常' });
        }
      }
    }

    let dmSent = 0;
    const failed: { userId: string; name: string; error: string }[] = [];
    if (channel === 'dm' || channel === 'both') {
      if (userIds.length > 200) throw new BadRequestException('单次最多私聊催办 200 人');
      const users = await this.prisma.user.findMany({
        where: { id: { in: userIds }, active: true },
        select: { id: true, name: true, phone: true },
      });
      const byId = new Map(users.map((u) => [u.id, u]));
      const ccItems: { userId: string; name: string; summary: string }[] = [];
      for (const id of userIds) {
        const u = byId.get(id);
        if (!u) {
          failed.push({ userId: id, name: '', error: '用户不存在或已停用' });
          continue;
        }
        const text =
          kind === 'plan'
            ? [
                `⏰ ${me.name} 提醒你尽快提交 ${month} 的月度 PBC（个人业务承诺）。`,
                '登录 MyOrgniz →「工作管理」→ PBC，填写事项与分值（合计 100）后保存即提交审批。',
                '',
                '—— 来自 MyOrgniz 团队协作系统',
              ].join('\n')
            : [
                `⏰ ${me.name} 提醒你尽快完成 ${month} 的 PBC 自评。`,
                '登录 MyOrgniz →「工作管理」→ PBC，对本月事项打分并提交自评。',
                '',
                '—— 来自 MyOrgniz 团队协作系统',
              ].join('\n');
        try {
          const r = await this.dm.notifyUser(u, text);
          if (r.sent) {
            dmSent += 1;
            ccItems.push({
              userId: u.id,
              name: u.name,
              summary: kind === 'plan' ? `${month} PBC 未提交` : `${month} PBC 未自评`,
            });
          } else {
            failed.push({ userId: u.id, name: u.name, error: r.error || '发送失败' });
          }
        } catch (e: any) {
          failed.push({ userId: u.id, name: u.name, error: e?.message || '异常' });
        }
      }
      if (ccItems.length) {
        await this.dm
          .ccReminders(ccItems, {
            title: kind === 'plan' ? 'PBC 催填' : 'PBC 催自评',
            excludeUserIds: [me.id],
          })
          .catch((e) => this.logger.warn(`PBC 催办抄送失败: ${e?.message || e}`));
      }
    }

    const parts: string[] = [];
    if (channel !== 'dm') parts.push(`群发 ${groupSent}/${draft.targets.length}`);
    if (channel !== 'group') parts.push(`私聊 ${dmSent}/${userIds.length}`);
    return {
      month,
      kind,
      channel,
      content,
      sent: dmSent,
      groupSent,
      groupTotal: draft.targets.length,
      groupFailed,
      failed,
      total: userIds.length,
      missingCount: draft.missingUsers.length,
      message: `已催办（${parts.join('，')}）`,
    };
  }

  // ---------- 定时群催办（填写 / 自评） ----------

  private defaultChaseSettings(): PbcChaseSettings {
    return {
      enabled: false,
      time: '10:00',
      conversationIds: [],
      departmentIds: [],
      projectIds: [],
      template: null,
    };
  }

  private chaseKey(kind: 'plan' | 'self') {
    return kind === 'self' ? PBC_CHASE_SELF_KEY : PBC_CHASE_PLAN_KEY;
  }

  private timeToDailyCron(time: string): string {
    const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec((time ?? '').trim());
    if (!m) throw new BadRequestException('时间格式须为 HH:mm（北京时间）');
    return `${Number(m[2])} ${Number(m[1])} * * *`;
  }

  async getChaseSettings(kind: 'plan' | 'self'): Promise<PbcChaseSettings & { next: string | null; source: string }> {
    const row = await this.prisma.setting.findUnique({ where: { key: this.chaseKey(kind) } });
    const raw = (row?.value as Partial<PbcChaseSettings>) || {};
    const base = this.defaultChaseSettings();
    const settings: PbcChaseSettings = {
      enabled: typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled,
      time: typeof raw.time === 'string' && raw.time ? raw.time : base.time,
      conversationIds: Array.isArray(raw.conversationIds) ? raw.conversationIds.map(String).filter(Boolean) : [],
      departmentIds: Array.isArray(raw.departmentIds) ? raw.departmentIds.map(String).filter(Boolean) : [],
      projectIds: Array.isArray(raw.projectIds) ? raw.projectIds.map(String).filter(Boolean) : [],
      template: typeof raw.template === 'string' ? raw.template : null,
    };
    return {
      ...settings,
      next: await this.chaseQueue.nextRunAt(kind),
      source: row ? 'db' : 'default',
    };
  }

  async saveChaseSettings(
    kind: 'plan' | 'self',
    patch: Partial<PbcChaseSettings>,
  ): Promise<PbcChaseSettings & { next: string | null; source: string }> {
    const cur = await this.getChaseSettings(kind);
    const next: PbcChaseSettings = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled,
      time: typeof patch.time === 'string' && patch.time.trim() ? patch.time.trim() : cur.time,
      conversationIds: Array.isArray(patch.conversationIds)
        ? [...new Set(patch.conversationIds.map(String).filter(Boolean))]
        : cur.conversationIds,
      departmentIds: Array.isArray(patch.departmentIds)
        ? [...new Set(patch.departmentIds.map(String).filter(Boolean))]
        : cur.departmentIds,
      projectIds: Array.isArray(patch.projectIds)
        ? [...new Set(patch.projectIds.map(String).filter(Boolean))]
        : cur.projectIds,
      template: patch.template === undefined ? cur.template : patch.template?.trim() || null,
    };
    this.timeToDailyCron(next.time);
    await this.prisma.setting.upsert({
      where: { key: this.chaseKey(kind) },
      create: { key: this.chaseKey(kind), value: next as any },
      update: { value: next as any },
    });
    if (next.enabled) await this.chaseQueue.schedule(kind, this.timeToDailyCron(next.time));
    else await this.chaseQueue.removeSchedule(kind);
    return this.getChaseSettings(kind);
  }

  async bootstrapChaseSchedules() {
    for (const kind of ['plan', 'self'] as const) {
      const s = await this.getChaseSettings(kind);
      if (s.enabled) await this.chaseQueue.schedule(kind, this.timeToDailyCron(s.time));
      else await this.chaseQueue.removeSchedule(kind);
    }
  }

  /** 定时 / 立即执行：按 Setting 发群（系统身份文案） */
  async runScheduledChase(kind: 'plan' | 'self', opts?: { manual?: boolean }) {
    const s = await this.getChaseSettings(kind);
    if (!opts?.manual && !s.enabled) return { skipped: true, reason: '未开启', groupSent: 0, groupTotal: 0 };
    // 催自评：仅月底最后一天起（至次月 5 日）；月中定时任务直接跳过，避免过早催办
    if (kind === 'self' && !opts?.manual) {
      const today = fmtBeijingDate(new Date());
      const month = today.slice(0, 7);
      if (!isPbcSelfReviewDue(today, month)) {
        return { skipped: true, reason: '未到自评催办窗口（月底最后一天起）', groupSent: 0, groupTotal: 0, month };
      }
    }
    const me = { id: 'system', name: '系统定时', email: '', role: 'ADMIN' } as CurrentUserPayload;
    const r = await this.remindBatch(me, {
      kind,
      autoMissing: true,
      channel: 'group',
      departmentIds: s.departmentIds,
      projectIds: s.projectIds,
      conversationIds: s.conversationIds,
      content: s.template
        ? (
            await this.draftRemind(me, {
              kind,
              departmentIds: s.departmentIds,
              projectIds: s.projectIds,
              conversationIds: s.conversationIds,
              template: s.template,
              autoMissing: true,
            })
          ).content
        : undefined,
    });
    return {
      skipped: false,
      kind,
      groupSent: r.groupSent,
      groupTotal: r.groupTotal,
      message: r.message,
    };
  }

  async triggerChase(kind: 'plan' | 'self') {
    return this.chaseQueue.trigger(kind);
  }
}

