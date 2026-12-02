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

  /** 瀑布流总览：AI 工作统计 + 多维小排行（全员可读） */
  @Get('hub')
  hub(@CurrentUser() me: { id: string; role: string }, @Query('period') period?: string) {
    return this.hubSvc.hub(me, period);
  }

  /** 仅 AI 工作统计（调用量 / 进展产出 / 能力清单） */
  @Get('ai-work')
  aiWork(@Query('period') period?: string) {
    return this.hubSvc.aiWork(period);
  }
}
