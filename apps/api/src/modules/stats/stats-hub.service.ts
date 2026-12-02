import { Injectable } from '@nestjs/common';
import {
  CN_OFFSET_MS,
  beijingMondayDate,
  beijingMondayOf,
  cnWeekLabel,
  fmtBeijingDate,
  isoWeekOf,
} from '../../common/beijing-time';
import { rankExcludedUserIds } from '../../common/rank-exclude';
import { PrismaService } from '../../common/prisma.service';
import { AiScoreService } from '../ai-mgmt/ai-score.service';
import { ReportsService } from '../reports/reports.service';
import { StatsService } from './stats.service';

/** AI 能力清单（产品可读，对应现有定时/能力） */
const AI_CAPABILITIES = [
  { id: 'digest', name: '项目群进展总结', description: '抓取群消息后生成进展并可选发到项目群' },
  { id: 'daily_summary', name: '每日小组小结发群', description: '按项目汇总任务与日报交齐情况发群' },
  { id: 'work_rank', name: '工时排名发群', description: '每周工时 Top 榜发到指定提醒群' },
  { id: 'report_reminder', name: '日报未写提醒', description: '检查窗口内催未交日报成员' },
  { id: 'task_reminder', name: '任务逾期提醒', description: '催逾期未完成任务负责人' },
  { id: 'pbc_chase', name: 'PBC 群催办', description: '催填写 / 催自评发到部门/项目群' },
  { id: 'pbc_review', name: 'PBC AI 代审', description: '自动审核已提交的月度 PBC 并可选拆任务' },
  { id: 'ai_score', name: 'AI 综合评估', description: '对人 / 项目 / 部门做月周打分并发布排行' },
  { id: 'report_analyze', name: '日报/周报分析', description: '解析日报周报内容、提取工时与要点' },
  { id: 'task_decompose', name: 'AI 任务分解', description: '结合排期与 PBC 拆可执行任务' },
  { id: 'office_plan', name: '到岗与实践计划', description: '结合实践学习计划展示到岗名单与考勤着色' },
];

/** 易触发「发群/汇总」的提示词前缀（用于近似统计 AI 群侧工作量） */
const GROUPISH_PROMPTS = [
  'digest',
  'daily',
  'progress',
  'project.',
  'agent.',
  'work.rank',
  'pbc.mgmt',
];

type HubMode = 'week' | 'month';

export type HubQuery = {
  /** week | month，默认 month */
  mode?: string;
  /** 周锚定：周一 YYYY-MM-DD */
  week?: string;
  /** 月锚定：YYYY-MM */
  month?: string;
};

@Injectable()
export class StatsHubService {
  constructor(
    private prisma: PrismaService,
    private stats: StatsService,
    private reports: ReportsService,
    private aiScore: AiScoreService,
  ) {}

  /** 生成周/月下拉选项（近 16 周 / 近 12 月） */
  private buildOptions() {
    const now = new Date();
    const thisMon = beijingMondayOf(now);
    const weeks: Array<{ value: string; label: string; iso: string; tag?: string }> = [];
    for (let i = 0; i < 16; i++) {
      const mon = new Date(thisMon.getTime() - i * 7 * 86400000);
      const value = beijingMondayDate(mon);
      const iso = isoWeekOf(mon);
      const tag = i === 0 ? '本周' : i === 1 ? '上周' : undefined;
      weeks.push({
        value,
        iso,
        label: `${cnWeekLabel(mon)}（${value}）`,
        tag,
      });
    }

    const bj = new Date(now.getTime() + CN_OFFSET_MS);
    let y = bj.getUTCFullYear();
    let m = bj.getUTCMonth() + 1;
    const months: Array<{ value: string; label: string; tag?: string }> = [];
    for (let i = 0; i < 12; i++) {
      const value = `${y}-${String(m).padStart(2, '0')}`;
      const tag = i === 0 ? '本月' : i === 1 ? '上月' : undefined;
      months.push({ value, label: `${y} 年 ${m} 月`, tag });
      m -= 1;
      if (m < 1) {
        m = 12;
        y -= 1;
      }
    }
    return { weeks, months };
  }

  /**
   * 解析看板周期。
   * - 月：未指定时默认「上一自然月」（完整月统计）；可切本月
   * - 周：未指定时默认「上一周」（完整周）；可切本周或任选近 16 周
   */
  private resolveHubRange(mode: HubMode, week?: string, month?: string) {
    const options = this.buildOptions();
    const thisMon = beijingMondayOf(new Date());
    const thisWeekKey = beijingMondayDate(thisMon);
    const prevWeekKey = beijingMondayDate(new Date(thisMon.getTime() - 7 * 86400000));

    const bj = new Date(Date.now() + CN_OFFSET_MS);
    const cy = bj.getUTCFullYear();
    const cm = bj.getUTCMonth() + 1;
    const thisMonthKey = `${cy}-${String(cm).padStart(2, '0')}`;
    let py = cy;
    let pm = cm - 1;
    if (pm < 1) {
      pm = 12;
      py -= 1;
    }
    const prevMonthKey = `${py}-${String(pm).padStart(2, '0')}`;

    if (mode === 'week') {
      const raw = String(week || '').trim();
      const key = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : prevWeekKey;
      const monday = beijingMondayOf(new Date(`${key}T12:00:00+08:00`));
      const gte = monday;
      const lt = new Date(monday.getTime() + 7 * 86400000);
      const weekKey = beijingMondayDate(monday);
      const iso = isoWeekOf(monday);
      const isCurrent = weekKey === thisWeekKey;
      const isPrev = weekKey === prevWeekKey;
      return {
        mode: 'week' as const,
        key: weekKey,
        iso,
        label: isCurrent ? `本周 · ${cnWeekLabel(monday)}` : isPrev ? `上周 · ${cnWeekLabel(monday)}` : cnWeekLabel(monday),
        from: weekKey,
        to: fmtBeijingDate(new Date(lt.getTime() - 86400000)),
        gte,
        lt,
        isCurrent,
        isClosed: !isCurrent,
        defaults: { week: prevWeekKey, month: prevMonthKey },
        options,
        /** 传给 hours/report 排行 */
        rankDate: weekKey,
        rankMonth: undefined as string | undefined,
      };
    }

    const rawM = String(month || '').trim();
    const key = /^\d{4}-\d{2}$/.test(rawM) ? rawM : prevMonthKey;
    const y = Number(key.slice(0, 4));
    const m = Number(key.slice(5, 7));
    const gte = new Date(Date.UTC(y, m - 1, 1) - CN_OFFSET_MS);
    const lt = new Date(Date.UTC(y, m, 1) - CN_OFFSET_MS);
    const isCurrent = key === thisMonthKey;
    const isPrev = key === prevMonthKey;
    return {
      mode: 'month' as const,
      key,
      iso: key,
      label: isCurrent ? `本月 · ${y}年${m}月` : isPrev ? `上月 · ${y}年${m}月` : `${y}年${m}月`,
      from: fmtBeijingDate(gte),
      to: fmtBeijingDate(new Date(lt.getTime() - 86400000)),
      gte,
      lt,
      isCurrent,
      isClosed: !isCurrent,
      defaults: { week: prevWeekKey, month: prevMonthKey },
      options,
      rankDate: `${key}-15`,
      rankMonth: key,
    };
  }

  private toRankRows(
    rows: Array<{ id?: string; name: string; sub?: string; value: string | number; raw?: number }>,
  ) {
    return rows.map((r, i) => ({
      rank: i + 1,
      id: r.id || '',
      name: r.name,
      sub: r.sub || '',
      value: typeof r.value === 'number' ? String(r.value) : r.value,
      raw: r.raw,
    }));
  }

  /** AI 工作统计：调用量、进展产出、能力清单（可指定区间） */
  async aiWork(periodRaw?: string, rangeOverride?: { gte: Date; lt: Date; label: string; mode: HubMode }) {
    let gte: Date;
    let lt: Date;
    let label: string;
    let period: HubMode;
    if (rangeOverride) {
      ({ gte, lt, label, mode: period } = rangeOverride);
    } else {
      period = periodRaw === 'week' ? 'week' : 'month';
      const r = this.resolveHubRange(period, undefined, undefined);
      // 兼容旧接口：无 week/month 参数时仍用「上月/上周」
      gte = r.gte;
      lt = r.lt;
      label = r.label;
    }

    const [groupedRaw, progress, projectsTouched, tokenAgg] = await Promise.all([
      this.prisma.aiCallLog.groupBy({
        by: ['promptName'],
        where: { createdAt: { gte, lt } },
        _count: { _all: true },
      }),
      this.prisma.projectUpdate.count({
        where: {
          createdAt: { gte, lt },
          source: { in: ['AI_GROUP', 'DAILY_REPORT'] },
        },
      }),
      this.prisma.projectUpdate.findMany({
        where: {
          createdAt: { gte, lt },
          source: { in: ['AI_GROUP', 'DAILY_REPORT'] },
        },
        select: { projectId: true },
        distinct: ['projectId'],
      }),
      this.prisma.aiCallLog.aggregate({
        where: { createdAt: { gte, lt } },
        _sum: { promptTokens: true, completionTokens: true },
        _count: { _all: true },
      }),
    ]);
    const grouped = [...groupedRaw].sort((a, b) => b._count._all - a._count._all);

    const names = grouped.map((g) => g.promptName);
    const recentLogs =
      names.length === 0
        ? []
        : await this.prisma.aiCallLog.findMany({
            where: { promptName: { in: names }, createdAt: { gte, lt } },
            orderBy: { createdAt: 'desc' },
            select: { promptName: true, description: true },
            take: 500,
          });
    const descMap = new Map<string, string>();
    for (const m of recentLogs) {
      if (!descMap.has(m.promptName)) descMap.set(m.promptName, m.description || '');
    }

    const byPrompt = grouped.map((g) => ({
      promptName: g.promptName,
      description: descMap.get(g.promptName) || g.promptName,
      count: g._count._all,
      groupish: GROUPISH_PROMPTS.some((p) => g.promptName.toLowerCase().includes(p.replace(/\.$/, ''))),
    }));

    const groupishCalls = byPrompt.filter((b) => b.groupish).reduce((n, b) => n + b.count, 0);

    return {
      period,
      periodLabel: label,
      from: fmtBeijingDate(gte),
      to: fmtBeijingDate(new Date(lt.getTime() - 86400000)),
      summary: {
        aiCalls: tokenAgg._count._all || 0,
        tokens: (tokenAgg._sum.promptTokens || 0) + (tokenAgg._sum.completionTokens || 0),
        groupishCalls,
        progressUpdates: progress,
        projectsTouched: projectsTouched.length,
      },
      byPrompt: byPrompt.slice(0, 40),
      capabilities: AI_CAPABILITIES,
    };
  }

  private dashToTaskRanks(rows: any[], kind: 'count' | 'rate' | 'overdue') {
    const mapped = (rows || [])
      .map((r) => {
        const rate = r.taskTotal ? r.taskDone / r.taskTotal : 0;
        let value: string;
        let raw: number;
        if (kind === 'count') {
          value = `${r.taskTotal || 0} 项`;
          raw = r.taskTotal || 0;
        } else if (kind === 'overdue') {
          value = `${r.taskOverdue || 0} 项`;
          raw = r.taskOverdue || 0;
        } else {
          value = r.taskTotal ? `${Math.round(rate * 100)}%（${r.taskDone}/${r.taskTotal}）` : '—';
          raw = rate;
        }
        return {
          id: r.id,
          name: r.name,
          sub: r.sub || '',
          taskTotal: r.taskTotal || 0,
          taskDone: r.taskDone || 0,
          rate,
          value,
          raw,
        };
      })
      .filter((r) => (kind === 'overdue' ? r.raw > 0 : r.taskTotal > 0))
      .sort((a, b) => b.raw - a.raw);
    return this.toRankRows(mapped);
  }

  private scoreToRanks(list: any[], nameKey: string, idKey: string, subKey?: string) {
    const rows = (list || []).map((x: any) => ({
      id: x[idKey],
      name: x[nameKey] || x.name || '',
      sub: subKey ? x[subKey] || '' : x.departmentName || '',
      value: `${Math.round(Number(x.totalScore ?? x.score ?? 0) * 10) / 10} 分`,
      raw: Number(x.totalScore ?? x.score ?? 0),
    }));
    return this.toRankRows(rows);
  }

  private aggByDeptName(
    rows: Array<{ name: string; departmentName?: string | null; hours?: number; count?: number }>,
    field: 'hours' | 'count',
    unit: string,
  ) {
    const map = new Map<string, number>();
    for (const r of rows) {
      const d = (r.departmentName || '未分配部门').trim() || '未分配部门';
      const v = field === 'hours' ? Number(r.hours || 0) : Number(r.count || 0);
      map.set(d, (map.get(d) || 0) + v);
    }
    const sorted = [...map.entries()].sort((a, b) => b[1] - a[1]);
    return this.toRankRows(
      sorted.map(([name, raw]) => ({
        name,
        value: field === 'hours' ? `${Math.round(raw * 10) / 10} ${unit}` : `${raw} ${unit}`,
        raw,
      })),
    );
  }

  /**
   * 数据看板总览：管理者 KPI + 投入/产出排行 + AI
   * mode=week|month；week=周一日期；month=YYYY-MM
   * 默认：上周 / 上月（完整周期统计）
   */
  async hub(me: { id: string; role: string }, query: HubQuery = {}) {
    const mode: HubMode = query.mode === 'week' ? 'week' : 'month';
    const range = this.resolveHubRange(mode, query.week, query.month);
    const dashPeriod = mode; // 任务为全量快照；明细表仍可看本周/本月过程指标

    const hoursOpts =
      mode === 'week'
        ? { scope: 'week' as const, all: true, date: range.rankDate }
        : { scope: 'month' as const, all: true, date: range.rankDate };
    const reportOpts =
      mode === 'week'
        ? { scope: 'week' as const, all: true, date: range.rankDate }
        : { scope: 'month' as const, all: true, month: range.rankMonth, date: range.rankDate };

    const aiPeriodType = mode === 'week' ? 'WEEK' : 'MONTH';
    const aiPeriodKey = mode === 'week' ? range.iso : range.key;

    const [
      aiWork,
      deptDash,
      projectDash,
      userDash,
      hoursRank,
      reportsRank,
      aiPublished,
      headcount,
      deptCount,
      projectCount,
      taskSnap,
      trends,
    ] = await Promise.all([
      this.aiWork(mode, { gte: range.gte, lt: range.lt, label: range.label, mode }),
      this.stats.dashboard(me, 'dept', dashPeriod),
      this.stats.dashboard(me, 'project', dashPeriod),
      this.stats.dashboard(me, 'user', dashPeriod),
      this.reports.hoursRanking(me as any, hoursOpts).catch(() => ({ rows: [], label: '', totalHours: 0, memberCount: 0 })),
      this.reports.reportCountRanking(me as any, reportOpts).catch(() => ({
        rows: [],
        label: '',
        totalCount: 0,
        memberCount: 0,
      })),
      this.aiScore.published(undefined, aiPeriodType, aiPeriodKey).catch(() => ({ run: null, periodKey: '', month: '' })),
      this.countActiveHeadcount(),
      this.prisma.department.count(),
      this.prisma.project.count({ where: { deletedAt: null, status: 'ACTIVE' } }),
      this.taskSnapshot(),
      this.companyTrends(mode),
    ]);

    const hoursRows = (src: any) =>
      this.toRankRows(
        (src.rows || []).map((e: any) => ({
          id: e.userId,
          name: e.name,
          sub: e.departmentName || '',
          value: `${e.hours} h`,
          raw: e.hours,
        })),
      );
    const countRows = (src: any) =>
      this.toRankRows(
        (src.rows || []).map((e: any) => ({
          id: e.userId,
          name: e.name,
          sub: e.departmentName || '',
          value: `${e.count} 篇`,
          raw: e.count,
        })),
      );

    const totalHours = Number((hoursRank as any)?.totalHours || 0);
    const hoursPeople = Number((hoursRank as any)?.memberCount || 0);
    const reportCount = Number((reportsRank as any)?.totalCount || 0);
    const reportPeople = Number((reportsRank as any)?.memberCount || 0);
    const coverage = headcount > 0 ? Math.round((hoursPeople / headcount) * 1000) / 10 : 0;
    const avgHours = hoursPeople > 0 ? Math.round((totalHours / hoursPeople) * 10) / 10 : 0;
    const avgReports = reportPeople > 0 ? Math.round((reportCount / reportPeople) * 10) / 10 : 0;

    const run = aiPublished?.run;
    const taskRate =
      taskSnap.taskTotal > 0 ? Math.round((taskSnap.taskDone / taskSnap.taskTotal) * 1000) / 10 : 0;

    const kpi = {
      headcount,
      deptCount,
      projectCount,
      totalHours,
      hoursPeople,
      hoursCoverage: coverage,
      avgHours,
      reportCount,
      reportPeople,
      avgReports,
      taskTotal: taskSnap.taskTotal,
      taskDone: taskSnap.taskDone,
      taskRate,
      taskOverdue: taskSnap.taskOverdue,
      progressUpdates: aiWork.summary.progressUpdates,
      projectsTouched: aiWork.summary.projectsTouched,
      aiCalls: aiWork.summary.aiCalls,
      groupishCalls: aiWork.summary.groupishCalls,
      tokens: aiWork.summary.tokens,
      aiScorePublished: Boolean(run),
      aiScoreKey: aiPublished?.periodKey || aiPublished?.month || aiPeriodKey,
    };

    return {
      mode: range.mode,
      key: range.key,
      iso: range.iso,
      label: range.label,
      from: range.from,
      to: range.to,
      isCurrent: range.isCurrent,
      isClosed: range.isClosed,
      defaults: range.defaults,
      options: range.options,
      period: range.mode,
      periodLabel: range.label,
      kpi,
      liveNote: '任务完成率 / 逾期为当前实时快照；工时、日报、进展、AI 调用为本期统计。',
      trends,
      /** 趋势下钻选择器（含 id，后续工作台可复用） */
      pickers: {
        users: ((userDash as any)?.rows || []).map((r: any) => ({ id: r.id, name: r.name, sub: r.sub || '' })),
        depts: ((deptDash as any)?.rows || []).map((r: any) => ({ id: r.id, name: r.name, sub: r.sub || '' })),
        projects: ((projectDash as any)?.rows || []).map((r: any) => ({ id: r.id, name: r.name, sub: r.sub || '' })),
      },
      aiWork,
      boards: {
        hours: hoursRows(hoursRank),
        reports: countRows(reportsRank),
        hoursLabel: (hoursRank as any)?.label || range.label,
        reportsLabel: (reportsRank as any)?.label || range.label,
        deptHours: this.aggByDeptName((hoursRank as any)?.rows || [], 'hours', 'h'),
        deptReports: this.aggByDeptName((reportsRank as any)?.rows || [], 'count', '篇'),
        deptTaskCount: this.dashToTaskRanks((deptDash as any)?.rows || [], 'count'),
        deptTaskRate: this.dashToTaskRanks((deptDash as any)?.rows || [], 'rate'),
        deptOverdue: this.dashToTaskRanks((deptDash as any)?.rows || [], 'overdue'),
        projectTaskCount: this.dashToTaskRanks((projectDash as any)?.rows || [], 'count'),
        projectTaskRate: this.dashToTaskRanks((projectDash as any)?.rows || [], 'rate'),
        projectOverdue: this.dashToTaskRanks((projectDash as any)?.rows || [], 'overdue'),
        userTaskCount: this.dashToTaskRanks((userDash as any)?.rows || [], 'count'),
        userTaskRate: this.dashToTaskRanks((userDash as any)?.rows || [], 'rate'),
        userOverdue: this.dashToTaskRanks((userDash as any)?.rows || [], 'overdue'),
        // 兼容旧字段名（前端可逐步切换）
        hoursWeek: mode === 'week' ? hoursRows(hoursRank) : [],
        hoursMonth: mode === 'month' ? hoursRows(hoursRank) : [],
        reportsWeek: mode === 'week' ? countRows(reportsRank) : [],
        reportsMonth: mode === 'month' ? countRows(reportsRank) : [],
        hoursWeekLabel: mode === 'week' ? (hoursRank as any)?.label : '',
        hoursMonthLabel: mode === 'month' ? (hoursRank as any)?.label : '',
        reportsWeekLabel: mode === 'week' ? (reportsRank as any)?.label : '',
        reportsMonthLabel: mode === 'month' ? (reportsRank as any)?.label : '',
      },
      aiRanks: {
        periodKey: aiPublished?.periodKey || aiPublished?.month || aiPeriodKey,
        users: this.scoreToRanks(run?.users || [], 'userName', 'userId', 'departmentName'),
        projects: this.scoreToRanks(
          (run?.projects || []).map((p: any) => ({
            ...p,
            projectName: p.projectName || p.name,
          })),
          'projectName',
          'projectId',
        ),
        depts: this.scoreToRanks(run?.depts || [], 'departmentName', 'departmentId'),
        // 兼容旧结构
        monthKey: mode === 'month' ? aiPublished?.periodKey || aiPublished?.month || '' : '',
        weekKey: mode === 'week' ? aiPublished?.periodKey || '' : '',
        monthUsers: mode === 'month' ? this.scoreToRanks(run?.users || [], 'userName', 'userId', 'departmentName') : [],
        monthProjects:
          mode === 'month'
            ? this.scoreToRanks(
                (run?.projects || []).map((p: any) => ({ ...p, projectName: p.projectName || p.name })),
                'projectName',
                'projectId',
              )
            : [],
        monthDepts: mode === 'month' ? this.scoreToRanks(run?.depts || [], 'departmentName', 'departmentId') : [],
        weekUsers: mode === 'week' ? this.scoreToRanks(run?.users || [], 'userName', 'userId', 'departmentName') : [],
        weekProjects:
          mode === 'week'
            ? this.scoreToRanks(
                (run?.projects || []).map((p: any) => ({ ...p, projectName: p.projectName || p.name })),
                'projectName',
                'projectId',
              )
            : [],
        weekDepts: mode === 'week' ? this.scoreToRanks(run?.depts || [], 'departmentName', 'departmentId') : [],
      },
    };
  }

  private async countActiveHeadcount() {
    const excluded = await rankExcludedUserIds(this.prisma);
    const users = await this.prisma.user.findMany({
      where: { active: true },
      select: { id: true },
    });
    return users.filter((u) => !excluded.has(u.id)).length;
  }

  /** 全公司任务实时快照（完成率 / 逾期） */
  private async taskSnapshot() {
    const excluded = await rankExcludedUserIds(this.prisma);
    const tasks = await this.prisma.task.findMany({
      where: { project: { deletedAt: null } },
      select: { status: true, dueDate: true, assigneeId: true },
    });
    const now = new Date();
    let taskTotal = 0;
    let taskDone = 0;
    let taskOverdue = 0;
    for (const t of tasks) {
      if (t.assigneeId && excluded.has(t.assigneeId)) continue;
      taskTotal += 1;
      if (t.status === 'DONE') taskDone += 1;
      else if (t.dueDate && t.dueDate < now) taskOverdue += 1;
    }
    return { taskTotal, taskDone, taskOverdue };
  }

  /**
   * 公司级趋势：按周 12 点 / 按月 12 点
   * 系列：工时投入、日报篇数、新建任务、完成任务、进展产出
   * 结构可复用到个人/部门/项目工作台（后续加 scope 过滤即可）
   */
  private async companyTrends(mode: HubMode) {
    const buckets = this.buildTrendBuckets(mode, mode === 'week' ? 12 : 12);
    if (!buckets.length) {
      return { grain: mode, labels: [] as string[], series: [] as any[], points: [] as any[] };
    }
    const gte = buckets[0].gte;
    const lt = buckets[buckets.length - 1].lt;
    const excluded = await rankExcludedUserIds(this.prisma);

    const [reports, tasksCreated, tasksDone, progress] = await Promise.all([
      this.prisma.report.findMany({
        where: {
          type: 'DAILY',
          status: 'PUBLISHED',
          periodStart: { gte, lt },
          ...(excluded.size ? { ownerId: { notIn: [...excluded] } } : {}),
        },
        select: { periodStart: true, hours: true, ownerId: true },
      }),
      this.prisma.task.findMany({
        where: { createdAt: { gte, lt }, project: { deletedAt: null } },
        select: { createdAt: true, assigneeId: true },
      }),
      this.prisma.task.findMany({
        where: {
          completedAt: { gte, lt },
          status: 'DONE',
          project: { deletedAt: null },
        },
        select: { completedAt: true, assigneeId: true },
      }),
      this.prisma.projectUpdate.findMany({
        where: {
          createdAt: { gte, lt },
          source: { in: ['AI_GROUP', 'DAILY_REPORT'] },
        },
        select: { createdAt: true },
      }),
    ]);

    const points = buckets.map((b) => {
      let hours = 0;
      let reportCount = 0;
      const people = new Set<string>();
      for (const r of reports) {
        if (r.periodStart < b.gte || r.periodStart >= b.lt) continue;
        reportCount += 1;
        if (r.ownerId) people.add(r.ownerId);
        const h = typeof r.hours === 'number' && Number.isFinite(r.hours) && r.hours > 0 ? r.hours : 0;
        hours += h;
      }
      let created = 0;
      for (const t of tasksCreated) {
        if (t.assigneeId && excluded.has(t.assigneeId)) continue;
        if (t.createdAt >= b.gte && t.createdAt < b.lt) created += 1;
      }
      let done = 0;
      for (const t of tasksDone) {
        if (t.assigneeId && excluded.has(t.assigneeId)) continue;
        if (t.completedAt && t.completedAt >= b.gte && t.completedAt < b.lt) done += 1;
      }
      let progressCount = 0;
      for (const p of progress) {
        if (p.createdAt >= b.gte && p.createdAt < b.lt) progressCount += 1;
      }
      return {
        key: b.key,
        label: b.label,
        hours: Math.round(hours * 10) / 10,
        reports: reportCount,
        hoursPeople: people.size,
        tasksCreated: created,
        tasksDone: done,
        progress: progressCount,
      };
    });

    return {
      grain: mode,
      labels: points.map((p) => p.label),
      points,
      series: [
        { id: 'hours', name: '工时投入(h)', color: '#2f6fed', values: points.map((p) => p.hours) },
        { id: 'reports', name: '日报篇数', color: '#12b886', values: points.map((p) => p.reports) },
        { id: 'tasksDone', name: '完成任务', color: '#7048e8', values: points.map((p) => p.tasksDone) },
        { id: 'tasksCreated', name: '新建任务', color: '#f59f00', values: points.map((p) => p.tasksCreated) },
        { id: 'progress', name: '进展产出', color: '#0ca678', values: points.map((p) => p.progress) },
      ],
    };
  }

  /** 生成趋势桶：周=近 N 个周一；月=近 N 个自然月（含当前桶） */
  private buildTrendBuckets(mode: HubMode, n: number) {
    const out: Array<{ key: string; label: string; gte: Date; lt: Date }> = [];
    if (mode === 'week') {
      const thisMon = beijingMondayOf(new Date());
      for (let i = n - 1; i >= 0; i--) {
        const mon = new Date(thisMon.getTime() - i * 7 * 86400000);
        const gte = mon;
        const lt = new Date(mon.getTime() + 7 * 86400000);
        const key = beijingMondayDate(mon);
        out.push({ key, label: cnWeekLabel(mon).replace('月', '/'), gte, lt });
      }
      return out;
    }
    const bj = new Date(Date.now() + CN_OFFSET_MS);
    let y = bj.getUTCFullYear();
    let m = bj.getUTCMonth() + 1;
    const months: Array<{ y: number; m: number }> = [];
    for (let i = 0; i < n; i++) {
      months.push({ y, m });
      m -= 1;
      if (m < 1) {
        m = 12;
        y -= 1;
      }
    }
    months.reverse();
    for (const x of months) {
      const gte = new Date(Date.UTC(x.y, x.m - 1, 1) - CN_OFFSET_MS);
      const lt = new Date(Date.UTC(x.y, x.m, 1) - CN_OFFSET_MS);
      const key = `${x.y}-${String(x.m).padStart(2, '0')}`;
      out.push({ key, label: `${x.m}月`, gte, lt });
    }
    return out;
  }

  /**
   * 实体趋势（人/部门/项目）：近 N 周或近 N 月的工时 + 完成任务
   * 供排行旁 sparkline / 下钻分析；后续个人工作台可直接复用同口径
   */
  async entityTrends(
    opts: {
      scope: 'user' | 'dept' | 'project';
      id: string;
      grain?: string;
      n?: number;
    },
  ) {
    const mode: HubMode = opts.grain === 'month' ? 'month' : 'week';
    const n = Math.min(Math.max(Number(opts.n) || (mode === 'week' ? 12 : 12), 4), 24);
    const buckets = this.buildTrendBuckets(mode, n);
    const gte = buckets[0].gte;
    const lt = buckets[buckets.length - 1].lt;
    const excluded = await rankExcludedUserIds(this.prisma);

    let userIds: string[] | null = null;
    let projectIds: string[] | null = null;

    if (opts.scope === 'user') {
      if (excluded.has(opts.id)) {
        return { scope: opts.scope, id: opts.id, grain: mode, labels: [], series: [], points: [] };
      }
      userIds = [opts.id];
    } else if (opts.scope === 'dept') {
      const members = await this.prisma.user.findMany({
        where: { departmentId: opts.id, active: true },
        select: { id: true },
      });
      userIds = members.map((m) => m.id).filter((id) => !excluded.has(id));
      const links = await this.prisma.projectDepartment.findMany({
        where: { departmentId: opts.id },
        select: { projectId: true },
      });
      projectIds = links.map((l) => l.projectId);
    } else {
      projectIds = [opts.id];
      const members = await this.prisma.projectMember.findMany({
        where: { projectId: opts.id },
        select: { userId: true },
      });
      userIds = members.map((m) => m.userId).filter((id) => !excluded.has(id));
    }

    const reportWhere: any = {
      type: 'DAILY',
      status: 'PUBLISHED',
      periodStart: { gte, lt },
    };
    if (userIds) reportWhere.ownerId = { in: userIds.length ? userIds : ['__none__'] };

    const taskCreatedWhere: any = { createdAt: { gte, lt }, project: { deletedAt: null } };
    const taskDoneWhere: any = {
      completedAt: { gte, lt },
      status: 'DONE',
      project: { deletedAt: null },
    };
    if (opts.scope === 'user') {
      taskCreatedWhere.assigneeId = opts.id;
      taskDoneWhere.assigneeId = opts.id;
    } else if (projectIds) {
      taskCreatedWhere.projectId = { in: projectIds.length ? projectIds : ['__none__'] };
      taskDoneWhere.projectId = { in: projectIds.length ? projectIds : ['__none__'] };
    }

    const [reports, tasksCreated, tasksDone] = await Promise.all([
      this.prisma.report.findMany({
        where: reportWhere,
        select: { periodStart: true, hours: true },
      }),
      this.prisma.task.findMany({
        where: taskCreatedWhere,
        select: { createdAt: true },
      }),
      this.prisma.task.findMany({
        where: taskDoneWhere,
        select: { completedAt: true },
      }),
    ]);

    const points = buckets.map((b) => {
      let hours = 0;
      let reportCount = 0;
      for (const r of reports) {
        if (r.periodStart < b.gte || r.periodStart >= b.lt) continue;
        reportCount += 1;
        if (typeof r.hours === 'number' && Number.isFinite(r.hours) && r.hours > 0) hours += r.hours;
      }
      let created = 0;
      for (const t of tasksCreated) {
        if (t.createdAt >= b.gte && t.createdAt < b.lt) created += 1;
      }
      let done = 0;
      for (const t of tasksDone) {
        if (t.completedAt && t.completedAt >= b.gte && t.completedAt < b.lt) done += 1;
      }
      return {
        key: b.key,
        label: b.label,
        hours: Math.round(hours * 10) / 10,
        reports: reportCount,
        tasksCreated: created,
        tasksDone: done,
      };
    });

    return {
      scope: opts.scope,
      id: opts.id,
      grain: mode,
      labels: points.map((p) => p.label),
      points,
      series: [
        { id: 'hours', name: '工时投入(h)', color: '#2f6fed', values: points.map((p) => p.hours) },
        { id: 'tasksDone', name: '完成任务', color: '#7048e8', values: points.map((p) => p.tasksDone) },
        { id: 'tasksCreated', name: '新建任务', color: '#f59f00', values: points.map((p) => p.tasksCreated) },
        { id: 'reports', name: '日报篇数', color: '#12b886', values: points.map((p) => p.reports) },
      ],
    };
  }
}
