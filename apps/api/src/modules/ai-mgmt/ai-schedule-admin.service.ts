import { Injectable } from '@nestjs/common';
import { CN_OFFSET_MS, fmtBeijingDate } from '../../common/beijing-time';
import { PrismaService } from '../../common/prisma.service';

export type ScheduleIssueCode =
  | 'NO_SCHEDULE'
  | 'NO_PLAN_DATES'
  | 'OUTSIDE_PLAN'
  | 'OVERLAP'
  | 'GAP'
  | 'OVERDUE_PHASE'
  | 'SINGLE_WAVE_LONG'
  | 'EMPTY_WAVE';

/** AI 排期管理：扫描缺排期 / 不合理排期 */
@Injectable()
export class AiScheduleAdminService {
  constructor(private prisma: PrismaService) {}

  private bjDateStr(v: Date | null | undefined): string | null {
    if (!v) return null;
    return fmtBeijingDate(v);
  }

  private dayDiff(a: string, b: string) {
    const t1 = Date.parse(a + 'T00:00:00Z');
    const t2 = Date.parse(b + 'T00:00:00Z');
    if (Number.isNaN(t1) || Number.isNaN(t2)) return 0;
    return Math.round((t2 - t1) / 86400000);
  }

  async overview(opts: { issue?: string; q?: string } = {}) {
    const today = fmtBeijingDate(new Date());
    const projects = await this.prisma.project.findMany({
      where: { deletedAt: null, archived: false, status: { in: ['ACTIVE', 'PENDING'] } },
      orderBy: { updatedAt: 'desc' },
      take: 300,
      select: {
        id: true,
        name: true,
        status: true,
        startDate: true,
        endDate: true,
        owner: { select: { id: true, name: true } },
        departments: { select: { department: { select: { id: true, name: true } } } },
        schedule: { orderBy: [{ wave: 'asc' }, { sortOrder: 'asc' }, { startDate: 'asc' }] },
      },
    });

    const rows = projects.map((p) => {
      const planStart = this.bjDateStr(p.startDate);
      const planEnd = this.bjDateStr(p.endDate);
      const items = p.schedule.map((s) => ({
        id: s.id,
        wave: s.wave || 1,
        waveName: s.waveName || `第${s.wave || 1}期`,
        name: s.name,
        startDate: this.bjDateStr(s.startDate)!,
        endDate: this.bjDateStr(s.endDate)!,
        status: s.status,
      }));
      const issues: Array<{ code: ScheduleIssueCode; message: string }> = [];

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
      if (waves.size === 0) {
        // already NO_SCHEDULE
      } else {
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
              } else if (this.dayDiff(prev.endDate, cur.startDate) > 7) {
                issues.push({
                  code: 'GAP',
                  message: `${cur.waveName}「${prev.name}」到「${cur.name}」间隔超过 7 天`,
                });
              }
            }
          }
        }
        // 仅一期且跨度很长：建议拆期
        if (waves.size === 1 && planStart && planEnd && this.dayDiff(planStart, planEnd) + 1 >= 120) {
          issues.push({
            code: 'SINGLE_WAVE_LONG',
            message: '项目计划期超过约 4 个月且仅有一期，建议拆成多期排期',
          });
        }
      }

      // 去重同 code+message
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
        id: p.id,
        name: p.name,
        status: p.status,
        ownerName: p.owner?.name || '',
        departmentNames: p.departments.map((d) => d.department.name).filter(Boolean),
        planStart,
        planEnd,
        scheduleCount: items.length,
        waveCount: waves.size || 0,
        waves: [...waves.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([wave, list]) => ({
            wave,
            waveName: list[0]?.waveName || `第${wave}期`,
            stageCount: list.length,
          })),
        issues: uniq,
        severity,
        issueCodes: [...new Set(uniq.map((x) => x.code))],
      };
    });

    const q = String(opts.q || '').trim().toLowerCase();
    const issueFilter = String(opts.issue || '').trim().toUpperCase();
    let filtered = rows;
    if (q) {
      filtered = filtered.filter(
        (r) =>
          r.name.toLowerCase().includes(q) ||
          r.ownerName.toLowerCase().includes(q) ||
          r.departmentNames.some((d) => d.toLowerCase().includes(q)),
      );
    }
    if (issueFilter === 'HAS_ISSUE') {
      filtered = filtered.filter((r) => r.issues.length > 0);
    } else if (issueFilter === 'OK') {
      filtered = filtered.filter((r) => r.issues.length === 0);
    } else if (issueFilter) {
      filtered = filtered.filter((r) => r.issueCodes.includes(issueFilter as ScheduleIssueCode));
    }

    filtered.sort((a, b) => {
      const rank = (s: string) => (s === 'high' ? 0 : s === 'medium' ? 1 : 2);
      return rank(a.severity) - rank(b.severity) || b.issues.length - a.issues.length;
    });

    const summary = {
      total: rows.length,
      withIssues: rows.filter((r) => r.issues.length).length,
      noSchedule: rows.filter((r) => r.issueCodes.includes('NO_SCHEDULE')).length,
      overdue: rows.filter((r) => r.issueCodes.includes('OVERDUE_PHASE')).length,
      ok: rows.filter((r) => !r.issues.length).length,
      today,
      scannedAt: new Date(Date.now() + CN_OFFSET_MS).toISOString(),
    };

    return { summary, rows: filtered, issueOptions: [
      { value: 'HAS_ISSUE', label: '仅看有问题' },
      { value: 'OK', label: '仅看正常' },
      { value: 'NO_SCHEDULE', label: '无排期' },
      { value: 'NO_PLAN_DATES', label: '无计划起止' },
      { value: 'OVERDUE_PHASE', label: '阶段逾期' },
      { value: 'OUTSIDE_PLAN', label: '超出计划期' },
      { value: 'OVERLAP', label: '阶段重叠' },
      { value: 'GAP', label: '阶段间隔过大' },
      { value: 'SINGLE_WAVE_LONG', label: '建议拆多期' },
    ] };
  }
}
