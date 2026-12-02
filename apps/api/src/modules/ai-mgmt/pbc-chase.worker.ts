import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { AiPbcAdminService } from './ai-pbc-admin.service';

/** 消费 PBC 定时群催办 */
@Injectable()
export class PbcChaseWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PbcChaseWorker.name);
  private worker: Worker | null = null;

  constructor(
    private config: ConfigService,
    private pbcAdmin: AiPbcAdminService,
  ) {}

  onApplicationBootstrap() {
    const redisUrl = this.config.get<string>('REDIS_URL', 'redis://localhost:6379');
    const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    this.worker = new Worker(
      'pbc-chase',
      async (job) => {
        const kind = job.name === 'self' ? 'self' : 'plan';
        const r = await this.pbcAdmin.runScheduledChase(kind);
        if (r.skipped) {
          this.logger.warn(`PBC ${kind} 定时催办跳过: ${r.reason}`);
          return;
        }
        this.logger.log(`PBC ${kind} 定时催办完成：群 ${r.groupSent}/${r.groupTotal}`);
      },
      { connection, concurrency: 1 },
    );
    this.worker.on('failed', (job, err) => {
      this.logger.error(`PBC 定时催办失败 [${job?.name}]: ${err.message}`);
    });
    this.logger.log('PBC 催办 Worker 已启动');
  }

  onModuleDestroy() {
    this.worker?.close();
  }
}
