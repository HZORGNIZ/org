import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { AiScoreQueue } from './ai-score.queue';
import { AiScoreService } from './ai-score.service';

/** 启动时按 Setting 注册 AI 评估月/周定时 */
@Injectable()
export class AiScoreBootstrap implements OnApplicationBootstrap {
  private readonly logger = new Logger(AiScoreBootstrap.name);

  constructor(
    private scores: AiScoreService,
    private queue: AiScoreQueue,
  ) {}

  async onApplicationBootstrap() {
    try {
      const sch = await this.scores.getSchedule();
      if (sch.enabled) await this.queue.schedule(sch.day, sch.time);
      else await this.queue.removeSchedule();
      if (sch.weeklyEnabled) await this.queue.scheduleWeekly(sch.weeklyWeekday, sch.weeklyTime);
      else await this.queue.removeWeeklySchedule();
    } catch (e: any) {
      this.logger.warn(`AI 评估定时注册失败: ${e?.message || e}`);
    }
  }
}
