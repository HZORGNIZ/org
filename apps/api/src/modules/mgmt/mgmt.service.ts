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
            departmentId: true,
            department: { select: { id: true, name: true } },
          },
        },
      },
    });
  }

  private clampHours(raw: unknown): number {
    const hours = typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.min(raw, 24)) : 0;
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

  /**
   * 项目到岗：同一日报口径。
   * 跨项目归属：按 ProjectMember.createdAt 切段——加入新项目日起（含当天）记新项目，之前仍记旧项目。
   * 当日无任何成员记录 →「未归属项目」。
   */
  async attendanceByProject(month?: string) {
    const { y, m, label, gte, lt } = this.resolveMonth(month);
    const reports = await this.loadMonthReports(gte, lt);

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
              project: { select: { id: true, name: true } },
            },
            orderBy: [{ createdAt: 'asc' }, { projectId: 'asc' }],
          });

    type Seg = { projectId: string; projectName: string; joinDate: string };
    const segsByUser = new Map<string, Seg[]>();
    for (const row of memberships) {
      const joinDate = fmtBeijingDate(row.createdAt);
      const list = segsByUser.get(row.userId) || [];
      list.push({
        projectId: row.project.id,
        projectName: row.project.name,
        joinDate,
      });
      segsByUser.set(row.userId, list);
    }

    /** 日报日 D：取 joinDate <= D 的最后一条（最新加入且已生效） */
    const resolveProject = (userId: string, date: string): { id: string; name: string } => {
      const segs = segsByUser.get(userId) || [];
      let hit: Seg | null = null;
      for (const s of segs) {
        if (s.joinDate <= date) hit = s;
        else break;
      }
      if (!hit) return UNASSIGNED_PROJ;
      return { id: hit.projectId, name: hit.projectName };
    };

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

      const proj = resolveProject(r.ownerId, date);
      entityMeta.set(proj.id, proj);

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

    return this.finishEntityMonth({ y, m, label, byDate, entityMeta, unassignedId: UNASSIGNED_PROJ.id });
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
}
