import { BadRequestException, Injectable } from '@nestjs/common';
import { ReportStatus, ReportType } from '@prisma/client';
import { CN_OFFSET_MS, fmtBeijingDate } from '../../common/beijing-time';
import { PrismaService } from '../../common/prisma.service';

type AttendancePerson = { id: string; name: string; hours: number; departmentName: string | null };
type AttendanceDay = {
  date: string;
  count: number;
  totalHours: number;
  people: AttendancePerson[];
};

/**
 * 管理工作：管理员视角的公司运营看板。
 * 首期「人员到岗」= 当月已发布日报且工时 > 0 的人，按北京自然日聚合。
 */
@Injectable()
export class MgmtService {
  constructor(private prisma: PrismaService) {}

  /** 解析 month=YYYY-MM；缺省取北京当前月 */
  private resolveMonth(month?: string): { y: number; m: number; label: string; gte: Date; lt: Date } {
    const bj = new Date(Date.now() + CN_OFFSET_MS);
    let y = bj.getUTCFullYear();
    let m = bj.getUTCMonth() + 1;
    const raw = String(month || '').trim();
    if (raw) {
      const hit = /^(\d{4})-(\d{2})$/.exec(raw);
      if (!hit) throw new BadRequestException('month 须为 YYYY-MM');
      y = Number(hit[1]);
      m = Number(hit[2]);
      if (m < 1 || m > 12) throw new BadRequestException('month 月份非法');
    }
    // 日报 periodStart 存北京日历日零点的绝对时刻
    const gte = new Date(Date.UTC(y, m - 1, 1) - CN_OFFSET_MS);
    const lt = new Date(Date.UTC(y, m, 1) - CN_OFFSET_MS);
    return { y, m, label: `${y}-${String(m).padStart(2, '0')}`, gte, lt };
  }

  /**
   * 人员到岗月视图：每天 { date, count, totalHours, people[{id,name,hours,departmentName}] }
   * 口径：已发布 DAILY + hours>0；同一人同日多篇取工时合计（理论上日报唯一键按人/日，基本一篇）。
   */
  async attendance(month?: string) {
    const { y, m, label, gte, lt } = this.resolveMonth(month);
    const reports = await this.prisma.report.findMany({
      where: {
        type: ReportType.DAILY,
        status: ReportStatus.PUBLISHED,
        ownerId: { not: null },
        periodStart: { gte, lt },
        hours: { gt: 0 },
      },
      select: {
        ownerId: true,
        hours: true,
        periodStart: true,
        owner: {
          select: {
            id: true,
            name: true,
            department: { select: { name: true } },
          },
        },
      },
    });

    const byDate = new Map<string, Map<string, AttendancePerson>>();
    for (const r of reports) {
      if (!r.ownerId || !r.owner) continue;
      const date = fmtBeijingDate(r.periodStart);
      const hours = typeof r.hours === 'number' && Number.isFinite(r.hours) ? Math.max(0, Math.min(r.hours, 24)) : 0;
      if (hours <= 0) continue;
      let people = byDate.get(date);
      if (!people) {
        people = new Map();
        byDate.set(date, people);
      }
      const prev = people.get(r.ownerId);
      if (prev) {
        prev.hours = Math.round((prev.hours + hours) * 10) / 10;
      } else {
        people.set(r.ownerId, {
          id: r.owner.id,
          name: r.owner.name,
          hours: Math.round(hours * 10) / 10,
          departmentName: r.owner.department?.name ?? null,
        });
      }
    }

    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const days: AttendanceDay[] = [];
    let monthPeople = 0;
    let monthHours = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const date = `${label}-${String(d).padStart(2, '0')}`;
      const peopleMap = byDate.get(date);
      const people = peopleMap
        ? [...peopleMap.values()].sort((a, b) => b.hours - a.hours || a.name.localeCompare(b.name, 'zh'))
        : [];
      const totalHours = Math.round(people.reduce((s, p) => s + p.hours, 0) * 10) / 10;
      monthPeople += people.length;
      monthHours += totalHours;
      days.push({ date, count: people.length, totalHours, people });
    }

    const today = fmtBeijingDate(new Date());
    return {
      month: label,
      today,
      dayCount: daysInMonth,
      monthCount: monthPeople,
      monthHours: Math.round(monthHours * 10) / 10,
      days,
    };
  }
}
