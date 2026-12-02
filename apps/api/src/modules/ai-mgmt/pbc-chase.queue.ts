import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { fmtBeijing } from '../../common/beijing-time';

/** PBC 群催办（填写 / 自评）定时队列 */
@Injectable()
export class PbcChaseQueue {
  readonly queue: Queue;
  private readonly logger = new Logger(PbcChaseQueue.name);

  constructor(config: ConfigService) {
    const redisUrl = config.get<string>('REDIS_URL', 'redis://localhost:6379');
    const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    this.queue = new Queue('pbc-chase', { connection });
  }

  private schedulerKey(kind: 'plan' | 'self') {
    return `pbc-chase:${kind}`;
  }

  async schedule(kind: 'plan' | 'self', cron: string) {
    if (!cron?.trim()) throw new Error('PBC 催办 cron 为空');
    await this.queue.upsertJobScheduler(
      this.schedulerKey(kind),
      { pattern: cron, tz: 'Asia/Shanghai' },
      { name: kind },
    );
    this.logger.log(`PBC ${kind} 催办已注册（cron: ${cron}）｜下次 ${await this.nextRunAt(kind)}`);
  }

  async removeSchedule(kind: 'plan' | 'self') {
    try {
      await this.queue.removeJobScheduler(this.schedulerKey(kind));
    } catch {
      /* ignore */
    }
  }

  async nextRunAt(kind: 'plan' | 'self'): Promise<string | null> {
    try {
      const items = (await this.queue.getJobSchedulers()) as any[];
      const key = this.schedulerKey(kind);
      const hit = items?.find((s) => (s?.key ?? s?.id ?? s?.name) === key);
      return typeof hit?.next === 'number' ? fmtBeijing(new Date(hit.next)) : null;
    } catch {
      return null;
    }
  }

  async trigger(kind: 'plan' | 'self', delayMs = 0) {
    return this.queue.add(kind, {}, { delay: delayMs, removeOnComplete: 100, removeOnFail: 1000 });
  }
}
