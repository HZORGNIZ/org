import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../../common/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards';
import { StatsHubService } from './stats-hub.service';
import { StatsService } from './stats.service';

@Controller('stats')
@UseGuards(JwtAuthGuard)
export class StatsController {
  constructor(
    private stats: StatsService,
    private hubSvc: StatsHubService,
  ) {}

  /**
   * 数据看板：按部门 / 按项目 / 按人员三个视角的聚合排行。
   * period: week 本周 / month 本月 / quarter 本季度（约束日报工时等过程指标；任务完成率/逾期为全量口径）
   */
  @Get('dashboard')
  dashboard(
    @CurrentUser() me: { id: string; role: string },
    @Query('scope') scope?: string,
    @Query('period') period?: string,
  ) {
    return this.stats.dashboard(me, scope, period);
  }

  /**
   * 管理者总览：KPI + 趋势 + 投入/产出排行 + AI
   * mode=week|month（兼容旧 period）；week=周一 YYYY-MM-DD；month=YYYY-MM
   * 默认：上周 / 上月（完整周期）
   */
  @Get('hub')
  hub(
    @CurrentUser() me: { id: string; role: string },
    @Query('mode') mode?: string,
    @Query('period') period?: string,
    @Query('week') week?: string,
    @Query('month') month?: string,
  ) {
    return this.hubSvc.hub(me, { mode: mode || period, week, month });
  }

  /** 仅 AI 工作统计（调用量 / 进展产出 / 能力清单） */
  @Get('ai-work')
  aiWork(@Query('period') period?: string) {
    return this.hubSvc.aiWork(period);
  }

  /**
   * 实体趋势：人 / 部门 / 项目的工时与任务周月曲线
   * 供看板下钻，后续个人/部门/项目工作台复用
   */
  @Get('trends')
  trends(
    @Query('scope') scope?: string,
    @Query('id') id?: string,
    @Query('grain') grain?: string,
    @Query('n') n?: string,
  ) {
    const sc = scope === 'dept' || scope === 'project' || scope === 'user' ? scope : 'user';
    const eid = String(id || '').trim();
    if (!eid) {
      return { scope: sc, id: '', grain: grain === 'month' ? 'month' : 'week', labels: [], series: [], points: [] };
    }
    return this.hubSvc.entityTrends({
      scope: sc,
      id: eid,
      grain,
      n: n ? Number(n) : undefined,
    });
  }
}
