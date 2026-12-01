import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { fmtBeijingDate } from '../../common/beijing-time';
import { CurrentUserPayload } from '../../common/current-user.decorator';
import { PrismaService } from '../../common/prisma.service';
import { AiService } from '../ai/ai.service';
import { DingtalkDmService } from '../integrations/dingtalk-dm.service';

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
        orderBy: { name: 'asc' },
        select: { id: true, name: true, _count: { select: { members: true } } },
      }),
      this.prisma.project.findMany({
        where: { deletedAt: null, archived: false },
        orderBy: { updatedAt: 'desc' },
        take: 200,
        select: { id: true, name: true, status: true },
      }),
    ]);
    return {
      month: this.currentMonth(),
      departments: departments.map((d) => ({ id: d.id, name: d.name, memberCount: d._count.members })),
      projects: projects.map((p) => ({ id: p.id, name: p.name, status: p.status })),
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
  ) {
    if (!names.length) {
      return kind === 'plan'
        ? `${month} ${scopeLabel} PBC 计划均已填写，无需催办。`
        : `${month} ${scopeLabel} 已填写人员均已自评，无需催办。`;
    }
    const list = names.slice(0, 40).join('、') + (names.length > 40 ? ` 等 ${names.length} 人` : '');
    if (kind === 'plan') {
      return [
        `【PBC 填写催办｜${month}｜${scopeLabel}】`,
        `以下同事尚未完成月度 PBC 填写，请尽快登录 MyOrgniz → 工作管理 → PBC 提交：`,
        list,
      ].join('\n');
    }
    return [
      `【PBC 自评催办｜${month}｜${scopeLabel}】`,
      `以下同事已填写计划但尚未完成自评，请尽快提交自评：`,
      list,
    ].join('\n');
  }

  /** 一键催填写 / 催自评（钉钉私聊） */
  async remindBatch(
    me: CurrentUserPayload,
    body: {
      month?: string;
      kind?: 'plan' | 'self';
      userIds?: string[];
      departmentId?: string | null;
      projectId?: string | null;
      /** 若 true：按当前筛选自动取未填/未自评名单 */
      autoMissing?: boolean;
    },
  ) {
    const month = this.assertMonth(body.month);
    const kind = body.kind === 'self' ? 'self' : 'plan';
    let userIds = [...new Set((body.userIds || []).map((x) => String(x || '').trim()).filter(Boolean))];

    if (body.autoMissing || !userIds.length) {
      const data = await this.overview({
        month,
        departmentId: body.departmentId,
        projectId: body.projectId,
      });
      userIds = (kind === 'plan' ? data.missingPlanUsers : data.missingSelfUsers).map((u) => u.userId);
    }
    if (!userIds.length) return { sent: 0, failed: [], skipped: 0, message: '没有需要催办的成员' };
    if (userIds.length > 200) throw new BadRequestException('单次最多催办 200 人');

    const users = await this.prisma.user.findMany({
      where: { id: { in: userIds }, active: true },
      select: { id: true, name: true, phone: true },
    });
    const byId = new Map(users.map((u) => [u.id, u]));

    let sent = 0;
    const failed: { userId: string; name: string; error: string }[] = [];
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
          sent += 1;
          ccItems.push({
            userId: u.id,
            name: u.name,
            summary: kind === 'plan' ? `${month} PBC 未提交` : `${month} PBC 未自评`,
          });
        } else {
          failed.push({ userId: u.id, name: u.name, error: r.error || '发送失败' });
        }
      } catch (e: any) {
        this.logger.warn(`PBC 催办失败 ${u.name}: ${e?.message || e}`);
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

    return {
      month,
      kind,
      sent,
      failed,
      total: userIds.length,
      message: `已私聊催办 ${sent}/${userIds.length} 人`,
    };
  }
}
