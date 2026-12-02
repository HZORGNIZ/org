import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { ReportStatus, ReportType, Role } from '@prisma/client';
import { CN_OFFSET_MS, fmtBeijingDate } from '../../common/beijing-time';
import { CurrentUserPayload } from '../../common/current-user.decorator';
import { PrismaService } from '../../common/prisma.service';
import { slotRangeLabel } from '../../common/work-slots';

const WD = ['日', '一', '二', '三', '四', '五', '六'];

type PlannedPerson = {
  userId: string;
  userName: string;
  departmentName: string;
  ranges: string[];
  /** PRESENT=实际到岗(绿) ABSENT=应到未到(橙) PLANNED=今日/未来计划 */
  status: 'PRESENT' | 'ABSENT' | 'PLANNED';
};

/** 到岗预约：开放可来时段 + 实践计划名单 + 实际到岗（日报） */
@Injectable()
export class OfficeVisitService {
  constructor(private prisma: PrismaService) {}

  private isAdmin(me: CurrentUserPayload) {
    return String(me.role || '').toUpperCase() === Role.ADMIN;
  }

  /** 可维护「开放可来」时段：系统管理员 + 部门负责人（成员只预约，不改开放窗） */
  private canManageOpens(me: CurrentUserPayload) {
    const role = String(me.role || '').toUpperCase();
    return role === Role.ADMIN || role === Role.DEPT_LEADER;
  }

  private bjDayStart(now = new Date()): Date {
    const bj = new Date(now.getTime() + CN_OFFSET_MS);
    return new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()) - CN_OFFSET_MS);
  }

  private parseBjDay(raw: unknown): Date | null {
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(String(raw ?? '').trim());
    if (!m) return null;
    return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - CN_OFFSET_MS);
  }

  private parseClockToMin(raw: unknown): number | null {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      const n = Math.round(raw);
      return n >= 0 && n <= 1440 ? n : null;
    }
    const s = String(raw ?? '').trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
      const n = Number(s);
      return n >= 0 && n <= 1440 ? n : null;
    }
    const hm = /^(\d{1,2}):(\d{2})$/.exec(s);
    if (!hm) return null;
    const h = Number(hm[1]);
    const m = Number(hm[2]);
    if (h < 0 || h > 24 || m < 0 || m > 59) return null;
    const total = h * 60 + m;
    return total >= 0 && total <= 1440 ? total : null;
  }

  private minLabel(min: number): string {
    const h = Math.floor(min / 60);
    const m = min % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  private dayMeta(day: Date) {
    const date = fmtBeijingDate(day);
    const bj = new Date(day.getTime() + CN_OFFSET_MS);
    return {
      date,
      weekday: WD[bj.getUTCDay()],
      /** UserWorkSlot：0=周一 … 6=周日 */
      workWeekday: (bj.getUTCDay() + 6) % 7,
      label: `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日 周${WD[bj.getUTCDay()]}`,
    };
  }

  /** 实践计划名单：按日历日展开 UserWorkSlot（周循环） */
  private async plannedByDates(dates: Date[]) {
    const workWeekdays = [...new Set(dates.map((d) => this.dayMeta(d).workWeekday))];
    const slots = await this.prisma.userWorkSlot.findMany({
      where: { weekday: { in: workWeekdays } },
      orderBy: [{ weekday: 'asc' }, { startMin: 'asc' }],
      select: {
        userId: true,
        weekday: true,
        startMin: true,
        endMin: true,
        user: {
          select: {
            id: true,
            name: true,
            active: true,
            department: { select: { name: true } },
          },
        },
      },
    });
    const byWd = new Map<number, typeof slots>();
    for (const s of slots) {
      if (!s.user?.active) continue;
      const list = byWd.get(s.weekday) || [];
      list.push(s);
      byWd.set(s.weekday, list);
    }
    return byWd;
  }

  private async actualByDateMap(gte: Date, lt: Date): Promise<Map<string, Set<string>>> {
    const reports = await this.prisma.report.findMany({
      where: {
        type: ReportType.DAILY,
        status: ReportStatus.PUBLISHED,
        ownerId: { not: null },
        periodStart: { gte, lt },
        OR: [{ hours: { gt: 0 } }, { hours: null }],
      },
      select: { ownerId: true, hours: true, periodStart: true },
    });
    const byDate = new Map<string, Set<string>>();
    for (const r of reports) {
      if (!r.ownerId) continue;
      const hours =
        r.hours === null || r.hours === undefined
          ? 1
          : typeof r.hours === 'number' && Number.isFinite(r.hours)
            ? r.hours
            : 1;
      if (hours <= 0) continue;
      const date = fmtBeijingDate(r.periodStart);
      let set = byDate.get(date);
      if (!set) {
        set = new Set();
        byDate.set(date, set);
      }
      set.add(r.ownerId);
    }
    return byDate;
  }

  private buildPlannedPeople(
    day: Date,
    slotsByWd: Map<number, Array<{ userId: string; weekday: number; startMin: number; endMin: number; user: any }>>,
    actualIds: Set<string> | undefined,
    isPast: boolean,
  ): PlannedPerson[] {
    const meta = this.dayMeta(day);
    const daySlots = slotsByWd.get(meta.workWeekday) || [];
    const byUser = new Map<string, PlannedPerson>();
    for (const s of daySlots) {
      let row = byUser.get(s.userId);
      if (!row) {
        const present = isPast ? !!actualIds?.has(s.userId) : false;
        row = {
          userId: s.userId,
          userName: s.user?.name ?? '',
          departmentName: s.user?.department?.name ?? '',
          ranges: [],
          status: isPast ? (present ? 'PRESENT' : 'ABSENT') : 'PLANNED',
        };
        byUser.set(s.userId, row);
      }
      row.ranges.push(slotRangeLabel(s.startMin, s.endMin));
    }
    return [...byUser.values()].sort((a, b) => a.userName.localeCompare(b.userName, 'zh'));
  }

  /**
   * 到岗看板：过去 3 天 + 未来 7 天（含今天）
   * - 名单取自实践学习计划（UserWorkSlot）
   * - 过去日：有日报=实际到岗(绿)，应到未到(橙)；今日/未来仅显示计划
   * - 同时附带开放窗与预约登记，方便在今日/未来日卡片上预约
   */
  async board(me: CurrentUserPayload) {
    const today = this.bjDayStart();
    const past = 3;
    const future = 7;
    const start = new Date(today.getTime() - past * 86400000);
    const end = new Date(today.getTime() + future * 86400000); // exclusive
    const dayCount = past + future;

    const dates: Date[] = [];
    for (let i = 0; i < dayCount; i++) dates.push(new Date(start.getTime() + i * 86400000));

    const [slotsByWd, actualByDate, opens, visits] = await Promise.all([
      this.plannedByDates(dates),
      this.actualByDateMap(start, today), // 仅查过去日（不含今天）的日报
      this.prisma.officeOpenSlot.findMany({
        where: { date: { gte: today, lt: end } },
        orderBy: [{ date: 'asc' }, { startMin: 'asc' }],
        include: { createdBy: { select: { id: true, name: true } } },
      }),
      this.prisma.officeVisit.findMany({
        where: { date: { gte: today, lt: end }, status: 'CONFIRMED' },
        orderBy: [{ date: 'asc' }, { startMin: 'asc' }],
        include: {
          user: { select: { id: true, name: true, department: { select: { name: true } } } },
        },
      }),
    ]);

    const days = dates.map((day) => {
      const meta = this.dayMeta(day);
      const isPast = day.getTime() < today.getTime();
      const isToday = day.getTime() === today.getTime();
      const isFuture = day.getTime() > today.getTime();
      const planned = this.buildPlannedPeople(day, slotsByWd, actualByDate.get(meta.date), isPast);
      const presentCount = planned.filter((p) => p.status === 'PRESENT').length;
      const absentCount = planned.filter((p) => p.status === 'ABSENT').length;
      const dayOpens = opens
        .filter((o) => o.date.getTime() === day.getTime())
        .map((o) => ({
          id: o.id,
          date: meta.date,
          startMin: o.startMin,
          endMin: o.endMin,
          range: `${this.minLabel(o.startMin)}-${this.minLabel(o.endMin)}`,
          note: o.note,
          createdByName: o.createdBy?.name ?? '',
        }));
      const dayVisits = visits
        .filter((v) => v.date.getTime() === day.getTime())
        .map((v) => ({
          id: v.id,
          userId: v.userId,
          userName: v.user?.name ?? '',
          departmentName: v.user?.department?.name ?? '',
          date: meta.date,
          startMin: v.startMin,
          endMin: v.endMin,
          range: `${this.minLabel(v.startMin)}-${this.minLabel(v.endMin)}`,
          note: v.note,
          mine: v.userId === me.id,
          openSlotId: v.openSlotId,
        }));
      return {
        ...meta,
        isPast,
        isToday,
        isFuture,
        planned,
        plannedCount: planned.length,
        presentCount,
        absentCount,
        opens: dayOpens,
        visits: dayVisits,
        visitCount: dayVisits.length,
      };
    });

    const todayDay = days.find((d) => d.isToday) || null;
    return {
      from: fmtBeijingDate(start),
      to: fmtBeijingDate(new Date(end.getTime() - 86400000)),
      today: fmtBeijingDate(today),
      past,
      future,
      canManage: this.canManageOpens(me),
      days,
      todayPlanned: todayDay?.planned || [],
      summary: {
        plannedToday: todayDay?.plannedCount ?? 0,
        plannedTotal: days.reduce((n, d) => n + d.plannedCount, 0),
        presentTotal: days.reduce((n, d) => n + d.presentCount, 0),
        absentTotal: days.reduce((n, d) => n + d.absentCount, 0),
        openCount: opens.length,
        visitCount: visits.length,
      },
    };
  }

  /** 首页轮播：今日实践计划到岗名单 */
  async todayPlanned(_me: CurrentUserPayload) {
    const today = this.bjDayStart();
    const meta = this.dayMeta(today);
    const slotsByWd = await this.plannedByDates([today]);
    const planned = this.buildPlannedPeople(today, slotsByWd, undefined, false);
    return {
      date: meta.date,
      label: meta.label,
      weekday: meta.weekday,
      count: planned.length,
      people: planned.map((p) => ({
        userId: p.userId,
        name: p.userName,
        departmentName: p.departmentName,
        ranges: p.ranges,
        rangeText: p.ranges.join('、'),
      })),
    };
  }

  /** 近 7 天总览：每天的开放窗 + 到岗名单 */
  async week(me: CurrentUserPayload, from?: string) {
    const start = this.parseBjDay(from) ?? this.bjDayStart();
    const end = new Date(start.getTime() + 7 * 86400000);
    const [opens, visits] = await Promise.all([
      this.prisma.officeOpenSlot.findMany({
        where: { date: { gte: start, lt: end } },
        orderBy: [{ date: 'asc' }, { startMin: 'asc' }],
        include: { createdBy: { select: { id: true, name: true } } },
      }),
      this.prisma.officeVisit.findMany({
        where: { date: { gte: start, lt: end }, status: 'CONFIRMED' },
        orderBy: [{ date: 'asc' }, { startMin: 'asc' }],
        include: {
          user: { select: { id: true, name: true, department: { select: { name: true } } } },
        },
      }),
    ]);

    const days: Array<{
      date: string;
      weekday: string;
      label: string;
      opens: Array<{
        id: string;
        date: string;
        startMin: number;
        endMin: number;
        range: string;
        note: string | null;
        createdByName: string;
      }>;
      visits: Array<{
        id: string;
        userId: string;
        userName: string;
        departmentName: string;
        date: string;
        startMin: number;
        endMin: number;
        range: string;
        note: string | null;
        mine: boolean;
        openSlotId: string | null;
      }>;
      visitCount: number;
    }> = [];
    for (let i = 0; i < 7; i++) {
      const day = new Date(start.getTime() + i * 86400000);
      const meta = this.dayMeta(day);
      const dayOpens = opens
        .filter((o) => o.date.getTime() === day.getTime())
        .map((o) => ({
          id: o.id,
          date: meta.date,
          startMin: o.startMin,
          endMin: o.endMin,
          range: `${this.minLabel(o.startMin)}-${this.minLabel(o.endMin)}`,
          note: o.note,
          createdByName: o.createdBy?.name ?? '',
        }));
      const dayVisits = visits
        .filter((v) => v.date.getTime() === day.getTime())
        .map((v) => ({
          id: v.id,
          userId: v.userId,
          userName: v.user?.name ?? '',
          departmentName: v.user?.department?.name ?? '',
          date: meta.date,
          startMin: v.startMin,
          endMin: v.endMin,
          range: `${this.minLabel(v.startMin)}-${this.minLabel(v.endMin)}`,
          note: v.note,
          mine: v.userId === me.id,
          openSlotId: v.openSlotId,
        }));
      days.push({
        ...meta,
        opens: dayOpens,
        visits: dayVisits,
        visitCount: dayVisits.length,
      });
    }

    return {
      from: fmtBeijingDate(start),
      to: fmtBeijingDate(new Date(end.getTime() - 86400000)),
      today: fmtBeijingDate(this.bjDayStart()),
      canManage: this.canManageOpens(me),
      days,
      summary: {
        openCount: opens.length,
        visitCount: visits.length,
        myVisitCount: visits.filter((v) => v.userId === me.id).length,
      },
    };
  }

  /**
   * 历史记录：今天之前的开放时段 + 到岗登记（含已取消）
   * - 默认回溯 30 天，最多 90 天；按日倒序
   */
  async history(me: CurrentUserPayload, daysRaw?: string | number) {
    const today = this.bjDayStart();
    let days = Number(daysRaw);
    if (!Number.isFinite(days) || days <= 0) days = 30;
    days = Math.min(90, Math.max(1, Math.round(days)));

    const end = today; // 不含今天
    const start = new Date(today.getTime() - days * 86400000);
    const [opens, visits] = await Promise.all([
      this.prisma.officeOpenSlot.findMany({
        where: { date: { gte: start, lt: end } },
        orderBy: [{ date: 'desc' }, { startMin: 'asc' }],
        include: { createdBy: { select: { id: true, name: true } } },
      }),
      this.prisma.officeVisit.findMany({
        where: { date: { gte: start, lt: end } },
        orderBy: [{ date: 'desc' }, { startMin: 'asc' }],
        include: {
          user: { select: { id: true, name: true, department: { select: { name: true } } } },
        },
      }),
    ]);

    const dayMap = new Map<
      string,
      {
        date: string;
        weekday: string;
        label: string;
        opens: Array<{
          id: string;
          date: string;
          startMin: number;
          endMin: number;
          range: string;
          note: string | null;
          createdByName: string;
        }>;
        visits: Array<{
          id: string;
          userId: string;
          userName: string;
          departmentName: string;
          date: string;
          startMin: number;
          endMin: number;
          range: string;
          note: string | null;
          mine: boolean;
          status: string;
          openSlotId: string | null;
        }>;
        visitCount: number;
      }
    >();

    for (let i = 0; i < days; i++) {
      const day = new Date(today.getTime() - (i + 1) * 86400000);
      const meta = this.dayMeta(day);
      dayMap.set(meta.date, {
        ...meta,
        opens: [],
        visits: [],
        visitCount: 0,
      });
    }

    for (const o of opens) {
      const meta = this.dayMeta(o.date);
      const bucket = dayMap.get(meta.date);
      if (!bucket) continue;
      bucket.opens.push({
        id: o.id,
        date: meta.date,
        startMin: o.startMin,
        endMin: o.endMin,
        range: `${this.minLabel(o.startMin)}-${this.minLabel(o.endMin)}`,
        note: o.note,
        createdByName: o.createdBy?.name ?? '',
      });
    }
    for (const v of visits) {
      const meta = this.dayMeta(v.date);
      const bucket = dayMap.get(meta.date);
      if (!bucket) continue;
      bucket.visits.push({
        id: v.id,
        userId: v.userId,
        userName: v.user?.name ?? '',
        departmentName: v.user?.department?.name ?? '',
        date: meta.date,
        startMin: v.startMin,
        endMin: v.endMin,
        range: `${this.minLabel(v.startMin)}-${this.minLabel(v.endMin)}`,
        note: v.note,
        mine: v.userId === me.id,
        status: v.status,
        openSlotId: v.openSlotId,
      });
      if (v.status === 'CONFIRMED') bucket.visitCount += 1;
    }

    const allDays = [...dayMap.values()].filter((d) => d.opens.length || d.visits.length);
    const confirmed = visits.filter((v) => v.status === 'CONFIRMED');
    return {
      from: fmtBeijingDate(start),
      to: fmtBeijingDate(new Date(end.getTime() - 86400000)),
      today: fmtBeijingDate(today),
      canManage: this.canManageOpens(me),
      days: allDays,
      summary: {
        openCount: opens.length,
        visitCount: confirmed.length,
        cancelledCount: visits.filter((v) => v.status === 'CANCELLED').length,
        myVisitCount: confirmed.filter((v) => v.userId === me.id).length,
        rangeDays: days,
      },
    };
  }

  /** 管理员/部门负责人放出可来时段（全员可在窗内预约） */
  async createOpen(
    me: CurrentUserPayload,
    body: { date?: string; startMin?: number | string; endMin?: number | string; note?: string },
  ) {
    if (!this.canManageOpens(me)) throw new ForbiddenException('仅管理员或部门负责人可开放到岗时段');
    const day = this.parseBjDay(body?.date);
    if (!day) throw new BadRequestException('日期不合法（YYYY-MM-DD）');
    const today = this.bjDayStart();
    const max = new Date(today.getTime() + 7 * 86400000);
    if (day.getTime() < today.getTime() || day.getTime() >= max.getTime()) {
      throw new BadRequestException('只能开放今天起近 7 天内的时段');
    }
    const startMin = this.parseClockToMin(body?.startMin);
    const endMin = this.parseClockToMin(body?.endMin);
    if (startMin === null || endMin === null || endMin <= startMin) {
      throw new BadRequestException('时段不合法（如 10:00-12:00）');
    }
    if (endMin - startMin < 30) throw new BadRequestException('开放时段至少 30 分钟');
    const note = String(body?.note ?? '').trim().slice(0, 200) || null;
    const row = await this.prisma.officeOpenSlot.create({
      data: { createdById: me.id, date: day, startMin, endMin, note },
    });
    return {
      ok: true,
      id: row.id,
      date: fmtBeijingDate(day),
      range: `${this.minLabel(startMin)}-${this.minLabel(endMin)}`,
    };
  }

  /** 管理员/部门负责人删除开放窗（已有登记保留，仅断开关联） */
  async deleteOpen(me: CurrentUserPayload, id: string) {
    if (!this.canManageOpens(me)) throw new ForbiddenException('仅管理员或部门负责人可删除开放时段');
    const row = await this.prisma.officeOpenSlot.findUnique({ where: { id: String(id ?? '') } });
    if (!row) throw new NotFoundException('开放时段不存在');
    await this.prisma.officeOpenSlot.delete({ where: { id: row.id } });
    return { ok: true };
  }

  /** 成员登记到岗（须完全落在某个开放窗内） */
  async createVisit(
    me: CurrentUserPayload,
    body: { date?: string; startMin?: number | string; endMin?: number | string; note?: string; openSlotId?: string },
  ) {
    const day = this.parseBjDay(body?.date);
    if (!day) throw new BadRequestException('日期不合法（YYYY-MM-DD）');
    const today = this.bjDayStart();
    const max = new Date(today.getTime() + 7 * 86400000);
    if (day.getTime() < today.getTime() || day.getTime() >= max.getTime()) {
      throw new BadRequestException('只能登记今天起近 7 天内的到岗时间');
    }
    const startMin = this.parseClockToMin(body?.startMin);
    const endMin = this.parseClockToMin(body?.endMin);
    if (startMin === null || endMin === null || endMin <= startMin) {
      throw new BadRequestException('时段不合法');
    }
    if (endMin - startMin < 30) throw new BadRequestException('到岗时段至少 30 分钟');

    let open =
      body?.openSlotId
        ? await this.prisma.officeOpenSlot.findUnique({ where: { id: String(body.openSlotId) } })
        : null;
    if (open && open.date.getTime() !== day.getTime()) open = null;
    if (!open) {
      open = await this.prisma.officeOpenSlot.findFirst({
        where: {
          date: day,
          startMin: { lte: startMin },
          endMin: { gte: endMin },
        },
        orderBy: { startMin: 'asc' },
      });
    }
    if (!open || open.startMin > startMin || open.endMin < endMin) {
      throw new BadRequestException('该时段不在已开放的可来时间内，请先选开放窗再登记');
    }

    const dup = await this.prisma.officeVisit.findFirst({
      where: {
        userId: me.id,
        date: day,
        status: 'CONFIRMED',
        startMin: { lt: endMin },
        endMin: { gt: startMin },
      },
    });
    if (dup) throw new BadRequestException('你在该时段已有到岗登记，请先取消或换时段');

    const note = String(body?.note ?? '').trim().slice(0, 200) || null;
    const row = await this.prisma.officeVisit.create({
      data: {
        userId: me.id,
        openSlotId: open.id,
        date: day,
        startMin,
        endMin,
        note,
        status: 'CONFIRMED',
      },
    });
    return {
      ok: true,
      id: row.id,
      date: fmtBeijingDate(day),
      range: `${this.minLabel(startMin)}-${this.minLabel(endMin)}`,
    };
  }

  /** 取消登记：本人或管理员 */
  async cancelVisit(me: CurrentUserPayload, id: string) {
    const row = await this.prisma.officeVisit.findUnique({ where: { id: String(id ?? '') } });
    if (!row) throw new NotFoundException('到岗登记不存在');
    if (row.userId !== me.id && !this.isAdmin(me)) throw new ForbiddenException('只能取消自己的到岗登记');
    if (row.status === 'CANCELLED') return { ok: true, status: 'CANCELLED' };
    await this.prisma.officeVisit.update({
      where: { id: row.id },
      data: { status: 'CANCELLED' },
    });
    return { ok: true, status: 'CANCELLED' };
  }
}
