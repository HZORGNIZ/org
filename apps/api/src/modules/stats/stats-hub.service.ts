import { Injectable } from '@nestjs/common';
import { CN_OFFSET_MS, fmtBeijingDate } from '../../common/beijing-time';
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

type HubPeriod = 'week' | 'month';

@Injectable()
export class StatsHubService {
  constructor(
    private prisma: PrismaService,
    private stats: StatsService,
    private reports: ReportsService,
    private aiScore: AiScoreService,
  ) {}

  private periodRange(period: HubPeriod): { gte: Date; lt: Date; label: string } {
    const bj = new Date(Date.now() + CN_OFFSET_MS);
    const y = bj.getUTCFullYear();
    const m = bj.getUTCMonth();
    const d = bj.getUTCDate();
    const dow = bj.getUTCDay() === 0 ? 7 : bj.getUTCDay();
    if (period === 'week') {
      const monday = new Date(Date.UTC(y, m, d - dow + 1) - CN_OFFSET_MS);
      return { gte: monday, lt: new Date(monday.getTime() + 7 * 86400000), label: '本周' };
    }
    const gte = new Date(Date.UTC(y, m, 1) - CN_OFFSET_MS);
    const lt = new Date(Date.UTC(y, m + 1, 1) - CN_OFFSET_MS);
    return { gte, lt, label: '本月' };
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

  /** AI 工作统计：调用量、进展产出、能力清单 */
  async aiWork(periodRaw?: string) {
    const period: HubPeriod = periodRaw === 'week' ? 'week' : 'month';
    const { gte, lt, label } = this.periodRange(period);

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

    // 取 description：每个 prompt 最近一条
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
        /** 近似：易触发群发/汇总的 AI 调用次数 */
        groupishCalls,
        progressUpdates: progress,
        projectsTouched: projectsTouched.length,
      },
      byPrompt: byPrompt.slice(0, 40),
      capabilities: AI_CAPABILITIES,
    };
  }

  private dashToTaskRanks(rows: any[], kind: 'count' | 'rate') {
    const mapped = (rows || [])
      .map((r) => {
        const rate = r.taskTotal ? r.taskDone / r.taskTotal : 0;
        return {
          id: r.id,
          name: r.name,
          sub: r.sub || '',
          taskTotal: r.taskTotal || 0,
          taskDone: r.taskDone || 0,
          rate,
          value:
            kind === 'count'
              ? `${r.taskTotal || 0} 项`
              : r.taskTotal
                ? `${Math.round(rate * 100)}%（${r.taskDone}/${r.taskTotal}）`
                : '—',
          raw: kind === 'count' ? r.taskTotal || 0 : rate,
        };
      })
      .filter((r) => (kind === 'count' ? r.taskTotal > 0 : r.taskTotal > 0))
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

  /**
   * 数据看板总览：瀑布流卡片所需的全部小排行 + AI 工作统计
   * 全员可读；工时/日报用全公司口径（与首页一致）
   */
  async hub(me: { id: string; role: string }, periodRaw?: string) {
    const period: HubPeriod = periodRaw === 'week' ? 'week' : 'month';
    const dashPeriod = period === 'week' ? 'week' : 'month';

    const [aiWork, deptDash, projectDash, userDash, hoursWeek, hoursMonth, reportsWeek, reportsMonth, aiMonth, aiWeek] =
      await Promise.all([
        this.aiWork(period),
        this.stats.dashboard(me, 'dept', dashPeriod),
        this.stats.dashboard(me, 'project', dashPeriod),
        this.stats.dashboard(me, 'user', dashPeriod),
        this.reports.hoursRanking(me as any, { scope: 'week', all: true }).catch(() => ({ rows: [], label: '' })),
        this.reports.hoursRanking(me as any, { scope: 'month', all: true }).catch(() => ({ rows: [], label: '' })),
        this.reports.reportCountRanking(me as any, { scope: 'week', all: true }).catch(() => ({ rows: [], label: '' })),
        this.reports.reportCountRanking(me as any, { scope: 'month', all: true }).catch(() => ({ rows: [], label: '' })),
        this.aiScore.published(undefined, 'MONTH').catch(() => ({ run: null, periodKey: '', month: '' })),
        this.aiScore.published(undefined, 'WEEK').catch(() => ({ run: null, periodKey: '', month: '' })),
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

    const monthRun = aiMonth?.run;
    const weekRun = aiWeek?.run;

    return {
      period,
      periodLabel: period === 'week' ? '本周' : '本月',
      aiWork,
      boards: {
        deptTaskCount: this.dashToTaskRanks((deptDash as any)?.rows || [], 'count'),
        deptTaskRate: this.dashToTaskRanks((deptDash as any)?.rows || [], 'rate'),
        projectTaskCount: this.dashToTaskRanks((projectDash as any)?.rows || [], 'count'),
        projectTaskRate: this.dashToTaskRanks((projectDash as any)?.rows || [], 'rate'),
        userTaskCount: this.dashToTaskRanks((userDash as any)?.rows || [], 'count'),
        userTaskRate: this.dashToTaskRanks((userDash as any)?.rows || [], 'rate'),
        hoursWeek: hoursRows(hoursWeek),
        hoursMonth: hoursRows(hoursMonth),
        reportsWeek: countRows(reportsWeek),
        reportsMonth: countRows(reportsMonth),
        hoursWeekLabel: (hoursWeek as any)?.label || '本周工时',
        hoursMonthLabel: (hoursMonth as any)?.label || '本月工时',
        reportsWeekLabel: (reportsWeek as any)?.label || '本周日报',
        reportsMonthLabel: (reportsMonth as any)?.label || '本月日报',
      },
      aiRanks: {
        monthKey: aiMonth?.periodKey || aiMonth?.month || '',
        weekKey: aiWeek?.periodKey || '',
        monthUsers: this.scoreToRanks(monthRun?.users || [], 'userName', 'userId', 'departmentName'),
        monthProjects: this.scoreToRanks(
          (monthRun?.projects || []).map((p: any) => ({
            ...p,
            projectName: p.projectName || p.name,
          })),
          'projectName',
          'projectId',
        ),
        monthDepts: this.scoreToRanks(monthRun?.depts || [], 'departmentName', 'departmentId'),
        weekUsers: this.scoreToRanks(weekRun?.users || [], 'userName', 'userId', 'departmentName'),
        weekProjects: this.scoreToRanks(
          (weekRun?.projects || []).map((p: any) => ({
            ...p,
            projectName: p.projectName || p.name,
          })),
          'projectName',
          'projectId',
        ),
        weekDepts: this.scoreToRanks(weekRun?.depts || [], 'departmentName', 'departmentId'),
      },
    };
  }
}
