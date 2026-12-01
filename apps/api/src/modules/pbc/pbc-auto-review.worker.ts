import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { PbcService } from './pbc.service';

@Injectable()
export class PbcAutoReviewWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PbcAutoReviewWorker.name);
  private worker: Worker | null = null;

  constructor(
    private config: ConfigService,
    private pbc: PbcService,
  ) {}

  onApplicationBootstrap() {
    const redisUrl = this.config.get<string>('REDIS_URL', 'redis://localhost:6379');
    const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    this.worker = new Worker(
      'pbc-auto-review',
      async (job) => {
        const ownerId = String(job.data?.ownerId || '');
        const month = String(job.data?.month || '');
        const decompose = job.data?.decompose !== false;
        this.logger.log(`PBC AI 代审执行 owner=${ownerId} month=${month} decompose=${decompose}`);
        const r = await this.pbc.approveByAi(ownerId, month, { decompose });
        this.logger.log(`PBC AI 代审结果: ${JSON.stringify(r)}`);
        return r;
      },
      { connection },
    );
    this.worker.on('failed', (job, err) => {
      this.logger.error(`PBC AI 代审失败 ${job?.id}: ${err?.message || err}`);
    });
  }

  async onModuleDestroy() {
    await this.worker?.close().catch(() => undefined);
  }
}
