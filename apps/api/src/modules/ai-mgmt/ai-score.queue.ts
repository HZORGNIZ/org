import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { fmtBeijing } from '../../common/beijing-time';

/** AI 综合评估定时队列：默认每月 1 日 09:00 评估上月 */
@Injectable()
export class AiScoreQueue {
  readonly queue: Queue;
  private readonly logger = new Logger(AiScoreQueue.name);

  constructor(config: ConfigService) {
    const redisUrl = config.get<string>('REDIS_URL', 'redis://localhost:6379');
    const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    this.queue = new Queue('ai-score', { connection });
  }

  /** day=1..28, time=HH:mm → cron */
  toCron(day: number, time: string) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(time || '09:00').trim());
    const hh = m ? Math.min(23, Number(m[1])) : 9;
    const mm = m ? Math.min(59, Number(m[2])) : 0;
    const d = Math.min(28, Math.max(1, Number(day) || 1));
    return `${mm} ${hh} ${d} * *`;
  }

  async schedule(day: number, time: string) {
    const cron = this.toCron(day, time);
    await this.queue.upsertJobScheduler(
      'ai-score:monthly',
      { pattern: cron, tz: 'Asia/Shanghai' },
      { name: 'monthly' },
    );
    this.logger.log(`AI 评估定时已注册（cron: ${cron}）｜下次 ${await this.nextRunAt()}`);
  }

  async removeSchedule() {
    try {
      await this.queue.removeJobScheduler('ai-score:monthly');
    } catch {
      /* ignore */
    }
  }

  async nextRunAt(): Promise<string | null> {
    try {
      const items = (await this.queue.getJobSchedulers()) as any[];
      const hit = items?.find((s) => (s?.key ?? s?.id ?? s?.name) === 'ai-score:monthly');
      return typeof hit?.next === 'number' ? fmtBeijing(new Date(hit.next)) : null;
    } catch {
      return null;
    }
  }

  async trigger(delayMs = 0) {
    return this.queue.add('monthly', {}, { delay: delayMs, removeOnComplete: 50, removeOnFail: 200 });
  }
}
