import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { beijingMondayOf, fmtBeijingDate, isPbcSelfReviewDue } from '../../common/beijing-time';
import { PrismaService } from '../../common/prisma.service';
import { diagnoseSchedule } from '../ai-mgmt/schedule-diagnose';

export type AnomalyItem = {
  code: string;
  category: 'schedule' | 'task' | 'report' | 'pbc' | 'project';
  severity: 'high' | 'medium';
  message: string;
  projectId?: string;
  projectName?: string;
  userId?: string;
  userName?: string;
  tabHint?: string;
};

const TASK_SPARSE_THRESHOLD = 3;

/** 项目 / 个人 AI 异常检测（规则扫描，与 AI 管理台同源） */
@Injectable()
export class AiAnomalyService {
  constructor(private prisma: PrismaService) {}

  private monthOf(today: string) {
    return today.slice(0, 7);
  }

  private isWorkday(today: string) {
    const d = new Date(today + 'T12:00:00+08:00');
    const dow = d.getDay();
    return dow >= 1 && dow <= 5;
  }

  /** 与日报 periodStart 口径对齐：北京日历日的本地零点 */
  private dayStartOf(date: string): Date {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!m) {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      return d;
    }
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    d.setHours(0, 0, 0, 0);
    return d;
  }

  private rankSeverity(s: string) {
    return s === 'high' ? 0 : s === 'medium' ? 1 : 2;
  }

  private mergeSeverity(...list: Array<'high' | 'medium' | 'ok'>): 'high' | 'medium' | 'ok' {
    if (list.includes('high')) return 'high';
    if (list.includes('medium')) return 'medium';
    return 'ok';
  }

  private async visibleProjectIds(userId: string, role: string): Promise<string[]> {
    if (role === Role.ADMIN) {
      const all = await this.prisma.project.findMany({
        where: { deletedAt: null, archived: false, status: { in: ['ACTIVE', 'PENDING'] } },
        select: { id: true },
        take: 500,
      });
      return all.map((p) => p.id);
    }
    const rows = await this.prisma.project.findMany({
      where: {
        deletedAt: null,
        archived: false,
        status: { in: ['ACTIVE', 'PENDING'] },
        OR: [{ ownerId: userId }, { members: { some: { userId } } }],
      },
      select: { id: true },
      take: 300,
    });
    return rows.map((p) => p.id);
  }

  private async assertCanView(projectId: string, userId: string, role: string) {
    const p = await this.prisma.project.findFirst({
      where: { id: projectId, deletedAt: null },
      select: {
        id: true,
        name: true,
        ownerId: true,
        status: true,
        startDate: true,
        endDate: true,
        schedule: { orderBy: [{ wave: 'asc' }, { sortOrder: 'asc' }, { startDate: 'asc' }] },
        owner: { select: { id: true, name: true } },
        members: {
          select: {
            userId: true,
            user: { select: { id: true, name: true, active: true } },
          },
        },
      },
    });
    if (!p) throw new NotFoundException('项目不存在');
    if (role !== Role.ADMIN) {
      const ok = p.ownerId === userId || p.members.some((m) => m.userId === userId);
      if (!ok) throw new ForbiddenException('无权查看该项目异常');
    }
    return p;
  }

  private projectMembers(p: {
    ownerId: string;
    owner: { id: string; name: string } | null;
    members: Array<{ userId: string; user: { id: string; name: string; active: boolean | null } | null }>;
  }) {
    const list = [
      { id: p.ownerId, name: p.owner?.name || '负责人' },
      ...p.members
        .filter((m) => m.user && m.user.active !== false && m.user.id !== p.ownerId)
        .map((m) => ({ id: m.user!.id, name: m.user!.name })),
    ];
    const seen = new Set<string>();
    return list.filter((m) => {
      if (seen.has(m.id)) return false;
      seen.add(m.id);
      return true;
    });
  }

  private pbcFlags(pbc: { status?: string; reviewStatus?: string; items?: any } | null) {
    const items = Array.isArray(pbc?.items) ? pbc!.items : [];
    const planMissing = !pbc || !items.length || ['DRAFT', 'REJECTED'].includes(String(pbc.status || ''));
    const planOk = !!(pbc && items.length && ['SUBMITTED', 'APPROVED'].includes(String(pbc.status || '')));
    const selfMissing = !!(planOk && String(pbc?.reviewStatus || 'NOT_STARTED') === 'NOT_STARTED');
    return { planMissing, selfMissing, status: pbc?.status || null, reviewStatus: pbc?.reviewStatus || null };
  }

  /** 单项目异常明细 */
  async projectAnomalies(userId: string, role: string, projectId: string) {
    const today = fmtBeijingDate(new Date());
    const month = this.monthOf(today);
    const monday = beijingMondayOf(new Date());
    const dayStart = this.dayStartOf(today);
    const dayEnd = new Date(dayStart.getTime() + 86400000);
    const p = await this.assertCanView(projectId, userId, role);
    const members = this.projectMembers(p);
    const memberIds = members.map((m) => m.id);

    const schedule = diagnoseSchedule({
      startDate: p.startDate,
      endDate: p.endDate,
      schedule: p.schedule,
      today,
    });

    const openTasks = await this.prisma.task.findMany({
      where: { projectId, status: { not: 'DONE' } },
      select: {
        id: true,
        title: true,
        dueDate: true,
        status: true,
        assigneeId: true,
        assignee: { select: { id: true, name: true } },
      },
      take: 500,
    });
    const overdueTasks = openTasks.filter((t) => t.dueDate && fmtBeijingDate(t.dueDate) < today);
    const openCount = openTasks.length;
    const overdueCount = overdueTasks.length;
    const taskLevel = openCount === 0 ? 'empty' : openCount <= TASK_SPARSE_THRESHOLD ? 'sparse' : 'ok';

    const [dailyToday, weeklyThisWeek, pbcRows] = await Promise.all([
      this.prisma.report.findMany({
        where: {
          type: 'DAILY',
          ownerId: { in: memberIds },
          periodStart: { gte: dayStart, lt: dayEnd },
        },
        select: { ownerId: true },
      }),
      this.prisma.report.findMany({
        where: { type: 'WEEKLY', ownerId: { in: memberIds }, periodStart: monday },
        select: { ownerId: true },
      }),
      this.prisma.pbc.findMany({
        where: { ownerId: { in: memberIds }, month },
        select: { ownerId: true, status: true, reviewStatus: true, items: true },
      }),
    ]);

    const dailyOwnerIds = new Set(dailyToday.map((r) => r.ownerId).filter(Boolean) as string[]);
    const weeklyOwnerIds = new Set(weeklyThisWeek.map((r) => r.ownerId).filter(Boolean) as string[]);
    const pbcByUser = new Map(pbcRows.map((r) => [r.ownerId, r]));

    const missingDaily: Array<{ userId: string; name: string }> = [];
    const missingWeekly: Array<{ userId: string; name: string }> = [];
    const missingPbcPlan: Array<{ userId: string; name: string }> = [];
    const missingPbcSelf: Array<{ userId: string; name: string }> = [];
    // 自评催办/异常：仅月最后一天起（至次月 5 日）；月中不算待自评异常
    const selfDue = isPbcSelfReviewDue(today, month);

    const memberStats = members.map((m) => {
      const overdue = overdueTasks.filter((t) => t.assigneeId === m.id).length;
      const wroteDaily = dailyOwnerIds.has(m.id);
      const wroteWeekly = weeklyOwnerIds.has(m.id);
      const flags = this.pbcFlags(pbcByUser.get(m.id) || null);
      const selfMissingNow = selfDue && flags.selfMissing;
      if (this.isWorkday(today) && !wroteDaily) missingDaily.push({ userId: m.id, name: m.name });
      if (!wroteWeekly) missingWeekly.push({ userId: m.id, name: m.name });
      if (flags.planMissing) missingPbcPlan.push({ userId: m.id, name: m.name });
      if (selfMissingNow) missingPbcSelf.push({ userId: m.id, name: m.name });
      return {
        userId: m.id,
        name: m.name,
        overdueTasks: overdue,
        missingDaily: this.isWorkday(today) && !wroteDaily,
        missingWeekly: !wroteWeekly,
        pbcPlanMissing: flags.planMissing,
        pbcSelfMissing: selfMissingNow,
      };
    });

    const items: AnomalyItem[] = [];
    for (const iss of schedule.issues) {
      items.push({
        code: iss.code,
        category: 'schedule',
        severity: iss.code === 'NO_SCHEDULE' || iss.code === 'OVERDUE_PHASE' ? 'high' : 'medium',
        message: iss.message,
        projectId: p.id,
        projectName: p.name,
        tabHint: 'schedule',
      });
    }
    if (taskLevel === 'empty') {
      items.push({
        code: 'TASK_EMPTY',
        category: 'task',
        severity: 'high',
        message: '项目当前没有进行中的任务',
        projectId: p.id,
        projectName: p.name,
        tabHint: 'tasks',
      });
    } else if (taskLevel === 'sparse') {
      items.push({
        code: 'TASK_SPARSE',
        category: 'task',
        severity: 'medium',
        message: `进行中任务仅 ${openCount} 条（≤${TASK_SPARSE_THRESHOLD}），可能存在任务缺口`,
        projectId: p.id,
        projectName: p.name,
        tabHint: 'tasks',
      });
    }
    if (overdueCount > 0) {
      items.push({
        code: 'TASK_OVERDUE',
        category: 'task',
        severity: 'high',
        message: `有 ${overdueCount} 条逾期未完成任务`,
        projectId: p.id,
        projectName: p.name,
        tabHint: 'tasks',
      });
    }
    if (missingDaily.length) {
      items.push({
        code: 'MISSING_DAILY',
        category: 'report',
        severity: 'medium',
        message: `今日未交日报：${missingDaily
          .slice(0, 5)
          .map((x) => x.name)
          .join('、')}${missingDaily.length > 5 ? ` 等${missingDaily.length}人` : ''}`,
        projectId: p.id,
        projectName: p.name,
        tabHint: 'daily',
      });
    }
    if (missingWeekly.length) {
      items.push({
        code: 'MISSING_WEEKLY',
        category: 'report',
        severity: 'medium',
        message: `本周未交周报：${missingWeekly
          .slice(0, 5)
          .map((x) => x.name)
          .join('、')}${missingWeekly.length > 5 ? ` 等${missingWeekly.length}人` : ''}`,
        projectId: p.id,
        projectName: p.name,
        tabHint: 'weekly',
      });
    }
    if (missingPbcPlan.length) {
      items.push({
        code: 'PBC_PLAN_MISSING',
        category: 'pbc',
        severity: 'medium',
        message: `${month} PBC 未填/未提交：${missingPbcPlan
          .slice(0, 5)
          .map((x) => x.name)
          .join('、')}${missingPbcPlan.length > 5 ? ` 等${missingPbcPlan.length}人` : ''}`,
        projectId: p.id,
        projectName: p.name,
      });
    }
    if (missingPbcSelf.length) {
      items.push({
        code: 'PBC_SELF_MISSING',
        category: 'pbc',
        severity: 'medium',
        message: `${month} PBC 待自评：${missingPbcSelf
          .slice(0, 5)
          .map((x) => x.name)
          .join('、')}${missingPbcSelf.length > 5 ? ` 等${missingPbcSelf.length}人` : ''}`,
        projectId: p.id,
        projectName: p.name,
      });
    }

    const severity = this.mergeSeverity(
      schedule.severity,
      overdueCount || taskLevel === 'empty' ? 'high' : taskLevel === 'sparse' ? 'medium' : 'ok',
      missingDaily.length || missingWeekly.length || missingPbcPlan.length || missingPbcSelf.length
        ? 'medium'
        : 'ok',
    );

    return {
      projectId: p.id,
      projectName: p.name,
      today,
      month,
      severity,
      badgeCount: items.length,
      schedule: {
        issues: schedule.issues,
        issueCodes: schedule.issueCodes,
        severity: schedule.severity,
        scheduleCount: schedule.scheduleCount,
        planStart: schedule.planStart,
        planEnd: schedule.planEnd,
      },
      tasks: {
        openCount,
        overdueCount,
        threshold: TASK_SPARSE_THRESHOLD,
        level: taskLevel,
        overdueItems: overdueTasks.slice(0, 20).map((t) => ({
          id: t.id,
          title: t.title,
          dueDate: t.dueDate ? fmtBeijingDate(t.dueDate) : null,
          assigneeId: t.assigneeId,
          assigneeName: t.assignee?.name || '',
        })),
      },
      members: memberStats,
      reports: { missingDaily, missingWeekly, missingPbcPlan, missingPbcSelf },
      items,
    };
  }

  /** 可见项目异常摘要（列表红点/Tag） */
  async anomalySummary(userId: string, role: string) {
    const today = fmtBeijingDate(new Date());
    const ids = await this.visibleProjectIds(userId, role);
    if (!ids.length) return { today, items: [] as any[] };

    const projects = await this.prisma.project.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        name: true,
        startDate: true,
        endDate: true,
        schedule: {
          select: { wave: true, waveName: true, name: true, startDate: true, endDate: true, status: true },
        },
        tasks: {
          where: { status: { not: 'DONE' } },
          select: { id: true, dueDate: true },
          take: 200,
        },
      },
    });

    const items = projects
      .map((p) => {
        const schedule = diagnoseSchedule({
          startDate: p.startDate,
          endDate: p.endDate,
          schedule: p.schedule,
          today,
        });
        const openCount = p.tasks.length;
        const overdueCount = p.tasks.filter((t) => t.dueDate && fmtBeijingDate(t.dueDate) < today).length;
        const codes = [...schedule.issueCodes] as string[];
        if (openCount === 0) codes.push('TASK_EMPTY');
        else if (openCount <= TASK_SPARSE_THRESHOLD) codes.push('TASK_SPARSE');
        if (overdueCount > 0) codes.push('TASK_OVERDUE');
        const count =
          schedule.issues.length +
          (openCount === 0 || openCount <= TASK_SPARSE_THRESHOLD ? 1 : 0) +
          (overdueCount > 0 ? 1 : 0);
        const severity = this.mergeSeverity(
          schedule.severity,
          overdueCount || openCount === 0 ? 'high' : openCount <= TASK_SPARSE_THRESHOLD ? 'medium' : 'ok',
        );
        return {
          projectId: p.id,
          name: p.name,
          count,
          severity,
          codes: [...new Set(codes)],
        };
      })
      .filter((x) => x.count > 0)
      .sort((a, b) => this.rankSeverity(a.severity) - this.rankSeverity(b.severity) || b.count - a.count);

    return { today, items };
  }

  /** 个人工作台异常 */
  async meAnomalies(userId: string, role: string) {
    const today = fmtBeijingDate(new Date());
    const month = this.monthOf(today);
    const monday = beijingMondayOf(new Date());
    const dayStart = this.dayStartOf(today);
    const dayEnd = new Date(dayStart.getTime() + 86400000);
    const items: AnomalyItem[] = [];

    const myOpen = await this.prisma.task.findMany({
      where: { assigneeId: userId, status: { not: 'DONE' } },
      select: {
        id: true,
        title: true,
        dueDate: true,
        projectId: true,
        project: { select: { id: true, name: true } },
      },
      take: 200,
    });
    const overdue = myOpen.filter((t) => t.dueDate && fmtBeijingDate(t.dueDate) < today);
    if (overdue.length) {
      items.push({
        code: 'MY_TASK_OVERDUE',
        category: 'task',
        severity: 'high',
        message: `你有 ${overdue.length} 条逾期任务待处理`,
        tabHint: 'todo',
      });
    }

    let wroteDaily = true;
    if (this.isWorkday(today)) {
      const n = await this.prisma.report.count({
        where: {
          type: 'DAILY',
          ownerId: userId,
          periodStart: { gte: dayStart, lt: dayEnd },
        },
      });
      wroteDaily = n > 0;
      if (!wroteDaily) {
        items.push({
          code: 'MY_MISSING_DAILY',
          category: 'report',
          severity: 'medium',
          message: '今日尚未提交日报',
          tabHint: 'daily',
        });
      }
    }

    const weeklyN = await this.prisma.report.count({
      where: { type: 'WEEKLY', ownerId: userId, periodStart: monday },
    });
    const wroteWeekly = weeklyN > 0;
    if (!wroteWeekly) {
      items.push({
        code: 'MY_MISSING_WEEKLY',
        category: 'report',
        severity: 'medium',
        message: '本周尚未提交周报',
        tabHint: 'weekly',
      });
    }

    const pbc = await this.prisma.pbc.findUnique({
      where: { ownerId_month: { ownerId: userId, month } },
      select: { status: true, reviewStatus: true, items: true },
    });
    const flags = this.pbcFlags(pbc);
    if (flags.planMissing) {
      items.push({
        code: 'MY_PBC_PLAN',
        category: 'pbc',
        severity: 'medium',
        message: `${month} PBC 月计划未填或未提交`,
        tabHint: 'pbc',
      });
    } else if (flags.selfMissing && isPbcSelfReviewDue(today, month)) {
      items.push({
        code: 'MY_PBC_SELF',
        category: 'pbc',
        severity: 'medium',
        message: `${month} PBC 待你自评`,
        tabHint: 'pbc',
      });
    }

    const owned = await this.prisma.project.findMany({
      where: {
        deletedAt: null,
        archived: false,
        status: { in: ['ACTIVE', 'PENDING'] },
        OR: [{ ownerId: userId }, { members: { some: { userId } } }],
      },
      select: {
        id: true,
        name: true,
        ownerId: true,
        startDate: true,
        endDate: true,
        schedule: {
          select: { wave: true, waveName: true, name: true, startDate: true, endDate: true, status: true },
        },
        tasks: {
          where: { status: { not: 'DONE' } },
          select: { id: true, dueDate: true },
          take: 100,
        },
      },
      take: 80,
    });

    const projectSummaries = owned
      .map((p) => {
        const schedule = diagnoseSchedule({
          startDate: p.startDate,
          endDate: p.endDate,
          schedule: p.schedule,
          today,
        });
        const openCount = p.tasks.length;
        const overdueCount = p.tasks.filter((t) => t.dueDate && fmtBeijingDate(t.dueDate) < today).length;
        const topIssues: string[] = schedule.issues.slice(0, 3).map((x) => x.message);
        if (openCount === 0) topIssues.push('无进行中任务');
        else if (openCount <= TASK_SPARSE_THRESHOLD) topIssues.push(`任务偏少（${openCount}）`);
        if (overdueCount > 0) topIssues.push(`${overdueCount} 条逾期任务`);
        const count =
          schedule.issues.length +
          (openCount === 0 || openCount <= TASK_SPARSE_THRESHOLD ? 1 : 0) +
          (overdueCount > 0 ? 1 : 0);
        const severity = this.mergeSeverity(
          schedule.severity,
          overdueCount || openCount === 0 ? 'high' : openCount <= TASK_SPARSE_THRESHOLD ? 'medium' : 'ok',
        );
        return {
          projectId: p.id,
          name: p.name,
          isOwner: p.ownerId === userId,
          count,
          severity,
          topIssues: topIssues.slice(0, 4),
        };
      })
      .filter((x) => x.count > 0)
      .sort(
        (a, b) =>
          Number(b.isOwner) - Number(a.isOwner) ||
          this.rankSeverity(a.severity) - this.rankSeverity(b.severity) ||
          b.count - a.count,
      );

    for (const ps of projectSummaries.slice(0, 20)) {
      items.push({
        code: 'RELATED_PROJECT',
        category: 'project',
        severity: ps.severity === 'ok' ? 'medium' : ps.severity,
        message: `项目「${ps.name}」有 ${ps.count} 项异常：${ps.topIssues.join('；')}`,
        projectId: ps.projectId,
        projectName: ps.name,
        tabHint: 'anomaly',
      });
    }

    const severity = items.some((i) => i.severity === 'high') ? 'high' : items.length ? 'medium' : 'ok';

    return {
      today,
      month,
      severity,
      badgeCount: items.length,
      tasks: {
        overdueCount: overdue.length,
        overdue: overdue.slice(0, 20).map((t) => ({
          id: t.id,
          title: t.title,
          dueDate: t.dueDate ? fmtBeijingDate(t.dueDate) : null,
          projectId: t.projectId,
          projectName: t.project?.name || '',
        })),
      },
      reports: {
        missingDaily: this.isWorkday(today) && !wroteDaily,
        missingWeekly: !wroteWeekly,
        wroteDaily,
        wroteWeekly,
      },
      pbc: {
        month,
        planMissing: flags.planMissing,
        selfMissing: flags.selfMissing && isPbcSelfReviewDue(today, month),
        status: flags.status,
        reviewStatus: flags.reviewStatus,
      },
      projects: projectSummaries,
      items,
    };
  }
}
