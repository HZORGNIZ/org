import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../common/prisma.service';
import { AiLogSenderQueue } from '../integrations/ai-log-sender.queue';
import { AiLogSenderService } from '../integrations/ai-log-sender.service';
import { DailyDigestQueue } from '../integrations/daily-digest.queue';
import { DailyDigestService } from '../integrations/daily-digest.service';
import { DailyGroupSummaryService } from '../integrations/daily-group-summary.service';
import { DingtalkFetchService } from '../integrations/dingtalk-fetch.service';
import { ReportReminderQueue } from '../integrations/report-reminder.queue';
import { ReportReminderService } from '../integrations/report-reminder.service';
import { TaskReminderQueue } from '../integrations/task-reminder.queue';
import { TaskReminderService } from '../integrations/task-reminder.service';
import { WorkRankService } from '../integrations/work-rank.service';
import { AiPbcAdminService } from './ai-pbc-admin.service';

const DIGEST_ENABLED_KEY = 'digest.enabled';
const REPORT_REMINDER_KEY = 'reportReminder.settings';
const TASK_REMINDER_KEY = 'taskReminder.settings';

const TIME_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export type JobFreq = 'daily' | 'weekly' | 'monthly' | 'window';

export type AiJobPatch = {
  enabled?: boolean;
  freq?: JobFreq;
  time?: string;
  weekday?: number; // 0=周日 … 6=周六（工时排名用）
  windowFrom?: string;
  windowTo?: string;
  groupIds?: string[];
  departmentIds?: string[];
  projectIds?: string[];
  template?: string | null;
};

/**
 * AI 管理：聚合现有定时任务 Setting/队列 + AI 提醒群别名池。
 * 写操作尽量复用 integrations 内已有 save*，避免两套调度逻辑。
 */
@Injectable()
export class AiMgmtService {
  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private digestQueue: DailyDigestQueue,
    private digest: DailyDigestService,
    private aiLogQueue: AiLogSenderQueue,
    private aiLog: AiLogSenderService,
    private workRank: WorkRankService,
    private dailySummary: DailyGroupSummaryService,
    private taskReminder: TaskReminderService,
    private taskReminderQueue: TaskReminderQueue,
    private reportReminder: ReportReminderService,
    private reportReminderQueue: ReportReminderQueue,
    private fetch: DingtalkFetchService,
    private pbcAdmin: AiPbcAdminService,
  ) {}

  private assertTime(t?: string, label = '时间') {
    if (t === undefined) return;
    if (!TIME_RE.test(String(t).trim())) throw new BadRequestException(`${label}须为 HH:mm`);
  }

  private hourOf(t: string): number {
    return Number(t.trim().slice(0, 2));
  }

  private windowCron(from: string, to: string): string {
    const a = this.hourOf(from);
    const b = this.hourOf(to);
    if (b < a) throw new BadRequestException('检查窗口结束须不早于开始');
    return `0 ${a}-${b} * * *`;
  }

  private async loadJsonSetting<T>(key: string): Promise<T | null> {
    try {
      const row = await this.prisma.setting.findUnique({ where: { key } });
      return (row?.value as T) ?? null;
    } catch {
      return null;
    }
  }

  private async saveJsonSetting(key: string, value: any) {
    await this.prisma.setting.upsert({
      where: { key },
      create: { key, value } as any,
      update: { value } as any,
    });
  }

  /** 项目群进展：只读汇总 */
  private async projectDigestSummary() {
    const [on, total] = await Promise.all([
      this.prisma.project.count({ where: { archived: false, dailyDigestEnabled: true, dingtalkConversationId: { not: null } } }),
      this.prisma.project.count({ where: { archived: false, dingtalkConversationId: { not: null } } }),
    ]);
    return { enabledCount: on, boundCount: total };
  }

  async listJobs() {
    const [digestSch, digestEn, aiLog, rank, summary, reportCfg, taskCfg, proj, chasePlan, chaseSelf] =
      await Promise.all([
      this.digestQueue.getSchedule(),
      this.loadJsonSetting<{ enabled?: boolean }>(DIGEST_ENABLED_KEY),
      this.aiLogQueue.getSettings(),
      this.workRank.getSettings(),
      this.dailySummary.getSettings(),
      this.loadJsonSetting<{ enabled?: boolean; windowFrom?: string; windowTo?: string }>(REPORT_REMINDER_KEY),
      this.loadJsonSetting<{ enabled?: boolean; windowFrom?: string; windowTo?: string }>(TASK_REMINDER_KEY),
      this.projectDigestSummary(),
      this.pbcAdmin.getChaseSettings('plan'),
      this.pbcAdmin.getChaseSettings('self'),
    ]);

    const reportEnabled =
      typeof reportCfg?.enabled === 'boolean'
        ? reportCfg.enabled
        : this.config.get<string>('REPORT_REMINDER_ENABLED', 'true') === 'true';
    const reportFrom = reportCfg?.windowFrom || '08:00';
    const reportTo = reportCfg?.windowTo || '21:00';

    const taskEnabled =
      typeof taskCfg?.enabled === 'boolean'
        ? taskCfg.enabled
        : this.config.get<string>('TASK_REMINDER_ENABLED', 'true') === 'true';
    const taskFrom = taskCfg?.windowFrom || '08:00';
    const taskTo = taskCfg?.windowTo || '19:00';

    const digestEnabled =
      typeof digestEn?.enabled === 'boolean'
        ? digestEn.enabled
        : this.config.get<string>('DINGTALK_DIGEST_ENABLED', 'true') === 'true';

    return {
      jobs: [
        {
          id: 'digest_dm',
          name: '每日团队进展私聊汇总',
          description: '汇总各项目最近进展，私聊发给负责人',
          editable: true,
          canRun: true,
          freq: 'daily' as JobFreq,
          enabled: digestEnabled,
          time: digestSch.time || '20:00',
          next: digestSch.next,
          target: '负责人私聊',
          source: digestSch.source,
        },
        {
          id: 'daily_summary',
          name: '每日小组小结发群',
          description: '逐项目发任务预期与当日日报交齐情况到绑定群',
          editable: true,
          canRun: true,
          freq: 'daily' as JobFreq,
          enabled: summary.enabled,
          time: summary.time,
          next: summary.next,
          target: '各项目绑定群',
          source: summary.source,
        },
        {
          id: 'work_rank',
          name: '每周工时排名发群',
          description: '全公司本周工时 Top10 发到勾选的 AI 提醒群',
          editable: true,
          canRun: true,
          freq: 'weekly' as JobFreq,
          weekday: 0,
          enabled: rank.enabled,
          time: rank.time,
          next: rank.next,
          target: '指定提醒群',
          groupIds: (rank.groups || []).map((g: any) => g.conversationId),
          groups: rank.groups || [],
          source: rank.source,
        },
        {
          id: 'ai_log',
          name: 'AI 调用日志发送',
          description: '把前一天 DeepSeek 调用日志私聊发给负责人',
          editable: true,
          canRun: true,
          freq: 'daily' as JobFreq,
          enabled: aiLog.enabled,
          time: aiLog.time,
          next: aiLog.next,
          target: '负责人私聊',
          source: aiLog.source,
        },
        {
          id: 'report_reminder',
          name: '日报未写提醒',
          description: '按部门日报规则，在检查窗口内整点催未交日报成员',
          editable: true,
          canRun: true,
          freq: 'window' as JobFreq,
          enabled: reportEnabled,
          windowFrom: reportFrom,
          windowTo: reportTo,
          next: await this.reportReminderQueue.nextRunAt(),
          target: '成员私聊',
          source: reportCfg ? 'db' : 'env',
        },
        {
          id: 'task_reminder',
          name: '任务逾期提醒',
          description: '检查窗口内整点提醒逾期未完成任务的负责人',
          editable: true,
          canRun: true,
          freq: 'window' as JobFreq,
          enabled: taskEnabled,
          windowFrom: taskFrom,
          windowTo: taskTo,
          next: await this.taskReminderQueue.nextRunAt(),
          target: '成员私聊',
          source: taskCfg ? 'db' : 'env',
        },
        {
          id: 'project_digest',
          name: '项目群进展总结',
          description: '各项目在「项目设置」里单独开关与时间；此处只读汇总',
          editable: false,
          canRun: false,
          freq: 'daily' as JobFreq,
          enabled: proj.enabledCount > 0,
          time: null,
          next: null,
          target: '项目绑定群',
          meta: proj,
          source: 'project',
        },
        {
          id: 'pbc_chase_plan',
          name: 'PBC 催填写（发群）',
          description: '按所选部门群/项目群/提醒群，定时发送未填写名单（文案可在 AI管理PBC 定制）',
          editable: true,
          canRun: true,
          freq: 'daily' as JobFreq,
          enabled: chasePlan.enabled,
          time: chasePlan.time,
          next: chasePlan.next,
          target: '部门/项目/提醒群',
          groupIds: chasePlan.conversationIds,
          departmentIds: chasePlan.departmentIds,
          projectIds: chasePlan.projectIds,
          template: chasePlan.template,
          source: chasePlan.source,
        },
        {
          id: 'pbc_chase_self',
          name: 'PBC 催自评（发群）',
          description: '按所选部门群/项目群/提醒群，定时发送未自评名单（月底最后一天起才发；文案可在 AI管理PBC 定制）',
          editable: true,
          canRun: true,
          freq: 'daily' as JobFreq,
          enabled: chaseSelf.enabled,
          time: chaseSelf.time,
          next: chaseSelf.next,
          target: '部门/项目/提醒群',
          groupIds: chaseSelf.conversationIds,
          departmentIds: chaseSelf.departmentIds,
          projectIds: chaseSelf.projectIds,
          template: chaseSelf.template,
          source: chaseSelf.source,
        },
      ],
      presets: [
        { label: '每天 09:00', freq: 'daily', time: '09:00' },
        { label: '每天 12:00', freq: 'daily', time: '12:00' },
        { label: '每天 18:00', freq: 'daily', time: '18:00' },
        { label: '每天 20:00', freq: 'daily', time: '20:00' },
        { label: '每周日 21:00', freq: 'weekly', time: '21:00', weekday: 0 },
        { label: '窗口 08:00-21:00', freq: 'window', windowFrom: '08:00', windowTo: '21:00' },
      ],
    };
  }

  async updateJob(id: string, patch: AiJobPatch) {
    this.assertTime(patch.time);
    this.assertTime(patch.windowFrom, '窗口开始');
    this.assertTime(patch.windowTo, '窗口结束');

    switch (id) {
      case 'digest_dm': {
        if (typeof patch.enabled === 'boolean') {
          await this.saveJsonSetting(DIGEST_ENABLED_KEY, { enabled: patch.enabled });
        }
        if (patch.time) await this.digestQueue.saveScheduleTime(patch.time.trim());
        break;
      }
      case 'daily_summary': {
        if (patch.time) await this.dailySummary.saveScheduleTime(patch.time.trim());
        if (typeof patch.enabled === 'boolean') await this.dailySummary.saveEnabled(patch.enabled);
        break;
      }
      case 'work_rank': {
        if (Array.isArray(patch.groupIds)) await this.workRank.saveGroups(patch.groupIds);
        if (patch.time) await this.workRank.saveScheduleTime(patch.time.trim());
        if (typeof patch.enabled === 'boolean') await this.workRank.saveEnabled(patch.enabled);
        break;
      }
      case 'ai_log': {
        if (patch.time) await this.aiLogQueue.saveScheduleTime(patch.time.trim());
        if (typeof patch.enabled === 'boolean') await this.aiLogQueue.saveEnabled(patch.enabled);
        break;
      }
      case 'report_reminder': {
        const cur =
          (await this.loadJsonSetting<{ enabled?: boolean; windowFrom?: string; windowTo?: string }>(REPORT_REMINDER_KEY)) ||
          {};
        const next = {
          enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled ?? true,
          windowFrom: (patch.windowFrom || cur.windowFrom || '08:00').trim(),
          windowTo: (patch.windowTo || cur.windowTo || '21:00').trim(),
        };
        await this.saveJsonSetting(REPORT_REMINDER_KEY, next);
        if (next.enabled) await this.reportReminderQueue.schedule(this.windowCron(next.windowFrom, next.windowTo));
        else await this.reportReminderQueue.removeSchedule();
        break;
      }
      case 'task_reminder': {
        const cur =
          (await this.loadJsonSetting<{ enabled?: boolean; windowFrom?: string; windowTo?: string }>(TASK_REMINDER_KEY)) ||
          {};
        const next = {
          enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled ?? true,
          windowFrom: (patch.windowFrom || cur.windowFrom || '08:00').trim(),
          windowTo: (patch.windowTo || cur.windowTo || '19:00').trim(),
        };
        await this.saveJsonSetting(TASK_REMINDER_KEY, next);
        if (next.enabled) await this.taskReminderQueue.schedule(this.windowCron(next.windowFrom, next.windowTo));
        else await this.taskReminderQueue.removeSchedule();
        break;
      }
      case 'project_digest':
        throw new BadRequestException('项目群进展总结请在各项目设置中修改');
      case 'pbc_chase_plan':
      case 'pbc_chase_self': {
        const kind = id === 'pbc_chase_self' ? 'self' : 'plan';
        await this.pbcAdmin.saveChaseSettings(kind, {
          enabled: typeof patch.enabled === 'boolean' ? patch.enabled : undefined,
          time: patch.time,
          conversationIds: Array.isArray(patch.groupIds) ? patch.groupIds : undefined,
          departmentIds: Array.isArray(patch.departmentIds) ? patch.departmentIds : undefined,
          projectIds: Array.isArray(patch.projectIds) ? patch.projectIds : undefined,
          template: patch.template === undefined ? undefined : patch.template,
        });
        break;
      }
      default:
        throw new NotFoundException('未知定时任务');
    }
    return this.listJobs();
  }

  async runJob(id: string) {
    switch (id) {
      case 'digest_dm':
        return this.digest.run({ onlyDm: true });
      case 'daily_summary':
        return this.dailySummary.publish({ manual: true });
      case 'work_rank':
        return this.workRank.publish({ manual: true });
      case 'ai_log':
        return this.aiLog.run({ manual: true });
      case 'report_reminder':
        return this.reportReminder.run({ force: true });
      case 'task_reminder':
        return this.taskReminder.run({ force: true });
      case 'pbc_chase_plan':
        return this.pbcAdmin.runScheduledChase('plan', { manual: true });
      case 'pbc_chase_self':
        return this.pbcAdmin.runScheduledChase('self', { manual: true });
      default:
        throw new BadRequestException('该任务不支持立即执行');
    }
  }

  /**
   * 聚合提醒群（全量，不截断）：
   * AiNotifyGroup ∪ 项目绑定（含存档）∪ 部门会议群 ∪ 公司会议默认群 ∪ 工时排名已选 ∪ 消息收件箱已知群
   */
  async listGroups() {
    const [stored, projects, depts, rankIds, inboxGroups, companySetting] = await Promise.all([
      this.prisma.aiNotifyGroup.findMany({ orderBy: { alias: 'asc' } }),
      this.prisma.project.findMany({
        where: { dingtalkConversationId: { not: null }, deletedAt: null },
        select: { id: true, name: true, dingtalkConversationId: true, dingtalkGroupName: true },
      }),
      this.prisma.department.findMany({
        where: { meetingGroupConversationId: { not: null } },
        select: { id: true, name: true, meetingGroupConversationId: true, meetingGroupName: true },
      }),
      this.workRank.loadGroupIds(),
      this.prisma.messageInbox.groupBy({
        by: ['conversationId', 'conversationName'],
        where: { conversationId: { not: null } },
        _max: { receivedAt: true },
      }),
      this.prisma.setting.findUnique({ where: { key: 'meeting.group.company' } }),
    ]);

    const byCid = new Map<
      string,
      {
        conversationId: string;
        alias: string | null;
        displayName: string;
        note: string | null;
        source: string;
        id?: string;
        projectNames: string[];
        departmentNames: string[];
        usedBy: string[];
      }
    >();

    for (const g of stored) {
      byCid.set(g.conversationId, {
        conversationId: g.conversationId,
        alias: g.alias,
        displayName: g.displayName,
        note: g.note,
        source: g.source,
        id: g.id,
        projectNames: [],
        departmentNames: [],
        usedBy: [],
      });
    }

    const ensure = (cid: string, name: string, source: string) => {
      let row = byCid.get(cid);
      if (!row) {
        row = {
          conversationId: cid,
          alias: null,
          displayName: name || cid,
          note: null,
          source,
          projectNames: [],
          departmentNames: [],
          usedBy: [],
        };
        byCid.set(cid, row);
      } else if (!row.displayName || row.displayName === cid) {
        row.displayName = name || row.displayName;
      }
      return row;
    };

    // 消息收件箱：机器人/抓取已见过的群（补全「未绑项目」的群）
    for (const g of inboxGroups) {
      const cid = g.conversationId;
      if (!cid) continue;
      const row = ensure(cid, g.conversationName || cid, 'inbox');
      if (!row.usedBy.includes('群消息')) row.usedBy.push('群消息');
    }

    for (const p of projects) {
      const cid = p.dingtalkConversationId!;
      const row = ensure(cid, p.dingtalkGroupName || p.name, 'project');
      row.projectNames.push(p.name);
      if (!row.usedBy.includes('项目进展/小结')) row.usedBy.push('项目进展/小结');
      // 已绑项目的来源优先标为 project（覆盖纯 inbox）
      if (row.source === 'inbox' || row.source === 'manual') row.source = 'project';
    }
    for (const d of depts) {
      const cid = d.meetingGroupConversationId!;
      const row = ensure(cid, d.meetingGroupName || d.name, 'department');
      row.departmentNames.push(d.name);
      if (!row.usedBy.includes('AI部门群')) row.usedBy.push('AI部门群');
      if (!row.usedBy.includes('部门会议')) row.usedBy.push('部门会议');
      if (row.source === 'inbox') row.source = 'department';
    }
    for (const cid of rankIds) {
      const row = ensure(cid, cid, 'work_rank');
      if (!row.usedBy.includes('工时排名')) row.usedBy.push('工时排名');
    }

    const company = companySetting?.value as { conversationId?: string; name?: string } | null;
    if (company?.conversationId) {
      const row = ensure(company.conversationId, company.name || company.conversationId, 'company');
      if (!row.usedBy.includes('公司会议')) row.usedBy.push('公司会议');
    }

    const groups = [...byCid.values()].sort((a, b) =>
      String(a.alias || a.displayName).localeCompare(String(b.alias || b.displayName), 'zh'),
    );
    return { groups };
  }

  /** 按群名解析钉钉群（唯一命中才返回），供前端「验证并关联」 */
  async resolveGroup(name: string) {
    const query = String(name || '').trim();
    if (!query) throw new BadRequestException('请填写钉钉群名称');
    const r = await this.fetch.resolveGroupByName(query);
    if (!r.ok) {
      const msg =
        r.reason === 'AMBIGUOUS'
          ? '存在多个同名钉钉群，请填写更精确的群名'
          : r.reason === 'NOT_FOUND'
            ? '未找到该钉钉群'
            : '钉钉群校验不可用';
      throw new BadRequestException(msg);
    }
    return { conversationId: r.conversationId, name: r.name };
  }

  async createGroup(data: {
    conversationId?: string;
    groupName?: string;
    alias: string;
    note?: string;
  }) {
    const alias = String(data.alias || '').trim();
    if (!alias) throw new BadRequestException('别名必填');
    if (alias.length > 40) throw new BadRequestException('别名过长');

    let conversationId = String(data.conversationId || '').trim();
    let displayName = String(data.groupName || '').trim();

    // 必须先完成「验证并关联」拿到 conversationId；不再在保存时暗中 resolve
    if (!conversationId) {
      throw new BadRequestException('请先验证并关联钉钉群');
    }
    if (!displayName) displayName = conversationId;

    const dupAlias = await this.prisma.aiNotifyGroup.findUnique({ where: { alias } });
    if (dupAlias) throw new BadRequestException('别名已存在');
    const dupCid = await this.prisma.aiNotifyGroup.findUnique({ where: { conversationId } });
    if (dupCid) throw new BadRequestException('该群已登记，请直接改别名');

    const row = await this.prisma.aiNotifyGroup.create({
      data: { conversationId, alias, displayName, note: data.note?.trim() || null, source: 'manual' },
    });
    return row;
  }

  async updateGroup(id: string, data: { alias?: string; note?: string | null; displayName?: string }) {
    const row = await this.prisma.aiNotifyGroup.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('提醒群不存在');
    const patch: any = {};
    if (data.alias !== undefined) {
      const alias = String(data.alias).trim();
      if (!alias) throw new BadRequestException('别名不能为空');
      const dup = await this.prisma.aiNotifyGroup.findFirst({ where: { alias, NOT: { id } } });
      if (dup) throw new BadRequestException('别名已存在');
      patch.alias = alias;
    }
    if (data.note !== undefined) patch.note = data.note ? String(data.note).trim() : null;
    if (data.displayName !== undefined) patch.displayName = String(data.displayName).trim() || row.displayName;
    return this.prisma.aiNotifyGroup.update({ where: { id }, data: patch });
  }

  /** 仅删除纯登记记录；不拆项目/部门绑定 */
  async deleteGroup(id: string) {
    const row = await this.prisma.aiNotifyGroup.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('提醒群不存在');
    await this.prisma.aiNotifyGroup.delete({ where: { id } });
    return { ok: true };
  }

  /** 给尚未入库的关联群补别名（创建 AiNotifyGroup） */
  async upsertAlias(data: { conversationId: string; alias: string; displayName?: string }) {
    const conversationId = String(data.conversationId || '').trim();
    const alias = String(data.alias || '').trim();
    if (!conversationId || !alias) throw new BadRequestException('conversationId 与别名必填');
    const dupAlias = await this.prisma.aiNotifyGroup.findFirst({
      where: { alias, NOT: { conversationId } },
    });
    if (dupAlias) throw new BadRequestException('别名已存在');
    return this.prisma.aiNotifyGroup.upsert({
      where: { conversationId },
      create: {
        conversationId,
        alias,
        displayName: (data.displayName || alias).trim(),
        source: 'manual',
      },
      update: { alias, displayName: data.displayName?.trim() || undefined },
    });
  }
}
