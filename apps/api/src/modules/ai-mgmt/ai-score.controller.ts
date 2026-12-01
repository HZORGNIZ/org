import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { CurrentUser, CurrentUserPayload } from '../../common/current-user.decorator';
import { JwtAuthGuard, RolesGuard } from '../../common/guards';
import { Roles } from '../../common/roles.decorator';
import { AiScoreQueue } from './ai-score.queue';
import { AiScoreService } from './ai-score.service';

/** AI 评估：管理员跑批/发布；全员可读已发布快照 */
@Controller()
@UseGuards(JwtAuthGuard, RolesGuard)
export class AiScoreController {
  constructor(
    private scores: AiScoreService,
    private queue: AiScoreQueue,
  ) {}

  // ---- 管理员：跑批 / 发布 / 批次 ----
  @Get('ai-mgmt/scores/runs')
  @Roles(Role.ADMIN)
  listRuns(@Query('month') month?: string) {
    return this.scores.listRuns(month);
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
    @Body() body: { month?: string; publish?: boolean },
  ) {
    return this.scores.run(me, { month: body?.month, publish: !!body?.publish, trigger: 'manual' });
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
    return { ...sch, next: sch.enabled ? await this.queue.nextRunAt() : null };
  }

  @Post('ai-mgmt/scores/schedule')
  @Roles(Role.ADMIN)
  async saveSchedule(
    @Body() body: { enabled?: boolean; day?: number; time?: string; autoPublish?: boolean },
  ) {
    const next = await this.scores.saveSchedule(body || {});
    if (next.enabled) await this.queue.schedule(next.day, next.time);
    else await this.queue.removeSchedule();
    return { ...next, next: next.enabled ? await this.queue.nextRunAt() : null };
  }

  // ---- 全员只读：已发布 ----
  @Get('ai-scores/published')
  published(@Query('month') month?: string) {
    return this.scores.published(month);
  }

  @Get('ai-scores/me')
  me(@CurrentUser() me: CurrentUserPayload, @Query('month') month?: string) {
    return this.scores.publishedUser(me.id, month);
  }

  @Get('ai-scores/projects/:id')
  project(@Param('id') id: string, @Query('month') month?: string) {
    return this.scores.publishedProject(id, month);
  }

  @Get('ai-scores/departments/:id')
  department(@Param('id') id: string, @Query('month') month?: string) {
    return this.scores.publishedDept(id, month);
  }
}
