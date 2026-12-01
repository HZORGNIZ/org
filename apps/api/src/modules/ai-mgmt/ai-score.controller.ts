import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { CurrentUser, CurrentUserPayload } from '../../common/current-user.decorator';
import { JwtAuthGuard, RolesGuard } from '../../common/guards';
import { Roles } from '../../common/roles.decorator';
import { AiScoreQueue } from './ai-score.queue';
import { AiScoreService } from './ai-score.service';

/** AI 评估：管理员跑批/发布；全员可读已发布整页报告（月/周） */
@Controller()
@UseGuards(JwtAuthGuard, RolesGuard)
export class AiScoreController {
  constructor(
    private scores: AiScoreService,
    private queue: AiScoreQueue,
  ) {}

  @Get('ai-mgmt/scores/runs')
  @Roles(Role.ADMIN)
  listRuns(@Query('month') month?: string, @Query('periodType') periodType?: string) {
    return this.scores.listRuns(month, periodType);
  }

  @Get('ai-mgmt/scores/runs/:id')
  @Roles(Role.ADMIN)
  getRun(@Param('id') id: string) {
    return this.scores.getRun(id);
  }

  @Post('ai-mgmt/scores/run')
  @Roles(Role.ADMIN)
  run(
    @CurrentUser() me: CurrentUserPayload,
    @Body()
    body: {
      month?: string;
      periodType?: string;
      period?: string;
      publish?: boolean;
    },
  ) {
    return this.scores.run(me, {
      month: body?.month,
      periodType: body?.periodType,
      period: body?.period || body?.month,
      publish: !!body?.publish,
      trigger: 'manual',
    });
  }

  @Post('ai-mgmt/scores/runs/:id/publish')
  @Roles(Role.ADMIN)
  publish(@CurrentUser() me: CurrentUserPayload, @Param('id') id: string) {
    return this.scores.publish(me, id);
  }

  @Get('ai-mgmt/scores/schedule')
  @Roles(Role.ADMIN)
  async getSchedule() {
    const sch = await this.scores.getSchedule();
    return {
      ...sch,
      next: sch.enabled ? await this.queue.nextRunAt() : null,
      weeklyNext: sch.weeklyEnabled ? await this.queue.nextWeeklyRunAt() : null,
    };
  }

  @Post('ai-mgmt/scores/schedule')
  @Roles(Role.ADMIN)
  async saveSchedule(
    @Body()
    body: {
      enabled?: boolean;
      day?: number;
      time?: string;
      autoPublish?: boolean;
      weeklyEnabled?: boolean;
      weeklyWeekday?: number;
      weeklyTime?: string;
    },
  ) {
    const next = await this.scores.saveSchedule(body || {});
    if (next.enabled) await this.queue.schedule(next.day, next.time);
    else await this.queue.removeSchedule();
    if (next.weeklyEnabled) await this.queue.scheduleWeekly(next.weeklyWeekday, next.weeklyTime);
    else await this.queue.removeWeeklySchedule();
    return {
      ...next,
      next: next.enabled ? await this.queue.nextRunAt() : null,
      weeklyNext: next.weeklyEnabled ? await this.queue.nextWeeklyRunAt() : null,
    };
  }

  @Get('ai-scores/published')
  published(
    @Query('month') month?: string,
    @Query('periodType') periodType?: string,
    @Query('period') period?: string,
  ) {
    return this.scores.published(month, periodType, period);
  }

  @Get('ai-scores/me')
  me(
    @CurrentUser() me: CurrentUserPayload,
    @Query('month') month?: string,
    @Query('periodType') periodType?: string,
    @Query('period') period?: string,
  ) {
    return this.scores.publishedUser(me.id, month, periodType, period);
  }

  /** 个人评估瀑布流（月/周混排，最新在上） */
  @Get('ai-scores/me/feed')
  meFeed(@CurrentUser() me: CurrentUserPayload) {
    return this.scores.publishedFeed({ kind: 'user', id: me.id });
  }

  @Get('ai-scores/projects/:id')
  project(
    @Param('id') id: string,
    @Query('month') month?: string,
    @Query('periodType') periodType?: string,
    @Query('period') period?: string,
  ) {
    return this.scores.publishedProject(id, month, periodType, period);
  }

  @Get('ai-scores/projects/:id/feed')
  projectFeed(@Param('id') id: string) {
    return this.scores.publishedFeed({ kind: 'project', id });
  }

  @Get('ai-scores/departments/:id')
  department(
    @Param('id') id: string,
    @Query('month') month?: string,
    @Query('periodType') periodType?: string,
    @Query('period') period?: string,
  ) {
    return this.scores.publishedDept(id, month, periodType, period);
  }

  @Get('ai-scores/departments/:id/feed')
  departmentFeed(@Param('id') id: string) {
    return this.scores.publishedFeed({ kind: 'department', id });
  }
}
