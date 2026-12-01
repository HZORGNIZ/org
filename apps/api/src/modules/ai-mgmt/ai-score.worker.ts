import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { AiScoreService } from './ai-score.service';

@Injectable()
export class AiScoreWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AiScoreWorker.name);
  private worker: Worker | null = null;

  constructor(
    private config: ConfigService,
    private scores: AiScoreService,
  ) {}

  onApplicationBootstrap() {
    const redisUrl = this.config.get<string>('REDIS_URL', 'redis://localhost:6379');
    const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    this.worker = new Worker(
      'ai-score',
      async (job) => {
        const name = String(job.name || '');
        if (name === 'weekly') {
          this.logger.log('AI 评估周度定时任务开始');
          const r = await this.scores.runScheduledWeek();
          this.logger.log(`AI 评估周度结束: ${JSON.stringify(r)}`);
          return r;
        }
        this.logger.log('AI 评估月度定时任务开始');
        const r = await this.scores.runScheduled();
        this.logger.log(`AI 评估月度结束: ${JSON.stringify(r)}`);
        return r;
      },
      { connection },
    );
    this.worker.on('failed', (job, err) => {
      this.logger.error(`AI 评估任务失败 ${job?.id}: ${err?.message || err}`);
    });
  }

  async onModuleDestroy() {
    await this.worker?.close().catch(() => undefined);
  }
}
