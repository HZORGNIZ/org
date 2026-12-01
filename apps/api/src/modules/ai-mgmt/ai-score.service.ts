import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ReportStatus, ReportType, Role } from '@prisma/client';
import { CN_OFFSET_MS, fmtBeijingDate } from '../../common/beijing-time';
import { CurrentUserPayload } from '../../common/current-user.decorator';
import { PrismaService } from '../../common/prisma.service';
import { AiService } from '../ai/ai.service';

const SCORE_SCHEDULE_KEY = 'aiScore.schedule';

type MonthRange = { y: number; m: number; label: string; gte: Date; lt: Date; daysInMonth: number; weekdays: number };

/** AI 综合评估：规则打分 + AI 点评/月报；管理员确认后发布 */
@Injectable()
export class AiScoreService {
  private readonly logger = new Logger(AiScoreService.name);

  constructor(
    private prisma: PrismaService,
    private ai: AiService,
  ) {}

  private resolveMonth(month?: string): MonthRange {
    const bj = new Date(Date.now() + CN_OFFSET_MS);
    let y = bj.getUTCFullYear();
    let m = bj.getUTCMonth() + 1;
    const raw = String(month || '').trim();
    if (raw) {
      const hit = /^(\d{4})-(\d{2})$/.exec(raw);
      if (!hit) throw new BadRequestException('month 须为 YYYY-MM');
      y = Number(hit[1]);
      m = Number(hit[2]);
      if (m < 1 || m > 12) throw new BadRequestException('month 非法');
    }
    const gte = new Date(Date.UTC(y, m - 1, 1) - CN_OFFSET_MS);
    const lt = new Date(Date.UTC(y, m, 1) - CN_OFFSET_MS);
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    let weekdays = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0日
      if (dow !== 0 && dow !== 6) weekdays += 1;
    }
    return { y, m, label: `${y}-${String(m).padStart(2, '0')}`, gte, lt, daysInMonth, weekdays };
  }

  private clampHours(raw: unknown): number {
    if (raw === null || raw === undefined) return 1;
    const hours = typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.min(raw, 24)) : 1;
    return Math.round(hours * 10) / 10;
  }

  private score(n: number) {
    return Math.max(0, Math.min(100, Math.round(n)));
  }

  /** 定时配置 */
  async getSchedule() {
    const row = await this.prisma.setting.findUnique({ where: { key: SCORE_SCHEDULE_KEY } });
    const raw = row?.value;
    const cfg =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as { enabled?: boolean; day?: number; time?: string; autoPublish?: boolean })
        : {};
    return {
      enabled: !!cfg.enabled,
      day: Math.min(28, Math.max(1, Number(cfg.day) || 1)), // 每月几号跑「上月」
      time: cfg.time || '09:00',
      autoPublish: !!cfg.autoPublish,
      source: row ? 'db' : 'default',
    };
  }

  async saveSchedule(patch: { enabled?: boolean; day?: number; time?: string; autoPublish?: boolean }) {
    const cur = await this.getSchedule();
    const next = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled,
      day: patch.day != null ? Math.min(28, Math.max(1, Number(patch.day) || 1)) : cur.day,
      time: patch.time ? String(patch.time).slice(0, 5) : cur.time,
      autoPublish: typeof patch.autoPublish === 'boolean' ? patch.autoPublish : cur.autoPublish,
    };
    await this.prisma.setting.upsert({
      where: { key: SCORE_SCHEDULE_KEY },
      create: { key: SCORE_SCHEDULE_KEY, value: next as any },
      update: { value: next as any },
    });
    return next;
  }

  /** 默认评估月：本月 1 号前几天用上月，否则本月也可跑；UI 自己选，这里给建议 */
  defaultMonth() {
    const bj = new Date(Date.now() + CN_OFFSET_MS);
    return `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  /** 跑批（生成 DRAFT；可选立即发布） */
  async run(
    me: CurrentUserPayload | null,
    opts: { month?: string; publish?: boolean; trigger?: 'manual' | 'schedule' } = {},
  ) {
    const range = this.resolveMonth(opts.month || this.defaultMonth());
    const trigger = opts.trigger || 'manual';
    const run = await this.prisma.aiScoreRun.create({
      data: {
        month: range.label,
        status: 'RUNNING',
        trigger,
        createdById: me?.id || null,
      },
    });

    try {
      const result = await this.computeAll(run.id, range);
      await this.prisma.aiScoreRun.update({
        where: { id: run.id },
        data: {
          status: 'DRAFT',
          summary: result.summary,
        },
      });

      // AI 点评（失败不阻断）
      await this.enrichWithAi(run.id, range.label).catch((e) =>
        this.logger.warn(`AI 点评失败: ${e?.message || e}`),
      );

      if (opts.publish) {
        await this.publish(me, run.id);
      }

      return this.getRun(run.id);
    } catch (e: any) {
      await this.prisma.aiScoreRun.update({
        where: { id: run.id },
        data: { status: 'FAILED', error: String(e?.message || e).slice(0, 500) },
      });
      throw e;
    }
  }

  /** 管理员确认发布：同月旧 PUBLISHED 降为 DRAFT 标记 superseded 通过只取最新 published */
  async publish(me: CurrentUserPayload | null, runId: string) {
    const run = await this.prisma.aiScoreRun.findUnique({ where: { id: runId } });
    if (!run) throw new NotFoundException('评估批次不存在');
    if (run.status === 'RUNNING') throw new BadRequestException('仍在计算中');
    if (run.status === 'FAILED') throw new BadRequestException('失败批次不能发布');

    await this.prisma.$transaction([
      this.prisma.aiScoreRun.updateMany({
        where: { month: run.month, status: 'PUBLISHED', id: { not: runId } },
        data: { status: 'DRAFT' },
      }),
      this.prisma.aiScoreRun.update({
        where: { id: runId },
        data: { status: 'PUBLISHED', publishedAt: new Date(), error: null },
      }),
    ]);
    return this.getRun(runId);
  }

  async listRuns(month?: string) {
    const where = month ? { month: this.resolveMonth(month).label } : {};
    const rows = await this.prisma.aiScoreRun.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 30,
      select: {
        id: true,
        month: true,
        status: true,
        trigger: true,
        createdById: true,
        summary: true,
        error: true,
        publishedAt: true,
        createdAt: true,
      },
    });
    return { runs: rows, defaultMonth: this.defaultMonth() };
  }

  async getRun(runId: string) {
    const run = await this.prisma.aiScoreRun.findUnique({
      where: { id: runId },
      include: {
        users: { orderBy: [{ totalScore: 'desc' }, { userId: 'asc' }] },
        projects: { orderBy: [{ totalScore: 'desc' }, { projectId: 'asc' }] },
        depts: { orderBy: [{ totalScore: 'desc' }, { departmentId: 'asc' }] },
      },
    });
    if (!run) throw new NotFoundException('评估批次不存在');
    return this.hydrateRun(run);
  }

  /** 已发布快照：按月；无则返回空 */
  async published(month?: string) {
    const label = this.resolveMonth(month || this.defaultMonth()).label;
    const run = await this.prisma.aiScoreRun.findFirst({
      where: { month: label, status: 'PUBLISHED' },
      orderBy: { publishedAt: 'desc' },
      include: {
        users: { orderBy: [{ totalScore: 'desc' }, { userId: 'asc' }] },
        projects: { orderBy: [{ totalScore: 'desc' }, { projectId: 'asc' }] },
        depts: { orderBy: [{ totalScore: 'desc' }, { departmentId: 'asc' }] },
      },
    });
    if (!run) return { month: label, run: null };
    return { month: label, run: await this.hydrateRun(run) };
  }

  async publishedUser(userId: string, month?: string) {
    const { month: m, run } = await this.published(month);
    if (!run) return { month: m, score: null, runId: null };
    const score = (run.users || []).find((u: any) => u.userId === userId) || null;
    return { month: m, runId: run.id, publishedAt: run.publishedAt, score };
  }

  async publishedProject(projectId: string, month?: string) {
    const { month: m, run } = await this.published(month);
    if (!run) return { month: m, score: null, runId: null };
    const score = (run.projects || []).find((p: any) => p.projectId === projectId) || null;
    return { month: m, runId: run.id, publishedAt: run.publishedAt, score, users: run.users };
  }

  async publishedDept(departmentId: string, month?: string) {
    const { month: m, run } = await this.published(month);
    if (!run) return { month: m, score: null, runId: null };
    const score = (run.depts || []).find((d: any) => d.departmentId === departmentId) || null;
    const users = (run.users || []).filter((u: any) => u.departmentId === departmentId);
    const projects = (run.projects || []).filter((p: any) => (p.departmentIds || []).includes(departmentId));
    return { month: m, runId: run.id, publishedAt: run.publishedAt, score, users, projects };
  }

  private async hydrateRun(run: any) {
    const userIds = [...new Set((run.users || []).map((u: any) => String(u.userId)))] as string[];
    const projectIds = [...new Set((run.projects || []).map((p: any) => String(p.projectId)))] as string[];
    const deptIds = [...new Set((run.depts || []).map((d: any) => String(d.departmentId)))] as string[];
    const [users, projects, depts] = await Promise.all([
      userIds.length
        ? this.prisma.user.findMany({
            where: { id: { in: userIds } },
            select: { id: true, name: true, departmentId: true, department: { select: { name: true } } },
          })
        : Promise.resolve([] as { id: string; name: string; departmentId: string | null; department: { name: string } | null }[]),
      projectIds.length
        ? this.prisma.project.findMany({
            where: { id: { in: projectIds } },
            select: {
              id: true,
              name: true,
              departments: { select: { departmentId: true, department: { select: { name: true } } } },
            },
          })
        : Promise.resolve(
            [] as {
              id: string;
              name: string;
              departments: { departmentId: string; department: { name: string } | null }[];
            }[],
          ),
      deptIds.length
        ? this.prisma.department.findMany({ where: { id: { in: deptIds } }, select: { id: true, name: true } })
        : Promise.resolve([] as { id: string; name: string }[]),
    ]);
    const um = new Map(users.map((u) => [u.id, u] as const));
    const pm = new Map(projects.map((p) => [p.id, p] as const));
    const dm = new Map(depts.map((d) => [d.id, d] as const));

    return {
      ...run,
      users: (run.users || []).map((u: any) => ({
        ...u,
        userName: um.get(u.userId)?.name || '',
        departmentName: um.get(u.userId)?.department?.name || '',
      })),
      projects: (run.projects || []).map((p: any) => {
        const proj = pm.get(p.projectId);
        const departmentIds = (proj?.departments || []).map((x) => x.departmentId);
        const departmentNames = (proj?.departments || []).map((x) => x.department?.name).filter(Boolean);
        return {
          ...p,
          projectName: proj?.name || '',
          departmentIds,
          departmentNames,
        };
      }),
      depts: (run.depts || []).map((d: any) => ({
        ...d,
        departmentName: dm.get(d.departmentId)?.name || '',
      })),
    };
  }

  // ---------------- 规则计算 ----------------

  private async computeAll(runId: string, range: MonthRange) {
    const [activeUsers, projects, departments, reports, tasks] = await Promise.all([
      this.prisma.user.findMany({
        where: { active: true, role: { not: Role.ADMIN } }, // 管理员不进员工榜（仍可看全局）
        select: { id: true, name: true, departmentId: true },
      }),
      this.prisma.project.findMany({
        where: { deletedAt: null, archived: false, status: { in: ['ACTIVE', 'PENDING'] } },
        select: {
          id: true,
          name: true,
          description: true,
          startDate: true,
          endDate: true,
          ownerId: true,
          requirementDocIds: true,
          skipMilestone: true,
          skipRequirementDoc: true,
          hasHardware: true,
          hasGithub: true,
          completionPercent: true,
          departments: { select: { departmentId: true } },
          members: { select: { userId: true } },
          schedule: { select: { name: true, startDate: true, endDate: true, status: true } },
          milestones: { select: { dueDate: true } },
          _count: { select: { hardware: true, github: true, files: true } },
        },
      }),
      this.prisma.department.findMany({ select: { id: true, name: true } }),
      this.prisma.report.findMany({
        where: {
          type: ReportType.DAILY,
          status: ReportStatus.PUBLISHED,
          ownerId: { not: null },
          periodStart: { gte: range.gte, lt: range.lt },
        },
        select: { ownerId: true, hours: true, periodStart: true, projectId: true },
      }),
      this.prisma.task.findMany({
        where: {
          OR: [
            { createdAt: { gte: range.gte, lt: range.lt } },
            { dueDate: { gte: range.gte, lt: range.lt } },
            { completedAt: { gte: range.gte, lt: range.lt } },
            { status: { not: 'DONE' }, createdAt: { lt: range.lt } },
          ],
          project: { deletedAt: null },
        },
        select: {
          id: true,
          projectId: true,
          assigneeId: true,
          status: true,
          dueDate: true,
          completedAt: true,
          createdAt: true,
        },
        take: 20000,
      }),
    ]);

    // 到岗：hours>0（null 按 1）按人按日
    type DaySet = Set<string>;
    const attendDays = new Map<string, DaySet>();
    const attendByProject = new Map<string, Map<string, DaySet>>(); // projectId -> userId -> days
    const dailySubmitDays = new Map<string, DaySet>();

    for (const r of reports) {
      if (!r.ownerId) continue;
      const date = fmtBeijingDate(r.periodStart);
      const hours = this.clampHours(r.hours);
      let sub = dailySubmitDays.get(r.ownerId);
      if (!sub) {
        sub = new Set();
        dailySubmitDays.set(r.ownerId, sub);
      }
      sub.add(date);
      if (hours > 0) {
        let set = attendDays.get(r.ownerId);
        if (!set) {
          set = new Set();
          attendDays.set(r.ownerId, set);
        }
        set.add(date);
        if (r.projectId) {
          let pm = attendByProject.get(r.projectId);
          if (!pm) {
            pm = new Map();
            attendByProject.set(r.projectId, pm);
          }
          let us = pm.get(r.ownerId);
          if (!us) {
            us = new Set();
            pm.set(r.ownerId, us);
          }
          us.add(date);
        }
      }
    }

    const now = new Date();
    const expectedDays = Math.max(1, range.weekdays);

    // ---- 员工 ----
    const userRows: Array<{
      userId: string;
      departmentId: string | null;
      totalScore: number;
      dimAttendance: number;
      dimDaily: number;
      dimTask: number;
      dimContribute: number;
      dimCompleteness: number;
      metrics: any;
    }> = [];

    for (const u of activeUsers) {
      const aDays = attendDays.get(u.id)?.size || 0;
      const sDays = dailySubmitDays.get(u.id)?.size || 0;
      const dimAttendance = this.score((aDays / expectedDays) * 100);
      const dimDaily = this.score((sDays / expectedDays) * 100);

      const myTasks = tasks.filter((t) => t.assigneeId === u.id);
      let dimTask = 0;
      if (myTasks.length) {
        const done = myTasks.filter((t) => t.status === 'DONE').length;
        const overdue = myTasks.filter(
          (t) => t.status !== 'DONE' && t.dueDate && t.dueDate < now,
        ).length;
        const doneRate = done / myTasks.length;
        const overdueRate = overdue / myTasks.length;
        dimTask = this.score(doneRate * 100 - overdueRate * 40);
      }

      // 贡献：完成任务数 + 到岗天数相对
      const doneCnt = myTasks.filter((t) => t.status === 'DONE').length;
      const dimContribute = this.score(Math.min(100, doneCnt * 12 + aDays * 3));

      // 完整度连带：所在项目完整度均值
      const relatedProjects = projects.filter(
        (p) => p.ownerId === u.id || p.members.some((m) => m.userId === u.id),
      );
      let dimCompleteness = 0;
      if (relatedProjects.length) {
        const avg =
          relatedProjects.reduce((s, p) => s + this.projectCompleteness(p).score, 0) / relatedProjects.length;
        dimCompleteness = this.score(avg);
      }

      // 权重：到岗20 日报20 任务35 贡献15 完整度10；无任务时任务权重并到到岗+日报
      let total: number;
      if (!myTasks.length) {
        total = dimAttendance * 0.35 + dimDaily * 0.35 + dimContribute * 0.2 + dimCompleteness * 0.1;
      } else {
        total =
          dimAttendance * 0.2 +
          dimDaily * 0.2 +
          dimTask * 0.35 +
          dimContribute * 0.15 +
          dimCompleteness * 0.1;
      }

      userRows.push({
        userId: u.id,
        departmentId: u.departmentId,
        totalScore: this.score(total),
        dimAttendance,
        dimDaily,
        dimTask,
        dimContribute,
        dimCompleteness,
        metrics: {
          attendDays: aDays,
          submitDays: sDays,
          expectedDays,
          taskTotal: myTasks.length,
          taskDone: doneCnt,
          relatedProjects: relatedProjects.length,
        },
      });
    }

    userRows.sort((a, b) => b.totalScore - a.totalScore || a.userId.localeCompare(b.userId));
    const companyRank = new Map<string, number>();
    userRows.forEach((r, i) => companyRank.set(r.userId, i + 1));
    const byDept = new Map<string, typeof userRows>();
    for (const r of userRows) {
      const k = r.departmentId || '_none';
      if (!byDept.has(k)) byDept.set(k, []);
      byDept.get(k)!.push(r);
    }
    const deptRank = new Map<string, number>();
    for (const [, list] of byDept) {
      list
        .slice()
        .sort((a, b) => b.totalScore - a.totalScore)
        .forEach((r, i) => deptRank.set(r.userId, i + 1));
    }

    await this.prisma.aiScoreUser.createMany({
      data: userRows.map((r) => ({
        runId,
        month: range.label,
        userId: r.userId,
        departmentId: r.departmentId,
        totalScore: r.totalScore,
        rankCompany: companyRank.get(r.userId) || null,
        rankDept: deptRank.get(r.userId) || null,
        dimAttendance: r.dimAttendance,
        dimDaily: r.dimDaily,
        dimTask: r.dimTask,
        dimContribute: r.dimContribute,
        dimCompleteness: r.dimCompleteness,
        metrics: r.metrics,
      })),
    });

    // ---- 项目 ----
    const userScoreMap = new Map(userRows.map((r) => [r.userId, r]));
    const projectRows: Array<{
      projectId: string;
      totalScore: number;
      dimSchedule: number;
      dimTask: number;
      dimCompleteness: number;
      dimAttendance: number;
      metrics: any;
      memberScores: any;
      departmentIds: string[];
    }> = [];

    for (const p of projects) {
      const comp = this.projectCompleteness(p);
      const dimCompleteness = comp.score;

      // 排期
      let dimSchedule = 0;
      if (p.schedule.length) {
        const done = p.schedule.filter((s) => s.status === 'DONE').length;
        const overdue = p.schedule.filter(
          (s) => s.status !== 'DONE' && s.endDate && s.endDate < now,
        ).length;
        dimSchedule = this.score((done / p.schedule.length) * 100 - (overdue / p.schedule.length) * 35);
      } else if (p.completionPercent != null) {
        dimSchedule = this.score(p.completionPercent);
      }

      const pTasks = tasks.filter((t) => t.projectId === p.id);
      let dimTask = 0;
      if (pTasks.length) {
        const done = pTasks.filter((t) => t.status === 'DONE').length;
        const overdue = pTasks.filter((t) => t.status !== 'DONE' && t.dueDate && t.dueDate < now).length;
        dimTask = this.score((done / pTasks.length) * 100 - (overdue / pTasks.length) * 40);
      } else if (p.completionPercent != null) {
        dimTask = this.score(p.completionPercent * 0.8);
      }

      const memberIds = new Set<string>([p.ownerId, ...p.members.map((m) => m.userId)]);
      const attendMap = attendByProject.get(p.id);
      let covered = 0;
      for (const uid of memberIds) {
        if ((attendMap?.get(uid)?.size || 0) > 0 || (attendDays.get(uid)?.size || 0) > 0) covered += 1;
      }
      const dimAttendance = memberIds.size
        ? this.score((covered / memberIds.size) * 100)
        : 0;

      const total =
        dimSchedule * 0.3 + dimTask * 0.3 + dimCompleteness * 0.25 + dimAttendance * 0.15;

      const memberScores = [...memberIds].map((uid) => {
        const u = userScoreMap.get(uid);
        const name = activeUsers.find((x) => x.id === uid)?.name || '';
        return {
          userId: uid,
          name,
          score: u?.totalScore ?? 0,
          dimAttendance: u?.dimAttendance ?? 0,
          dimTask: u?.dimTask ?? 0,
          attendDays: attendMap?.get(uid)?.size || attendDays.get(uid)?.size || 0,
        };
      }).sort((a, b) => b.score - a.score);

      projectRows.push({
        projectId: p.id,
        totalScore: this.score(total),
        dimSchedule,
        dimTask,
        dimCompleteness,
        dimAttendance,
        metrics: {
          scheduleCount: p.schedule.length,
          taskTotal: pTasks.length,
          completeness: comp,
          memberCount: memberIds.size,
          attendCovered: covered,
        },
        memberScores,
        departmentIds: p.departments.map((d) => d.departmentId),
      });
    }

    projectRows.sort((a, b) => b.totalScore - a.totalScore || a.projectId.localeCompare(b.projectId));
    await this.prisma.aiScoreProject.createMany({
      data: projectRows.map((r, i) => ({
        runId,
        month: range.label,
        projectId: r.projectId,
        totalScore: r.totalScore,
        rankCompany: i + 1,
        dimSchedule: r.dimSchedule,
        dimTask: r.dimTask,
        dimCompleteness: r.dimCompleteness,
        dimAttendance: r.dimAttendance,
        metrics: r.metrics,
        memberScores: r.memberScores,
      })),
    });

    // ---- 部门 ----
    const deptRows = departments.map((d) => {
      const people = userRows.filter((u) => u.departmentId === d.id);
      const dimPeople = people.length
        ? this.score(people.reduce((s, x) => s + x.totalScore, 0) / people.length)
        : 0;
      const proj = projectRows.filter((p) => p.departmentIds.includes(d.id));
      const dimProjects = proj.length
        ? this.score(proj.reduce((s, x) => s + x.totalScore, 0) / proj.length)
        : 0;
      const dimDiscipline = people.length
        ? this.score(
            people.reduce((s, x) => s + (x.dimAttendance + x.dimDaily) / 2, 0) / people.length,
          )
        : 0;
      const total = dimPeople * 0.4 + dimProjects * 0.4 + dimDiscipline * 0.2;
      return {
        departmentId: d.id,
        totalScore: this.score(total),
        dimPeople,
        dimProjects,
        dimDiscipline,
        metrics: { people: people.length, projects: proj.length },
      };
    });
    deptRows.sort((a, b) => b.totalScore - a.totalScore || a.departmentId.localeCompare(b.departmentId));
    await this.prisma.aiScoreDept.createMany({
      data: deptRows.map((r, i) => ({
        runId,
        month: range.label,
        departmentId: r.departmentId,
        totalScore: r.totalScore,
        rankCompany: i + 1,
        dimPeople: r.dimPeople,
        dimProjects: r.dimProjects,
        dimDiscipline: r.dimDiscipline,
        metrics: r.metrics,
      })),
    });

    return {
      summary: {
        userCount: userRows.length,
        projectCount: projectRows.length,
        deptCount: deptRows.length,
        expectedWeekdays: expectedDays,
      },
    };
  }

  private projectCompleteness(p: {
    description: string | null;
    startDate: Date | null;
    endDate: Date | null;
    requirementDocIds: string[];
    skipMilestone: boolean;
    skipRequirementDoc: boolean;
    hasHardware: boolean;
    hasGithub: boolean;
    schedule: unknown[];
    milestones: unknown[];
    members: unknown[];
    _count: { hardware: number; github: number; files: number };
  }) {
    const checks: { key: string; ok: boolean }[] = [
      { key: 'description', ok: !!(p.description && p.description.trim()) },
      { key: 'startDate', ok: !!p.startDate },
      { key: 'endDate', ok: !!p.endDate },
      { key: 'schedule', ok: p.schedule.length > 0 },
      { key: 'milestone', ok: p.skipMilestone || p.milestones.length > 0 },
      { key: 'requirement', ok: p.skipRequirementDoc || p.requirementDocIds.length > 0 || p._count.files > 0 },
      { key: 'members', ok: p.members.length > 0 },
    ];
    if (p.hasHardware) checks.push({ key: 'hardware', ok: p._count.hardware > 0 });
    if (p.hasGithub) checks.push({ key: 'github', ok: p._count.github > 0 });
    const ok = checks.filter((c) => c.ok).length;
    return { score: this.score((ok / checks.length) * 100), checks };
  }

  /** AI 点评：部门/项目报告 + 员工短评（批量） */
  private async enrichWithAi(runId: string, month: string) {
    const run = await this.prisma.aiScoreRun.findUnique({
      where: { id: runId },
      include: { users: true, projects: true, depts: true },
    });
    if (!run) return;

    // 部门报告
    for (const d of run.depts.slice(0, 40)) {
      const ai = await this.ai.generateJson<{ comment?: string; reportMd?: string }>('score.dept.report', {
        month,
        totalScore: d.totalScore,
        rank: d.rankCompany,
        dimPeople: d.dimPeople,
        dimProjects: d.dimProjects,
        dimDiscipline: d.dimDiscipline,
        metrics: JSON.stringify(d.metrics || {}),
      });
      if (ai?.comment || ai?.reportMd) {
        await this.prisma.aiScoreDept.update({
          where: { id: d.id },
          data: {
            comment: String(ai.comment || '').slice(0, 500) || null,
            reportMd: String(ai.reportMd || '').slice(0, 8000) || null,
          },
        });
      }
    }

    // 项目报告
    for (const p of run.projects.slice(0, 40)) {
      const ai = await this.ai.generateJson<{ comment?: string; reportMd?: string }>('score.project.report', {
        month,
        totalScore: p.totalScore,
        rank: p.rankCompany,
        dimSchedule: p.dimSchedule,
        dimTask: p.dimTask,
        dimCompleteness: p.dimCompleteness,
        dimAttendance: p.dimAttendance,
        metrics: JSON.stringify(p.metrics || {}),
        members: JSON.stringify(p.memberScores || []),
      });
      if (ai?.comment || ai?.reportMd) {
        await this.prisma.aiScoreProject.update({
          where: { id: p.id },
          data: {
            comment: String(ai.comment || '').slice(0, 500) || null,
            reportMd: String(ai.reportMd || '').slice(0, 8000) || null,
          },
        });
      }
    }

    // 员工短评：每批 15 人
    const users = run.users.slice().sort((a, b) => b.totalScore - a.totalScore);
    for (let i = 0; i < Math.min(users.length, 90); i += 15) {
      const batch = users.slice(i, i + 15);
      const ai = await this.ai.generateJson<{
        comments?: Array<{ userId?: string; comment?: string }>;
      }>('score.user.batch', {
        month,
        rows: JSON.stringify(
          batch.map((u) => ({
            userId: u.userId,
            totalScore: u.totalScore,
            rankCompany: u.rankCompany,
            dimAttendance: u.dimAttendance,
            dimDaily: u.dimDaily,
            dimTask: u.dimTask,
            dimContribute: u.dimContribute,
            metrics: u.metrics,
          })),
        ),
      });
      for (const c of ai?.comments || []) {
        const uid = String(c.userId || '');
        const text = String(c.comment || '').trim().slice(0, 400);
        if (!uid || !text) continue;
        await this.prisma.aiScoreUser.updateMany({
          where: { runId, userId: uid },
          data: { comment: text },
        });
      }
    }
  }

  /** 定时触发：评估「上月」，默认只生成 DRAFT；配置 autoPublish 则直接发布 */
  async runScheduled() {
    const sch = await this.getSchedule();
    if (!sch.enabled) return { skipped: true, reason: 'disabled' };
    const bj = new Date(Date.now() + CN_OFFSET_MS);
    // 上月
    const prev = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth() - 1, 1));
    const month = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;
    const run = await this.run(null, { month, publish: sch.autoPublish, trigger: 'schedule' });
    return { skipped: false, runId: run.id, month, status: run.status };
  }
}
