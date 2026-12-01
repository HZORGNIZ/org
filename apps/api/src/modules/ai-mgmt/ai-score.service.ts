import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ReportStatus, ReportType, Role } from '@prisma/client';
import { CN_OFFSET_MS, fmtBeijingDate } from '../../common/beijing-time';
import { CurrentUserPayload } from '../../common/current-user.decorator';
import { PrismaService } from '../../common/prisma.service';
import { AiService } from '../ai/ai.service';

const SCORE_SCHEDULE_KEY = 'aiScore.schedule';

type PeriodType = 'MONTH' | 'WEEK';
type PeriodRange = {
  periodType: PeriodType;
  periodKey: string; // MONTH:YYYY-MM；WEEK:YYYY-Www
  monthLabel: string; // 自然月 YYYY-MM（周取周一所在月）
  label: string; // 展示用 = periodKey
  gte: Date;
  lt: Date;
  daysInPeriod: number;
  weekdays: number;
};

/** AI 综合评估：规则打分 + 多维整页报告；管理员确认后发布；支持月/周 */
@Injectable()
export class AiScoreService {
  private readonly logger = new Logger(AiScoreService.name);

  constructor(
    private prisma: PrismaService,
    private ai: AiService,
  ) {}

  /** @deprecated 兼容旧调用，等同 resolvePeriod(MONTH) */
  private resolveMonth(month?: string): PeriodRange {
    return this.resolvePeriod('MONTH', month);
  }

  private resolvePeriod(periodType: PeriodType = 'MONTH', period?: string): PeriodRange {
    const bj = new Date(Date.now() + CN_OFFSET_MS);
    if (periodType === 'WEEK') {
      return this.resolveWeek(period, bj);
    }
    let y = bj.getUTCFullYear();
    let m = bj.getUTCMonth() + 1;
    const raw = String(period || '').trim();
    if (raw) {
      const hit = /^(\d{4})-(\d{2})$/.exec(raw);
      if (!hit) throw new BadRequestException('月份须为 YYYY-MM');
      y = Number(hit[1]);
      m = Number(hit[2]);
      if (m < 1 || m > 12) throw new BadRequestException('月份非法');
    }
    const gte = new Date(Date.UTC(y, m - 1, 1) - CN_OFFSET_MS);
    const lt = new Date(Date.UTC(y, m, 1) - CN_OFFSET_MS);
    const daysInPeriod = new Date(Date.UTC(y, m, 0)).getUTCDate();
    let weekdays = 0;
    for (let d = 1; d <= daysInPeriod; d++) {
      const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
      if (dow !== 0 && dow !== 6) weekdays += 1;
    }
    const label = `${y}-${String(m).padStart(2, '0')}`;
    return {
      periodType: 'MONTH',
      periodKey: label,
      monthLabel: label,
      label,
      gte,
      lt,
      daysInPeriod,
      weekdays,
    };
  }

  /** ISO 周：周一~周日（北京日历）；period 形如 2026-W09，空则本周 */
  private resolveWeek(period: string | undefined, bj: Date): PeriodRange {
    const raw = String(period || '').trim();
    let mondayUtc: Date;
    if (raw) {
      const hit = /^(\d{4})-W(\d{2})$/i.exec(raw);
      if (!hit) throw new BadRequestException('周次须为 YYYY-Www，如 2026-W09');
      const y = Number(hit[1]);
      const w = Number(hit[2]);
      if (w < 1 || w > 53) throw new BadRequestException('周次非法');
      // ISO week: 含该年第一个周四的周为 W01；周一为起点
      const jan4 = new Date(Date.UTC(y, 0, 4));
      const jan4Dow = (jan4.getUTCDay() + 6) % 7; // Mon=0
      const week1Mon = new Date(jan4);
      week1Mon.setUTCDate(jan4.getUTCDate() - jan4Dow);
      mondayUtc = new Date(week1Mon);
      mondayUtc.setUTCDate(week1Mon.getUTCDate() + (w - 1) * 7);
    } else {
      const y = bj.getUTCFullYear();
      const m = bj.getUTCMonth();
      const d = bj.getUTCDate();
      const today = new Date(Date.UTC(y, m, d));
      const dow = (today.getUTCDay() + 6) % 7;
      mondayUtc = new Date(today);
      mondayUtc.setUTCDate(today.getUTCDate() - dow);
    }
    const sundayUtc = new Date(mondayUtc);
    sundayUtc.setUTCDate(mondayUtc.getUTCDate() + 6);
    const gte = new Date(mondayUtc.getTime() - CN_OFFSET_MS);
    const lt = new Date(sundayUtc.getTime() - CN_OFFSET_MS + 24 * 3600 * 1000);
    let weekdays = 0;
    for (let i = 0; i < 7; i++) {
      const day = new Date(mondayUtc);
      day.setUTCDate(mondayUtc.getUTCDate() + i);
      const dow = day.getUTCDay();
      if (dow !== 0 && dow !== 6) weekdays += 1;
    }
    const iso = this.isoWeekKey(mondayUtc);
    const monthLabel = `${mondayUtc.getUTCFullYear()}-${String(mondayUtc.getUTCMonth() + 1).padStart(2, '0')}`;
    return {
      periodType: 'WEEK',
      periodKey: iso,
      monthLabel,
      label: iso,
      gte,
      lt,
      daysInPeriod: 7,
      weekdays,
    };
  }

  private isoWeekKey(mondayUtc: Date): string {
    const thu = new Date(mondayUtc);
    thu.setUTCDate(mondayUtc.getUTCDate() + 3);
    const y = thu.getUTCFullYear();
    const jan4 = new Date(Date.UTC(y, 0, 4));
    const jan4Dow = (jan4.getUTCDay() + 6) % 7;
    const week1Mon = new Date(jan4);
    week1Mon.setUTCDate(jan4.getUTCDate() - jan4Dow);
    const w = Math.round((mondayUtc.getTime() - week1Mon.getTime()) / 86400000 / 7) + 1;
    return `${y}-W${String(w).padStart(2, '0')}`;
  }

  private clampHours(raw: unknown): number {
    if (raw === null || raw === undefined) return 1;
    const hours = typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.min(raw, 24)) : 1;
    return Math.round(hours * 10) / 10;
  }

  private score(n: number) {
    return Math.max(0, Math.min(100, Math.round(n)));
  }

  /** 定时配置（月 + 周） */
  async getSchedule() {
    const row = await this.prisma.setting.findUnique({ where: { key: SCORE_SCHEDULE_KEY } });
    const raw = row?.value;
    const cfg =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as {
            enabled?: boolean;
            day?: number;
            time?: string;
            autoPublish?: boolean;
            weeklyEnabled?: boolean;
            weeklyWeekday?: number; // 1=周一 … 7=周日（Bull cron）
            weeklyTime?: string;
          })
        : {};
    return {
      enabled: !!cfg.enabled,
      day: Math.min(28, Math.max(1, Number(cfg.day) || 1)),
      time: cfg.time || '09:00',
      autoPublish: !!cfg.autoPublish,
      weeklyEnabled: !!cfg.weeklyEnabled,
      weeklyWeekday: Math.min(7, Math.max(1, Number(cfg.weeklyWeekday) || 1)),
      weeklyTime: cfg.weeklyTime || '09:00',
      source: row ? 'db' : 'default',
    };
  }

  async saveSchedule(patch: {
    enabled?: boolean;
    day?: number;
    time?: string;
    autoPublish?: boolean;
    weeklyEnabled?: boolean;
    weeklyWeekday?: number;
    weeklyTime?: string;
  }) {
    const cur = await this.getSchedule();
    const next = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled,
      day: patch.day != null ? Math.min(28, Math.max(1, Number(patch.day) || 1)) : cur.day,
      time: patch.time ? String(patch.time).slice(0, 5) : cur.time,
      autoPublish: typeof patch.autoPublish === 'boolean' ? patch.autoPublish : cur.autoPublish,
      weeklyEnabled: typeof patch.weeklyEnabled === 'boolean' ? patch.weeklyEnabled : cur.weeklyEnabled,
      weeklyWeekday:
        patch.weeklyWeekday != null
          ? Math.min(7, Math.max(1, Number(patch.weeklyWeekday) || 1))
          : cur.weeklyWeekday,
      weeklyTime: patch.weeklyTime ? String(patch.weeklyTime).slice(0, 5) : cur.weeklyTime,
    };
    await this.prisma.setting.upsert({
      where: { key: SCORE_SCHEDULE_KEY },
      create: { key: SCORE_SCHEDULE_KEY, value: next as any },
      update: { value: next as any },
    });
    return next;
  }

  defaultMonth() {
    const bj = new Date(Date.now() + CN_OFFSET_MS);
    return `${bj.getUTCFullYear()}-${String(bj.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  defaultWeek() {
    return this.resolvePeriod('WEEK').periodKey;
  }

  /** 跑批（生成 DRAFT；可选立即发布）；支持月/周，同周期可反复跑（每天更新） */
  async run(
    me: CurrentUserPayload | null,
    opts: {
      month?: string;
      periodType?: PeriodType | string;
      period?: string;
      publish?: boolean;
      trigger?: 'manual' | 'schedule' | 'schedule_week';
    } = {},
  ) {
    const periodType = (String(opts.periodType || 'MONTH').toUpperCase() === 'WEEK' ? 'WEEK' : 'MONTH') as PeriodType;
    const period = opts.period || opts.month || (periodType === 'WEEK' ? this.defaultWeek() : this.defaultMonth());
    const range = this.resolvePeriod(periodType, period);
    const trigger = opts.trigger || 'manual';
    const run = await this.prisma.aiScoreRun.create({
      data: {
        month: range.monthLabel,
        periodType: range.periodType,
        periodKey: range.periodKey,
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
          summary: {
            ...result.summary,
            periodType: range.periodType,
            periodKey: range.periodKey,
          },
        },
      });

      await this.fillTemplateReports(run.id, range).catch((e) =>
        this.logger.warn(`模板报告失败: ${e?.message || e}`),
      );
      await this.enrichWithAi(run.id, range).catch((e) =>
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

  /** 确认发布：同 periodType+periodKey 旧 PUBLISHED 降为 DRAFT */
  async publish(me: CurrentUserPayload | null, runId: string) {
    const run = await this.prisma.aiScoreRun.findUnique({ where: { id: runId } });
    if (!run) throw new NotFoundException('评估批次不存在');
    if (run.status === 'RUNNING') throw new BadRequestException('仍在计算中');
    if (run.status === 'FAILED') throw new BadRequestException('失败批次不能发布');

    const periodType = run.periodType || 'MONTH';
    const periodKey = run.periodKey || run.month;

    await this.prisma.$transaction([
      this.prisma.aiScoreRun.updateMany({
        where: {
          status: 'PUBLISHED',
          id: { not: runId },
          OR: [
            { periodType, periodKey },
            // 兼容旧数据：仅 month、periodKey 为空
            { periodKey: '', month: run.month, periodType: 'MONTH' },
            { periodKey: run.month, periodType: 'MONTH' },
          ],
        },
        data: { status: 'DRAFT' },
      }),
      this.prisma.aiScoreRun.update({
        where: { id: runId },
        data: {
          status: 'PUBLISHED',
          publishedAt: new Date(),
          error: null,
          periodType,
          periodKey,
        },
      }),
    ]);
    return this.getRun(runId);
  }

  async listRuns(month?: string, periodType?: string) {
    const pt = String(periodType || '').toUpperCase();
    const where: any = {};
    if (pt === 'WEEK' || pt === 'MONTH') where.periodType = pt;
    if (month) {
      if (pt === 'WEEK' || /^(\d{4})-W(\d{2})$/i.test(month)) {
        const r = this.resolvePeriod('WEEK', month);
        where.periodType = 'WEEK';
        where.periodKey = r.periodKey;
      } else {
        const r = this.resolvePeriod('MONTH', month);
        where.OR = [{ periodKey: r.periodKey }, { month: r.monthLabel, periodKey: '' }, { month: r.monthLabel }];
      }
    }
    const rows = await this.prisma.aiScoreRun.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 40,
      select: {
        id: true,
        month: true,
        periodType: true,
        periodKey: true,
        status: true,
        trigger: true,
        createdById: true,
        summary: true,
        error: true,
        publishedAt: true,
        createdAt: true,
      },
    });
    return {
      runs: rows.map((r) => ({
        ...r,
        periodType: r.periodType || 'MONTH',
        periodKey: r.periodKey || r.month,
      })),
      defaultMonth: this.defaultMonth(),
      defaultWeek: this.defaultWeek(),
    };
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

  /** 已发布快照：按 periodType + period；无则返回空 */
  async published(month?: string, periodType?: string, period?: string) {
    const pt = (String(periodType || 'MONTH').toUpperCase() === 'WEEK' ? 'WEEK' : 'MONTH') as PeriodType;
    const key = period || month || (pt === 'WEEK' ? this.defaultWeek() : this.defaultMonth());
    const range = this.resolvePeriod(pt, key);
    const run = await this.prisma.aiScoreRun.findFirst({
      where: {
        status: 'PUBLISHED',
        OR: [
          { periodType: range.periodType, periodKey: range.periodKey },
          // 兼容旧月度批次
          ...(range.periodType === 'MONTH'
            ? [{ month: range.monthLabel, periodKey: '' }, { month: range.monthLabel, periodType: 'MONTH' }]
            : []),
        ],
      },
      orderBy: { publishedAt: 'desc' },
      include: {
        users: { orderBy: [{ totalScore: 'desc' }, { userId: 'asc' }] },
        projects: { orderBy: [{ totalScore: 'desc' }, { projectId: 'asc' }] },
        depts: { orderBy: [{ totalScore: 'desc' }, { departmentId: 'asc' }] },
      },
    });
    if (!run) {
      return {
        month: range.monthLabel,
        periodType: range.periodType,
        periodKey: range.periodKey,
        run: null,
      };
    }
    return {
      month: range.monthLabel,
      periodType: run.periodType || range.periodType,
      periodKey: run.periodKey || range.periodKey,
      run: await this.hydrateRun(run),
    };
  }

  async publishedUser(userId: string, month?: string, periodType?: string, period?: string) {
    const { month: m, periodType: pt, periodKey, run } = await this.published(month, periodType, period);
    if (!run) return { month: m, periodType: pt, periodKey, score: null, runId: null };
    const score = (run.users || []).find((u: any) => u.userId === userId) || null;
    return { month: m, periodType: pt, periodKey, runId: run.id, publishedAt: run.publishedAt, score };
  }

  async publishedProject(projectId: string, month?: string, periodType?: string, period?: string) {
    const { month: m, periodType: pt, periodKey, run } = await this.published(month, periodType, period);
    if (!run) return { month: m, periodType: pt, periodKey, score: null, runId: null };
    const score = (run.projects || []).find((p: any) => p.projectId === projectId) || null;
    return {
      month: m,
      periodType: pt,
      periodKey,
      runId: run.id,
      publishedAt: run.publishedAt,
      score,
      users: run.users,
    };
  }

  async publishedDept(departmentId: string, month?: string, periodType?: string, period?: string) {
    const { month: m, periodType: pt, periodKey, run } = await this.published(month, periodType, period);
    if (!run) return { month: m, periodType: pt, periodKey, score: null, runId: null };
    const score = (run.depts || []).find((d: any) => d.departmentId === departmentId) || null;
    const users = (run.users || []).filter((u: any) => u.departmentId === departmentId);
    const projects = (run.projects || []).filter((p: any) => (p.departmentIds || []).includes(departmentId));
    const standaloneProjects = (run.projects || []).filter(
      (p: any) => !(p.departmentIds || []).length,
    );
    return {
      month: m,
      periodType: pt,
      periodKey,
      runId: run.id,
      publishedAt: run.publishedAt,
      score,
      users,
      projects,
      standaloneProjects,
      hierarchy: {
        departmentId,
        users,
        projects,
      },
    };
  }

  /**
   * 只读瀑布流：最近已发布评估（月/周混排），不做筛选；每条带 period 标签
   * - 同 periodType+periodKey 只保留最新一条 PUBLISHED
   */
  async publishedFeed(
    scope: { kind: 'user' | 'project' | 'department'; id: string },
    take = 16,
  ) {
    const limit = Math.min(40, Math.max(1, take));
    const runs = await this.prisma.aiScoreRun.findMany({
      where: { status: 'PUBLISHED' },
      orderBy: [{ publishedAt: 'desc' }, { createdAt: 'desc' }],
      take: 60,
      include: {
        users: { orderBy: [{ totalScore: 'desc' }, { userId: 'asc' }] },
        projects: { orderBy: [{ totalScore: 'desc' }, { projectId: 'asc' }] },
        depts: { orderBy: [{ totalScore: 'desc' }, { departmentId: 'asc' }] },
      },
    });

    const seen = new Set<string>();
    const items: any[] = [];
    for (const raw of runs) {
      const periodType = (raw.periodType || 'MONTH') as string;
      const periodKey = raw.periodKey || raw.month;
      const dedupe = `${periodType}:${periodKey}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);

      const run = await this.hydrateRun(raw);
      let score: any = null;
      let members: any[] = [];
      let users: any[] = [];
      let projects: any[] = [];
      let title = '';

      if (scope.kind === 'user') {
        score = (run.users || []).find((u: any) => u.userId === scope.id) || null;
        // 管理员等未入榜账号也保留周期卡片，避免瀑布流整页空白
        title = score?.userName || '个人评估';
      } else if (scope.kind === 'project') {
        score = (run.projects || []).find((p: any) => p.projectId === scope.id) || null;
        if (!score) continue;
        title = score.projectName || '项目评估';
        members = Array.isArray(score.memberScores) ? score.memberScores : [];
      } else {
        score = (run.depts || []).find((d: any) => d.departmentId === scope.id) || null;
        if (!score) continue;
        title = score.departmentName || '部门评估';
        users = (run.users || []).filter((u: any) => u.departmentId === scope.id);
        projects = (run.projects || []).filter((p: any) => (p.departmentIds || []).includes(scope.id));
      }

      items.push({
        runId: run.id,
        periodType,
        periodKey,
        month: run.month,
        publishedAt: run.publishedAt,
        title,
        score,
        members,
        users,
        projects,
        summary: run.summary || null,
        absent: scope.kind === 'user' && !score,
        periodLabel:
          String(periodType).toUpperCase() === 'WEEK' ? `周度 ${periodKey}` : `月度 ${periodKey}`,
      });
      if (items.length >= limit) break;
    }

    return { items };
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

  private async computeAll(runId: string, range: PeriodRange) {
    const [activeUsers, projects, departments, reports, tasks] = await Promise.all([
      this.prisma.user.findMany({
        // 全员含管理员：个人 AI 工作台瀑布流也要能看到自己的评估
        where: { active: true },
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

  /** 规则模板报告：保证每份都是多维整页，不只一句短评 */
  private async fillTemplateReports(runId: string, range: PeriodRange) {
    const run = await this.prisma.aiScoreRun.findUnique({
      where: { id: runId },
      include: { users: true, projects: true, depts: true },
    });
    if (!run) return;
    const periodLabel = range.periodType === 'WEEK' ? `周 ${range.periodKey}` : `${range.periodKey} 月`;
    const names = await this.prisma.user.findMany({
      where: { id: { in: run.users.map((u) => u.userId) } },
      select: { id: true, name: true },
    });
    const nameMap = new Map(names.map((n) => [n.id, n.name]));
    const projNames = await this.prisma.project.findMany({
      where: { id: { in: run.projects.map((p) => p.projectId) } },
      select: { id: true, name: true },
    });
    const pName = new Map(projNames.map((p) => [p.id, p.name]));
    const deptNames = await this.prisma.department.findMany({
      where: { id: { in: run.depts.map((d) => d.departmentId) } },
      select: { id: true, name: true },
    });
    const dName = new Map(deptNames.map((d) => [d.id, d.name]));

    for (const u of run.users) {
      const md = this.templateUserReport(nameMap.get(u.userId) || '成员', periodLabel, u);
      await this.prisma.aiScoreUser.update({
        where: { id: u.id },
        data: { reportMd: md, comment: u.comment || this.oneLineFromDims('user', u) },
      });
    }
    for (const p of run.projects) {
      const md = this.templateProjectReport(pName.get(p.projectId) || '项目', periodLabel, p);
      await this.prisma.aiScoreProject.update({
        where: { id: p.id },
        data: { reportMd: md, comment: p.comment || this.oneLineFromDims('project', p) },
      });
    }
    for (const d of run.depts) {
      const md = this.templateDeptReport(dName.get(d.departmentId) || '部门', periodLabel, d);
      await this.prisma.aiScoreDept.update({
        where: { id: d.id },
        data: { reportMd: md, comment: d.comment || this.oneLineFromDims('dept', d) },
      });
    }
  }

  private oneLineFromDims(kind: string, row: any): string {
    if (kind === 'user') {
      return `综合 ${row.totalScore} 分：到岗 ${row.dimAttendance}、日报 ${row.dimDaily}、任务 ${row.dimTask}、贡献 ${row.dimContribute}、完整度 ${row.dimCompleteness}。`;
    }
    if (kind === 'project') {
      return `综合 ${row.totalScore} 分：排期 ${row.dimSchedule}、任务 ${row.dimTask}、完整度 ${row.dimCompleteness}、到岗 ${row.dimAttendance}。`;
    }
    return `综合 ${row.totalScore} 分：人员 ${row.dimPeople}、项目 ${row.dimProjects}、纪律 ${row.dimDiscipline}。`;
  }

  private templateUserReport(name: string, periodLabel: string, u: any): string {
    const m = (u.metrics || {}) as Record<string, unknown>;
    return [
      `## ${name} · ${periodLabel} 个人评估报告`,
      '',
      `### 总览`,
      `- 综合得分：**${u.totalScore}** / 100`,
      `- 公司排名：第 ${u.rankCompany ?? '—'} 名；部门内排名：第 ${u.rankDept ?? '—'} 名`,
      '',
      `### 多维得分`,
      `| 维度 | 得分 |`,
      `| --- | ---: |`,
      `| 到岗 | ${u.dimAttendance} |`,
      `| 日报 | ${u.dimDaily} |`,
      `| 任务 | ${u.dimTask} |`,
      `| 贡献 | ${u.dimContribute} |`,
      `| 完整度 | ${u.dimCompleteness} |`,
      '',
      `### 指标明细`,
      `- 到岗天数：${m.attendDays ?? '—'} / 应出勤工作日 ${m.expectedDays ?? '—'}`,
      `- 日报天数：${m.submitDays ?? '—'}`,
      `- 任务完成率相关：${JSON.stringify(m.task || m.tasks || m)}`,
      '',
      `### 解读与建议`,
      `- 优势：优先巩固得分 ≥70 的维度`,
      `- 关注：优先补齐得分 <60 的维度（到岗/日报/任务/贡献）`,
      `- 下一周期：保持日报节奏，推进逾期任务清零`,
    ].join('\n');
  }

  private templateProjectReport(name: string, periodLabel: string, p: any): string {
    const members = Array.isArray(p.memberScores) ? p.memberScores : [];
    const top = members
      .slice()
      .sort((a: any, b: any) => (b.score || 0) - (a.score || 0))
      .slice(0, 8)
      .map((x: any) => `- ${x.name || x.userId}：${x.score ?? '—'} 分`)
      .join('\n');
    return [
      `## ${name} · ${periodLabel} 项目评估报告`,
      '',
      `### 总览`,
      `- 综合得分：**${p.totalScore}** / 100；公司排名：第 ${p.rankCompany ?? '—'} 名`,
      '',
      `### 多维得分`,
      `| 维度 | 得分 |`,
      `| --- | ---: |`,
      `| 排期 | ${p.dimSchedule} |`,
      `| 任务 | ${p.dimTask} |`,
      `| 完整度 | ${p.dimCompleteness} |`,
      `| 成员到岗 | ${p.dimAttendance} |`,
      '',
      `### 成员整体情况`,
      top || '- （暂无成员评分）',
      '',
      `### 建议`,
      `- 排期与里程碑对齐本周期交付`,
      `- 补齐项目资料与成员任务闭环`,
    ].join('\n');
  }

  private templateDeptReport(name: string, periodLabel: string, d: any): string {
    return [
      `## ${name} · ${periodLabel} 部门评估报告`,
      '',
      `### 总览`,
      `- 综合得分：**${d.totalScore}** / 100；公司排名：第 ${d.rankCompany ?? '—'} 名`,
      '',
      `### 多维得分`,
      `| 维度 | 得分 |`,
      `| --- | ---: |`,
      `| 人员执行 | ${d.dimPeople} |`,
      `| 项目推进 | ${d.dimProjects} |`,
      `| 纪律（到岗/日报） | ${d.dimDiscipline} |`,
      '',
      `### 结构说明`,
      `- 部门报告下可查看本部门成员排名与关联项目排名`,
      `- 独立项目在项目维度单独查看`,
      '',
      `### 建议`,
      `- 拉齐低分成员的到岗与日报纪律`,
      `- 聚焦推进中项目的排期与任务完成率`,
    ].join('\n');
  }

  /** AI 点评：覆盖模板报告为更可读的多维 Markdown */
  private async enrichWithAi(runId: string, range: PeriodRange) {
    const run = await this.prisma.aiScoreRun.findUnique({
      where: { id: runId },
      include: { users: true, projects: true, depts: true },
    });
    if (!run) return;
    const period = range.periodKey;
    const periodType = range.periodType;

    for (const d of run.depts.slice(0, 40)) {
      const ai = await this.ai.generateJson<{ comment?: string; reportMd?: string }>('score.dept.report', {
        month: period,
        periodType,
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
            comment: String(ai.comment || '').slice(0, 500) || undefined,
            reportMd: String(ai.reportMd || '').slice(0, 8000) || undefined,
          },
        });
      }
    }

    for (const p of run.projects.slice(0, 40)) {
      const ai = await this.ai.generateJson<{ comment?: string; reportMd?: string }>('score.project.report', {
        month: period,
        periodType,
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
            comment: String(ai.comment || '').slice(0, 500) || undefined,
            reportMd: String(ai.reportMd || '').slice(0, 8000) || undefined,
          },
        });
      }
    }

    const users = run.users.slice().sort((a, b) => b.totalScore - a.totalScore);
    for (let i = 0; i < Math.min(users.length, 60); i += 10) {
      const batch = users.slice(i, i + 10);
      const ai = await this.ai.generateJson<{
        comments?: Array<{ userId?: string; comment?: string; reportMd?: string }>;
      }>('score.user.batch', {
        month: period,
        periodType,
        rows: JSON.stringify(
          batch.map((u) => ({
            userId: u.userId,
            totalScore: u.totalScore,
            rankCompany: u.rankCompany,
            rankDept: u.rankDept,
            dimAttendance: u.dimAttendance,
            dimDaily: u.dimDaily,
            dimTask: u.dimTask,
            dimContribute: u.dimContribute,
            dimCompleteness: u.dimCompleteness,
            metrics: u.metrics,
          })),
        ),
      });
      for (const c of ai?.comments || []) {
        const uid = String(c.userId || '');
        if (!uid) continue;
        const data: { comment?: string; reportMd?: string } = {};
        const text = String(c.comment || '').trim().slice(0, 400);
        const md = String(c.reportMd || '').trim().slice(0, 8000);
        if (text) data.comment = text;
        if (md) data.reportMd = md;
        if (!data.comment && !data.reportMd) continue;
        await this.prisma.aiScoreUser.updateMany({
          where: { runId, userId: uid },
          data,
        });
      }
    }
  }

  /** 定时：评估「上月」 */
  async runScheduled() {
    const sch = await this.getSchedule();
    if (!sch.enabled) return { skipped: true, reason: 'disabled' };
    const bj = new Date(Date.now() + CN_OFFSET_MS);
    const prev = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth() - 1, 1));
    const month = `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;
    const run = await this.run(null, {
      periodType: 'MONTH',
      period: month,
      publish: sch.autoPublish,
      trigger: 'schedule',
    });
    return { skipped: false, runId: run.id, periodType: 'MONTH', periodKey: month, status: run.status };
  }

  /** 定时周评估：评估「上一完整自然周」 */
  async runScheduledWeek() {
    const sch = await this.getSchedule();
    if (!sch.weeklyEnabled) return { skipped: true, reason: 'disabled' };
    const bj = new Date(Date.now() + CN_OFFSET_MS);
    const y = bj.getUTCFullYear();
    const m = bj.getUTCMonth();
    const d = bj.getUTCDate();
    const today = new Date(Date.UTC(y, m, d));
    const dow = (today.getUTCDay() + 6) % 7;
    const thisMon = new Date(today);
    thisMon.setUTCDate(today.getUTCDate() - dow);
    const lastMon = new Date(thisMon);
    lastMon.setUTCDate(thisMon.getUTCDate() - 7);
    const periodKey = this.isoWeekKey(lastMon);
    const run = await this.run(null, {
      periodType: 'WEEK',
      period: periodKey,
      publish: sch.autoPublish,
      trigger: 'schedule_week',
    });
    return { skipped: false, runId: run.id, periodType: 'WEEK', periodKey, status: run.status };
  }
}
