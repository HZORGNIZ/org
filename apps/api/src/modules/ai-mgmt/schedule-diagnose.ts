import { fmtBeijingDate } from '../../common/beijing-time';

export type ScheduleIssueCode =
  | 'NO_SCHEDULE'
  | 'NO_PLAN_DATES'
  | 'OUTSIDE_PLAN'
  | 'OVERLAP'
  | 'GAP'
  | 'OVERDUE_PHASE'
  | 'SINGLE_WAVE_LONG'
  | 'EMPTY_WAVE';

export type ScheduleIssue = { code: ScheduleIssueCode; message: string };

type StageLite = {
  wave?: number | null;
  waveName?: string | null;
  name: string;
  startDate: Date | string | null;
  endDate: Date | string | null;
  status: string;
};

function bjDateStr(v: Date | string | null | undefined): string | null {
  if (!v) return null;
  if (typeof v === 'string') {
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(v);
    return m ? m[1] : null;
  }
  return fmtBeijingDate(v);
}

function dayDiff(a: string, b: string) {
  const t1 = Date.parse(a + 'T00:00:00Z');
  const t2 = Date.parse(b + 'T00:00:00Z');
  if (Number.isNaN(t1) || Number.isNaN(t2)) return 0;
  return Math.round((t2 - t1) / 86400000);
}

/** 规则扫描：无排期 / 排期不合理（与 AI 排期管理同一套判定） */
export function diagnoseSchedule(input: {
  startDate?: Date | string | null;
  endDate?: Date | string | null;
  schedule: StageLite[];
  today?: string;
}): {
  issues: ScheduleIssue[];
  issueCodes: ScheduleIssueCode[];
  severity: 'high' | 'medium' | 'ok';
  scheduleCount: number;
  waveCount: number;
  planStart: string | null;
  planEnd: string | null;
} {
  const today = input.today || fmtBeijingDate(new Date());
  const planStart = bjDateStr(input.startDate);
  const planEnd = bjDateStr(input.endDate);
  const items = (input.schedule || [])
    .map((s) => ({
      wave: s.wave || 1,
      waveName: s.waveName || `第${s.wave || 1}期`,
      name: s.name,
      startDate: bjDateStr(s.startDate),
      endDate: bjDateStr(s.endDate),
      status: s.status,
    }))
    .filter((s) => s.startDate && s.endDate) as Array<{
    wave: number;
    waveName: string;
    name: string;
    startDate: string;
    endDate: string;
    status: string;
  }>;

  const issues: ScheduleIssue[] = [];
  if (!items.length) {
    issues.push({ code: 'NO_SCHEDULE', message: '尚未填写排期阶段' });
  }
  if (!planStart || !planEnd) {
    issues.push({ code: 'NO_PLAN_DATES', message: '项目未设定计划起止日期' });
  }

  const waves = new Map<number, typeof items>();
  for (const it of items) {
    const list = waves.get(it.wave) || [];
    list.push(it);
    waves.set(it.wave, list);
  }
  if (waves.size > 0) {
    for (const [w, list] of waves) {
      if (!list.length) {
        issues.push({ code: 'EMPTY_WAVE', message: `第${w}期没有阶段` });
        continue;
      }
      const sorted = [...list].sort((a, b) => a.startDate.localeCompare(b.startDate));
      for (let i = 0; i < sorted.length; i++) {
        const cur = sorted[i];
        if (planStart && cur.startDate < planStart) {
          issues.push({
            code: 'OUTSIDE_PLAN',
            message: `${cur.waveName}「${cur.name}」开始早于项目计划期`,
          });
        }
        if (planEnd && cur.endDate > planEnd) {
          issues.push({
            code: 'OUTSIDE_PLAN',
            message: `${cur.waveName}「${cur.name}」结束晚于项目计划期`,
          });
        }
        if (cur.status !== 'DONE' && today > cur.endDate) {
          issues.push({
            code: 'OVERDUE_PHASE',
            message: `${cur.waveName}「${cur.name}」已逾期未完成`,
          });
        }
        if (i > 0) {
          const prev = sorted[i - 1];
          if (cur.startDate < prev.endDate) {
            issues.push({
              code: 'OVERLAP',
              message: `${cur.waveName}「${prev.name}」与「${cur.name}」时间重叠`,
            });
          } else if (dayDiff(prev.endDate, cur.startDate) > 7) {
            issues.push({
              code: 'GAP',
              message: `${cur.waveName}「${prev.name}」到「${cur.name}」间隔超过 7 天`,
            });
          }
        }
      }
    }
    if (waves.size === 1 && planStart && planEnd && dayDiff(planStart, planEnd) + 1 >= 120) {
      issues.push({
        code: 'SINGLE_WAVE_LONG',
        message: '项目计划期超过约 4 个月且仅有一期，建议拆成多期排期',
      });
    }
  }

  const seen = new Set<string>();
  const uniq = issues.filter((x) => {
    const k = x.code + '|' + x.message;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  const severity = uniq.some((x) => x.code === 'NO_SCHEDULE' || x.code === 'OVERDUE_PHASE')
    ? 'high'
    : uniq.length
      ? 'medium'
      : 'ok';

  return {
    issues: uniq,
    issueCodes: [...new Set(uniq.map((x) => x.code))],
    severity,
    scheduleCount: items.length,
    waveCount: waves.size || 0,
    planStart,
    planEnd,
  };
}
