import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';

/** PBC AI 自动代审：成员提交后延时审批（可选拆解任务） */
@Injectable()
export class PbcAutoReviewQueue {
  readonly queue: Queue;
  private readonly logger = new Logger(PbcAutoReviewQueue.name);

  constructor(config: ConfigService) {
    const redisUrl = config.get<string>('REDIS_URL', 'redis://localhost:6379');
    const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    this.queue = new Queue('pbc-auto-review', { connection });
  }

  jobId(ownerId: string, month: string) {
    return `pbc-auto:${ownerId}:${month}`;
  }

  /** 延时投递；同月同人覆盖旧任务 */
  async schedule(ownerId: string, month: string, delayMs: number, decompose: boolean) {
    const id = this.jobId(ownerId, month);
    try {
      const existing = await this.queue.getJob(id);
      if (existing) await existing.remove();
    } catch {
      /* ignore */
    }
    const job = await this.queue.add(
      'auto-approve',
      { ownerId, month, decompose: !!decompose },
      {
        jobId: id,
        delay: Math.max(0, delayMs),
        removeOnComplete: 200,
        removeOnFail: 500,
      },
    );
    this.logger.log(`PBC AI 代审已排队 ${id} delay=${delayMs}ms decompose=${decompose}`);
    return job;
  }

  async cancel(ownerId: string, month: string) {
    const id = this.jobId(ownerId, month);
    try {
      const existing = await this.queue.getJob(id);
      if (existing) {
        await existing.remove();
        this.logger.log(`PBC AI 代审已取消 ${id}`);
      }
    } catch {
      /* ignore */
    }
  }
}
