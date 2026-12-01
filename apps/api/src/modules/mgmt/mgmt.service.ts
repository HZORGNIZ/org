import { BadRequestException, Injectable } from '@nestjs/common';
import { ReportStatus, ReportType } from '@prisma/client';
import { CN_OFFSET_MS, fmtBeijingDate, isoWeekOf } from '../../common/beijing-time';
import {
  WORK_SLOT_PRESETS,
  WORK_WEEKDAY_LABELS,
  slotRangeLabel,
  slotsHours,
  weekdayLabel,
} from '../../common/work-slots';
import { PrismaService } from '../../common/prisma.service';

type AttendancePerson = { id: string; name: string; hours: number; departmentName: string | null };
type AttendanceDay = {
  date: string;
  count: number;
  totalHours: number;
  people: AttendancePerson[];
};

type EntityPerson = { id: string; name: string; hours: number; departmentName: string | null };
type EntityBucket = {
  id: string;
  name: string;
  count: number;
  totalHours: number;
  people: EntityPerson[];
};
type EntityDay = {
  date: string;
  count: number;
  totalHours: number;
  entities: EntityBucket[];
};

const UNASSIGNED_DEPT = { id: '__unassigned_dept__', name: '未分配部门' };
const UNASSIGNED_PROJ = { id: '__unassigned_project__', name: '未归属项目' };

/**
 * 管理工作：管理员视角的公司运营看板。
 * 「到岗」= 当月已发布日报且工时 > 0，按北京自然日聚合。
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

  private async loadMonthReports(gte: Date, lt: Date) {
    return this.prisma.report.findMany({
      where: {
        type: ReportType.DAILY,
        status: ReportStatus.PUBLISHED,
        ownerId: { not: null },
        periodStart: { gte, lt },
        // 含 hours=null：统计侧按默认 1 小时计入；显式 0 在 clamp 后跳过
        OR: [{ hours: { gt: 0 } }, { hours: null }],
      },
      select: {
        ownerId: true,
        hours: true,
        periodStart: true,
        projectId: true, // 日报归属项目（AI/人工）；项目到岗优先用此字段
        owner: {
          select: {
            id: true,
            name: true,
            departmentId: true,
            department: { select: { id: true, name: true } },
          },
        },
      },
    });
  }

  /** 未填工时按 1 小时计；显式 0 仍为 0 */
  private clampHours(raw: unknown): number {
    if (raw === null || raw === undefined) return 1;
    const hours = typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.min(raw, 24)) : 1;
    return Math.round(hours * 10) / 10;
  }

  /**
   * 人员到岗月视图：每天 { date, count, totalHours, people[{id,name,hours,departmentName}] }
   * 口径：已发布 DAILY + hours>0；同一人同日多篇取工时合计（理论上日报唯一键按人/日，基本一篇）。
   */
  async attendance(month?: string) {
    const { y, m, label, gte, lt } = this.resolveMonth(month);
    const reports = await this.loadMonthReports(gte, lt);

    const byDate = new Map<string, Map<string, AttendancePerson>>();
    for (const r of reports) {
      if (!r.ownerId || !r.owner) continue;
      const date = fmtBeijingDate(r.periodStart);
      const hours = this.clampHours(r.hours);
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
          hours,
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

  /**
   * 部门到岗：同一日报口径，按人当前所属部门聚合。
   * 日格 count = 当天有到岗的部门数；明细按部门分组列出人员。
   */
  async attendanceByDepartment(month?: string) {
    const { y, m, label, gte, lt } = this.resolveMonth(month);
    const reports = await this.loadMonthReports(gte, lt);

    // date -> entityId -> { meta, peopleMap }
    type Inner = {
      id: string;
      name: string;
      people: Map<string, EntityPerson>;
    };
    const byDate = new Map<string, Map<string, Inner>>();
    const entityMeta = new Map<string, { id: string; name: string }>();

    for (const r of reports) {
      if (!r.ownerId || !r.owner) continue;
      const date = fmtBeijingDate(r.periodStart);
      const hours = this.clampHours(r.hours);
      if (hours <= 0) continue;

      const deptId = r.owner.department?.id || UNASSIGNED_DEPT.id;
      const deptName = r.owner.department?.name || UNASSIGNED_DEPT.name;
      entityMeta.set(deptId, { id: deptId, name: deptName });

      let dayMap = byDate.get(date);
      if (!dayMap) {
        dayMap = new Map();
        byDate.set(date, dayMap);
      }
      let bucket = dayMap.get(deptId);
      if (!bucket) {
        bucket = { id: deptId, name: deptName, people: new Map() };
        dayMap.set(deptId, bucket);
      }
      const prev = bucket.people.get(r.ownerId);
      if (prev) {
        prev.hours = Math.round((prev.hours + hours) * 10) / 10;
      } else {
        bucket.people.set(r.ownerId, {
          id: r.owner.id,
          name: r.owner.name,
          hours,
          departmentName: r.owner.department?.name ?? null,
        });
      }
    }

    return this.finishEntityMonth({ y, m, label, byDate, entityMeta, unassignedId: UNASSIGNED_DEPT.id });
  }

  /** 解析 week=YYYY-MM-DD（该周任意一天）→ 周一至周日；缺省取北京今天所在周 */
  private resolveWeek(week?: string): {
    start: string;
    end: string;
    dates: string[];
    label: string;
    gte: Date;
    lt: Date;
  } {
    const pad = (n: number) => String(n).padStart(2, '0');
    let y: number;
    let mo: number;
    let d: number;
    const raw = String(week || '').trim();
    if (raw) {
      const hit = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
      if (!hit) throw new BadRequestException('week 须为 YYYY-MM-DD');
      y = Number(hit[1]);
      mo = Number(hit[2]);
      d = Number(hit[3]);
      if (mo < 1 || mo > 12 || d < 1 || d > 31) throw new BadRequestException('week 日期非法');
    } else {
      const bj = new Date(Date.now() + CN_OFFSET_MS);
      y = bj.getUTCFullYear();
      mo = bj.getUTCMonth() + 1;
      d = bj.getUTCDate();
    }
    const dow = (new Date(Date.UTC(y, mo - 1, d)).getUTCDay() + 6) % 7; // 0=周一
    const mondayUtc = Date.UTC(y, mo - 1, d) - dow * 86400000;
    const dates: string[] = [];
    for (let i = 0; i < 7; i++) {
      const t = new Date(mondayUtc + i * 86400000);
      dates.push(`${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`);
    }
    const gte = new Date(mondayUtc - CN_OFFSET_MS);
    const lt = new Date(mondayUtc + 7 * 86400000 - CN_OFFSET_MS);
    const mondayAbs = new Date(mondayUtc - CN_OFFSET_MS);
    return {
      start: dates[0],
      end: dates[6],
      dates,
      label: isoWeekOf(mondayAbs),
      gte,
      lt,
    };
  }

  /**
   * 项目到岗：已发布日报且工时>0。
   * 归属优先级（与日报看板/工时榜对齐，修复「填了却不在项目周视图」）：
   * 1) 日报自身 projectId（AI/人工归属）
   * 2) 否则：该日已加入的全部在册项目名册（含负责人，即使未写入 ProjectMember）
   * 3) 仍无：记入「未归属项目」
   * 一人多项目时，各项目周格都会看到该人当日工时（与项目日报看板同口径）。
   */
  async attendanceByProject(month?: string, week?: string) {
    const { y, m, label, gte: monthGte, lt: monthLt } = this.resolveMonth(month);
    const weekInfo = this.resolveWeek(week);
    const rangeGte = weekInfo.gte < monthGte ? weekInfo.gte : monthGte;
    const rangeLt = weekInfo.lt > monthLt ? weekInfo.lt : monthLt;
    const reports = await this.loadMonthReports(rangeGte, rangeLt);

    const catalog = await this.prisma.project.findMany({
      where: { archived: false, deletedAt: null },
      select: {
        id: true,
        name: true,
        ownerId: true,
        createdAt: true,
        departments: {
          select: { department: { select: { id: true, name: true } } },
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: { name: 'asc' },
      take: 2000,
    });
    const catalogIds = new Set(catalog.map((p) => p.id));
    const catalogName = new Map(catalog.map((p) => [p.id, p.name]));

    const ownerIds = [...new Set(reports.map((r) => r.ownerId).filter((id): id is string => !!id))];
    const memberships =
      ownerIds.length === 0
        ? []
        : await this.prisma.projectMember.findMany({
            where: { userId: { in: ownerIds } },
            select: {
              userId: true,
              projectId: true,
              createdAt: true,
              project: { select: { id: true, name: true, archived: true, deletedAt: true } },
            },
            orderBy: [{ createdAt: 'asc' }, { projectId: 'asc' }],
          });

    type Seg = { projectId: string; projectName: string; joinDate: string; active: boolean };
    const segsByUser = new Map<string, Seg[]>();
    const pushSeg = (userId: string, seg: Seg) => {
      const list = segsByUser.get(userId) || [];
      if (list.some((s) => s.projectId === seg.projectId)) return;
      list.push(seg);
      list.sort((a, b) => a.joinDate.localeCompare(b.joinDate) || a.projectId.localeCompare(b.projectId));
      segsByUser.set(userId, list);
    };
    for (const row of memberships) {
      pushSeg(row.userId, {
        projectId: row.project.id,
        projectName: row.project.name,
        joinDate: fmtBeijingDate(row.createdAt),
        active: !row.project.archived && !row.project.deletedAt,
      });
    }
    // 负责人常未写入 ProjectMember：补进名册，避免负责人有日报却进不了项目周视图
    for (const p of catalog) {
      if (!p.ownerId || !ownerIds.includes(p.ownerId)) continue;
      pushSeg(p.ownerId, {
        projectId: p.id,
        projectName: p.name,
        joinDate: fmtBeijingDate(p.createdAt),
        active: true,
      });
    }

    /** 一篇日报落到哪些项目（可多个） */
    const resolveProjects = (
      userId: string,
      date: string,
      reportProjectId: string | null | undefined,
    ): { id: string; name: string }[] => {
      const rid = (reportProjectId || '').trim();
      if (rid) {
        const named = catalogName.get(rid);
        if (named) return [{ id: rid, name: named }];
        const fromSeg = (segsByUser.get(userId) || []).find((s) => s.projectId === rid);
        if (fromSeg) return [{ id: fromSeg.projectId, name: fromSeg.projectName }];
      }
      const segs = (segsByUser.get(userId) || []).filter((s) => s.joinDate <= date && s.active);
      if (segs.length) return segs.map((s) => ({ id: s.projectId, name: s.projectName }));
      const any = (segsByUser.get(userId) || []).filter((s) => s.joinDate <= date);
      if (any.length) return any.map((s) => ({ id: s.projectId, name: s.projectName }));
      return [UNASSIGNED_PROJ];
    };

    type Inner = {
      id: string;
      name: string;
      people: Map<string, EntityPerson>;
    };
    const byDate = new Map<string, Map<string, Inner>>();

    const addToBucket = (
      date: string,
      proj: { id: string; name: string },
      person: EntityPerson,
    ) => {
      let dayMap = byDate.get(date);
      if (!dayMap) {
        dayMap = new Map();
        byDate.set(date, dayMap);
      }
      let bucket = dayMap.get(proj.id);
      if (!bucket) {
        bucket = { id: proj.id, name: proj.name, people: new Map() };
        dayMap.set(proj.id, bucket);
      }
      const prev = bucket.people.get(person.id);
      if (prev) {
        prev.hours = Math.round((prev.hours + person.hours) * 10) / 10;
      } else {
        bucket.people.set(person.id, { ...person });
      }
    };

    for (const r of reports) {
      if (!r.ownerId || !r.owner) continue;
      const date = fmtBeijingDate(r.periodStart);
      const hours = this.clampHours(r.hours);
      if (hours <= 0) continue;

      const person: EntityPerson = {
        id: r.owner.id,
        name: r.owner.name,
        hours,
        departmentName: r.owner.department?.name ?? null,
      };
      for (const proj of resolveProjects(r.ownerId, date, r.projectId)) {
        addToBucket(date, proj, person);
      }
    }

    // ---- 月历兼容：仅本月、且过滤归档项目后的实体日聚合 ----
    const entityMeta = new Map<string, { id: string; name: string }>();
    const monthByDate = new Map<string, Map<string, Inner>>();
    for (let d = 1; d <= new Date(Date.UTC(y, m, 0)).getUTCDate(); d++) {
      const date = `${label}-${String(d).padStart(2, '0')}`;
      const src = byDate.get(date);
      if (!src) continue;
      const filtered = new Map<string, Inner>();
      for (const [pid, bucket] of src) {
        if (pid === UNASSIGNED_PROJ.id || catalogIds.has(pid)) {
          filtered.set(pid, bucket);
          entityMeta.set(pid, { id: bucket.id, name: bucket.name });
        }
      }
      if (filtered.size) monthByDate.set(date, filtered);
    }
    const monthPayload = this.finishEntityMonth({
      y,
      m,
      label,
      byDate: monthByDate,
      entityMeta,
      unassignedId: UNASSIGNED_PROJ.id,
    });

    // ---- 全量项目矩阵 + 月/周统计 ----
    type DayCell = { count: number; totalHours: number; people: EntityPerson[] } | null;
    const projects = catalog.map((p) => {
      const departmentNames = p.departments.map((x) => x.department.name).filter(Boolean);
      const primaryDepartmentName = departmentNames[0] || '未关联部门';
      let monthPersonVisits = 0;
      let monthHours = 0;
      const activeDaySet = new Set<string>();
      const weekDays: Record<string, DayCell> = {};
      let weekPersonVisits = 0;
      let weekHours = 0;

      for (let d = 1; d <= new Date(Date.UTC(y, m, 0)).getUTCDate(); d++) {
        const date = `${label}-${String(d).padStart(2, '0')}`;
        const bucket = byDate.get(date)?.get(p.id);
        if (!bucket || !bucket.people.size) continue;
        const people = [...bucket.people.values()];
        const th = Math.round(people.reduce((s, x) => s + x.hours, 0) * 10) / 10;
        monthPersonVisits += people.length;
        monthHours += th;
        activeDaySet.add(date);
      }

      for (const date of weekInfo.dates) {
        const bucket = byDate.get(date)?.get(p.id);
        if (!bucket || !bucket.people.size) {
          weekDays[date] = null;
          continue;
        }
        const people = [...bucket.people.values()].sort(
          (a, b) => b.hours - a.hours || a.name.localeCompare(b.name, 'zh'),
        );
        const totalHours = Math.round(people.reduce((s, x) => s + x.hours, 0) * 10) / 10;
        weekDays[date] = { count: people.length, totalHours, people };
        weekPersonVisits += people.length;
        weekHours += totalHours;
      }

      return {
        id: p.id,
        name: p.name,
        departmentNames,
        primaryDepartmentName,
        monthPersonVisits,
        monthActiveDays: activeDaySet.size,
        monthHours: Math.round(monthHours * 10) / 10,
        weekPersonVisits,
        weekHours: Math.round(weekHours * 10) / 10,
        weekDays,
      };
    });

    projects.sort((a, b) => {
      const da = a.primaryDepartmentName.localeCompare(b.primaryDepartmentName, 'zh');
      if (da) return da;
      return b.monthPersonVisits - a.monthPersonVisits || a.name.localeCompare(b.name, 'zh');
    });

    const zeroAttendanceProjects = projects
      .filter((p) => p.monthPersonVisits === 0)
      .map((p) => ({ id: p.id, name: p.name, departmentNames: p.departmentNames }));

    const withAttendance = projects.filter((p) => p.monthPersonVisits > 0);
    const top = [...withAttendance]
      .sort((a, b) => b.monthPersonVisits - a.monthPersonVisits || b.monthHours - a.monthHours)
      .slice(0, 5);

    let weekProjectHits = 0;
    let weekPersonVisits = 0;
    let weekHours = 0;
    for (const p of projects) {
      if (p.weekPersonVisits > 0) weekProjectHits += 1;
      weekPersonVisits += p.weekPersonVisits;
      weekHours += p.weekHours;
    }

    const zeroNames = zeroAttendanceProjects.map((p) => p.name);
    const zeroListText =
      zeroNames.length === 0
        ? '无'
        : zeroNames.length <= 12
          ? zeroNames.join('、')
          : `${zeroNames.slice(0, 10).join('、')} 等共 ${zeroNames.length} 个`;

    const zeroRatio = projects.length ? Math.round((zeroAttendanceProjects.length / projects.length) * 100) : 0;
    let observation = '本月在册项目到岗分布较均衡，可继续按周视图跟踪波动。';
    if (projects.length === 0) {
      observation = '当前无未归档在册项目。';
    } else if (zeroAttendanceProjects.length === 0) {
      observation = '本月全部在册项目均有到岗记录，整体推进面较完整。';
    } else if (zeroRatio >= 40) {
      observation = `本月约 ${zeroRatio}% 在册项目尚无到岗记录，建议对照零到岗名单核对是否仍在推进或需调整排期。`;
    } else if (top.length) {
      observation = `到岗集中在「${top
        .slice(0, 3)
        .map((t) => t.name)
        .join('、')}」等项目；另有 ${zeroAttendanceProjects.length} 个项目本月零到岗，可一并关注。`;
    }

    const briefLines = [
      `【项目到岗简报 · ${label}】`,
      '统计口径：已发布日报且工时>0；优先用日报归属项目，否则按项目名册（含负责人）计到其所属各项目；不含已归档项目。',
      '',
      '一、本月概况',
      `· 在册项目 ${projects.length} 个（未归档）`,
      `· 有到岗项目 ${withAttendance.length} 个 · 零到岗项目 ${zeroAttendanceProjects.length} 个`,
      `· 到岗人次 ${monthPayload.monthCount} · 合计工时 ${monthPayload.monthHours} 小时 · 有工时天数 ${monthPayload.days.filter((d) => d.count > 0).length} 天`,
      '',
      '二、到岗较多（Top5，按人次）',
      ...(top.length
        ? top.map(
            (t, i) =>
              `${i + 1}. ${t.name} · 人次 ${t.monthPersonVisits} · 工时 ${t.monthHours}h · 活跃 ${t.monthActiveDays} 天`,
          )
        : ['（本月暂无项目到岗）']),
      '',
      `三、本月零到岗项目（${zeroAttendanceProjects.length} 个）`,
      `· ${zeroListText}`,
      '',
      `四、本周快照（${weekInfo.start.slice(5)}～${weekInfo.end.slice(5)} · ${weekInfo.label}）`,
      `· 本周有到岗项目 ${weekProjectHits} 个 · 人次 ${weekPersonVisits} · 工时 ${Math.round(weekHours * 10) / 10}`,
      '',
      '五、一句话观察',
      `· ${observation}`,
    ];

    const departments = [...new Set(projects.map((p) => p.primaryDepartmentName))].sort((a, b) =>
      a.localeCompare(b, 'zh'),
    );

    return {
      ...monthPayload,
      week: {
        start: weekInfo.start,
        end: weekInfo.end,
        dates: weekInfo.dates,
        label: weekInfo.label,
        projectHits: weekProjectHits,
        personVisits: weekPersonVisits,
        hours: Math.round(weekHours * 10) / 10,
      },
      projects,
      departments,
      zeroAttendanceProjects,
      brief: {
        text: briefLines.join('\n'),
        stats: {
          projectTotal: projects.length,
          withAttendance: withAttendance.length,
          zero: zeroAttendanceProjects.length,
          monthCount: monthPayload.monthCount,
          monthHours: monthPayload.monthHours,
          weekProjectHits,
          weekPersonVisits,
          weekHours: Math.round(weekHours * 10) / 10,
        },
      },
    };
  }

  private finishEntityMonth(args: {
    y: number;
    m: number;
    label: string;
    byDate: Map<
      string,
      Map<
        string,
        {
          id: string;
          name: string;
          people: Map<string, EntityPerson>;
        }
      >
    >;
    entityMeta: Map<string, { id: string; name: string }>;
    unassignedId: string;
  }) {
    const { y, m, label, byDate, entityMeta, unassignedId } = args;
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const days: EntityDay[] = [];
    let monthPersonVisits = 0;
    let monthHours = 0;
    const seenEntities = new Set<string>();

    for (let d = 1; d <= daysInMonth; d++) {
      const date = `${label}-${String(d).padStart(2, '0')}`;
      const dayMap = byDate.get(date);
      const entities: EntityBucket[] = [];
      if (dayMap) {
        for (const bucket of dayMap.values()) {
          const people = [...bucket.people.values()].sort(
            (a, b) => b.hours - a.hours || a.name.localeCompare(b.name, 'zh'),
          );
          const totalHours = Math.round(people.reduce((s, p) => s + p.hours, 0) * 10) / 10;
          entities.push({
            id: bucket.id,
            name: bucket.name,
            count: people.length,
            totalHours,
            people,
          });
          seenEntities.add(bucket.id);
          monthPersonVisits += people.length;
          monthHours += totalHours;
        }
      }
      entities.sort((a, b) => {
        if (a.id === unassignedId) return 1;
        if (b.id === unassignedId) return -1;
        return b.totalHours - a.totalHours || a.name.localeCompare(b.name, 'zh');
      });
      const totalHours = Math.round(entities.reduce((s, e) => s + e.totalHours, 0) * 10) / 10;
      days.push({ date, count: entities.length, totalHours, entities });
    }

    const entities = [...entityMeta.values()]
      .filter((e) => seenEntities.has(e.id))
      .sort((a, b) => {
        if (a.id === unassignedId) return 1;
        if (b.id === unassignedId) return -1;
        return a.name.localeCompare(b.name, 'zh');
      });

    return {
      month: label,
      today: fmtBeijingDate(new Date()),
      dayCount: daysInMonth,
      monthEntityCount: entities.length,
      monthCount: monthPersonVisits,
      monthHours: Math.round(monthHours * 10) / 10,
      entities,
      days,
    };
  }

  /**
   * 成员实践计划一览：读取全员 UserWorkSlot（每周循环的实践/培训时段），
   * 按「每天谁来 / 人员 / 部门 / 项目」四种维度汇总（只读，不改成员自己的安排）。
   */
  async practicePlan() {
    const bj = new Date(Date.now() + CN_OFFSET_MS);
    const todayWeekday = (bj.getUTCDay() + 6) % 7;

    const [users, slots, memberships] = await Promise.all([
      this.prisma.user.findMany({
        where: { active: true },
        orderBy: { name: 'asc' },
        select: {
          id: true,
          name: true,
          departmentId: true,
          department: { select: { id: true, name: true } },
        },
      }),
      this.prisma.userWorkSlot.findMany({
        orderBy: [{ weekday: 'asc' }, { startMin: 'asc' }],
        select: { userId: true, weekday: true, startMin: true, endMin: true },
      }),
      this.prisma.projectMember.findMany({
        where: { project: { archived: false }, user: { active: true } },
        select: {
          userId: true,
          project: { select: { id: true, name: true, status: true } },
        },
      }),
    ]);

    const slotsByUser = new Map<string, { weekday: number; startMin: number; endMin: number }[]>();
    for (const s of slots) {
      const list = slotsByUser.get(s.userId) ?? [];
      list.push({ weekday: s.weekday, startMin: s.startMin, endMin: s.endMin });
      slotsByUser.set(s.userId, list);
    }

    const projectsByUser = new Map<string, { id: string; name: string }[]>();
    for (const m of memberships) {
      if (!m.project) continue;
      const list = projectsByUser.get(m.userId) ?? [];
      if (!list.some((p) => p.id === m.project.id)) list.push({ id: m.project.id, name: m.project.name });
      projectsByUser.set(m.userId, list);
    }

    type PersonDay = {
      id: string;
      name: string;
      departmentId: string | null;
      departmentName: string;
      ranges: string[];
      hours: number;
      projects: { id: string; name: string }[];
    };

    const people = users.map((u) => {
      const list = slotsByUser.get(u.id) ?? [];
      const projects = (projectsByUser.get(u.id) ?? []).sort((a, b) => a.name.localeCompare(b.name, 'zh'));
      const weekdays = WORK_WEEKDAY_LABELS.map((label, weekday) => {
        const daySlots = list.filter((s) => s.weekday === weekday);
        return {
          weekday,
          label,
          ranges: daySlots.map((s) => slotRangeLabel(s.startMin, s.endMin)),
          hours: slotsHours(daySlots),
        };
      });
      return {
        id: u.id,
        name: u.name,
        departmentId: u.departmentId,
        departmentName: u.department?.name || '未分配部门',
        projects,
        totalSlots: list.length,
        totalHours: slotsHours(list),
        weekdays,
        hasPlan: list.length > 0,
      };
    });

    const days = WORK_WEEKDAY_LABELS.map((label, weekday) => {
      const dayPeople: PersonDay[] = [];
      for (const p of people) {
        const wd = p.weekdays[weekday];
        if (!wd.ranges.length) continue;
        dayPeople.push({
          id: p.id,
          name: p.name,
          departmentId: p.departmentId,
          departmentName: p.departmentName,
          ranges: wd.ranges,
          hours: wd.hours,
          projects: p.projects,
        });
      }
      dayPeople.sort((a, b) => a.name.localeCompare(b.name, 'zh'));
      return {
        weekday,
        label,
        isToday: weekday === todayWeekday,
        count: dayPeople.length,
        totalHours: Math.round(dayPeople.reduce((s, x) => s + x.hours, 0) * 10) / 10,
        people: dayPeople,
      };
    });

    const deptMap = new Map<
      string,
      {
        id: string;
        name: string;
        people: typeof people;
      }
    >();
    for (const p of people) {
      const id = p.departmentId || UNASSIGNED_DEPT.id;
      const name = p.departmentId ? p.departmentName : UNASSIGNED_DEPT.name;
      const bucket = deptMap.get(id) ?? { id, name, people: [] };
      bucket.people.push(p);
      deptMap.set(id, bucket);
    }
    const departments = [...deptMap.values()]
      .map((d) => {
        const withPlan = d.people.filter((p) => p.hasPlan);
        const daysView = WORK_WEEKDAY_LABELS.map((label, weekday) => {
          const list = withPlan
            .filter((p) => p.weekdays[weekday].ranges.length)
            .map((p) => ({
              id: p.id,
              name: p.name,
              ranges: p.weekdays[weekday].ranges,
              hours: p.weekdays[weekday].hours,
            }))
            .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
          return { weekday, label, isToday: weekday === todayWeekday, count: list.length, people: list };
        });
        return {
          id: d.id,
          name: d.name,
          peopleCount: d.people.length,
          plannedCount: withPlan.length,
          totalHours: Math.round(withPlan.reduce((s, p) => s + p.totalHours, 0) * 10) / 10,
          days: daysView,
        };
      })
      .sort((a, b) => {
        if (a.id === UNASSIGNED_DEPT.id) return 1;
        if (b.id === UNASSIGNED_DEPT.id) return -1;
        return a.name.localeCompare(b.name, 'zh');
      });

    const projMap = new Map<
      string,
      {
        id: string;
        name: string;
        people: typeof people;
      }
    >();
    for (const p of people) {
      if (!p.projects.length) {
        const bucket = projMap.get(UNASSIGNED_PROJ.id) ?? { id: UNASSIGNED_PROJ.id, name: UNASSIGNED_PROJ.name, people: [] };
        bucket.people.push(p);
        projMap.set(UNASSIGNED_PROJ.id, bucket);
        continue;
      }
      for (const proj of p.projects) {
        const bucket = projMap.get(proj.id) ?? { id: proj.id, name: proj.name, people: [] };
        if (!bucket.people.some((x) => x.id === p.id)) bucket.people.push(p);
        projMap.set(proj.id, bucket);
      }
    }
    const projects = [...projMap.values()]
      .map((pr) => {
        const withPlan = pr.people.filter((p) => p.hasPlan);
        const daysView = WORK_WEEKDAY_LABELS.map((label, weekday) => {
          const list = withPlan
            .filter((p) => p.weekdays[weekday].ranges.length)
            .map((p) => ({
              id: p.id,
              name: p.name,
              departmentName: p.departmentName,
              ranges: p.weekdays[weekday].ranges,
              hours: p.weekdays[weekday].hours,
            }))
            .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
          return { weekday, label, isToday: weekday === todayWeekday, count: list.length, people: list };
        });
        return {
          id: pr.id,
          name: pr.name,
          peopleCount: pr.people.length,
          plannedCount: withPlan.length,
          totalHours: Math.round(withPlan.reduce((s, p) => s + p.totalHours, 0) * 10) / 10,
          days: daysView,
        };
      })
      .sort((a, b) => {
        if (a.id === UNASSIGNED_PROJ.id) return 1;
        if (b.id === UNASSIGNED_PROJ.id) return -1;
        return a.name.localeCompare(b.name, 'zh');
      });

    const plannedPeople = people.filter((p) => p.hasPlan);
    return {
      todayWeekday,
      todayLabel: weekdayLabel(todayWeekday),
      weekdayLabels: WORK_WEEKDAY_LABELS,
      presets: WORK_SLOT_PRESETS,
      summary: {
        peopleTotal: people.length,
        plannedPeople: plannedPeople.length,
        unplannedPeople: people.length - plannedPeople.length,
        totalSlots: plannedPeople.reduce((s, p) => s + p.totalSlots, 0),
        totalHours: Math.round(plannedPeople.reduce((s, p) => s + p.totalHours, 0) * 10) / 10,
      },
      days,
      people,
      departments,
      projects,
    };
  }
}
