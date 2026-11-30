import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { NotificationType, Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../common/prisma.service';
import { AiService } from '../ai/ai.service';
import { ReportsService, normalizeHours } from '../reports/reports.service';
import { WorkScheduleService } from '../reports/work-schedule.service';
import { WORK_SLOT_PRESETS, WORK_WEEKDAY_LABELS, fmtMinuteOfDay, slotRangeLabel, slotsHours, weekdayLabel } from '../../common/work-slots';
import { ProjectsService } from '../projects/projects.service';
import { NotificationsService } from '../notifications/notifications.service';
import { TasksService } from '../tasks/tasks.service';
import { KnowledgeService } from '../knowledge/knowledge.service';
import { SopsService } from '../sops/sops.service';
import { DingtalkDmService } from '../integrations/dingtalk-dm.service';
import { DingtalkFetchService } from '../integrations/dingtalk-fetch.service';
import { CurrentUserPayload } from '../../common/current-user.decorator';
import { CN_OFFSET_MS, beijingMondayDate, beijingMondayOf, fmtBeijing, fmtBeijingDate } from '../../common/beijing-time';
import { deptOfProjectAuthority, ledDeptWhere } from '../../common/dept-authority';
import { dailyBodyOf } from '../../common/daily-body';
import { webLink } from '../../common/web-link';

/** Setting 表总闸 key（管理后台开关；缺省=关闭） */
export const AGENT_ENABLED_KEY = 'manager.agent.enabled';
/** 员工档开关 key（管理后台；Setting 里没有这条时按「开」处理，管理员可一键关掉） */
export const AGENT_MEMBER_ENABLED_KEY = 'manager.agent.member.enabled';

/** 可使用管理者档的角色（总闸是第一道，角色是第二道） */
const MANAGER_ROLES = new Set(['ADMIN', 'DEPT_LEADER', 'PROJECT_LEADER']);

/** 公司群固定名（用户口径：「发到公司群」就是这一个；仅管理员/部门负责人可用，项目负责人只发自己项目群） */
export const COMPANY_GROUP_NAME = '杭州红蛛科技有限公司';

/** 项目 PUSH 群固定名（预约创建/审批结果自动推送到这里，团队同步老师的会议安排） */
export const PUSH_GROUP_NAME = '项目PUSH';

/**
 * 员工档可用的只读工具：只查自己 + 查全员可见的沉淀（知识库/SOP 走各自模块的可见性口径）
 * 任何「看别人进度」的工具都不放开，避免放开入口等于放开数据
 * list_meetings 对非管理员已按 owner/参会/材料上传人自收敛，成员用它只能查到「自己的会议」，安全
 * my_ranking/my_work_schedule 只回「我是第几名 / 共几人」与自己的排班，不含任何他人姓名与数值
 * owner_availability/owner_agenda/owner_bookings：约时间机器人专用，只查机器人绑定的那一位老师（老板本人授权公开的空档）
 */
const MEMBER_TOOLS = new Set([
  'my_tasks',
  'my_today',
  'search_knowledge',
  'search_sop',
  'list_meetings',
  'my_ranking',
  'my_work_schedule',
  'owner_availability',
  'owner_agenda',
  'owner_bookings',
  'my_schedule',
  // 项目 AI 员工三件套：只在项目页上下文里可用，数据严格按项目收敛（文件/在线文档/成员日报），成员档也放行
  'project_files',
  'read_project_doc',
  'project_reports',
]);
/** 员工档可用的动作：只能改自己的任务/交自己的日报周报/安排自己的工作时间/管自己的日程；会议、催办、下发、广播一律不给 */
const MEMBER_ACTIONS = new Set(['TASK_PATCH', 'DAILY_SUBMIT', 'WEEKLY_SUBMIT', 'WORK_SCHEDULE_SET', 'BOOKING_CREATE', 'TIME_SLOT_SET', 'BOOKING_DECIDE', 'EVENT_CREATE', 'EVENT_DELETE']);

/** 允许的动作类型：后端只生成计划，执行由前端确认后调现有接口或 /agent 执行路由（建任务/催逾期/广播通知均走后者，需叠加通知副作用） */
const ACTION_KINDS = new Set([
  'MEETING_CREATE',
  'MEETING_PUBLISH',
  'MEETING_NOTIFY',
  'WEEKLY_SEND_GROUP',
  'WEEKLY_CHASE',
  'TASK_CREATE',
  'TASK_PATCH',
  'OVERDUE_CHASE',
  'NOTIFY_BROADCAST',
  'DAILY_SUBMIT',
  'WEEKLY_SUBMIT',
  'WORK_SCHEDULE_SET',
  'DAILY_CHASE',
  'RISK_ALERT',
  'BOOKING_SLOT_PICK',
  'BOOKING_AVAIL_GRID',
  'BOOKING_CREATE',
  'TIME_SLOT_SET',
  'BOOKING_DECIDE',
  'EVENT_CREATE',
  'EVENT_DELETE',
]);

// ---- 专属机器人注册表 ----
// 每个机器人 = 人设提示词（PROMPTS.md 独立块）+ 只读工具白名单 + 动作白名单；
// tools/actions 为 null 表示不额外收敛（沿用档位 tier 的既有白名单）。催办/通知类对外发言的机器人仅管理者档可见。

export interface AgentBotDef {
  key: string;
  name: string;
  /** 头像占位字（1 个汉字，前端圆形头像里显示） */
  short: string;
  /** 一句话简介（头像下方/开场白里展示） */
  desc: string;
  /** 切到该机器人时的开场白（前端空会话时展示，不走大模型） */
  greeting: string;
  /** 输入框占位文案 */
  placeholder: string;
  /** 仅管理者档可见（员工档不出现该机器人） */
  managersOnly?: boolean;
  /** PROMPTS.md 里的提示词块名 */
  prompt: string;
  /** 约时间机器人专用：被约老师的账号姓名（运行时解析成 userId，工具只查此人、动作只写此人日程） */
  ownerName?: string;
  tools: Set<string> | null;
  actions: Set<string> | null;
}

export const AGENT_BOTS: AgentBotDef[] = [
  // ---- 我的助理：成员唯一日常助手（写日报/查待办/管日程）；tools/actions 为 null=沿用档位白名单，
  //      管理者档自动获得催办/风险/通知等全部能力（不再单设催办/通知机器人） ----
  {
    key: 'assistant',
    name: '我的助理',
    short: '助',
    desc: '一人一个的全能助理：智能写日报周报、查我的任务待办、管我的日程与可约时间；管理者档还带项目风险扫描、催日报周报、会议通知',
    greeting: '嗨，想进来做什么？写日报、查任务、约老师时间、扫项目风险，直接说或点上面的卡片。',
    placeholder: '说需求，或点上面的卡片…',
    prompt: 'manager.agent',
    tools: null,
    actions: null,
  },
  // ---- 约时间：合并版（原约书书老师/约杨老师二合一）。进门先问约谁；
  //      ownerName 由 chat() 从对话里动态识别（detectBookingOwner）或老师本人自动绑定，见 botRun 拷贝逻辑 ----
  {
    key: 'booking',
    name: '约时间',
    short: '约',
    desc: '约书书老师或杨力老师的时间：先问约谁，再查 TA 的开放可约时段、发预约（老师钉钉确认）；老师本人可登记可约时间、审批预约',
    greeting:
      '想约书书老师还是杨力老师？告诉我约谁、大概日期时长和事由，我先查 TA 的开放可约时段再帮你发预约（老师会在钉钉收到确认请求）。\n老师本人也可以直接说「周三下午 2 点后有空」，我帮你记进可约时间；有人约你时我会先向你汇报。',
    placeholder: '约书书老师/杨老师：日期+时长+事由…',
    ownerName: undefined,
    prompt: 'manager.bot.schedule',
    tools: new Set(['owner_availability', 'owner_agenda', 'owner_bookings', 'my_tasks', 'my_today', 'my_work_schedule']),
    actions: new Set(['BOOKING_SLOT_PICK', 'BOOKING_AVAIL_GRID', 'BOOKING_CREATE', 'TIME_SLOT_SET', 'BOOKING_DECIDE']),
  },
];

const BOT_KEYS = new Set(AGENT_BOTS.map((b) => b.key));

/** 旧版机器人 key → 新 key 映射（收敛后历史会话/旧前端照常工作）；老师分身已下线，旧 twin key 回落到「我的助理」 */
const LEGACY_BOT_MAP: Record<string, string> = {
  general: 'assistant',
  project: 'assistant',
  daily: 'assistant',
  meeting: 'assistant',
  chase: 'assistant',
  notice: 'assistant',
  myday: 'assistant',
  shushu: 'booking',
  yangli: 'booking',
  'twin-shushu': 'assistant',
  'twin-yangli': 'assistant',
};

/** 校验机器人 key：非法/为空回落「我的助理」；旧版 key 走映射（历史会话无缝迁移） */
function normBotKey(raw: unknown): string {
  const k = String(raw ?? '').trim();
  if (BOT_KEYS.has(k)) return k;
  return LEGACY_BOT_MAP[k] ?? 'assistant';
}

/** 合并版约时间：从对话文本里识别要约哪位老师（舒舒/书书→书书；杨力/杨老师/杨丽→杨力） */
function detectBookingOwner(text: string): string | null {
  const t = String(text ?? '');
  if (/书书|舒舒|shushu/i.test(t)) return '书书';
  if (/杨力|杨老师|杨丽|yangli/i.test(t)) return '杨力';
  return null;
}

/** 明确想约老师/问老师空档的意图（配合 detectBookingOwner：提到老师名 + 约/预约/有空语义才切换） */
const BOOKING_INTENT_RE = /约(一?下|个|时间)?[，、必得能要先]?|预约|什么时候(有)?空|有空吗|空档/;
/** 误伤护栏：提到老师但「约」是别的意思（约稿/合约/条约/特约等）不切约时间流程 */
const BOOKING_NEGATIVE_RE = /约稿|合约|条约|特约|签署|签.{0,3}合同/;

/** 当前档位可见的机器人清单（config 返回给前端渲染头像栏）；scheduleOwner=约时间机器人绑定的老师名 */
function botsForTier(tier: string) {
  return AGENT_BOTS.filter((b) => !b.managersOnly || tier === 'manager').map((b) => ({
    key: b.key,
    name: b.name,
    short: b.short,
    desc: b.desc,
    greeting: b.greeting,
    placeholder: b.placeholder,
    scheduleOwner: b.ownerName ?? null,
  }));
}

/** 任务状态中文（确认卡要显示「从什么改成什么」，不能让用户自己翻译枚举值） */
const STATUS_CN: Record<string, string> = { TODO: '未开始', IN_PROGRESS: '进行中', DONE: '已完成' };

/** 模型可见的对话轮次上限（超出截断：保留最近 16 条） */
const MAX_HISTORY = 16;
/** 对话循环最多执行几轮工具 */
const MAX_TOOL_ROUNDS = 5;

const truncate = (s: string, n = 120) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** 归一化名称：去空白/常见标点，用于项目名/人名/群名的模糊匹配 */
function normName(s: unknown): string {
  return String(s ?? '')
    .trim()
    .replace(/[\s（）()【】\[\]「」]/g, '');
}

@Injectable()
export class AgentService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AgentService.name);

  /** 会前提醒扫描器：每 10 分钟跑一次，CONFIRMED 预约开始前 2 小时私聊提醒发起人（remindedAt 防重） */
  private reminderTimer: ReturnType<typeof setInterval> | null = null;
  private reminderRunning = false;
  onModuleInit() {
    // 首次延迟 1 分钟再跑，避开容器启动高峰
    this.reminderTimer = setInterval(() => void this.scanBookingReminders(), 10 * 60 * 1000);
    setTimeout(() => void this.scanBookingReminders(), 60 * 1000);
  }
  onModuleDestroy() {
    if (this.reminderTimer) clearInterval(this.reminderTimer);
  }

  private async scanBookingReminders() {
    if (this.reminderRunning) return;
    this.reminderRunning = true;
    try {
      const now = Date.now();
      // 窗口 [now+1.5h, now+2.5h]：容忍 10 分钟扫描间隔的漂移，remindedAt 保证只发一次
      const rows = await this.prisma.meetingBooking.findMany({
        where: {
          status: 'CONFIRMED',
          remindedAt: null,
          startAt: { gte: new Date(now + 90 * 60000), lte: new Date(now + 150 * 60000) },
        },
        take: 50,
        select: {
          id: true,
          title: true,
          note: true,
          startAt: true,
          endAt: true,
          owner: { select: { name: true } },
          requester: { select: { id: true, name: true, phone: true } },
        },
      });
      for (const b of rows) {
        try {
          const target = await this.dm.resolveTarget(b.requester);
          const isProjectTalk = /项目|project/i.test(`${b.title} ${b.note ?? ''}`);
          await this.dm.sendDm(
            target.to,
            `【沟通即将开始】你与 ${b.owner.name}老师 约的沟通（${b.title}）将于 ${fmtBeijing(b.startAt).slice(11, 16)} 开始。${
              isProjectTalk ? '请提前准备好项目材料（进展、问题、数据等）。' : ''
            }`,
          );
        } catch (e: any) {
          this.logger.warn(`会前提醒发送失败（booking=${b.id}）：${e?.message ?? e}`);
        }
        await this.prisma.meetingBooking.update({ where: { id: b.id }, data: { remindedAt: new Date() } });
      }
    } catch (e: any) {
      this.logger.warn(`会前提醒扫描异常：${e?.message ?? e}`);
    } finally {
      this.reminderRunning = false;
    }
  }

  constructor(
    private prisma: PrismaService,
    private ai: AiService,
    private reports: ReportsService,
    private projects: ProjectsService,
    private notifications: NotificationsService,
    private tasks: TasksService,
    private knowledge: KnowledgeService,
    private sops: SopsService,
    private dm: DingtalkDmService,
    private dingtalkFetch: DingtalkFetchService,
    private workSchedule: WorkScheduleService,
  ) {}

  // ---- 开关与可见性 ----

  async isEnabled(): Promise<boolean> {
    const row = await this.prisma.setting.findUnique({ where: { key: AGENT_ENABLED_KEY } });
    return (row?.value as { enabled?: unknown } | undefined)?.enabled === true;
  }

  /** 员工档：没配过 Setting 按「开」处理（产品决定：普通员工也能问自己的进度） */
  async isMemberEnabled(): Promise<boolean> {
    const row = await this.prisma.setting.findUnique({ where: { key: AGENT_MEMBER_ENABLED_KEY } });
    if (!row) return true;
    return (row?.value as { enabled?: unknown } | undefined)?.enabled !== false;
  }

  /**
   * visible = 总闸开 ∧（管理者 ∨ 员工档开）
   * tier：manager=全能力；member=只查自己 + 沉淀检索 + 自己的日报/待办；none=不可见
   * 前端渲染与 /agent/* 全部共用这一个口径，不允许前端自己判角色
   */
  async config(me: CurrentUserPayload) {
    const [enabled, memberEnabled] = await Promise.all([this.isEnabled(), this.isMemberEnabled()]);
    const manager = MANAGER_ROLES.has(me.role);
    const tier = manager ? 'manager' : memberEnabled ? 'member' : 'none';
    // 引导词分档：管理员/部门负责人=全站视角，项目负责人=本项目视角，其余=员工视角
    const bucket =
      me.role === 'ADMIN' || me.role === 'DEPT_LEADER' ? 'org' : me.role === 'PROJECT_LEADER' ? 'project' : 'member';
    return { enabled, memberEnabled, manager, tier, bucket, visible: enabled && tier !== 'none', bots: botsForTier(tier) };
  }

  async saveEnabled(enabled: boolean) {
    await this.prisma.setting.upsert({
      where: { key: AGENT_ENABLED_KEY },
      create: { key: AGENT_ENABLED_KEY, value: { enabled } } as any,
      update: { value: { enabled } } as any,
    });
    return { ok: true, enabled };
  }

  async saveMemberEnabled(enabled: boolean) {
    await this.prisma.setting.upsert({
      where: { key: AGENT_MEMBER_ENABLED_KEY },
      create: { key: AGENT_MEMBER_ENABLED_KEY, value: { enabled } } as any,
      update: { value: { enabled } } as any,
    });
    return { ok: true, memberEnabled: enabled };
  }

  /** 可见即可用；返回档位供工具/动作白名单收口 */
  private async assertVisible(me: CurrentUserPayload): Promise<string> {
    const cfg = await this.config(me);
    if (!cfg.visible) throw new ForbiddenException('小助手未开启（后台总闸或员工档已关闭）');
    return cfg.tier;
  }

  /**
   * 带副作用的执行路由（催办/下发/发群/广播）必须管理者档
   * —— 放开员工档只是放开「问」，绝不等于放开「对外发言」；前端不给按钮不算防住
   */
  private async assertManager(me: CurrentUserPayload) {
    const tier = await this.assertVisible(me);
    if (tier !== 'manager') throw new ForbiddenException('该操作只对项目/部门负责人开放');
  }

  // ---- 对话主循环 ----

  async chat(
    me: CurrentUserPayload,
    body: {
      messages?: { role?: string; content?: string }[];
      pageContext?: { projectId?: string; projectName?: string; route?: string };
      bot?: string;
    },
  ) {
    const tier = await this.assertVisible(me);
    if (!this.ai.enabled) return { reply: '大模型尚未配置（AI_API_KEY），暂时无法使用对话助手。', action: null, toolTrace: [], links: [] };

    // 专属机器人：非法 key/未传 → 万能管家；仅管理者档的机器人对员工档降级为万能管家（前端根本不展示入口，这里是兜底）
    const botKey = normBotKey(body?.bot);
    let bot = AGENT_BOTS.find((b) => b.key === botKey)!;
    if (bot.managersOnly && tier !== 'manager') bot = AGENT_BOTS[0];

    // 规整历史：只保留 user/assistant 文本，截最近 MAX_HISTORY 条
    const flat = (body.messages ?? [])
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && String(m.content ?? '').trim())
      .slice(-MAX_HISTORY)
      .map((m) => ({ role: m.role as 'user' | 'assistant', content: String(m.content).slice(0, 3000) }));
    if (!flat.length || flat[flat.length - 1].role !== 'user') {
      throw new BadRequestException('请以一条用户消息结束对话');
    }

    // 合并版约时间：从本次消息与历史里识别要约哪位老师；老师本人没提名字时自动绑定自己（用 bot 管自己的可约时间/审批预约）
    // 「我的助理」里说「帮我约杨老师…」也直接切到约时间流程（不用让用户手动换机器人）；提到老师但「约」是别的意思（约稿/合约）不切
    let botRun = bot;
    const joinedText = flat.map((m) => m.content).join('\n');
    if (bot.key === 'booking') {
      const ownerTarget =
        detectBookingOwner(joinedText) ??
        (/(书书|舒舒)/.test(me.name) ? '书书' : /(杨力|杨老师|杨丽)/.test(me.name) ? '杨力' : null);
      if (ownerTarget) botRun = { ...bot, ownerName: ownerTarget };
    } else if (detectBookingOwner(joinedText) && BOOKING_INTENT_RE.test(joinedText) && !BOOKING_NEGATIVE_RE.test(joinedText)) {
      const bookingBot = AGENT_BOTS.find((b) => b.key === 'booking')!;
      botRun = { ...bookingBot, ownerName: detectBookingOwner(joinedText)! };
    }

    const scope: any = await this.buildScope(me, tier);
    // 项目 AI 员工：当前页面带项目 id 时校验可见性并挂到 scope，供档案注入与项目工具缺省定位
    if (body.pageContext?.projectId) {
      const pj = await this.prisma.project.findFirst({
        where: { id: body.pageContext.projectId, deletedAt: null },
        select: { id: true, name: true, confidential: true },
      });
      if (pj && (await this.canSeeProject(me, pj))) scope.pageProject = pj;
    }
    const toolTrace: { tool: string; args: any }[] = [];
    const resultCache = new Map<string, string>();
    // 工具结果里夹带的 links 是给前端渲染的可点跳转：不进入模型上下文（省 token，也避免模型把内部 id 写进回答）
    const links: { label: string; to: string }[] = [];
    const linkSeen = new Set<string>();
    const archivedNames = scope.projects.filter((p: any) => p.archived).map((p: any) => p.name);
    // 附加上下文块：随每轮 prompt 的 contextNote 变量注入（会话级不变）
    const ctxBlock = [
      `【当前时间（北京）】${fmtBeijing(new Date())}（今天=${beijingMondayDate(new Date()).slice(0, 10)} 所在周为本周）`,
      `【我】${me.name}（角色 ${me.role}${me.departmentId ? `，部门id ${me.departmentId}` : ''}）`,
      // 归档≠删除：历史进展/任务仍在库里，单独列出来让模型知道“老项目也能查”
      `【我的可见项目】${
        JSON.stringify(scope.projects.filter((p: any) => !p.archived).map((p: any) => p.name))
      }${archivedNames.length ? `；已归档项目（一样可查，回答时请标注「已归档」）=${JSON.stringify(archivedNames)}` : ''}`,
      tier === 'member'
        ? `【你的能力范围（普通成员档）】只能用这些只读工具：${JSON.stringify([...MEMBER_TOOLS])}；只能发起这些动作：${JSON.stringify(
            [...MEMBER_ACTIONS],
          )}。其余（看别人的进度/日报周报情况、催办、下发任务给别人、发起或发布会议、发群通知）一律不开放，用户提及时直接说明没有权限并建议他找负责人，不要承诺自己能做。你只能用 list_meetings 查自己参与的会议，不能替别人发起会议。公司排名与工时情况只看自己的：my_ranking 只返回你自己的名次与总人数（看不到别人的名单），my_work_schedule/WORK_SCHEDULE_SET 也只管你自己。`
        : '',
      body.pageContext?.projectId || body.pageContext?.projectName
        ? `【当前页面项目】${body.pageContext.projectName ?? ''}（id=${body.pageContext.projectId ?? '未提供'}）——用户说「这个项目」时指它`
        : '',
      // 项目 AI 员工：档案块（信息/任务/文件/在线文档/今日日报），每轮 prompt 随 contextNote 注入
      scope.pageProject ? await this.buildProjectDossier(me, scope.pageProject) : '',
      `【动作目标备选清单】人名=${JSON.stringify(scope.members.map((m: any) => m.name))}；群名=${JSON.stringify(
        scope.groups.map((g: any) => g.groupName),
      )}${
        scope.groups.some((g: any) => g.isCompany)
          ? `（其中「${COMPANY_GROUP_NAME}」是公司群：用户说“发公司群/公司大群/大群/全员群”就选它；其余群为项目群）`
          : '（当前未解析到公司群，只能发项目群）'
      }；我的未发布/待召开会议=${JSON.stringify(scope.meetings)}`,
      // 专属机器人：能力边界写进上下文，模型不越界承诺；工具/动作白名单另在 runTool/buildAction 硬拦截
      // （botRun 可能已从「我的助理」动态切换成约时间流程，判断与文案都用 botRun）
      botRun.key !== 'assistant'
        ? `【当前专属机器人】${botRun.name}（${botRun.desc}）。你只能扮演它：只允许用它的工具与动作，用户提超出范围的需求时简短说明并建议切回「我的助理」，绝不承诺自己做不到的事。`
        : '',
      // 约时间机器人（合并版）：botRun 带动态识别的被约老师；没识别到时上下文会指导模型先问约谁
      botRun.key === 'booking' ? await this.buildScheduleBotContext(me, botRun) : '',
    ]
      .filter(Boolean)
      .join('\n');

    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const extraMessages = [...flat];
      if (toolTrace.length) {
        // 把本轮工具结果回填进对话：assistant 声明去查、user 给出结果 JSON
        extraMessages.push({ role: 'assistant', content: `（正在执行工具 ${toolTrace[toolTrace.length - 1].tool}）` });
        extraMessages.push({ role: 'user', content: `工具结果：${resultCache.get(this.traceKey(toolTrace[toolTrace.length - 1])) ?? '{}'}` });
      }
      const out = await this.ai.generateJson<{
        thought?: string;
        tool?: string;
        args?: any;
        reply?: string;
        action?: any;
      }>(
        botRun.prompt,
        { contextNote: ctxBlock },
        { extraMessages, temperature: 0.2 },
      );
      if (!out) return { reply: '模型暂时没有返回内容，请稍后重试，或者换个问法。', action: null, toolTrace, links };

      const toolName = String(out.tool ?? '').trim();
      if (toolName && round < MAX_TOOL_ROUNDS) {
        const args = out.args ?? {};
        const key = this.traceKey({ tool: toolName, args });
        let result = resultCache.get(key);
        if (!result) {
          const raw = await this.runTool(me, scope, toolName, args, tier, botRun);
          const ro = raw && typeof raw === 'object' && !Array.isArray(raw) ? ({ ...(raw as any) } as any) : { data: raw };
          if (Array.isArray(ro.links)) {
            for (const l of ro.links) {
              const to = String((l as any)?.to ?? '');
              if (!to || linkSeen.has(to)) continue;
              linkSeen.add(to);
              links.push({ label: String((l as any)?.label ?? '查看'), to });
            }
            delete ro.links;
          }
          result = JSON.stringify(ro);
          resultCache.set(key, result);
          toolTrace.push({ tool: toolName, args });
        }
        continue;
      }

      const reply = String(out.reply ?? '').trim() || '（模型未给出答复，请补充更多信息后重试）';
      const action = out.action ? await this.buildAction(me, scope, out.action, tier, botRun) : null;
      if (out.action && !action) {
        // 动作参数解析失败：降级为文字提示，让模型下一轮向用户追问
        return { reply: `${reply}\n\n（我尝试生成的操作计划信息不完整或无权限，已暂停，请补充或修正后重试）`, action: null, toolTrace, links };
      }
      return { reply, action, toolTrace, links };
    }
    return { reply: '这轮查询步骤太多，我先停一下；请把问题拆细一点再问我。', action: null, toolTrace, links };
  }

  private traceKey(t: { tool: string; args: any }) {
    return `${t.tool}:${JSON.stringify(t.args ?? {})}`;
  }

  // ---- 可见范围（模型只见名称；id 一律后端解析） ----

  private async buildScope(me: CurrentUserPayload, tier = 'manager') {
    const isMemberTier = tier === 'member';
    const isAdmin = me.role === Role.ADMIN;
    // 归档项目也要能问：归档只是不再排在前面，历史进展/任务都还在，查不到反而让人以为数据丢了
    const perm: Prisma.ProjectWhereInput = isAdmin
      ? {}
      : {
          OR: [
            { ownerId: me.id },
            { members: { some: { userId: me.id } } },
            { departments: deptOfProjectAuthority(me.id) },
          ],
        };
    const pSelect = { id: true, name: true, status: true, confidential: true, ownerId: true, dingtalkGroupName: true } as const;
    const [activeRows, archivedRows] = await Promise.all([
      this.prisma.project.findMany({ where: { deletedAt: null, archived: false, ...perm }, select: pSelect, orderBy: { updatedAt: 'desc' }, take: 120 }),
      // 归档项目都是旧的，跟活跃项目挤同一个 updatedAt 倒序名额会被挤掉，所以单独取一批
      this.prisma.project.findMany({ where: { deletedAt: null, archived: true, ...perm }, select: pSelect, orderBy: { updatedAt: 'desc' }, take: 40 }),
    ]);
    const projects = [
      ...activeRows.map((p) => ({ ...p, archived: false })),
      ...archivedRows.map((p) => ({ ...p, archived: true })),
    ];
    // 员工档：不把其他人的名字和群名交给模型——模型拿不到对象名，就构造不出「发给谁/发到哪个群」的意图
    if (isMemberTier) {
      return {
        isAdmin: false,
        projects,
        members: [{ id: me.id, name: me.name, dept: '' }],
        groups: [] as { conversationId: string; groupName: string; projectIds: string[]; projectNames: string[] }[],
        meetings: [] as { id: string; title: string; status: string; startAt: string }[],
      };
    }
    const visible = await this.reports.visibleOwnerIds(me);
    const users = visible.all
      ? await this.prisma.user.findMany({
          where: { active: true },
          select: { id: true, name: true, department: { select: { name: true } } },
          orderBy: { name: 'asc' },
          take: 300,
        })
      : await this.prisma.user.findMany({
          where: { id: { in: visible.ids }, active: true },
          select: { id: true, name: true, department: { select: { name: true } } },
          orderBy: { name: 'asc' },
        });
    const groups = new Map<
      string,
      { conversationId: string; groupName: string; projectIds: string[]; projectNames: string[]; isCompany?: boolean }
    >();
    const projWithGroup = await this.prisma.project.findMany({
      where: {
        deletedAt: null,
        dingtalkConversationId: { not: null },
        ...(isAdmin ? {} : { id: { in: projects.map((p) => p.id) } }),
      },
      select: { id: true, name: true, dingtalkConversationId: true, dingtalkGroupName: true },
    });
    for (const p of projWithGroup) {
      if (!p.dingtalkConversationId) continue;
      const cur = groups.get(p.dingtalkConversationId);
      if (cur) {
        cur.projectIds.push(p.id);
        cur.projectNames.push(p.name);
      } else {
        groups.set(p.dingtalkConversationId, {
          conversationId: p.dingtalkConversationId,
          groupName: p.dingtalkGroupName ?? p.dingtalkConversationId,
          projectIds: [p.id],
          projectNames: [p.name],
        });
      }
    }
    // 公司群（固定名「杭州红蛛科技有限公司」）：仅管理员/部门负责人可发，项目负责人只发自己项目群
    // projectIds 取可见项目全集，让逾期催办/日报催办能按项目把人归到公司群，而不是把全公司名单无差别塞进去
    if (me.role === Role.ADMIN || me.role === Role.DEPT_LEADER) {
      const company = await this.resolveCompanyGroup();
      if (company) {
        const allIds = projects.map((p) => p.id);
        const allNames = projects.map((p) => p.name);
        const cur = groups.get(company.conversationId);
        if (cur) {
          cur.isCompany = true;
          cur.projectIds = allIds;
          cur.projectNames = allNames;
          cur.groupName = COMPANY_GROUP_NAME;
        } else {
          groups.set(company.conversationId, {
            conversationId: company.conversationId,
            groupName: COMPANY_GROUP_NAME,
            projectIds: allIds,
            projectNames: allNames,
            isCompany: true,
          });
        }
      }
    }
    const meetings = await this.prisma.meeting.findMany({
      where: { deletedAt: null, ownerId: me.id, status: { in: ['DRAFT', 'SCHEDULED'] } },
      select: { id: true, title: true, status: true, startAt: true },
      orderBy: { startAt: 'desc' },
      take: 20,
    });
    return {
      isAdmin,
      projects,
      members: users.map((u) => ({ id: u.id, name: u.name, dept: u.department?.name ?? '' })),
      groups: [...groups.values()],
      meetings: meetings.map((m) => ({ id: m.id, title: m.title, status: m.status, startAt: fmtBeijing(m.startAt) })),
    };
  }

  /** 唯一命中→返回候选；歧义/未命中→返回带提示的 Error（调用方转成工具错误信息或动作降级） */
  private matchOne<T>(cands: T[], pick: (t: T) => string, input: unknown): T | Error {
    const n = normName(input);
    if (!n) return new Error('名称为空');
    let hits = cands.filter((c) => normName(pick(c)) === n);
    if (!hits.length) hits = cands.filter((c) => normName(pick(c)).includes(n) || n.includes(normName(pick(c))));
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return new Error(`「${input}」匹配到多个对象，请让用户明确是哪一个`);
    return new Error(`「${input}」不在你的可见范围内（可能名称不对或无权访问）`);
  }

  /**
   * 公司群 conversationId 解析（按固定群名走 dws 查一次，内存缓存 10 分钟）
   * - 查不到（dws 未启用/未登录/群改名）时返回 null，调用方当“公司群不可用”处理，不阻塞对话
   * - 失败也缓存，避免每轮对话都去跑一次 dws 命令
   */
  private companyGroupCache: { at: number; value: { conversationId: string; name: string } | null } | null = null;
  private async resolveCompanyGroup(): Promise<{ conversationId: string; name: string } | null> {
    const now = Date.now();
    if (this.companyGroupCache && now - this.companyGroupCache.at < 10 * 60 * 1000) return this.companyGroupCache.value;
    let value: { conversationId: string; name: string } | null = null;
    try {
      const r = await this.dingtalkFetch.resolveGroupByName(COMPANY_GROUP_NAME);
      if (r.ok) value = { conversationId: r.conversationId, name: r.name || COMPANY_GROUP_NAME };
      else this.logger.warn(`公司群「${COMPANY_GROUP_NAME}」解析失败：${r.reason}`);
    } catch (e: any) {
      this.logger.warn(`公司群「${COMPANY_GROUP_NAME}」解析异常：${e?.message ?? e}`);
    }
    this.companyGroupCache = { at: now, value };
    return value;
  }

  /** 项目 PUSH 群缓存（预约创建/审批结果推送目标；查不到返回 null 不阻塞业务） */
  private pushGroupCache: { at: number; value: { conversationId: string; name: string } | null } | null = null;
  private async resolvePushGroup(): Promise<{ conversationId: string; name: string } | null> {
    const now = Date.now();
    if (this.pushGroupCache && now - this.pushGroupCache.at < 10 * 60 * 1000) return this.pushGroupCache.value;
    let value: { conversationId: string; name: string } | null = null;
    for (const name of [PUSH_GROUP_NAME, `${PUSH_GROUP_NAME}群`]) {
      try {
        const r = await this.dingtalkFetch.resolveGroupByName(name);
        if (r.ok) {
          value = { conversationId: r.conversationId, name: r.name || name };
          break;
        }
        this.logger.warn(`项目PUSH群「${name}」解析失败：${r.reason}`);
      } catch (e: any) {
        this.logger.warn(`项目PUSH群「${name}」解析异常：${e?.message ?? e}`);
      }
    }
    this.pushGroupCache = { at: now, value };
    return value;
  }

  private resolveProject(scope: any, name: unknown) {
    return this.matchOne<any>(scope.projects, (p) => p.name, name);
  }

  private resolveMeeting(scope: any, title: unknown) {
    return this.matchOne<any>(scope.meetings, (m) => m.title, title);
  }

  private resolveGroup(scope: any, name: unknown) {
    // 「公司群/公司大群/大群」是用户口语，直接指向固定公司群（群名固定，不必让模型记住全名）
    const n = normName(name);
    if (/^(公司群|公司大群|大群|全公司群|全体群|全员群|公司)$/.test(n)) {
      const company = (scope.groups ?? []).find((g: any) => g.isCompany);
      if (company) return company;
      return new Error(`公司群「${COMPANY_GROUP_NAME}」暂时没解析到（钉钉未登录或群名变更），请改用具体项目群`);
    }
    return this.matchOne<any>(scope.groups, (g) => g.groupName, name);
  }

  // ---- 只读工具执行 ----

  private async runTool(me: CurrentUserPayload, scope: any, tool: string, args: any, tier = 'manager', bot?: AgentBotDef): Promise<unknown> {
    // 档位白名单硬拦截：前端不给按钮不算防住，模型乱承诺也不能真查到别人的数据
    if (tier === 'member' && !MEMBER_TOOLS.has(tool)) {
      return { error: '这个查询只对项目/部门负责人开放，你当前是普通成员档' };
    }
    // 专属机器人工具白名单：只查不动/专管一事的机器人不放行界外工具
    if (bot?.tools && !bot.tools.has(tool)) {
      return { error: `「${bot.name}」不提供这个查询（可用：${[...bot.tools].join('、')}）；如需要请切换「万能管家」` };
    }
    try {
      switch (tool) {
        case 'list_projects':
          return await this.toolListProjects(scope);
        case 'project_progress':
          return await this.toolProjectProgress(me, scope, args);
        case 'project_risks':
          return await this.toolProjectRisks(scope, args);
        case 'project_tasks':
          return await this.toolProjectTasks(scope, args);
        case 'project_weekly':
          return await this.toolProjectWeekly(me, scope, args);
        case 'list_meetings':
          return await this.toolListMeetings(me, scope, args);
        case 'group_options':
          return { groups: scope.groups.map((g: any) => g.groupName) };
        case 'weekly_status':
          return await this.toolWeeklyStatus(me, args);
        case 'daily_status':
          return await this.toolDailyStatus(me, scope, args);
        case 'overdue_tasks':
          return await this.toolOverdueTasks(me, scope, args);
        case 'my_today':
          return await this.toolMyToday(me);
        case 'my_tasks':
          return await this.toolMyTasks(me);
        case 'search_knowledge':
          return await this.toolSearchKnowledge(me, args);
        case 'search_sop':
          return await this.toolSearchSop(args);
        case 'project_files':
          return await this.toolProjectFiles(me, scope, args);
        case 'read_project_doc':
          return await this.toolReadProjectDoc(me, scope, args);
        case 'project_reports':
          return await this.toolProjectReports(me, scope, args);
        case 'my_ranking':
          return await this.toolMyRanking(me, args);
        case 'team_ranking':
          return await this.toolTeamRanking(me, scope, args);
        case 'my_work_schedule':
          return await this.toolMyWorkSchedule(me);
        case 'my_schedule':
          return await this.toolMySchedule(me, args);
        case 'owner_availability':
          return await this.toolOwnerAvailability(bot, args);
        case 'owner_agenda':
          return await this.toolOwnerAgenda(me, bot, args);
        case 'owner_bookings':
          return await this.toolOwnerBookings(me, bot, args);
        default:
          return { error: `未知工具「${tool}」，请从清单中选择` };
      }
    } catch (e: any) {
      return { error: String(e?.message ?? e).slice(0, 200) };
    }
  }

  private async toolListProjects(scope: any) {
    const ids = scope.projects.map((p: any) => p.id);
    const counts = ids.length
      ? await this.prisma.task.groupBy({ by: ['projectId', 'status'], where: { projectId: { in: ids } }, _count: { _all: true } })
      : [];
    const stat = new Map<string, Record<string, number>>();
    for (const c of counts) {
      const m = stat.get(c.projectId) ?? {};
      m[c.status] = c._count._all;
      stat.set(c.projectId, m);
    }
    return {
      projects: scope.projects.slice(0, 60).map((p: any) => ({
        name: p.name,
        status: p.status,
        archived: !!p.archived,
        tasks: stat.get(p.id) ?? {},
        confidential: p.confidential,
      })),
    };
  }

  /** 保密项目门槛：非 ADMIN 需 owner/成员本人 ∧ 已签 NDA（与项目详情口径一致） */
  private async canSeeProject(me: CurrentUserPayload, project: any): Promise<boolean> {
    if (!project.confidential || me.role === Role.ADMIN) return true;
    const isMember =
      project.ownerId === me.id ||
      !!(await this.prisma.projectMember.findUnique({ where: { projectId_userId: { projectId: project.id, userId: me.id } } }));
    if (!isMember) return false;
    const signed = await this.prisma.ndaSign.count({ where: { projectId: project.id, userId: me.id } });
    return signed > 0;
  }

  // ---- 项目 AI 员工：项目页上下文里的档案与三件套工具 ----

  /** 项目工具的项目定位：优先 args.projectName，缺省用当前页面项目（AI 员工场景） */
  private resolveToolProject(scope: any, name: unknown) {
    if (name && String(name).trim()) return this.resolveProject(scope, name);
    if (scope?.pageProject) return scope.pageProject;
    return new Error('请告诉我项目名（在项目详情页提问时可直接说「这个项目」）');
  }

  /**
   * 项目档案（AI 员工首屏注入）：信息/任务概况/文件与在线文档清单/今日成员日报，全部限量防 token 失控。
   * 注入失败不阻断对话（catch 返回空串）；保密项目已在 chat() 里过 canSeeProject 门槛。
   */
  private async buildProjectDossier(me: CurrentUserPayload, pageProject: { id: string; name: string }): Promise<string> {
    try {
      const p = await this.prisma.project.findUnique({
        where: { id: pageProject.id },
        select: {
          id: true,
          name: true,
          status: true,
          archived: true,
          startDate: true,
          endDate: true,
          completionPercent: true,
          healthLevel: true,
          healthPercent: true,
          owner: { select: { name: true } },
          departments: { select: { department: { select: { name: true } } } },
          members: { select: { user: { select: { name: true } } } },
        },
      });
      if (!p) return '';
      const [files, docs, taskStat, overdue, todayReports] = await Promise.all([
        this.prisma.documentFile.findMany({
          where: { projectId: p.id },
          orderBy: { updatedAt: 'desc' },
          take: 40,
          select: { name: true },
        }),
        this.prisma.knowledgeDoc.findMany({
          where: { projectId: p.id },
          orderBy: { updatedAt: 'desc' },
          take: 40,
          select: { title: true },
        }),
        this.prisma.task.groupBy({ by: ['status'], where: { projectId: p.id }, _count: { _all: true } }),
        this.prisma.task.findMany({
          where: { projectId: p.id, status: { not: 'DONE' }, dueDate: { lt: new Date() } },
          orderBy: { dueDate: 'asc' },
          take: 5,
          select: { title: true, assignee: { select: { name: true } } },
        }),
        this.reports.dailyOverview(me, { projectId: p.id, date: fmtBeijingDate(new Date()) }),
      ]);
      const memberNames = p.members.map((m) => m.user?.name).filter(Boolean) as string[];
      const stat: Record<string, number> = {};
      for (const s of taskStat) stat[s.status] = s._count._all;
      const todayItems = (Array.isArray(todayReports) ? todayReports : [])
        .filter((x: any) => x.submitted)
        .slice(0, 8)
        .map((x: any) => `${x.name}：${truncate(x.content ?? '', 90)}`);
      const lines = [
        `【项目AI员工 · 当前项目档案】（用户在本项目页提问时优先依据这里；深查用 project_files / read_project_doc / project_reports）`,
        `- 基本信息：${p.name}${p.archived ? '（已归档）' : ''}｜状态 ${p.status}｜负责人 ${p.owner?.name ?? ''}｜关联部门 ${
          p.departments.map((d) => d.department?.name).filter(Boolean).join('、') || '无'
        }${p.startDate ? `｜计划 ${fmtBeijing(p.startDate).slice(0, 10)} ~ ${p.endDate ? fmtBeijing(p.endDate).slice(0, 10) : '未定'}` : ''}｜完成度 ${p.completionPercent ?? '-'}%｜健康度 ${p.healthLevel ?? '-'}${p.healthPercent != null ? `(${p.healthPercent})` : ''}`,
        `- 成员（${memberNames.length}）：${memberNames.join('、') || '无'}`,
        `- 任务概况：${JSON.stringify(stat)}${overdue.length ? `；逾期：${overdue.map((t) => `${t.assignee?.name ?? ''}《${truncate(t.title, 30)}》`).join('、')}` : ''}`,
        `- 文件空间（${files.length} 个，最新在前）：${files.map((f) => f.name).join('；') || '无'}`,
        `- 在线文档（${docs.length} 篇）：${docs.map((d) => `《${d.title}》`).join('；') || '无'}`,
        `- 今日已交日报（${todayItems.length}）：${todayItems.join(' ⏎ ') || '今日暂无'}`,
        `- 成员分工建议用 TASK_CREATE 动作（assigneeName 必须是上面成员名单里的人；projectName 填本项目名）`,
      ];
      return lines.join('\n').slice(0, 4200);
    } catch (e: any) {
      this.logger.warn(`项目档案注入失败（${pageProject.name}）：${e?.message ?? e}`);
      return '';
    }
  }

  /** 项目文件与在线文档清单（AI 员工）：文件给元数据，在线文档给标题；keyword 过滤名称/正文 */
  private async toolProjectFiles(me: CurrentUserPayload, scope: any, args: any) {
    const p = this.resolveToolProject(scope, args?.projectName);
    if (p instanceof Error) return { error: p.message };
    if (!(await this.canSeeProject(me, p))) return { error: `「${p.name}」是保密项目，你无权查看其文件` };
    const kw = String(args?.keyword ?? '').trim();
    const [files, docs] = await Promise.all([
      this.prisma.documentFile.findMany({
        where: { projectId: p.id, ...(kw ? { name: { contains: kw } } : {}) },
        orderBy: { updatedAt: 'desc' },
        take: 60,
        select: {
          name: true,
          size: true,
          mimeType: true,
          note: true,
          updatedAt: true,
          folder: { select: { name: true } },
          uploader: { select: { name: true } },
        },
      }),
      this.prisma.knowledgeDoc.findMany({
        where: {
          projectId: p.id,
          ...(kw ? { OR: [{ title: { contains: kw } }, { content: { contains: kw } }] } : {}),
        },
        orderBy: { updatedAt: 'desc' },
        take: 60,
        select: { title: true, visibility: true, updatedAt: true, author: { select: { name: true } } },
      }),
    ]);
    return {
      projectName: p.name,
      keyword: kw || undefined,
      files: files.map((f) => ({
        name: f.name,
        size: f.size,
        folder: f.folder?.name ?? '',
        uploader: f.uploader?.name ?? '',
        updatedAt: fmtBeijing(f.updatedAt).slice(0, 10),
      })),
      docs: docs.map((d) => ({
        title: d.title,
        visibility: d.visibility,
        author: d.author?.name ?? '',
        updatedAt: fmtBeijing(d.updatedAt).slice(0, 10),
      })),
      hint: '读正文用 read_project_doc（在线文档传 docTitle，文件传 fileName；二进制文件只给元数据）',
    };
  }

  /**
   * 读项目文档（AI 员工）：在线文档（KnowledgeDoc）给全文（截 6000 字）；二进制文件（DocumentFile）只给元数据。
   * 个人文档（PRIVATE）只对作者/管理员开放正文，与知识库可见性口径一致。
   */
  private async toolReadProjectDoc(me: CurrentUserPayload, scope: any, args: any) {
    const p = this.resolveToolProject(scope, args?.projectName);
    if (p instanceof Error) return { error: p.message };
    if (!(await this.canSeeProject(me, p))) return { error: `「${p.name}」是保密项目，你无权查看其文档` };
    const title = String(args?.docTitle ?? args?.title ?? '').trim();
    const fileName = String(args?.fileName ?? '').trim();
    if (!title && !fileName) return { error: '请给 docTitle（在线文档标题）或 fileName（文件名）' };
    if (fileName) {
      const f = await this.prisma.documentFile.findFirst({
        where: { projectId: p.id, name: { contains: fileName } },
        orderBy: { updatedAt: 'desc' },
        select: {
          name: true,
          size: true,
          mimeType: true,
          note: true,
          updatedAt: true,
          uploader: { select: { name: true } },
        },
      });
      if (!f) return { error: `项目「${p.name}」里没找到文件「${fileName}」，可先用 project_files 查清单` };
      return {
        projectName: p.name,
        file: {
          name: f.name,
          size: f.size,
          mimeType: f.mimeType,
          note: f.note,
          updatedAt: fmtBeijing(f.updatedAt).slice(0, 10),
          uploader: f.uploader?.name ?? '',
        },
        note: '二进制文件不提供正文；如需内容请提示用户到项目「项目文档 → 文件空间」查看',
      };
    }
    const doc = await this.prisma.knowledgeDoc.findFirst({
      where: { projectId: p.id, ...(title ? { title: { contains: title } } : {}) },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        title: true,
        content: true,
        visibility: true,
        authorId: true,
        updatedAt: true,
        author: { select: { name: true } },
      },
    });
    if (!doc) return { error: `项目「${p.name}」里没找到在线文档「${title}」，可先用 project_files 查清单` };
    if (doc.visibility === 'PRIVATE' && doc.authorId !== me.id && me.role !== Role.ADMIN) {
      return { error: `《${doc.title}》是个人文档，你无权读取正文` };
    }
    return {
      projectName: p.name,
      doc: {
        title: doc.title,
        author: doc.author?.name ?? '',
        updatedAt: fmtBeijing(doc.updatedAt).slice(0, 10),
        content: doc.content.slice(0, 6000),
        truncated: doc.content.length > 6000,
      },
    };
  }

  /**
   * 项目成员日报（AI 员工）：名册以当日 daily-overview 为准（与「项目日报」Tab 同权限口径），
   * 再按名册回查最近 days 天的日报正文；personName 可只看某人。
   */
  private async toolProjectReports(me: CurrentUserPayload, scope: any, args: any) {
    const p = this.resolveToolProject(scope, args?.projectName);
    if (p instanceof Error) return { error: p.message };
    const days = Math.min(14, Math.max(1, Number(args?.days) || 7));
    const person = String(args?.personName ?? '').trim();
    const roster = await this.reports.dailyOverview(me, { projectId: p.id, date: fmtBeijingDate(new Date()) });
    if (!Array.isArray(roster) || !roster.length) return { projectName: p.name, reports: [], note: '该项目名册为空' };
    const ids = [...new Set(roster.map((x: any) => x.userId).filter(Boolean))];
    const since = new Date(Date.now() - (days - 1) * 86400000);
    const rows = await this.prisma.report.findMany({
      where: { type: 'DAILY', ownerId: { in: ids }, periodStart: { gte: since } },
      orderBy: { periodStart: 'desc' },
      take: 60,
      include: { owner: { select: { name: true } } },
    });
    const items = rows
      .map((r) => ({
        date: fmtBeijing(r.periodStart).slice(0, 10),
        name: r.owner?.name ?? '',
        hours: typeof r.hours === 'number' ? r.hours : null,
        content: dailyBodyOf(r),
      }))
      .filter((x) => !person || normName(x.name) === normName(person) || normName(x.name).includes(normName(person)));
    return {
      projectName: p.name,
      days,
      count: items.length,
      reports: items.slice(0, 30).map((x) => ({ ...x, content: truncate(x.content, 400) })),
    };
  }

  private async toolProjectProgress(me: CurrentUserPayload, scope: any, args: any) {
    const p = this.resolveProject(scope, args?.projectName);
    if (p instanceof Error) return { error: p.message };
    if (!(await this.canSeeProject(me, p))) return { error: `「${p.name}」是保密项目，你无权查看其进展` };
    const since = new Date(Date.now() - 14 * 86400000);
    const updates = await this.prisma.projectUpdate.findMany({
      where: { projectId: p.id, periodEnd: { gte: since } },
      orderBy: { periodEnd: 'desc' },
      take: 15,
      select: { content: true, keyPoints: true, source: true, periodEnd: true },
    });
    return {
      projectName: p.name,
      updates: updates.map((u) => ({ date: fmtBeijing(u.periodEnd).slice(0, 10), source: u.source, text: truncate(u.content, 160) })),
    };
  }

  private async toolProjectRisks(scope: any, args: any) {
    const p = this.resolveProject(scope, args?.projectName);
    if (p instanceof Error) return { error: p.message };
    const full = await this.prisma.project.findUnique({
      where: { id: p.id },
      select: { name: true, completionPercent: true, healthPercent: true, healthLevel: true, healthSummary: true, healthRisks: true, healthSuggestions: true, healthAnalyzedAt: true, endDate: true },
    });
    const split = (s: string | null) => (s ?? '').split('\n').map((x) => x.trim()).filter(Boolean).slice(0, 8);
    return {
      projectName: full?.name,
      completionPercent: full?.completionPercent,
      healthPercent: full?.healthPercent,
      healthLevel: full?.healthLevel,
      summary: full?.healthSummary ? truncate(full.healthSummary, 300) : null,
      risks: split(full?.healthRisks ?? null),
      suggestions: split(full?.healthSuggestions ?? null),
      analyzedAt: full?.healthAnalyzedAt ? fmtBeijing(full.healthAnalyzedAt).slice(0, 16) : null,
      planEndDate: full?.endDate ? fmtBeijingDate(full.endDate) : null,
    };
  }

  private async toolProjectTasks(scope: any, args: any) {
    const p = this.resolveProject(scope, args?.projectName);
    if (p instanceof Error) return { error: p.message };
    const tasks = await this.prisma.task.findMany({
      where: { projectId: p.id },
      select: {
        title: true, status: true, dueDate: true,
        assignee: { select: { name: true } },
      },
    });
    const byStatus: Record<string, number> = {};
    for (const t of tasks) byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
    const now = new Date();
    const overdue = tasks
      .filter((t) => t.dueDate && t.status !== 'DONE' && t.dueDate < now)
      .sort((a, b) => a.dueDate!.getTime() - b.dueDate!.getTime())
      .slice(0, 15)
      .map((t) => ({ title: truncate(t.title, 60), status: t.status, due: fmtBeijingDate(t.dueDate!), who: t.assignee?.name ?? '未指派' }));
    const doing = tasks
      .filter((t) => t.status === 'IN_PROGRESS')
      .slice(0, 15)
      .map((t) => ({ title: truncate(t.title, 60), who: t.assignee?.name ?? '未指派', due: t.dueDate ? fmtBeijingDate(t.dueDate) : null }));
    return { total: tasks.length, byStatus, overdue, inProgress: doing };
  }

  private async toolProjectWeekly(me: CurrentUserPayload, scope: any, args: any) {
    const p = this.resolveProject(scope, args?.projectName);
    if (p instanceof Error) return { error: p.message };
    const r = await this.projects.projectWeeklyReport(me.id, me.role, p.id, args?.periodStart).catch((e: any) => ({ error: String(e?.message ?? e).slice(0, 160) } as any));
    if ((r as any).error) return r;
    const sections = (r as any).sections ?? [];
    return {
      projectName: (r as any).projectName,
      weekLabel: (r as any).weekLabel,
      readiness: (r as any).readiness,
      submitted: sections
        .filter((s: any) => s.submitted)
        .slice(0, 40)
        .map((s: any) => ({ name: s.name, dept: s.departmentName, note: s.scopeNote ?? null, text: truncate(s.content, 160) })),
      missingNames: sections.filter((s: any) => !s.submitted).map((s: any) => s.name),
    };
  }

  /**
   * 只读工具：某项目今天日报提交情况（成员+负责人里谁已交/谁待补）
   * 与每日小组小结（发群）同一口径：名单=项目 owner+members；判定「今日已交」用 submitDaily 相同的服务器本地零点
   * 仅管理者档可用（成员档不放开，会泄露别人情况）
   */
  private async toolDailyStatus(me: CurrentUserPayload, scope: any, args: any) {
    const projectName = String(args?.projectName ?? '').trim();
    let target: any = null;
    if (projectName) {
      const p = this.resolveProject(scope, projectName);
      if (p instanceof Error) return { error: p.message };
      target = p;
    } else {
      // 没点名项目：只管理一个可见项目时直接用它；多个则追问（避免把别人项目名单端出来）
      const manageable = scope.projects.filter((p: any) => !p.archived && (scope.isAdmin || p.ownerId === me.id));
      if (manageable.length === 1) target = manageable[0];
      else if (manageable.length === 0) return { error: '你没找到可管理的活跃项目，请确认项目名称' };
      else return { error: '你管理多个项目，请说明查哪个项目的日报' };
    }
    if (!(await this.canSeeProject(me, target))) return { error: `无权查看项目「${target.name}」的日报情况` };

    const proj = await this.prisma.project.findUnique({
      where: { id: target.id },
      select: { id: true, name: true, ownerId: true, members: { select: { userId: true } } },
    });
    if (!proj) return { error: '项目不存在或已删除' };
    const roster = [...new Set([proj.ownerId, ...proj.members.map((m) => m.userId)])];
    if (!roster.length) return { project: proj.name, rosterCount: 0, submittedCount: 0, missingCount: 0, submittedNames: [], missingNames: [] };

    // 与 submitDaily 存 periodStart（服务器本地零点）一致：判定「今日已交」用本地零点
    const now = new Date();
    const todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);
    const [names, reportsToday] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: roster } }, select: { id: true, name: true } }),
      this.prisma.report.findMany({
        where: { type: 'DAILY', ownerId: { in: roster }, periodStart: { gte: todayStart, lt: new Date(todayStart.getTime() + 86400000) } },
        select: { ownerId: true },
      }),
    ]);
    const nameById = new Map(names.map((u) => [u.id, u.name]));
    const submittedSet = new Set(reportsToday.map((r) => r.ownerId).filter(Boolean) as string[]);
    const submittedNames: string[] = [];
    const missingNames: string[] = [];
    for (const uid of roster) {
      const nm = nameById.get(uid) ?? '未知成员';
      (submittedSet.has(uid) ? submittedNames : missingNames).push(nm);
    }
    return {
      project: proj.name,
      date: fmtBeijingDate(now),
      rosterCount: roster.length,
      submittedCount: submittedNames.length,
      missingCount: missingNames.length,
      submittedNames,
      missingNames,
      links: [{ label: `${proj.name} 日报页`, to: '/reports' }],
    };
  }

  private async toolListMeetings(me: CurrentUserPayload, scope: any, args: any) {
    let projectId: string | null = null;
    if (args?.projectName) {
      const p = this.resolveProject(scope, args.projectName);
      if (p instanceof Error) return { error: p.message };
      projectId = p.id;
    }
    const and: Record<string, unknown>[] = [{ deletedAt: null }];
    if (projectId) and.push({ projectId });
    if (!scope.isAdmin) {
      and.push({
        OR: [
          { ownerId: me.id },
          { status: { not: 'DRAFT' }, participantIds: { has: me.id } },
          { materials: { some: { userId: me.id } } },
        ],
      });
    }
    const rows = await this.prisma.meeting.findMany({
      where: { AND: and },
      orderBy: { startAt: 'desc' },
      take: 16,
      select: { id: true, title: true, scope: true, status: true, startAt: true, endAt: true, participantIds: true, groupName: true, ownerId: true },
    });
    const ownerNames = await this.prisma.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.ownerId))] } }, select: { id: true, name: true } });
    const owner = new Map(ownerNames.map((u) => [u.id, u.name]));
    const now = new Date();
    return {
      meetings: rows.map((m) => ({
        title: truncate(m.title, 50),
        status: m.status,
        time: `${fmtBeijing(m.startAt).slice(5, 16)}~${fmtBeijing(m.endAt).slice(11, 16)}`,
        upcoming: m.startAt >= now,
        members: m.participantIds.length,
        host: owner.get(m.ownerId) ?? '—',
        group: m.groupName ?? null,
      })),
    };
  }

  private async toolWeeklyStatus(me: CurrentUserPayload, args: any) {
    const agg = await this.reports.weeklyAggregate(me, { periodStart: args?.periodStart });
    return {
      weekLabel: agg.weekLabel,
      readiness: agg.readiness,
      submitted: agg.sections.filter((s: any) => s.submitted).slice(0, 60).map((s: any) => s.name),
      missingNames: agg.sections.filter((s: any) => !s.submitted).map((s: any) => s.name),
    };
  }

  /** 跨可见项目扫描逾期任务（只收有权查看的项目，保密项目过 NDA 门槛）：按逾期天数倒序 */
  private async scanOverdue(me: CurrentUserPayload, scope: any) {
    const visible: any[] = [];
    for (const p of scope.projects) {
      if (await this.canSeeProject(me, p)) visible.push(p);
    }
    const ids = visible.map((p) => p.id);
    if (!ids.length) return [];
    const nameOf = new Map<string, string>(visible.map((p) => [p.id, p.name]));
    const now = new Date();
    const rows = await this.prisma.task.findMany({
      where: { projectId: { in: ids }, status: { not: 'DONE' }, dueDate: { lt: now } },
      select: { id: true, title: true, dueDate: true, projectId: true, assigneeId: true, assignee: { select: { name: true } } },
      orderBy: { dueDate: 'asc' },
      take: 60,
    });
    return rows.map((t) => ({
      taskId: t.id,
      who: t.assignee?.name ?? '未指派',
      whoId: t.assigneeId ?? null,
      projectId: t.projectId,
      project: nameOf.get(t.projectId) ?? '',
      task: truncate(t.title, 50),
      due: fmtBeijingDate(t.dueDate!),
      days: Math.max(1, Math.floor((now.getTime() - t.dueDate!.getTime()) / 86400000)),
    }));
  }

  /** 只读工具：谁的任务逾期了（按人可读清单，供回答与催办文案素材） */
  private async toolOverdueTasks(me: CurrentUserPayload, scope: any, args: any) {
    let items = await this.scanOverdue(me, scope);
    const who = String(args?.assigneeName ?? '').trim();
    if (who) items = items.filter((t) => normName(t.who).includes(normName(who)) || normName(who).includes(normName(t.who)));
    const projectName = String(args?.projectName ?? '').trim();
    if (projectName) items = items.filter((t) => normName(t.project).includes(normName(projectName)));
    return { count: items.length, items: items.slice(0, 30) };
  }

  /** 只读工具：本人今日/本周写作素材（今天完成与推进的任务、本周已交日报摘要），供日报/周报口述整理 */
  private async toolMyToday(me: CurrentUserPayload) {
    const CN = 8 * 3600 * 1000;
    const bj = new Date(Date.now() + CN);
    const dayStart = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()) - CN);
    const monday = beijingMondayOf(new Date());
    const [doneToday, moving, daily] = await Promise.all([
      this.prisma.task.findMany({
        where: { assigneeId: me.id, status: 'DONE', updatedAt: { gte: dayStart } },
        select: { title: true, project: { select: { name: true } } },
        take: 15,
      }),
      this.prisma.task.findMany({
        where: { assigneeId: me.id, status: { not: 'DONE' }, updatedAt: { gte: dayStart } },
        select: { title: true, status: true },
        take: 15,
      }),
      this.prisma.report.findMany({
        where: { ownerId: me.id, type: 'DAILY', periodStart: { gte: dayStart } },
        select: { periodStart: true, correctedContent: true, rawContent: true },
        orderBy: { periodStart: 'desc' },
        take: 7,
      }),
    ]);
    return {
      today: fmtBeijingDate(dayStart),
      weekLabel: `${beijingMondayDate(monday)} 起那周`,
      doneToday: doneToday.map((t) => ({ task: truncate(t.title, 50), project: t.project?.name ?? '' })),
      inProgress: moving.map((t) => ({ task: truncate(t.title, 50), status: t.status })),
      thisWeekDaily: daily.map((d) => ({ date: fmtBeijingDate(d.periodStart), text: truncate(String(d.correctedContent ?? d.rawContent ?? ''), 140) })),
    };
  }

  /**
   * 只读工具：我的待办 / 逾期 / 近 7 天完成
   * 直接复用 TasksService.myTasks——首页「我的待办」卡片与任务页用的就是它，
   * 助手自己另写一份 where 就会出现“助手说有三条、首页只看到两条”这种口径分叉
   */
  private async toolMyTasks(me: CurrentUserPayload) {
    const r = await this.tasks.myTasks({ id: me.id, role: me.role });
    const now = Date.now();
    const row = (t: any) => ({
      title: truncate(t.title, 50),
      project: t.project?.name ?? '',
      status: t.status,
      due: t.dueDate ? fmtBeijing(t.dueDate).slice(0, 16) : null,
      overdueDays:
        t.dueDate && t.status !== 'DONE' && t.dueDate.getTime() < now ? Math.ceil((now - t.dueDate.getTime()) / 86400000) : null,
      doneAt: t.completedAt ? fmtBeijing(t.completedAt).slice(0, 16) : null,
    });
    const firstOverdue = r.todo.find((t: any) => t.dueDate && t.dueDate.getTime() < now) ?? r.todo[0];
    const links: { label: string; to: string }[] = [];
    if (firstOverdue) links.push({ label: `打开「${truncate(firstOverdue.title, 20)}」`, to: `/tasks?open=${firstOverdue.id}` });
    links.push({ label: '我的待办列表', to: '/tasks?scope=mine' });
    return {
      todoCount: r.todo.length,
      overdueCount: r.overdue,
      recentDoneCount: r.done.length,
      // 回收站项目下的任务不计入待办（与首页同一口径），免得用户以为任务被删了
      hiddenInRecycleBin: r.hidden,
      todo: r.todo.slice(0, 12).map(row),
      recentDone: r.done.slice(0, 8).map(row),
      links,
    };
  }

  /** 只读工具：知识库检索（可见性完全复用 KnowledgeService，不自己写 where） */
  private async toolSearchKnowledge(me: CurrentUserPayload, args: any) {
    const kw = String(args?.keyword ?? '').trim();
    if (!kw) return { error: '请给出检索关键词（比如「对账」「部署」「入职」）' };
    const docs = await this.knowledge.listDocs(
      { id: me.id, role: me.role, departmentId: me.departmentId ?? null, name: me.name },
      { keyword: kw },
    );
    // listDocs 的可见性里没有保密项目 NDA 这一层（getDoc 才有），这里补齐：没签保密协议的保密项目文档一条不给
    const projIds = [...new Set(docs.map((d: any) => d.project?.id).filter(Boolean))] as string[];
    const confidentialIds = projIds.length
      ? (await this.prisma.project.findMany({ where: { id: { in: projIds }, confidential: true }, select: { id: true } })).map((p) => p.id)
      : [];
    const signedIds = confidentialIds.length
      ? (await this.prisma.ndaSign.findMany({ where: { userId: me.id, projectId: { in: confidentialIds } }, select: { projectId: true } })).map((s) => s.projectId)
      : [];
    const allowed = docs.filter((d: any) => !confidentialIds.includes(d.project?.id) || signedIds.includes(d.project?.id));
    const dropped = docs.length - allowed.length;
    const hits = allowed.slice(0, 8).map((d: any) => ({
      id: d.id,
      title: d.title,
      category: d.category?.name ?? '',
      owner: d.project?.name ?? d.department?.name ?? (d.visibility === 'PRIVATE' ? '个人' : '团队'),
      updated: fmtBeijing(d.updatedAt).slice(0, 10),
      snippet: truncate(String(d.content ?? '').replace(/[#*>`|\r\n]+/g, ' '), 140),
    }));
    return {
      keyword: kw,
      count: allowed.length,
      hits: hits.map(({ id, ...h }: any) => h),
      note: dropped ? `另有 ${dropped} 条属于保密项目但你未签保密协议，已隐去` : null,
      links: hits.slice(0, 3).map((h) => ({ label: `打开《${truncate(h.title, 20)}》`, to: `/knowledge?doc=${h.id}` })),
    };
  }

  /** 只读工具：SOP（标准经验库）检索 */
  private async toolSearchSop(args: any) {
    const kw = String(args?.keyword ?? '').trim();
    const tag = String(args?.tag ?? '').trim();
    const { items, allTags } = await this.sops.list({ keyword: kw || undefined, tag: tag || undefined });
    return {
      keyword: kw || null,
      count: items.length,
      hits: items.slice(0, 8).map((s: any) => ({
        title: s.title,
        status: s.status === 'APPROVED' ? '已生效' : '待确认',
        project: s.project?.name ?? '',
        tags: s.tags,
        fromRetro: s.retro?.title ?? null,
        snippet: truncate(String(s.content ?? '').replace(/[#*>`|\r\n]+/g, ' '), 160),
      })),
      tags: allTags.slice(0, 12).map((t) => `${t.name}(${t.count})`),
      note: items.length ? null : '没检索到相关 SOP，换个关键词试试（上面 tags 是现有标签）',
      links: [{ label: 'SOP 经验库', to: '/sops' }],
    };
  }

  /**
   * 排行口径归一：工时榜支持 week/month/cumulative，日报篇数榜只有 week/month
   * 默认本月（与用户认知里的「公司排名」一致），模型给中文口径也接得住
   */
  private rankScopes(args: any): { hoursScope: 'week' | 'month' | 'cumulative'; countScope: 'week' | 'month' } {
    const s = String(args?.scope ?? '').trim().toLowerCase();
    if (s === 'week' || s === '本周' || s === '这周' || s === '周') return { hoursScope: 'week', countScope: 'week' };
    if (s === 'cumulative' || s === 'all' || s === '累计' || s === '总共') return { hoursScope: 'cumulative', countScope: 'month' };
    return { hoursScope: 'month', countScope: 'month' };
  }

  /**
   * 只读工具：我的公司排名（工时榜 + 日报篇数榜）
   * 不自己写 where：直接转调 ReportsService 两个榜方法并强制 all=true，与首页榜单同一个口径
   * （同样按成员名册取数、同样排除「只看不排」成员），否则会出现“首页第 3、助手说第 5”这种分叉
   * 员工档也可用：返回里只有我的名次与参与人数，不含任何他人姓名/数值
   */
  private async toolMyRanking(me: CurrentUserPayload, args: any) {
    const { hoursScope, countScope } = this.rankScopes(args);
    const [h, c] = await Promise.all([
      this.reports.hoursRanking(me, { scope: hoursScope, all: true }),
      this.reports.reportCountRanking(me, { scope: countScope, all: true }),
    ]);
    const meH: any = h.rows.find((r: any) => r.userId === me.id) ?? null;
    const meC: any = c.rows.find((r: any) => r.userId === me.id) ?? null;
    const notes: string[] = [];
    if (!meH) notes.push(`${h.label}你还没有已发布的带工时日报，所以未进入工时榜（不是“倒数第一”）`);
    if (!meC) notes.push(`${c.label}你还没有已发布日报，暂未进入日报篇数榜`);
    if (hoursScope === 'cumulative') notes.push('日报篇数榜只有本周/本月两个口径，下面的是本月');
    notes.push('榜单只算已发布日报，且“只看不排”的成员不参与排名');
    return {
      scope: hoursScope,
      hoursLabel: h.label,
      hoursRank: meH?.rank ?? null,
      hoursRankedCount: h.memberCount,
      myHours: meH?.hours ?? 0,
      myWorkDays: meH?.days ?? 0,
      reportScope: countScope,
      reportLabel: c.label,
      reportRank: meC?.rank ?? null,
      reportRankedCount: c.memberCount,
      myReportCount: meC?.count ?? 0,
      note: notes.join('；'),
      links: [{ label: '看完整榜单（可切本周/本月）', to: '/reports' }],
    };
  }

  /** 只读工具：团队（项目内/部门/全站）工时与日报篇数排行；仅管理者档——别人的工时与篇数属于进度信息 */
  private async toolTeamRanking(me: CurrentUserPayload, scope: any, args: any) {
    const { hoursScope, countScope } = this.rankScopes(args);
    const top = Math.max(3, Math.min(20, Number(args?.top ?? 10) || 10));
    const projectName = String(args?.projectName ?? '').trim();
    const departmentName = String(args?.departmentName ?? '').trim();
    let opts: { projectId?: string; departmentId?: string; all?: boolean };
    let scopeLabel: string;
    if (projectName) {
      const p = this.resolveProject(scope, projectName);
      if (p instanceof Error) return { error: p.message };
      if (!(await this.canSeeProject(me, p))) return { error: `「${p.name}」是保密项目，你无权查看其排行` };
      opts = { projectId: p.id };
      scopeLabel = `项目·${p.name}`;
    } else if (departmentName) {
      // 部门维度只有管理员与该部门管理者能用：非管理员只在「我管辖的部门（负责人 ∪ 共管人）」里找，与 resolveViewUsers 同口径
      const depts = await this.prisma.department.findMany({
        where:
          me.role === Role.ADMIN
            ? { name: { contains: departmentName } }
            : { AND: [{ name: { contains: departmentName } }, ledDeptWhere(me.id)] },
        select: { id: true, name: true },
        take: 3,
      });
      if (!depts.length) return { error: `没找到部门「${departmentName}」（或你无权查看该部门）` };
      if (depts.length > 1) return { error: `「${departmentName}」匹配到多个部门：${depts.map((d) => d.name).join('、')}，请让用户明确是哪一个` };
      opts = { departmentId: depts[0].id };
      scopeLabel = `部门·${depts[0].name}`;
    } else if (me.role === Role.PROJECT_LEADER) {
      // 项目负责人不点名范围：默认取他负责的唯一活跃项目；管多个就追问，绝不把全站榜单递给他
      const owned = scope.projects.filter((p: any) => !p.archived && p.ownerId === me.id);
      if (owned.length === 1) {
        opts = { projectId: owned[0].id };
        scopeLabel = `项目·${owned[0].name}`;
      } else if (!owned.length) {
        return { error: '你不负责任何活跃项目，请说明要查哪个项目的排行' };
      } else {
        return { error: `你负责多个项目（${owned.map((p: any) => p.name).join('、')}），请说明查哪个项目的排行` };
      }
    } else {
      opts = { all: true };
      scopeLabel = '公司全员';
    }
    const [h, c] = await Promise.all([
      this.reports.hoursRanking(me, { scope: hoursScope, ...opts }),
      this.reports.reportCountRanking(me, { scope: countScope, ...opts }),
    ]);
    const meH: any = h.rows.find((r: any) => r.userId === me.id) ?? null;
    const meC: any = c.rows.find((r: any) => r.userId === me.id) ?? null;
    return {
      scopeLabel,
      hoursLabel: h.label,
      reportLabel: c.label,
      hoursTop: h.rows.slice(0, top).map((r: any) => ({ rank: r.rank, name: r.name, dept: r.departmentName ?? '', hours: r.hours, days: r.days })),
      reportTop: c.rows.slice(0, top).map((r: any) => ({ rank: r.rank, name: r.name, dept: r.departmentName ?? '', count: r.count })),
      hoursRankedCount: h.memberCount,
      reportRankedCount: c.memberCount,
      totalHours: h.totalHours,
      totalReports: c.totalCount,
      myHoursRank: meH?.rank ?? null,
      myReportRank: meC?.rank ?? null,
      note:
        h.memberCount === 0
          ? `${h.label}这个范围内还没有已发布的带工时日报，所以榜单是空的`
          : '榜上只列前若干名；未进入榜单 = 该时段没有已发布日报',
      links: [{ label: '排行页（可切周/月/项目）', to: '/reports' }],
    };
  }

  /** 只读工具：我的整周工作时间安排（顺带告知“没排班就不算应发日报”这条既有规则） */
  private async toolMyWorkSchedule(me: CurrentUserPayload) {
    const s = await this.workSchedule.getMine(me.id);
    const days = WORK_WEEKDAY_LABELS.map((label, weekday) => {
      const list = s.slots.filter((r: any) => r.weekday === weekday);
      return { weekday, label, ranges: list.map((r: any) => slotRangeLabel(r.startMin, r.endMin)), hours: slotsHours(list) };
    });
    return {
      today: s.todayLabel,
      todayRanges: s.todaySlots.map((r: any) => slotRangeLabel(r.startMin, r.endMin)),
      todayHours: s.todayHours,
      weeklyHours: s.totalHours,
      totalSlots: s.totalSlots,
      days,
      presets: WORK_SLOT_PRESETS.map((p) => `${p.label} ${p.range}`),
      note: s.totalSlots
        ? '这是整周循环模板（不按日历日期排），改了就长期生效；没排班的那天不算应发日报、也不会收到日报提醒'
        : '你还没设置工作时间安排——没排班就不算应发日报、也不会收到日报提醒；想设的话直接说“我周一到周五上午下午都上班”',
      links: [{ label: '我的工作时间安排', to: '/reports' }],
    };
  }

  // ---- 约时间机器人（约书书老师 / 约杨老师）：空档计算 + 预约读写 ----

  /** 解析机器人绑定的老师账号：姓名精确优先；未绑定/已停用返回 null（模型据此如实告知，不编造） */
  private async resolveBotOwner(bot?: AgentBotDef): Promise<{ id: string; name: string; phone: string | null } | null> {
    const target = String(bot?.ownerName ?? '').trim();
    if (!target) return null;
    const rows = await this.prisma.user.findMany({
      where: { active: true, name: { contains: target } },
      select: { id: true, name: true, phone: true },
      take: 10,
    });
    return rows.find((r) => normName(r.name) === normName(target)) ?? rows[0] ?? null;
  }

  /** 北京当天 00:00 的绝对时刻 */
  private bjDayStart(now = new Date()): Date {
    const bj = new Date(now.getTime() + CN_OFFSET_MS);
    return new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()) - CN_OFFSET_MS);
  }

  /** 'YYYY-MM-DD'（北京日期）→ 当天 00:00 绝对时刻 */
  private parseBjDay(raw: unknown): Date | null {
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(String(raw ?? '').trim());
    if (!m) return null;
    return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - CN_OFFSET_MS);
  }

  private addDays(d: Date, n: number): Date {
    return new Date(d.getTime() + n * 86400000);
  }

  /** 北京周几（0=周一，与 UserWorkSlot.weekday 一致） */
  private bjWeekdayOf(d: Date): number {
    const bj = new Date(d.getTime() + CN_OFFSET_MS);
    return (bj.getUTCDay() + 6) % 7;
  }

  /** 时刻 → 北京当天分钟数 */
  private bjMinuteOfDay(d: Date): number {
    const bj = new Date(d.getTime() + CN_OFFSET_MS);
    return bj.getUTCHours() * 60 + bj.getUTCMinutes();
  }

  /** 'HH:mm' 或分钟数 → 分钟数（不合法返回 null） */
  private parseClockToMin(raw: unknown): number | null {
    const s = String(raw ?? '').trim();
    if (!s) return null;
    const hm = /^(\d{1,2}):(\d{2})$/.exec(s);
    if (hm) {
      const h = Number(hm[1]);
      const mi = Number(hm[2]);
      if (h > 24 || mi > 59) return null;
      return Math.min(1440, h * 60 + mi);
    }
    const n = Number(s);
    if (Number.isFinite(n) && n >= 0 && n <= 1440) return Math.round(n);
    return null;
  }

  private mergeMinutes(list: { startMin: number; endMin: number }[]) {
    const rs = list
      .map((r) => ({ startMin: Math.max(0, Math.trunc(r.startMin)), endMin: Math.min(1440, Math.trunc(r.endMin)) }))
      .filter((r) => r.endMin > r.startMin)
      .sort((a, b) => a.startMin - b.startMin);
    const out: { startMin: number; endMin: number }[] = [];
    for (const r of rs) {
      const last = out[out.length - 1];
      if (last && r.startMin <= last.endMin) last.endMin = Math.max(last.endMin, r.endMin);
      else out.push({ ...r });
    }
    return out;
  }

  private subtractMinutes(base: { startMin: number; endMin: number }[], blocks: { startMin: number; endMin: number }[]) {
    let cur = this.mergeMinutes(base);
    for (const b of this.mergeMinutes(blocks)) {
      const next: { startMin: number; endMin: number }[] = [];
      for (const r of cur) {
        if (b.endMin <= r.startMin || b.startMin >= r.endMin) {
          next.push(r);
          continue;
        }
        if (b.startMin > r.startMin) next.push({ startMin: r.startMin, endMin: b.startMin });
        if (b.endMin < r.endMin) next.push({ startMin: b.endMin, endMin: r.endMin });
      }
      cur = next;
    }
    return cur;
  }

  /**
   * 单日可约口径（共享方法，三处同源）：
   * 开放基准 = 老师主动登记的开放时段：临时开放(UserTimeSlot FREE) ∪ 日程「开放可约」(PersonalEvent FREE)
   *   —— 周排班(UserWorkSlot)只是工作时间，不算可约：老师没主动设开放的日子一律不可约
   * 占用 = 会议 + 预约(待确认/已确认) + 日程安排/外出/占用(EVENT/OUTING/BUSY) + 临时不可约(UserTimeSlot BUSY)
   * 消费方：computeAvailability(约时间机器人/7天卡)、buildDayTimeline(我的日程·日历+周历)、insideOwnerFree(预约确认卡校验)
   */
  private dayOpenRanges(
    input: {
      oneoffs: { date: Date; startMin: number; endMin: number; kind: string; note?: string | null }[];
      events: { date: Date; startMin: number; endMin: number; kind: string; title: string; note?: string | null }[];
      meetings: { startAt: Date; endAt: Date; title: string; status: string }[];
      bookings: { startAt: Date; endAt: Date; status: string; requester?: { name?: string | null } | null }[];
    },
    day: Date,
  ) {
    const dayStart = day.getTime();
    const dayEnd = this.addDays(day, 1).getTime();
    const dayOffs = input.oneoffs.filter((o) => o.date.getTime() === dayStart);
    const dayEvents = input.events.filter((e) => e.date.getTime() === dayStart);
    // 开放可约基准 = 临时可约(UserTimeSlot FREE) + 日程里点「开放可约」的时段(PersonalEvent FREE)
    // 只认老师主动登记的开放时段：没登记的天一律不可约（周排班≠可约，绝不把没开放的时间当成空闲）
    const base = [
      ...dayOffs.filter((o) => o.kind !== 'BUSY').map((o) => ({ startMin: o.startMin, endMin: o.endMin })),
      ...dayEvents.filter((e) => e.kind === 'FREE').map((e) => ({ startMin: e.startMin, endMin: e.endMin })),
    ];
    const blocks: { startMin: number; endMin: number }[] = dayOffs
      .filter((o) => o.kind === 'BUSY')
      .map((o) => ({ startMin: o.startMin, endMin: o.endMin }));
    const busy: { time: string; label: string }[] = [];
    // 日程里的日程安排/外出/占用一律视为已占用（老师自己写的安排当然不能被约）
    for (const e of dayEvents.filter((x) => x.kind !== 'FREE')) {
      blocks.push({ startMin: e.startMin, endMin: e.endMin });
      const label = e.kind === 'BUSY' ? (e.note ? `不可约：${e.note}` : '不可约') : e.kind === 'OUTING' ? `外出：${e.title}` : `日程：${e.title}`;
      busy.push({ time: slotRangeLabel(e.startMin, e.endMin), label });
    }
    const clampRange = (s: Date, e: Date) => {
      const sMin = Math.max(0, Math.round((Math.max(s.getTime(), dayStart) - dayStart) / 60000));
      const eMin = Math.min(1440, Math.round((Math.min(e.getTime(), dayEnd) - dayStart) / 60000));
      return { startMin: sMin, endMin: eMin };
    };
    for (const m of input.meetings) {
      if (m.endAt.getTime() <= dayStart || m.startAt.getTime() >= dayEnd) continue;
      const r = clampRange(m.startAt, m.endAt);
      blocks.push(r);
      busy.push({ time: slotRangeLabel(r.startMin, r.endMin), label: `会议《${m.title}》` });
    }
    for (const b of input.bookings) {
      if (b.endAt.getTime() <= dayStart || b.startAt.getTime() >= dayEnd) continue;
      const r = clampRange(b.startAt, b.endAt);
      blocks.push(r);
      busy.push({
        time: slotRangeLabel(r.startMin, r.endMin),
        label: `${b.status === 'CONFIRMED' ? '已确认预约' : '待确认预约'}·${b.requester?.name ?? '成员'}`,
      });
    }
    for (const o of dayOffs.filter((x) => x.kind === 'BUSY')) {
      busy.push({ time: slotRangeLabel(o.startMin, o.endMin), label: o.note ? `不可约：${o.note}` : '不可约' });
    }
    const freeRanges = base.length ? this.subtractMinutes(base, blocks) : [];
    const note = !base.length ? '老师未登记可约时间' : !freeRanges.length ? '当天已排满' : undefined;
    return { freeRanges, busy: busy.sort((a, b) => a.time.localeCompare(b.time)), note };
  }

  /** 老师某几天的空档：主动登记的开放时段 − 会议/预约/日程占用（待确认预约也占位，避免撞车） */
  private async computeAvailability(ownerId: string, fromDay: Date, toDay: Date) {
    const rangeEnd = this.addDays(toDay, 1);
    const [oneoffs, events, meetings, bookings] = await Promise.all([
      this.prisma.userTimeSlot.findMany({
        where: { userId: ownerId, date: { gte: fromDay, lt: rangeEnd } },
        select: { date: true, startMin: true, endMin: true, kind: true, note: true },
      }),
      this.prisma.personalEvent.findMany({
        // 老师在「我的日程」登记的时段是空档计算的权威数据源：FREE=开放可约，EVENT/OUTING/BUSY=占用
        where: { userId: ownerId, date: { gte: fromDay, lt: rangeEnd } },
        select: { date: true, startMin: true, endMin: true, kind: true, title: true, note: true },
      }),
      this.prisma.meeting.findMany({
        where: {
          deletedAt: null,
          status: { not: 'CANCELLED' },
          startAt: { lt: rangeEnd },
          endAt: { gt: fromDay },
          OR: [{ ownerId }, { participantIds: { has: ownerId } }],
        },
        select: { id: true, title: true, startAt: true, endAt: true, status: true },
      }),
      this.prisma.meetingBooking.findMany({
        where: { ownerId, status: { in: ['PENDING', 'CONFIRMED'] }, startAt: { lt: rangeEnd }, endAt: { gt: fromDay } },
        select: { id: true, title: true, startAt: true, endAt: true, status: true, requester: { select: { name: true } } },
      }),
    ]);

    const days: {
      date: string;
      weekday: string;
      free: string[];
      freeRanges: { startMin: number; endMin: number }[];
      busy: { time: string; label: string }[];
      note?: string;
    }[] = [];

    for (let cur = fromDay; cur.getTime() <= toDay.getTime(); cur = this.addDays(cur, 1)) {
      const r = this.dayOpenRanges({ oneoffs, events, meetings, bookings }, cur);
      const row: (typeof days)[number] = {
        date: fmtBeijingDate(cur),
        weekday: weekdayLabel(this.bjWeekdayOf(cur)),
        free: r.freeRanges.map((x) => slotRangeLabel(x.startMin, x.endMin)),
        freeRanges: r.freeRanges,
        busy: r.busy,
      };
      if (r.note) row.note = r.note;
      days.push(row);
    }
    return { days };
  }

  /** 解析查询区间：默认今天起 7 天；最早今天、最长 21 天 */
  private parseScheduleRange(args: any) {
    const today = this.bjDayStart();
    let from = this.parseBjDay(args?.dateFrom) ?? today;
    let to = this.parseBjDay(args?.dateTo) ?? this.addDays(from, 6);
    if (to.getTime() < from.getTime()) [from, to] = [to, from];
    if (from.getTime() < today.getTime()) from = today;
    const cap = this.addDays(from, 20);
    if (to.getTime() > cap.getTime()) to = cap;
    return { from, to };
  }

  /** 约时间机器人上下文：被约人是谁 + 当前说话的人是否本人（决定能做什么） */
  private async buildScheduleBotContext(me: CurrentUserPayload, bot: AgentBotDef): Promise<string> {
    const owner = await this.resolveBotOwner(bot);
    if (!owner) {
      // 合并版还没识别出约谁：不下场查数据，先让模型把「约谁」问清楚
      if (!bot.ownerName) {
        return `【约时间机器人】这是合并版约时间助手（可约：书书老师 / 杨力老师）。当前还不知道用户要约谁：先问清楚「约书书老师还是杨力老师」（一句话问完，别啰嗦）；用户确认前不要调用 owner_availability / owner_agenda / owner_bookings，也不要发起 BOOKING_CREATE。`;
      }
      return `【约时间机器人】被约人「${bot.ownerName}」账号未找到或已停用：你无法查空档、也收不了预约，请如实告知用户联系管理员绑定账号，绝不编造时间。`;
    }
    const isOwner = owner.id === me.id;
    if (!isOwner) {
      return [
        `【约时间机器人】被约人=${owner.name}（用户口里的「${bot.ownerName}」就是这位）；当前说话的人=${me.name}（访客/同事）。`,
        `访客视角可用：owner_availability 查空档、owner_bookings 查自己发过的预约、BOOKING_CREATE 发起预约（会出确认卡，老师收到钉钉私聊后确认）。不能替老师登记时间、不能审批。`,
      ].join('\n');
    }
    // 本人视角：把「谁约了我 + 近期空档」快照直接注入上下文，老师一开口助手就主动汇报，不用先查一轮
    const now = new Date();
    const pending = await this.prisma.meetingBooking.findMany({
      where: { ownerId: owner.id, status: 'PENDING', endAt: { gt: now } },
      orderBy: { startAt: 'asc' },
      take: 10,
      select: { id: true, title: true, note: true, startAt: true, endAt: true, requester: { select: { name: true } } },
    });
    // 按「天」归一化：computeAvailability 以入参当天零点为基准逐日迭代，传当前时刻会让首日边界错位
    const avail = await this.computeAvailability(owner.id, this.bjDayStart(now), this.bjDayStart(this.addDays(now, 7)));
    const freeDays = avail.days
      .filter((d) => d.free.length)
      .map((d) => `${d.date}（${d.weekday}）${d.free.join('、')}${d.note ? `［${d.note}］` : ''}`);
    return [
      `【约时间机器人】被约人=${owner.name}（用户口里的「${bot.ownerName}」就是这位）；当前说话的人=${me.name}（就是被约人本人）。`,
      `【待确认预约】${pending.length ? pending.map((b) => `${b.requester?.name ?? ''} 约 ${fmtBeijing(b.startAt).slice(5, 16)}-${fmtBeijing(b.endAt).slice(11, 16)}（${b.title || '未填事由'}，bookingId=${b.id}）`).join('；') : '暂无'}。第一句话就要向老师汇报这些待确认预约（有冲突的给出你的建议），老师答复后用 BOOKING_DECIDE 批准/驳回（note 会转告对方），或用 TIME_SLOT_SET 登记时间。`,
      `【未来 7天空档概览】${freeDays.length ? freeDays.join('；') : '暂无登记空档'}。`,
      `本人视角可用：owner_agenda 看自己近期安排与待审批预约；TIME_SLOT_SET 登记「临时可约 / 临时不可约」时段；BOOKING_DECIDE 审批别人发来的预约。你是老师的分身助理：时间冲突时可直接代表老师答复成员（驳回并附原因与建议改期空档，系统会钉钉私聊通知对方）。`,
    ].join('\n');
  }

  private async toolOwnerAvailability(bot: AgentBotDef | undefined, args: any) {
    const owner = await this.resolveBotOwner(bot);
    if (!owner) return { error: bot?.ownerName ? `被约人「${bot.ownerName}」账号未绑定或已停用，请管理员检查` : '还没确认要约哪位老师：请先问用户约书书老师还是杨力老师，确认后再查' };
    const { from, to } = this.parseScheduleRange(args);
    const data = await this.computeAvailability(owner.id, from, to);
    return {
      owner: owner.name,
      from: fmtBeijingDate(from),
      to: fmtBeijingDate(to),
      days: data.days.map((d) => ({ date: d.date, weekday: d.weekday, free: d.free, busy: d.busy, note: d.note })),
      hint: 'free 为可约空档，完全来自老师登记的排班与开放时段；free 为空的天一律不可约，绝不能向用户推荐或假装有空',
    };
  }

  private async toolOwnerAgenda(me: CurrentUserPayload, bot: AgentBotDef | undefined, args: any) {
    const owner = await this.resolveBotOwner(bot);
    if (!owner) return { error: bot?.ownerName ? `被约人「${bot.ownerName}」账号未绑定或已停用，请管理员检查` : '还没确认要约哪位老师：请先问用户约书书老师还是杨力老师，确认后再查' };
    const { from, to } = this.parseScheduleRange(args);
    const rangeEnd = this.addDays(to, 1);
    const isOwner = owner.id === me.id;
    const data = await this.computeAvailability(owner.id, from, to);
    const bookings = await this.prisma.meetingBooking.findMany({
      where: {
        ...(isOwner ? { ownerId: owner.id } : { ownerId: owner.id, requesterId: me.id }),
        startAt: { lt: rangeEnd },
        endAt: { gt: from },
      },
      orderBy: { startAt: 'asc' },
      take: 40,
      select: { id: true, title: true, note: true, startAt: true, endAt: true, status: true, requester: { select: { name: true } } },
    });
    return {
      owner: owner.name,
      perspective: isOwner ? '被约人本人' : '访客',
      from: fmtBeijingDate(from),
      to: fmtBeijingDate(to),
      days: data.days.map((d) => ({ date: d.date, weekday: d.weekday, free: d.free, busy: d.busy, note: d.note })),
      bookings: bookings.map((b) => ({
        id: b.id,
        who: b.requester?.name ?? '',
        start: fmtBeijing(b.startAt).slice(0, 16),
        end: fmtBeijing(b.endAt).slice(11, 16),
        status: b.status,
        title: b.title,
        note: b.note,
      })),
      hint: isOwner
        ? 'PENDING 的预约可用 BOOKING_DECIDE 批准/驳回；临时空档用 TIME_SLOT_SET 登记'
        : '这里只显示你自己向该老师发起的预约，别人的预约你看不到',
    };
  }

  private async toolOwnerBookings(me: CurrentUserPayload, bot: AgentBotDef | undefined, args: any) {
    const owner = await this.resolveBotOwner(bot);
    if (!owner) return { error: bot?.ownerName ? `被约人「${bot.ownerName}」账号未绑定或已停用，请管理员检查` : '还没确认要约哪位老师：请先问用户约书书老师还是杨力老师，确认后再查' };
    const isOwner = owner.id === me.id;
    const status = String(args?.status ?? '').toUpperCase();
    const statusFilter = ['PENDING', 'CONFIRMED', 'REJECTED', 'CANCELLED'].includes(status) ? [status] : isOwner ? ['PENDING', 'CONFIRMED'] : undefined;
    const rows = await this.prisma.meetingBooking.findMany({
      where: {
        ...(isOwner ? { ownerId: owner.id } : { ownerId: owner.id, requesterId: me.id }),
        ...(statusFilter ? { status: { in: statusFilter } } : {}),
      },
      orderBy: { startAt: 'desc' },
      take: 30,
      select: { id: true, title: true, note: true, startAt: true, endAt: true, status: true, decideNote: true, requester: { select: { name: true } } },
    });
    return {
      owner: owner.name,
      perspective: isOwner ? '被约人本人（看谁约了我）' : '发起人（只能看自己的预约）',
      bookings: rows.map((b) => ({
        id: b.id,
        who: b.requester?.name ?? '',
        start: fmtBeijing(b.startAt).slice(0, 16),
        end: fmtBeijing(b.endAt).slice(11, 16),
        status: b.status,
        title: b.title,
        note: b.note,
        decideNote: b.decideNote,
      })),
    };
  }

  // ---- 我的日程：统一时间轴聚合（工作台 tab / 老师卡片 / myday 机器人三处共用，数据打通的关键） ----

  /** 个人事件/时段的展示标签 */
  private eventKindCn(kind: string) {
    return kind === 'FREE' ? '开放可约' : kind === 'BUSY' ? '占用' : kind === 'OUTING' ? '外出' : '日程安排';
  }

  /**
   * 某人某天的完整时间轴：我发布的会议 + 别人约我的 + 我约别人的 + 个人日程/外出 + 当天到期任务 + 空余计算
   * 会议含「我发起的」与「我参加的」（participantIds）；预约含「别人约我的（PENDING/CONFIRMED）」与「我约别人的（CONFIRMED）」
   */
  private async buildDayTimeline(userId: string, day: Date) {
    const dayEnd = this.addDays(day, 1);
    const dow = this.bjWeekdayOf(day);
    const inDay = (s: Date, e: Date) => e.getTime() > day.getTime() && s.getTime() < dayEnd.getTime();
    const toMin = (t: Date) => {
      const clamped = Math.min(Math.max(t.getTime(), day.getTime()), dayEnd.getTime());
      return Math.round((clamped - day.getTime()) / 60000);
    };
    const [oneoffs, meetings, bookings, events] = await Promise.all([
      this.prisma.userTimeSlot.findMany({
        where: { userId, date: day },
        select: { date: true, startMin: true, endMin: true, kind: true, note: true },
      }),
      this.prisma.meeting.findMany({
        where: {
          deletedAt: null,
          status: { notIn: ['CANCELLED'] },
          startAt: { lt: dayEnd },
          endAt: { gt: day },
          OR: [{ ownerId: userId }, { participantIds: { has: userId } }],
        },
        orderBy: { startAt: 'asc' },
        select: { id: true, title: true, location: true, startAt: true, endAt: true, status: true, scope: true },
      }),
      this.prisma.meetingBooking.findMany({
        where: {
          status: { in: ['PENDING', 'CONFIRMED'] },
          startAt: { lt: dayEnd },
          endAt: { gt: day },
          OR: [{ ownerId: userId }, { requesterId: userId }],
        },
        orderBy: { startAt: 'asc' },
        select: { id: true, title: true, note: true, startAt: true, endAt: true, status: true, ownerId: true, requesterId: true, owner: { select: { name: true } }, requester: { select: { name: true } } },
      }),
      this.prisma.personalEvent.findMany({ where: { userId, date: day }, orderBy: { startMin: 'asc' } }),
    ]);
    const items: any[] = [];
    for (const m of meetings) {
      items.push({
        type: 'MEETING',
        refId: m.id,
        startMin: toMin(m.startAt),
        endMin: toMin(m.endAt),
        label: `会议《${m.title}》${m.location ? ` @${m.location}` : ''}`,
        title: m.title,
        location: m.location ?? null,
        status: m.status,
        time: slotRangeLabel(toMin(m.startAt), toMin(m.endAt)),
      });
    }
    for (const b of bookings) {
      const asOwner = b.ownerId === userId;
      const who = asOwner ? b.requester?.name ?? '成员' : b.owner?.name ?? '';
      const stCn = b.status === 'CONFIRMED' ? '已确认' : '待确认';
      items.push({
        type: 'BOOKING',
        refId: b.id,
        direction: asOwner ? 'IN' : 'OUT',
        startMin: toMin(b.startAt),
        endMin: toMin(b.endAt),
        label: `${asOwner ? `${who} 约我` : `我约 ${who}`}（${b.title || '未填事由'}）`,
        title: b.title,
        who,
        status: b.status,
        statusCn: stCn,
        time: slotRangeLabel(toMin(b.startAt), toMin(b.endAt)),
      });
    }
    // 我名下当天到期的任务（未完成）：也进日程，提醒「今天有要交的活」
    const dueTasks = await this.prisma.task.findMany({
      where: {
        assigneeId: userId,
        status: { not: 'DONE' },
        dueDate: { gte: day, lt: dayEnd },
      },
      select: { id: true, title: true, dueDate: true, project: { select: { name: true } } },
      orderBy: { dueDate: 'asc' },
    });
    for (const t of dueTasks) {
      if (!t.dueDate) continue; // 查询条件限定 dueDate 非空，这里仅为类型收窄
      const m = toMin(t.dueDate);
      items.push({
        type: 'TASK',
        refId: t.id,
        startMin: m,
        endMin: Math.min(m + 60, 1440),
        label: `任务截止 · ${t.title}${t.project?.name ? `（${t.project.name}）` : ''}`,
        title: t.title,
        projectName: t.project?.name ?? null,
        time: slotRangeLabel(m, Math.min(m + 60, 1440)),
      });
    }
    for (const ev of events) {
      items.push({
        type: 'EVENT',
        refId: ev.id,
        kind: ev.kind,
        startMin: ev.startMin,
        endMin: ev.endMin,
        label: ev.kind === 'EVENT' ? `我的安排 · ${ev.title}` : `${this.eventKindCn(ev.kind)}${ev.title ? ` · ${ev.title}` : ''}`,
        title: ev.title,
        note: ev.note ?? null,
        time: slotRangeLabel(ev.startMin, ev.endMin),
      });
    }
    items.sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
    // 空余/可约口径与约时间机器人完全同源（dayOpenRanges 共享方法）：基准=老师主动登记的开放时段（日程FREE∪临时开放）；占用=会议+预约+日程安排/外出/占用
    // 周排班只是工作时间不算可约；没登记开放的日子就没有空余（前端据此给登记引导）
    const r = this.dayOpenRanges(
      {
        oneoffs,
        events: events.map((e) => ({ date: e.date, startMin: e.startMin, endMin: e.endMin, kind: e.kind, title: e.title, note: e.note })),
        meetings: meetings.map((m) => ({ startAt: m.startAt, endAt: m.endAt, title: m.title, status: m.status })),
        bookings: bookings.map((b) => ({ startAt: b.startAt, endAt: b.endAt, status: b.status, requester: { name: b.requester?.name ?? null } })),
      },
      day,
    );
    // 与 dayOpenRanges 同口径算出的 free 即可约时段（openForBooking 统一 true：free 就是成员能约的时段）
    const freeItems = r.freeRanges.map((x) => ({
      startMin: x.startMin,
      endMin: x.endMin,
      time: slotRangeLabel(x.startMin, x.endMin),
      openForBooking: true,
    }));
    // scheduleBasis：可约时段的基准来源——custom=已登记开放时段；default=未登记（前端据此提示先登记可约时间）
    return {
      date: fmtBeijingDate(day),
      weekday: weekdayLabel(dow),
      dow,
      items,
      free: freeItems,
      scheduleBasis: oneoffs.some((o) => o.kind !== 'BUSY') || events.some((e) => e.kind === 'FREE') ? 'custom' : 'default',
    };
  }

  /** 我某天的完整时间轴（工作台「我的日程」tab 与 myday 机器人共用） */
  async getTimeline(me: CurrentUserPayload, dateStr?: string) {
    await this.assertVisible(me);
    const day = this.parseBjDay(String(dateStr ?? '').slice(0, 10)) ?? this.bjDayStart();
    const t = await this.buildDayTimeline(me.id, day);
    return { ...t, today: fmtBeijingDate(this.bjDayStart()) };
  }

  /** 我未来 7 天的时间轴（老师卡片「我的空闲时间设置」周网格用） */
  async getWeekTimeline(me: CurrentUserPayload, dateStr?: string) {
    await this.assertVisible(me);
    const start = this.parseBjDay(String(dateStr ?? '').slice(0, 10)) ?? this.bjDayStart();
    const days: any[] = [];
    for (let i = 0; i < 7; i++) days.push(await this.buildDayTimeline(me.id, this.addDays(start, i)));
    return { days, today: fmtBeijingDate(this.bjDayStart()) };
  }

  /**
   * 我的整月日程总览（月历视图）：一次范围查询拉全月 会议/预约/个人日程/任务截止，按天分组。
   * 与 buildDayTimeline 的区别：不逐日算空余（月历格不需要），条目为轻量结构。
   */
  async getMonthTimeline(me: CurrentUserPayload, monthStr?: string) {
    await this.assertVisible(me);
    const mt = /^(\d{4})-(\d{2})$/.exec(String(monthStr ?? '').slice(0, 7));
    const firstDay = mt
      ? this.parseBjDay(`${mt[1]}-${mt[2]}-01`)!
      : this.parseBjDay(`${fmtBeijingDate(this.bjDayStart()).slice(0, 7)}-01`)!;
    const y = firstDay.getUTCFullYear();
    const mo = firstDay.getUTCMonth();
    const daysInMonth = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
    const monthEnd = new Date(firstDay.getTime() + daysInMonth * 86400000);
    const userId = me.id;

    const [meetings, bookings, events, dueTasks] = await Promise.all([
      this.prisma.meeting.findMany({
        where: {
          deletedAt: null,
          status: { notIn: ['CANCELLED'] },
          startAt: { lt: monthEnd },
          endAt: { gt: firstDay },
          OR: [{ ownerId: userId }, { participantIds: { has: userId } }],
        },
        orderBy: { startAt: 'asc' },
        select: { id: true, title: true, location: true, startAt: true, endAt: true, status: true },
      }),
      this.prisma.meetingBooking.findMany({
        where: {
          status: { in: ['PENDING', 'CONFIRMED'] },
          startAt: { lt: monthEnd },
          endAt: { gt: firstDay },
          OR: [{ ownerId: userId }, { requesterId: userId }],
        },
        orderBy: { startAt: 'asc' },
        select: { id: true, title: true, startAt: true, endAt: true, status: true, ownerId: true, requesterId: true, owner: { select: { name: true } }, requester: { select: { name: true } } },
      }),
      this.prisma.personalEvent.findMany({
        where: { userId, date: { gte: firstDay, lt: monthEnd } },
        orderBy: { startMin: 'asc' },
      }),
      this.prisma.task.findMany({
        where: { assigneeId: userId, status: { not: 'DONE' }, dueDate: { gte: firstDay, lt: monthEnd } },
        select: { id: true, title: true, dueDate: true, project: { select: { name: true } } },
        orderBy: { dueDate: 'asc' },
      }),
    ]);

    const bjDateOf = (d: Date) => fmtBeijingDate(d);
    const buckets = new Map<string, any[]>();
    const dayKeys: string[] = [];
    for (let i = 0; i < daysInMonth; i++) {
      const k = bjDateOf(this.addDays(firstDay, i));
      dayKeys.push(k);
      buckets.set(k, []);
    }
    const pushTo = (dates: string[], item: any) => {
      for (const k of dates) buckets.get(k)?.push({ ...item });
    };
    // 跨天条目落到其覆盖的每一天（封顶 31 天防爆量）
    const coveredDays = (s: Date, e: Date) => {
      const out: string[] = [];
      for (let i = 0; i < daysInMonth; i++) {
        const d = this.addDays(firstDay, i);
        const dEnd = this.addDays(d, 1);
        if (e.getTime() > d.getTime() && s.getTime() < dEnd.getTime()) out.push(bjDateOf(d));
      }
      return out.slice(0, 31);
    };

    for (const m of meetings) {
      pushTo(coveredDays(m.startAt, m.endAt), {
        type: 'MEETING', refId: m.id, title: m.title, location: m.location ?? null,
        time: `${fmtBeijing(m.startAt).slice(11, 16)}-${fmtBeijing(m.endAt).slice(11, 16)}`,
      });
    }
    for (const b of bookings) {
      const asOwner = b.ownerId === userId;
      const who = asOwner ? b.requester?.name ?? '成员' : b.owner?.name ?? '';
      pushTo(coveredDays(b.startAt, b.endAt), {
        type: 'BOOKING', refId: b.id, direction: asOwner ? 'IN' : 'OUT', who,
        title: b.title || (asOwner ? `${who} 约我` : `我约 ${who}`),
        status: b.status,
        time: `${fmtBeijing(b.startAt).slice(11, 16)}-${fmtBeijing(b.endAt).slice(11, 16)}`,
      });
    }
    for (const t of dueTasks) {
      if (!t.dueDate) continue;
      pushTo([bjDateOf(t.dueDate)], {
        type: 'TASK', refId: t.id, title: t.title, projectName: t.project?.name ?? null,
        time: fmtBeijing(t.dueDate).slice(11, 16),
      });
    }
    for (const ev of events) {
      pushTo([bjDateOf(ev.date)], {
        type: ev.kind === 'FREE' ? 'FREE' : ev.kind === 'OUTING' ? 'OUTING' : 'EVENT',
        refId: ev.id, kind: ev.kind, title: ev.title || this.eventKindCn(ev.kind), note: ev.note ?? null,
        time: ev.startMin ? `${fmtMinuteOfDay(ev.startMin)}-${fmtMinuteOfDay(ev.endMin)}` : '',
        allDay: !ev.startMin,
      });
    }

    const days = dayKeys.map((k) => {
      const items = buckets.get(k) ?? [];
      const counts: Record<string, number> = {};
      for (const it of items) counts[it.type] = (counts[it.type] ?? 0) + 1;
      return { date: k, items, counts, total: items.length };
    });
    const stats: Record<string, number> = {};
    for (const d of days) for (const [k, v] of Object.entries(d.counts)) stats[k] = (stats[k] ?? 0) + v;
    return {
      month: bjDateOf(firstDay).slice(0, 7),
      days,
      stats,
      today: fmtBeijingDate(this.bjDayStart()),
    };
  }

  /** 新增个人日程/可约时段；与会议/预约/已有日程冲突时返回 warning（不硬拦，由用户决定） */
  async createEvent(me: CurrentUserPayload, body: { date?: string; startMin?: number | string; endMin?: number | string; kind?: string; title?: string; note?: string; source?: string }) {
    await this.assertVisible(me);
    const day = this.parseBjDay(String(body?.date ?? '').slice(0, 10));
    if (!day) throw new BadRequestException('日期不合法（YYYY-MM-DD）');
    const startMin = this.parseClockToMin(body?.startMin);
    const endMin = this.parseClockToMin(body?.endMin);
    if (startMin === null || endMin === null || endMin <= startMin) throw new BadRequestException('时段不合法，结束须晚于开始');
    if (endMin > 1440) throw new BadRequestException('时段不能跨天，请拆成两条');
    const kind = ['EVENT', 'FREE', 'BUSY', 'OUTING'].includes(String(body?.kind ?? '').toUpperCase()) ? String(body.kind).toUpperCase() : 'EVENT';
    const title = String(body?.title ?? '').trim().slice(0, 80) || (kind === 'EVENT' ? '' : '');
    if (kind === 'EVENT' && title.length < 2) throw new BadRequestException('请写清楚这个时间要做什么（事项至少 2 个字）');
    const sv = new Date(day.getTime() + startMin * 60000);
    const ev = new Date(day.getTime() + endMin * 60000);
    const conflict = await this.findOwnerConflict(me.id, sv, ev);
    const row = await this.prisma.personalEvent.create({
      data: {
        userId: me.id,
        date: day,
        startMin,
        endMin,
        kind,
        title: title || this.eventKindCn(kind),
        note: String(body?.note ?? '').trim().slice(0, 300) || null,
        source: body?.source === 'agent' ? 'agent' : 'manual',
      },
    });
    return { ok: true, id: row.id, warning: conflict ? `与已有安排冲突：${conflict}` : null };
  }

  /** 编辑个人日程（只能改自己的） */
  async updateEvent(me: CurrentUserPayload, id: string, body: { startMin?: number | string; endMin?: number | string; title?: string; note?: string; kind?: string; date?: string }) {
    await this.assertVisible(me);
    const row = await this.prisma.personalEvent.findUnique({ where: { id: String(id ?? '') } });
    if (!row) throw new NotFoundException('日程不存在');
    if (row.userId !== me.id) throw new ForbiddenException('只能编辑自己的日程');
    const data: any = {};
    if (body?.date !== undefined) {
      const day = this.parseBjDay(String(body.date).slice(0, 10));
      if (!day) throw new BadRequestException('日期不合法');
      data.date = day;
    }
    const startMin = body?.startMin !== undefined ? this.parseClockToMin(body.startMin) : row.startMin;
    const endMin = body?.endMin !== undefined ? this.parseClockToMin(body.endMin) : row.endMin;
    if (startMin === null || endMin === null || endMin <= startMin) throw new BadRequestException('时段不合法，结束须晚于开始');
    data.startMin = startMin;
    data.endMin = endMin;
    if (body?.title !== undefined) {
      const title = String(body.title ?? '').trim().slice(0, 80);
      if (row.kind === 'EVENT' && title.length < 2) throw new BadRequestException('事项至少 2 个字');
      data.title = title || row.title;
    }
    if (body?.note !== undefined) data.note = String(body.note ?? '').trim().slice(0, 300) || null;
    if (body?.kind !== undefined && ['EVENT', 'FREE', 'BUSY', 'OUTING'].includes(String(body.kind).toUpperCase())) data.kind = String(body.kind).toUpperCase();
    await this.prisma.personalEvent.update({ where: { id: row.id }, data });
    return { ok: true };
  }

  /** 删除个人日程（只能删自己的） */
  async deleteEvent(me: CurrentUserPayload, id: string) {
    await this.assertVisible(me);
    const row = await this.prisma.personalEvent.findUnique({ where: { id: String(id ?? '') } });
    if (!row) throw new NotFoundException('日程不存在');
    if (row.userId !== me.id) throw new ForbiddenException('只能删除自己的日程');
    await this.prisma.personalEvent.delete({ where: { id: row.id } });
    return { ok: true };
  }

  /** myday 机器人工具：查自己的时间轴（某天或区间，最多 14 天） */
  private async toolMySchedule(me: CurrentUserPayload, args: any) {
    const start = this.parseBjDay(String(args?.date ?? args?.dateFrom ?? '').slice(0, 10)) ?? this.bjDayStart();
    let end = this.parseBjDay(String(args?.dateTo ?? '').slice(0, 10)) ?? start;
    if (end.getTime() < start.getTime()) end = start;
    const cap = this.addDays(start, 13);
    if (end.getTime() > cap.getTime()) end = cap;
    const days: any[] = [];
    for (let d = start; d.getTime() <= end.getTime(); d = this.addDays(d, 1)) {
      const t = await this.buildDayTimeline(me.id, d);
      days.push({
        date: t.date,
        weekday: t.weekday,
        busy: t.items.filter((x) => x.type !== 'WORK' && !(x.type === 'EVENT' && x.kind === 'FREE')).map((x) => `${x.time} ${x.label}${x.statusCn ? `（${x.statusCn}）` : ''}`),
        work: t.items.filter((x) => x.type === 'WORK').map((x) => x.time),
        free: t.free.map((x) => `${x.time}${x.openForBooking ? '（已开放可约）' : ''}`),
      });
    }
    return {
      perspective: '当前用户本人',
      days,
      hint: 'busy 为会议/预约/我的安排；free 为空余时段（openForBooking=已开放给同事约会议）；回答请按天用人话复述，不要输出 JSON',
    };
  }

  /** 该老师某时段是否已有会议/预约（冲突检测） */
  private async findOwnerConflict(ownerId: string, sv: Date, ev: Date): Promise<string | null> {
    const m = await this.prisma.meeting.findFirst({
      where: {
        deletedAt: null,
        status: { not: 'CANCELLED' },
        startAt: { lt: ev },
        endAt: { gt: sv },
        OR: [{ ownerId }, { participantIds: { has: ownerId } }],
      },
      orderBy: { startAt: 'asc' },
      select: { title: true, startAt: true, endAt: true },
    });
    if (m) return `会议《${m.title}》${fmtBeijing(m.startAt).slice(11, 16)}-${fmtBeijing(m.endAt).slice(11, 16)}`;
    const b = await this.prisma.meetingBooking.findFirst({
      where: { ownerId, status: { in: ['PENDING', 'CONFIRMED'] }, startAt: { lt: ev }, endAt: { gt: sv } },
      orderBy: { startAt: 'asc' },
      select: { status: true, startAt: true, endAt: true, requester: { select: { name: true } } },
    });
    if (b) {
      return `${b.status === 'CONFIRMED' ? '已确认' : '待确认'}预约（${b.requester?.name ?? '成员'}）${fmtBeijing(b.startAt).slice(11, 16)}-${fmtBeijing(
        b.endAt,
      ).slice(11, 16)}`;
    }
    // 个人日程也是冲突源：老师在「我的日程」里安排的事项/占用时段，别人不能再约
    const pe = await this.prisma.personalEvent.findFirst({
      where: {
        userId: ownerId,
        kind: { in: ['EVENT', 'BUSY'] },
        date: this.bjDayStart(sv),
        startMin: { lt: this.bjMinuteOfDay(ev) },
        endMin: { gt: this.bjMinuteOfDay(sv) },
      },
      orderBy: { startMin: 'asc' },
      select: { kind: true, title: true, startMin: true, endMin: true },
    });
    if (pe) {
      return `日程安排「${pe.title}」${slotRangeLabel(pe.startMin, pe.endMin)}`;
    }
    return null;
  }

  /** 该时段是否完全落在老师登记的可约空档内（用于确认卡提示，不硬拦） */
  private async insideOwnerFree(ownerId: string, sv: Date, ev: Date): Promise<boolean> {
    const day = this.bjDayStart(sv);
    if (this.bjDayStart(ev).getTime() !== day.getTime()) return false;
    const data = await this.computeAvailability(ownerId, day, day);
    const row = data.days[0];
    if (!row) return false;
    const s = this.bjMinuteOfDay(sv);
    const e = this.bjMinuteOfDay(ev);
    return row.freeRanges.some((r) => r.startMin <= s && r.endMin >= e);
  }

  // ---- 动作计划（只生成不执行；前端确认后调现有接口） ----

  private async buildAction(me: CurrentUserPayload, scope: any, action: any, tier = 'manager', bot?: AgentBotDef): Promise<any | null> {
    const kind = String(action?.kind ?? '').toUpperCase();
    if (!ACTION_KINDS.has(kind)) return null;
    // 档位硬拦截（与 runTool 同一道理）：员工档只能动自己的任务与日报/周报
    if (tier === 'member' && !MEMBER_ACTIONS.has(kind)) return null;
    // 专属机器人动作白名单：只查不动的机器人（如项目管家）动作集为空集，一律不出卡片
    if (bot?.actions && !bot.actions.has(kind)) return null;
    try {
      switch (kind) {
        case 'MEETING_CREATE':
          return await this.planMeetingCreate(me, scope, action);
        case 'MEETING_PUBLISH':
        case 'MEETING_NOTIFY':
          return await this.planMeetingNotifyLike(me, kind, scope, action);
        case 'WEEKLY_SEND_GROUP':
          return await this.planWeeklySendGroup(me, scope, action);
        case 'WEEKLY_CHASE':
          return await this.planWeeklyChase(me, scope, action);
        case 'TASK_CREATE':
          return await this.planTaskCreate(me, scope, action);
        case 'TASK_PATCH':
          return await this.planTaskPatch(me, scope, action, tier);
        case 'OVERDUE_CHASE':
          return await this.planOverdueChase(me, scope, action);
        case 'NOTIFY_BROADCAST':
          return this.planNotify(me, scope, action);
        case 'DAILY_SUBMIT':
          return await this.planDaily(me, action);
        case 'WEEKLY_SUBMIT':
          return await this.planWeekly(me, scope, action);
        case 'WORK_SCHEDULE_SET':
          return await this.planWorkScheduleSet(me, action);
        case 'DAILY_CHASE':
          return await this.planDailyChase(me, scope, action);
        case 'RISK_ALERT':
          return await this.planRiskAlert(me, scope, action);
        case 'BOOKING_SLOT_PICK':
          return await this.planBookingSlotPick(me, bot, action);
        case 'BOOKING_AVAIL_GRID':
          return await this.planBookingAvailGrid(me, bot, action);
        case 'BOOKING_CREATE':
          return await this.planBookingCreate(me, bot, action);
        case 'TIME_SLOT_SET':
          return await this.planTimeSlotSet(me, bot, action);
        case 'BOOKING_DECIDE':
          return await this.planBookingDecide(me, bot, action);
        case 'EVENT_CREATE':
          return await this.planEventCreate(me, action);
        case 'EVENT_DELETE':
          return await this.planEventDelete(me, action);
      }
    } catch (e: any) {
      this.logger.warn(`Agent 动作计划失败 kind=${kind}: ${e?.message ?? e}`);
      return null;
    }
  }

  private async planMeetingCreate(me: CurrentUserPayload, scope: any, action: any) {
    const a = action ?? {};
    const title = String(a.title ?? '').trim();
    const agenda = String(a.agenda ?? '').trim();
    if (title.length < 2 || !agenda) return null;

    let projectId: string | null = null;
    let projectName: string | null = null;
    if (a.projectName) {
      const p = this.resolveProject(scope, a.projectName);
      if (p instanceof Error) return null;
      projectId = p.id;
      projectName = p.name;
    }
    // scope 推断：绑定项目→PROJECT；ADMIN→COMPANY；部门负责人→DEPT；其余→PERSONAL
    const scopeKind = projectId ? 'PROJECT' : me.role === Role.ADMIN ? 'COMPANY' : me.role === Role.DEPT_LEADER ? 'DEPT' : 'PERSONAL';

    const names: string[] = Array.from(new Set((Array.isArray(a.participantNames) ? a.participantNames : []).map((x) => String(x ?? '').trim()).filter(Boolean)));
    const participantIds: string[] = [];
    const resolved: { name: string; dept: string }[] = [];
    const unknown: string[] = [];
    for (const nm of names) {
      const hit = this.matchOne(scope.members, (u: any) => u.name, nm);
      if (hit instanceof Error) unknown.push(nm);
      else {
        if (!participantIds.includes(hit.id)) participantIds.push(hit.id);
        resolved.push({ name: hit.name, dept: hit.dept });
      }
    }
    // 时间：模型输出 ISO 串（前端本地时区），后端只做有效性校验供确认卡展示
    const startAt = String(a.startAt ?? '');
    const endAt = String(a.endAt ?? '');
    const sv = new Date(startAt);
    const ev = new Date(endAt);
    if (!startAt || !endAt || Number.isNaN(sv.getTime()) || Number.isNaN(ev.getTime()) || ev <= sv) {
      return { kind: 'MEETING_CREATE', needClarify: 'startAt/endAt', reason: '会议时间缺失或结束不晚于开始，请向用户确认具体时间（如「明天15:00~16:00」）' };
    }

    let groupConversationId: string | null = null;
    let groupName: string | null = null;
    if (a.groupName) {
      const g = this.resolveGroup(scope, a.groupName);
      if (g instanceof Error) return null;
      groupConversationId = g.conversationId;
      groupName = g.groupName;
    }
    if (unknown.length) {
      return { kind: 'MEETING_CREATE', needClarify: 'participantNames', reason: `这些人名我没在你的可见范围内找到：${unknown.join('、')}，请确认是谁` };
    }
    return {
      kind: 'MEETING_CREATE',
      title,
      agenda,
      scope: scopeKind,
      projectId,
      projectName,
      startAt,
      endAt,
      startLabel: fmtBeijing(sv).slice(0, 16),
      endLabel: fmtBeijing(ev).slice(11, 16),
      participantIds,
      participantNames: resolved,
      location: String(a.location ?? '').trim() || null,
      publish: a.publish !== false,
      groupConversationId,
      groupName,
    };
  }

  private async planMeetingNotifyLike(me: CurrentUserPayload, kind: string, scope: any, action: any) {
    const m = this.resolveMeeting(scope, action?.meetingTitle);
    if (m instanceof Error) return { kind, needClarify: 'meetingTitle', reason: m.message };
    const kindName = kind === 'MEETING_NOTIFY' ? String(action?.notifyKind ?? 'INVITE').toUpperCase() : 'INVITE';
    if (!['INVITE', 'GROUP', 'START', 'MINUTES', 'MATERIAL', 'WRAP_UP'].includes(kindName)) return null;
    return {
      kind,
      meetingId: m.id,
      meetingTitle: m.title,
      meetingStatus: m.status,
      notifyKind: kindName,
      label: kind === 'MEETING_PUBLISH' ? `发布会议《${m.title}》（草稿→已安排，发邀请通知）` : `为会议《${m.title}》补发「${kindName}」通知`,
    };
  }

  private async planWeeklySendGroup(me: CurrentUserPayload, scope: any, action: any) {
    const a = action ?? {};
    const base = a.periodStart ? new Date(a.periodStart) : new Date();
    const monday = beijingMondayOf(Number.isNaN(base.getTime()) ? new Date() : base);
    // 周报现一律个人唯一：个人行优先，兼容历史周仅有项目/部门归属行→取任一（scopeKey 随命中行）；a.projectName/departmentName 不再作为硬过滤
    const rep =
      (await this.prisma.report.findUnique({
        where: { type_ownerId_periodStart_scopeKey: { type: 'WEEKLY', ownerId: me.id, periodStart: monday, scopeKey: '' } },
        select: { id: true, rawContent: true, correctedContent: true, scopeKey: true },
      })) ??
      (await this.prisma.report.findFirst({
        where: { type: 'WEEKLY', ownerId: me.id, periodStart: monday },
        select: { id: true, rawContent: true, correctedContent: true, scopeKey: true },
      }));
    const scopeKey = rep?.scopeKey ?? '';
    const scopeLabel = '个人周报';
    const bodyText = rep ? String(rep.correctedContent ?? '').trim() || String(rep.rawContent ?? '').trim() : '';
    if (!rep || !bodyText) {
      return { kind: 'WEEKLY_SEND_GROUP', needClarify: 'report', reason: `你本周（${beijingMondayDate(monday)} 起）还没有周报，请先写好再发群` };
    }
    const groupNames: string[] = [];
    const groupIds: string[] = [];
    for (const gn of Array.isArray(a.groupNames) ? a.groupNames : []) {
      const g = this.resolveGroup(scope, gn);
      if (g instanceof Error) continue;
      if (!groupIds.includes(g.conversationId)) {
        groupIds.push(g.conversationId);
        groupNames.push(g.groupName);
      }
    }
    if (!groupIds.length) return null;
    return {
      kind: 'WEEKLY_SEND_GROUP',
      periodStart: beijingMondayDate(monday),
      periodStartIso: monday.toISOString(),
      scopeKey,
      scopeLabel,
      reportContent: bodyText,
      groupIds,
      groupNames,
      label: `把${scopeLabel}（${beijingMondayDate(monday)} 周）原文发到：${groupNames.join('、')}`,
    };
  }

  private async planWeeklyChase(me: CurrentUserPayload, scope: any, action: any) {
    const agg = await this.reports.weeklyAggregate(me, { periodStart: action?.periodStart });
    const missing = agg.sections.filter((s: any) => !s.submitted);
    const asked: string[] = Array.from(new Set((Array.isArray(action?.names) ? action.names : []).map((x) => String(x ?? '').trim()).filter(Boolean)));
    let targets = missing;
    if (asked.length) {
      targets = missing.filter((m: any) => asked.some((q) => normName(m.name) === normName(q) || normName(m.name).includes(normName(q))));
      const notMissing = asked.filter((q) => !missing.some((m: any) => normName(m.name).includes(normName(q)) || normName(q).includes(normName(m.name))));
      if (notMissing.length) {
        return { kind: 'WEEKLY_CHASE', needClarify: 'names', reason: `这些人本周其实已交（或不在缺交名单）：${notMissing.join('、')}；当前缺交：${missing.map((m: any) => m.name).join('、') || '（无人缺交）'}` };
      }
    }
    if (!targets.length) {
      return { kind: 'WEEKLY_CHASE', needClarify: 'none', reason: `${agg.weekLabel} 可见范围内无人缺交周报，无需催办` };
    }
    return {
      kind: 'WEEKLY_CHASE',
      weekLabel: agg.weekLabel,
      names: targets.map((t: any) => t.name),
      label: `给缺交的人发站内提醒（${(targets as any[]).map((t) => t.name).join('、')}，共 ${targets.length} 人）`,
    };
  }

  /** 任务下发计划：一条指令可建多任务；项目/指派人都后端名称→id 解析，解不动降级 needClarify */
  private async planTaskCreate(me: CurrentUserPayload, scope: any, action: any) {
    const rawTasks = Array.isArray(action?.tasks) && action.tasks.length ? action.tasks : action?.title ? [action] : [];
    if (!rawTasks.length) return null;
    const tasks: any[] = [];
    const clarifies: string[] = [];
    for (const t of rawTasks.slice(0, 10)) {
      const title = String(t?.title ?? '').trim();
      if (!title) {
        clarifies.push('有任务没给标题，请补充任务内容');
        continue;
      }
      // 指派人：给了人名就必须唯一解析到可见范围内的人
      let assigneeId: string | null = null;
      let assigneeName: string | null = null;
      const whoInput = String(t?.assigneeName ?? '').trim();
      if (whoInput) {
        const hit = this.matchOne(scope.members, (u: any) => u.name, whoInput);
        if (hit instanceof Error) {
          clarifies.push(`「${title}」的指派人：${hit.message}`);
          continue;
        }
        assigneeId = hit.id;
        assigneeName = hit.name;
      }
      // 项目：显式给了就用；没给则按指派人所在项目唯一定位，多命中/无命中反问
      let projectId: string | null = null;
      let projectName: string | null = null;
      if (t?.projectName) {
        const p = this.resolveProject(scope, t.projectName);
        if (p instanceof Error) {
          clarifies.push(`「${title}」的项目：${p.message}`);
          continue;
        }
        projectId = p.id;
        projectName = p.name;
      } else if (assigneeId) {
        const owned = scope.projects.filter((p: any) => p.ownerId === assigneeId);
        const memberIds = (await this.prisma.projectMember.findMany({ where: { userId: assigneeId }, select: { projectId: true } })).map((m) => m.projectId);
        const joined = scope.projects.filter((p: any) => memberIds.includes(p.id));
        const cands = [...new Map([...owned, ...joined].map((p: any) => [p.id, p])).values()];
        if (cands.length === 1) {
          projectId = cands[0].id;
          projectName = cands[0].name;
        } else if (cands.length > 1) {
          clarifies.push(`「${title}」：${assigneeName} 同时属于多个项目（${cands.map((c: any) => c.name).join('、')}），请让用户明确放到哪个项目`);
          continue;
        } else {
          clarifies.push(`「${title}」：${assigneeName} 不在你的任何可见项目里，请让用户先指定项目或确认人名`);
          continue;
        }
      } else {
        clarifies.push(`「${title}」既没给项目也没给指派人，至少需要一项`);
        continue;
      }
      // 指派+项目同时存在：校验被指派人属该项目成员/负责人（与 tasks.create 同口径，保证被指派者必然可见）
      if (assigneeId && projectId) {
        const proj = scope.projects.find((p: any) => p.id === projectId);
        const isOwner = proj?.ownerId === assigneeId;
        const member = await this.prisma.projectMember.findUnique({ where: { projectId_userId: { projectId, userId: assigneeId } }, select: { userId: true } });
        if (!isOwner && !member) {
          clarifies.push(`「${title}」的指派人 ${assigneeName} 不是项目「${projectName}」的成员，请让用户确认先入项目或改指派/改项目`);
          continue;
        }
      }
      const due = t?.dueDate ? new Date(String(t.dueDate)) : null;
      const dueValid = due && !Number.isNaN(due.getTime()) ? due : null;
      const prio = String(t?.priority ?? '').toUpperCase();
      tasks.push({
        title,
        description: String(t?.description ?? '').trim() || null,
        priority: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'].includes(prio) ? prio : 'MEDIUM',
        projectId,
        projectName,
        assigneeId,
        assigneeName,
        dueDate: dueValid ? dueValid.toISOString() : null,
        dueLabel: dueValid ? fmtBeijingDate(dueValid) : null,
      });
    }
    if (!tasks.length) {
      return { kind: 'TASK_CREATE', needClarify: 'tasks', reason: clarifies.join('；') || '任务信息不足' };
    }
    return {
      kind: 'TASK_CREATE',
      tasks,
      clarifyNote: clarifies.length ? `部分任务未创建，需确认：${clarifies.join('；')}` : null,
      label: `创建 ${tasks.length} 个任务并通知负责人（${tasks.map((x) => x.assigneeName ?? '未指派').join('、')}）`,
    };
  }

  /**
   * 任务调整计划：按标题（+可选项目/负责人）在可见项目里唯一定位一条任务，只改状态/截止时间/优先级
   * 刻意不开放「改派负责人」：改派要重新通知新人、旧人退出，属于下发类操作，该走 TASK_CREATE
   * 确认后前端调 PATCH /tasks/:id——与首页待办卡片快捷操作同一个接口，权限/活动记录/看板落位都是现成的
   */
  private async planTaskPatch(me: CurrentUserPayload, scope: any, action: any, tier: string) {
    const clarify = (field: string, reason: string) => ({ kind: 'TASK_PATCH', needClarify: field, reason });
    const title = String(action?.taskTitle ?? action?.title ?? '').trim();
    if (!title) return clarify('taskTitle', '请说明要调整哪一条任务（任务标题或关键词）');
    const where: Prisma.TaskWhereInput = {
      title: { contains: title, mode: 'insensitive' },
      project: { id: { in: scope.projects.map((p: any) => p.id) } },
    };
    if (action?.projectName) {
      const p = this.resolveProject(scope, action.projectName);
      if (p instanceof Error) return clarify('projectName', p.message);
      where.projectId = p.id;
    }
    if (action?.assigneeName) {
      const hit = this.matchOne(scope.members, (u: any) => u.name, action.assigneeName);
      if (hit instanceof Error) return clarify('assigneeName', hit.message);
      where.assigneeId = hit.id;
    }
    const found = await this.prisma.task.findMany({
      where,
      select: {
        id: true,
        title: true,
        status: true,
        dueDate: true,
        priority: true,
        assigneeId: true,
        project: { select: { id: true, name: true, archived: true, confidential: true } },
        assignee: { select: { name: true } },
      },
      take: 6,
    });
    if (!found.length) {
      return clarify('taskTitle', `没在你可见的项目里找到标题含「${title}」的任务，可先用 my_tasks 或 project_tasks 核对一下标题`);
    }
    if (found.length > 1) {
      return clarify(
        'taskTitle',
        `「${title}」匹配到多条任务，请让用户明确是哪一条：${found
          .map((t) => `《${truncate(t.title, 30)}》（${t.project.name}·${t.assignee?.name ?? '未指派'}）`)
          .join('；')}`,
      );
    }
    const t = found[0];
    // 员工档只能动自己名下的任务；管理者档（含项目负责人）可以动本项目组员的任务
    if (tier === 'member' && t.assigneeId !== me.id) return clarify('permission', '你只能调整指派给自己的任务，组员的事请找项目负责人');
    const sp = scope.projects.find((p: any) => p.id === t.project.id);
    if (sp && !(await this.canSeeProject(me, sp))) return clarify('permission', `「${t.project.name}」是保密项目，你未签保密协议`);
    // 动别人名下的任务：提前按 tasks.update 的同一条件预检（我是该项目负责人或成员），
    // 否则会出现“卡片出来了、点确认却被接口挡掉”这种尴尬（部门负责人可见≠可改，这里以可改为准）
    if (t.assigneeId !== me.id && me.role !== Role.ADMIN) {
      const proj = await this.prisma.project.findUnique({
        where: { id: t.project.id },
        select: { ownerId: true, confidential: true, members: { select: { userId: true } }, ndaSigns: { select: { userId: true } } },
      });
      const canWrite =
        !!proj &&
        (proj.ownerId === me.id || proj.members.some((m) => m.userId === me.id)) &&
        (!proj.confidential || proj.ndaSigns.some((s) => s.userId === me.id));
      if (!canWrite) return clarify('permission', `你不是「${t.project.name}」的负责人或成员，改不了 ${t.assignee?.name ?? '该成员'} 名下的任务`);
    }

    const patch: Partial<{ status: string; dueDate: string | null; priority: string }> = {};
    const changes: { k: string; from: string; to: string }[] = [];
    const status = String(action?.status ?? '').toUpperCase();
    if (status) {
      if (!['TODO', 'IN_PROGRESS', 'DONE'].includes(status)) return clarify('status', `状态只能是未开始/进行中/已完成，收到的是「${action?.status}」`);
      if (status === t.status) {
        return clarify('status', `《${truncate(t.title, 24)}》已经是「${STATUS_CN[status]}」了，无需修改`);
      }
      patch.status = status;
      changes.push({ k: '状态', from: STATUS_CN[t.status], to: STATUS_CN[status] });
    }
    // dueDate：给 ISO 时间串=改期；显式给 null / "clear" =清除截止时间
    const dueRaw = action?.dueDate;
    const wantClear = dueRaw === null || String(dueRaw).trim().toLowerCase() === 'clear' || action?.clearDue === true;
    if (wantClear) {
      if (!t.dueDate) return clarify('dueDate', `《${truncate(t.title, 24)}》本来就没有截止时间`);
      patch.dueDate = null;
      changes.push({ k: '截止', from: fmtBeijing(t.dueDate).slice(0, 16), to: '清除（不再按时提醒）' });
    } else if (dueRaw !== undefined && String(dueRaw).trim()) {
      const d = new Date(String(dueRaw));
      if (Number.isNaN(d.getTime())) return clarify('dueDate', `截止时间没看懂（「${dueRaw}」），请给具体日期，如 2026-11-06T18:00`);
      patch.dueDate = d.toISOString();
      changes.push({ k: '截止', from: t.dueDate ? fmtBeijing(t.dueDate).slice(0, 16) : '未设置', to: fmtBeijing(d).slice(0, 16) });
    }
    const prio = String(action?.priority ?? '').toUpperCase();
    if (prio) {
      if (!['LOW', 'MEDIUM', 'HIGH', 'URGENT'].includes(prio)) return clarify('priority', `优先级只能是 LOW/MEDIUM/HIGH/URGENT`);
      patch.priority = prio;
      changes.push({ k: '优先级', from: t.priority, to: prio });
    }
    if (!changes.length) return clarify('changes', '还没说要改什么：状态（已完成/进行中）、截止时间还是优先级？');
    const forOthers = t.assigneeId !== me.id;
    return {
      kind: 'TASK_PATCH',
      taskId: t.id,
      patch,
      taskTitle: t.title,
      projectName: t.project.name,
      projectArchived: !!t.project.archived,
      assigneeName: t.assignee?.name ?? '未指派',
      forOthers,
      changes,
      label: `调整任务《${truncate(t.title, 30)}》${forOthers ? `（${t.assignee?.name ?? '未指派'}）` : ''}：${changes.map((c) => `${c.k}→${c.to}`).join('，')}`,
      note: [status === 'DONE' ? '标记完成后系统会记进度 100%、写活动记录并同步看板' : '', forOthers ? '你以负责人身份调整组员的任务，改动会写进该任务的活动记录' : ''].filter(Boolean).join('；') || null,
    };
  }

  /** 逾期催办计划：后端实时重扫（防幻觉）；硬规则「分人分群」——每个项目群只收到自己绑定项目内成员的逾期名单 */
  private async planOverdueChase(me: CurrentUserPayload, scope: any, action: any) {
    const chosen: any[] = [];
    for (const gn of Array.isArray(action?.groupNames) ? action.groupNames : []) {
      const g = this.resolveGroup(scope, gn);
      if (g instanceof Error) continue;
      if (!chosen.some((c) => c.conversationId === g.conversationId)) chosen.push(g);
    }
    if (!chosen.length) {
      return {
        kind: 'OVERDUE_CHASE',
        needClarify: 'groupNames',
        reason: `没在你的可见项目绑定群清单里找到目标群；可选群：${scope.groups.map((g: any) => g.groupName).join('、') || '（无）'}`,
      };
    }
    let items = (await this.scanOverdue(me, scope)).filter((t) => t.who !== '未指派');
    const asked: string[] = Array.from(new Set((Array.isArray(action?.names) ? action.names : []).map((x) => String(x ?? '').trim()).filter(Boolean)));
    if (asked.length) {
      items = items.filter((t) => asked.some((q) => normName(t.who) === normName(q) || normName(t.who).includes(normName(q))));
    }
    if (!items.length) {
      return { kind: 'OVERDUE_CHASE', needClarify: 'none', reason: asked.length ? `这些人当前没有逾期任务：${asked.join('、')}` : '可见范围内没有已指派的逾期任务，无需催办' };
    }
    // 分群拆分：群绑定的项目 id 命中才入该群名单；同一人多项目逾期时，各群只看到自己项目的条目
    const groupPlans = chosen.map((g: any) => {
      const gItems = items.filter((t) => (g.projectIds ?? []).includes(t.projectId)).slice(0, 20);
      return {
        conversationId: g.conversationId,
        groupName: g.groupName,
        projectNames: g.projectNames ?? [],
        items: gItems,
        people: [...new Set(gItems.map((t) => t.who))],
        text: this.composeOverdueText(me.name, gItems),
      };
    });
    const withRoster = groupPlans.filter((p) => p.items.length);
    if (!withRoster.length) {
      return { kind: 'OVERDUE_CHASE', needClarify: 'none', reason: '所选群里没有命中逾期成员（逾期任务属于其它项目），请改选对应项目群或发个人提醒' };
    }
    return {
      kind: 'OVERDUE_CHASE',
      items: items.slice(0, 20),
      groupIds: withRoster.map((p) => p.conversationId),
      groupNames: withRoster.map((p) => p.groupName),
      groupPlans,
      skippedEmpty: groupPlans.filter((p) => !p.items.length).map((p) => p.groupName),
      label: `分群催办：${withRoster.map((p) => `${p.groupName}（${p.people.join('、') || '无'}）`).join('；')}`,
    };
  }

  /** 逾期催办群文案：标题 + 每人一行（姓名·项目·任务·逾期天数 + 该任务可点击深链）+ 入口 */
  private composeOverdueText(byName: string, items: any[]): string {
    const lines = items.map((t, i) => {
      const link = t.taskId ? webLink(`/tasks?open=${t.taskId}`) : webLink('/tasks');
      return `${i + 1}. ${t.who} · ${t.project} · ${t.task} · ${t.due} 到期，逾期 ${t.days} 天\n   处理：${link}`;
    });
    return [
      `【逾期任务催办】（${fmtBeijingDate(new Date())} 统计，由 ${byName} 发出）`,
      ...lines,
      '',
      `点上面的链接直接打开任务处理；全部待办：${webLink('/tasks')}`,
      '请尽快推进以上任务，完成后到系统更新任务状态。—— 来自 MyOrgniz 团队协作系统',
    ].join('\n');
  }

  /** 统一通知下发：正文卡片逐字呈现；硬规则「分人分群」——支持 groupContents 按群差异化文案（每群只发与其成员相关的内容） */
  private planNotify(me: CurrentUserPayload, scope: any, action: any) {
    const content = String(action?.content ?? '').trim().slice(0, 2000);
    const groupIds: string[] = [];
    const groupNames: string[] = [];
    const personIds: string[] = [];
    const personNames: string[] = [];
    const unknown: string[] = [];
    // 分群文案：[{groupName, content}]，命中群用各自文案；未覆盖的群/个人用主 content
    const groupContents: { conversationId: string; groupName: string; content: string }[] = [];
    for (const gc of Array.isArray(action?.groupContents) ? action.groupContents : []) {
      const g = this.resolveGroup(scope, gc?.groupName);
      const text = String(gc?.content ?? '').trim().slice(0, 2000);
      if (g instanceof Error || !text) {
        unknown.push(g instanceof Error ? String(gc?.groupName) : text ? '' : gc?.groupName ?? '');
        continue;
      }
      groupContents.push({ conversationId: g.conversationId, groupName: g.groupName, content: text });
      if (!groupIds.includes(g.conversationId)) {
        groupIds.push(g.conversationId);
        groupNames.push(g.groupName);
      }
    }
    for (const gn of Array.isArray(action?.groupNames) ? action.groupNames : []) {
      const g = this.resolveGroup(scope, gn);
      if (g instanceof Error) {
        unknown.push(String(gn));
        continue;
      }
      if (!groupIds.includes(g.conversationId)) {
        groupIds.push(g.conversationId);
        groupNames.push(g.groupName);
      }
    }
    for (const pn of Array.isArray(action?.personNames) ? action.personNames : []) {
      const hit = this.matchOne(scope.members, (u: any) => u.name, pn);
      if (hit instanceof Error) {
        unknown.push(String(pn));
        continue;
      }
      if (!personIds.includes(hit.id)) {
        personIds.push(hit.id);
        personNames.push(hit.name);
      }
    }
    if (unknown.filter(Boolean).length) return { kind: 'NOTIFY_BROADCAST', needClarify: 'targets', reason: `这些目标我没在可见范围内找到：${unknown.filter(Boolean).join('、')}，请确认群名/人名` };
    if (!groupIds.length && !personIds.length) return { kind: 'NOTIFY_BROADCAST', needClarify: 'targets', reason: '没有指定通知目标，请问用户发到哪些群、通知哪些人' };
    if (personIds.length && !content) return { kind: 'NOTIFY_BROADCAST', needClarify: 'content', reason: '通知具体个人需要一段完整正文（content），请补充' };
    if (!personIds.length && !content && !groupContents.length) return { kind: 'NOTIFY_BROADCAST', needClarify: 'content', reason: '通知正文为空，请让用户补充要通知什么' };
    return {
      kind: 'NOTIFY_BROADCAST',
      content: content || null,
      groupIds,
      groupNames,
      groupContents,
      personIds,
      personNames,
      label: `发通知到：${[...groupNames.map((n) => `群·${n}`), ...personNames.map((n) => `人·${n}`)].join('、')}`,
    };
  }

  /**
   * 日报提交计划：整理稿即提交稿；同日重复提交会追加合并（现有 submitDaily 逻辑），卡片上提示
   * - 工时是必填项：模型从用户话里抽到（action.hours）就带上；抽不到先追问，不生成可提交卡片
   * - 追问态仍带回 rawContent，前端让用户只补一个数字就能提交，不用把日报重说一遍
   */
  private async planDaily(me: CurrentUserPayload, action: any) {
    const rawContent = String(action?.content ?? '').trim().slice(0, 6000);
    if (!rawContent) return { kind: 'DAILY_SUBMIT', needClarify: 'content', reason: '日报正文为空，请让用户口述今天完成了什么' };
    const CN = 8 * 3600 * 1000;
    const bj = new Date(Date.now() + CN);
    const dayStart = new Date(Date.UTC(bj.getUTCFullYear(), bj.getUTCMonth(), bj.getUTCDate()) - CN);
    const existed = await this.prisma.report.count({ where: { ownerId: me.id, type: 'DAILY', periodStart: { gte: dayStart } } });
    const label = existed > 0 ? '提交今日日报（今天已交过，本次将追加合并并重新整理）' : '提交今日日报';
    const hours = normalizeHours(action?.hours);
    if (hours === null) {
      return {
        kind: 'DAILY_SUBMIT',
        needClarify: 'hours',
        reason: '还差今天的工作时长：今天一共工作了多少个小时？（例如「8 小时」；确实没有投入就说 0）',
        rawContent,
        hours: null,
        appendedMerge: existed > 0,
        label,
      };
    }
    return {
      kind: 'DAILY_SUBMIT',
      rawContent,
      hours,
      appendedMerge: existed > 0,
      label,
    };
  }

  /** 周报口述提交计划：归属后端解析（项目/部门/个人），可选随发群；确认后前端调现有 submitWeekly */
  private async planWeekly(me: CurrentUserPayload, scope: any, action: any) {
    const rawContent = String(action?.content ?? '').trim().slice(0, 8000);
    if (!rawContent) return { kind: 'WEEKLY_SUBMIT', needClarify: 'content', reason: '周报正文为空，请让用户补充本周工作内容' };
    let projectId: string | null = null;
    let departmentId: string | null = null;
    let scopeLabel = '个人周报';
    if (action?.projectName) {
      const p = this.resolveProject(scope, action.projectName);
      if (p instanceof Error) return { kind: 'WEEKLY_SUBMIT', needClarify: 'projectName', reason: p.message };
      projectId = p.id;
      scopeLabel = `项目·${p.name} 周报`;
    } else if (action?.departmentName) {
      const user = await this.prisma.user.findUnique({
        where: { id: me.id },
        select: { departmentId: true, department: { select: { id: true, name: true } }, extraDepartments: { select: { id: true, name: true } } },
      });
      const deptMap = [...(user?.departmentId ? [{ id: user.departmentId, name: user.department?.name ?? '' }] : []), ...(user?.extraDepartments ?? []).map((d) => ({ id: d.id, name: d.name }))];
      const hit = this.matchOne(deptMap, (d) => d.name, action.departmentName);
      if (hit instanceof Error) return { kind: 'WEEKLY_SUBMIT', needClarify: 'departmentName', reason: hit.message };
      departmentId = hit.id;
      scopeLabel = `部门·${hit.name} 周报`;
    }
    const groupIds: string[] = [];
    const groupNames: string[] = [];
    for (const gn of Array.isArray(action?.groupNames) ? action.groupNames : []) {
      const g = this.resolveGroup(scope, gn);
      if (g instanceof Error) continue;
      if (!groupIds.includes(g.conversationId)) {
        groupIds.push(g.conversationId);
        groupNames.push(g.groupName);
      }
    }
    const base = action?.periodStart ? new Date(String(action.periodStart)) : new Date();
    const monday = beijingMondayOf(Number.isNaN(base.getTime()) ? new Date() : base);
    return {
      kind: 'WEEKLY_SUBMIT',
      rawContent,
      periodStart: beijingMondayDate(monday),
      periodStartIso: monday.toISOString(),
      projectId,
      departmentId,
      scopeLabel,
      groupIds,
      groupNames,
      label: `提交${scopeLabel}（${beijingMondayDate(monday)} 周）${groupNames.length ? `并发到：${groupNames.join('、')}` : ''}`,
    };
  }

  // ---- 我的工作时间安排（WORK_SCHEDULE_SET）----

  /** 单个周几说法 → 0~6（0=周一）：支持 周三 / 周3 / 星期三 / 3 */
  private dayTokenToIndex(s: unknown): number | null {
    const t = String(s ?? '').trim();
    if (!t) return null;
    const cn = '一二三四五六日';
    const m1 = t.match(/^(?:周|星期|礼拜)([一二三四五六日天日])$/);
    if (m1) return m1[1] === '天' ? 6 : cn.indexOf(m1[1]);
    const m2 = t.match(/^(?:周|星期|礼拜)([1-7])$/);
    if (m2) return Number(m2[1]) - 1;
    const m3 = t.match(/^([1-7])$/);
    if (m3) return Number(m3[1]) - 1;
    const idx = WORK_WEEKDAY_LABELS.indexOf(t);
    if (idx >= 0) return idx;
    return null;
  }

  /** 日子说法 → 周几数组：周一到周五 / 工作日 / 周末 / 每天 / ["周三","周五"]；解不动返回 null */
  private resolveWeekdays(input: unknown): number[] | null {
    const list = Array.isArray(input) ? input : [input];
    const out = new Set<number>();
    for (const raw of list) {
      const t = String(raw ?? '').trim().replace(/\s+/g, '');
      if (!t) continue;
      if (/^(每天|全周|一周|所有天)$/.test(t)) {
        for (let i = 0; i < 7; i++) out.add(i);
        continue;
      }
      if (/^(工作日|上班日)$/.test(t)) {
        for (let i = 0; i < 5; i++) out.add(i);
        continue;
      }
      if (/^(周末|双休|六日)$/.test(t)) {
        out.add(5);
        out.add(6);
        continue;
      }
      const seg = t.split(/[,~\-到至]+/).filter(Boolean);
      if (seg.length === 2) {
        const a = this.dayTokenToIndex(seg[0]);
        const b = this.dayTokenToIndex(seg[1]);
        if (a === null || b === null) return null;
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        for (let i = lo; i <= hi; i++) out.add(i);
        continue;
      }
      const one = this.dayTokenToIndex(t);
      if (one === null) return null;
      out.add(one);
    }
    return out.size ? [...out].sort((a, b) => a - b) : null;
  }

  /** '9:30' / '09:30' / '9点30分' → 自北京时间 00:00 起算的分钟数；解不动返回 null */
  private minuteOfDay(v: unknown): number | null {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
    const s = String(v).trim();
    const m = s.match(/^(\d{1,2}):(\d{2})$/) || s.match(/^(\d{1,2})[点时](\d{1,2})分?$/) || s.match(/^(\d{1,2})分?$/);
    if (!m) return null;
    const h = Number(m[1]);
    const mi = m[2] ? Number(m[2]) : 0;
    if (h > 23 || mi > 59) return null;
    return h * 60 + mi;
  }

  /** 预设时段：AM/PM/EVE 或 上午/下午/晚上（可数组、可「上午和下午」这种串）；解不动返回 null */
  private resolvePresetSegs(v: unknown): { startMin: number; endMin: number }[] | null {
    const list = Array.isArray(v) ? v : String(v ?? '').split(/[,，+和、&\/\s]+/);
    const out: { startMin: number; endMin: number }[] = [];
    for (const raw of list) {
      const t = String(raw ?? '').trim();
      if (!t) continue;
      const hit = WORK_SLOT_PRESETS.find((p) => p.key.toUpperCase() === t.toUpperCase() || p.label === t || t.startsWith(p.label) || p.range === t);
      if (!hit) return null;
      out.push({ startMin: hit.startMin, endMin: hit.endMin });
    }
    return out.length ? out : null;
  }

  /**
   * 工作时间安排计划：口述「我周一到周五上午下午」→ 整周格子
   * - 默认只替换说到的那几天，没说到的日子保持原样（mode=replace 才整周重建）
   * - 确认后前端调现有 PUT /reports/work-slots（本来就按本人收敛，不在 Agent 里再写一份保存逻辑）
   */
  private async planWorkScheduleSet(me: CurrentUserPayload, action: any) {
    const clarify = (reason: string) => ({ kind: 'WORK_SCHEDULE_SET', needClarify: 'items', reason });
    const cur = await this.workSchedule.getMine(me.id);
    const items: any[] = Array.isArray(action?.items) ? action.items : [];
    const replaceAll = action?.mode === 'replace' || action?.replaceAll === true;
    const append = action?.mode === 'append';
    if (action?.clearAll === true) {
      return {
        kind: 'WORK_SCHEDULE_SET',
        slots: [] as { weekday: number; startMin: number; endMin: number }[],
        days: WORK_WEEKDAY_LABELS.map((label, weekday) => ({ weekday, label, ranges: [] as string[], hours: 0 })),
        changedLabels: [...WORK_WEEKDAY_LABELS],
        weeklyHours: 0,
        clearedAll: true,
        label: '清空我的整周工作时间安排',
        note: '清空后这些天都不算应发日报、也不会再收到日报提醒；排班只影响提醒口径，不改工时统计',
      };
    }
    if (!items.length && !action?.clearDays) {
      return clarify('没听懂要排哪几天、什么时间（例如「周一到周五上午 10:00-12:00、下午 14:00-18:00」）');
    }
    const next = new Map<number, { startMin: number; endMin: number }[]>();
    const touched = new Set<number>();
    for (const it of items) {
      const days = this.resolveWeekdays(it?.weekdays ?? it?.days ?? it?.weekday);
      if (days === null) return clarify(`「${JSON.stringify(it)}」里的日子我没看懂，请说「周一到周五」这类说法`);
      if (it?.clear === true) {
        for (const d of days) {
          touched.add(d);
          next.set(d, []);
        }
        continue;
      }
      let segs: { startMin: number; endMin: number }[] = [];
      if (Array.isArray(it?.slots) && it.slots.length) {
        for (const s of it.slots) {
          const a = this.minuteOfDay(s?.startMin ?? s?.start);
          const b = this.minuteOfDay(s?.endMin ?? s?.end);
          if (a === null || b === null || b <= a) return clarify(`时间段「${JSON.stringify(s)}」没看懂，请用 10:00-12:00 这种写法`);
          segs.push({ startMin: a, endMin: b });
        }
      } else if (it?.start !== undefined || it?.end !== undefined) {
        const a = this.minuteOfDay(it.start);
        const b = this.minuteOfDay(it.end);
        if (a === null || b === null || b <= a) return clarify(`时间段「${it?.start ?? ''}-${it?.end ?? ''}」没看懂，请用 09:30-19:00 这种写法`);
        segs = [{ startMin: a, endMin: b }];
      } else {
        const p = this.resolvePresetSegs(it?.preset ?? it?.presets ?? it?.time ?? it?.label);
        if (!p) return clarify(`时段「${String(it?.preset ?? it?.time ?? '')}」没看懂：可选上午 10:00-12:00 / 下午 14:00-18:00 / 晚上 18:00-20:00 / 夜班 20:00-22:00，或直接给时间（如 09:30-19:00）`);
        segs = p;
      }
      for (const d of days) {
        touched.add(d);
        next.set(d, append ? [...(next.get(d) ?? []), ...segs] : segs);
      }
    }
    if (action?.clearDays) {
      const cs = this.resolveWeekdays(action.clearDays);
      if (cs === null) return clarify(`要清空哪几天没说清楚（「${action.clearDays}」看不懂）`);
      for (const d of cs) {
        touched.add(d);
        next.set(d, []);
      }
    }
    // 拼回整周：说过的天用新安排，没说过的保留原样（replaceAll 则直接清空重建）
    const rows: { weekday: number; startMin: number; endMin: number }[] = [];
    for (let d = 0; d < 7; d++) {
      const list = next.has(d)
        ? next.get(d)!
        : replaceAll
          ? []
          : cur.slots.filter((s: any) => s.weekday === d).map((s: any) => ({ startMin: s.startMin, endMin: s.endMin }));
      const uniq = [...new Map(list.map((s) => [`${s.startMin}-${s.endMin}`, s])).values()].sort((a, b) => a.startMin - b.startMin);
      for (let i = 1; i < uniq.length; i++) {
        if (uniq[i].startMin < uniq[i - 1].endMin) {
          return clarify(`${weekdayLabel(d)}的时间段有重叠（${slotRangeLabel(uniq[i - 1].startMin, uniq[i - 1].endMin)} 与 ${slotRangeLabel(uniq[i].startMin, uniq[i].endMin)}），请说清楚`);
        }
      }
      uniq.forEach((s) => rows.push({ weekday: d, ...s }));
    }
    const days = WORK_WEEKDAY_LABELS.map((label, weekday) => {
      const list = rows.filter((r) => r.weekday === weekday);
      return { weekday, label, ranges: list.map((r) => slotRangeLabel(r.startMin, r.endMin)), hours: slotsHours(list) };
    });
    const changedLabels = [...touched].sort((a, b) => a - b).map((d) => weekdayLabel(d));
    return {
      kind: 'WORK_SCHEDULE_SET',
      slots: rows,
      days,
      changedLabels,
      weeklyHours: slotsHours(rows),
      clearedAll: !rows.length,
      label: `设置我的工作时间：${days.filter((x) => x.ranges.length).map((x) => `${x.label}${x.ranges.join('/')}`).join('、') || '整周不排班'}`,
      note: '保存是整周覆盖：上面就是改完后的一整周；没排班的那天不算应发日报、也不会收到日报提醒',
    };
  }

  /**
   * 今日「应发日报但还没写」名单
   * 应发口径与后台 report-reminder.service 完全一致：当天（北京周几）至多排了一个工作时间段才算应发，
   * 没排班的人（含从没去填过安排的人）一律不进名单，避免助手比系统本人提醒多打扰人
   */
  private async scanDailyMissing(rosterIds: string[]) {
    const now = new Date();
    const weekday = this.workSchedule.bjWeekday(now);
    const todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);
    const [planned, wrote] = await Promise.all([
      this.workSchedule.plannedOn(rosterIds, weekday),
      this.prisma.report.findMany({
        where: { type: 'DAILY', ownerId: { in: rosterIds }, periodStart: { gte: todayStart, lt: new Date(todayStart.getTime() + 86400000) } },
        select: { ownerId: true },
      }),
    ]);
    const wroteSet = new Set(wrote.map((r) => r.ownerId).filter(Boolean) as string[]);
    const users = rosterIds.length ? await this.prisma.user.findMany({ where: { id: { in: rosterIds } }, select: { id: true, name: true } }) : [];
    const nameById = new Map(users.map((u) => [u.id, u.name]));
    const plannedIds = [...planned.keys()];
    const missing = plannedIds
      .filter((id) => !wroteSet.has(id))
      .map((id) => ({ userId: id, name: nameById.get(id) ?? '未知成员', ranges: (planned.get(id) ?? []).map((s) => slotRangeLabel(s.startMin, s.endMin)) }));
    return {
      date: fmtBeijingDate(now),
      weekday,
      weekdayName: weekdayLabel(weekday),
      rosterCount: rosterIds.length,
      plannedCount: plannedIds.length,
      noPlanCount: rosterIds.length - plannedIds.length,
      wroteCount: plannedIds.filter((id) => wroteSet.has(id)).length,
      missing,
    };
  }

  /** 日报催办的名单范围：点名项目=该项目名册；项目负责人=自己负责项目成员；部门负责人=可见成员；管理员=全部在职 */
  private async dailyChaseRoster(me: CurrentUserPayload, scope: any, projectName: string) {
    if (projectName) {
      const p = this.resolveProject(scope, projectName);
      if (p instanceof Error) return { error: p.message };
      if (!(await this.canSeeProject(me, p))) return { error: `无权查看项目「${p.name}」的日报情况` };
      const proj = await this.prisma.project.findUnique({
        where: { id: p.id },
        select: { id: true, name: true, ownerId: true, members: { select: { userId: true } } },
      });
      if (!proj) return { error: '项目不存在或已删除' };
      return { ids: [...new Set([proj.ownerId, ...proj.members.map((m) => m.userId)])], scopeLabel: `项目·${proj.name}` };
    }
    const vis = await this.reports.visibleOwnerIds(me);
    if (vis.all) {
      const users = await this.prisma.user.findMany({ where: { active: true }, select: { id: true } });
      return { ids: users.map((u) => u.id), scopeLabel: '公司全员' };
    }
    return { ids: vis.ids, scopeLabel: me.role === Role.DEPT_LEADER ? '我可见的成员' : '我项目的成员' };
  }

  /** 人 → 他所属（或负责）的可见项目 id：用来把催办名单拆到各自项目群（分人分群硬规则） */
  private async personProjectMap(scope: any) {
    const ids = (scope.projects as any[]).map((p) => p.id);
    const m = new Map<string, string[]>();
    if (!ids.length) return m;
    const rows = await this.prisma.project.findMany({
      where: { id: { in: ids } },
      select: { id: true, ownerId: true, members: { select: { userId: true } } },
    });
    const add = (uid: string, pid: string) => {
      const a = m.get(uid) ?? [];
      if (!a.includes(pid)) a.push(pid);
      m.set(uid, a);
    };
    for (const p of rows) {
      add(p.ownerId, p.id);
      for (const mm of p.members) add(mm.userId, p.id);
    }
    return m;
  }

  /** 日报催办群文案：逐人点名 + 他今天本来要上班的时间段 + 直达填写入口 */
  private composeDailyText(byName: string, scan: { date: string; weekdayName: string }, people: { name: string; ranges: string[] }[]): string {
    const lines = people.map((p, i) => `${i + 1}. ${p.name}${p.ranges.length ? `（今日安排：${p.ranges.join('、')}）` : ''}`);
    return [
      `📝 日报提醒（${scan.date} ${scan.weekdayName}，由 ${byName} 发出）`,
      '下面几位今天排了工作时间但日报还没交，请尽快补写：',
      ...lines,
      '',
      `填写入口：${webLink('/reports')}`,
      '—— 来自 MyOrgniz 团队协作系统',
    ].join('\n');
  }

  /** 按「分人分群」把缺交名单拆到各群：每群只点自己项目成员的名；盖不到群的人只走站内信 */
  private buildDailyGroupPlans(
    scope: any,
    missing: { userId: string; name: string; ranges: string[] }[],
    personProj: Map<string, string[]>,
    me: CurrentUserPayload,
    scan: { date: string; weekdayName: string },
    onlyGroupIds?: string[],
  ) {
    // 公司群默认不自动带上（否则全公司名单会重复刷到大群），用户点名要发公司群时才通过 onlyGroupIds 进来
    const cands = onlyGroupIds?.length
      ? scope.groups.filter((g: any) => onlyGroupIds.includes(g.conversationId))
      : scope.groups.filter((g: any) => !g.isCompany);
    const plans = (cands as any[]).map((g) => {
      const gp = (g.projectIds ?? []) as string[];
      const people = missing.filter((x) => (personProj.get(x.userId) ?? []).some((pid) => gp.includes(pid)));
      return {
        conversationId: g.conversationId,
        groupName: g.groupName,
        people: people.map((p) => p.name),
        items: people,
        text: this.composeDailyText(me.name, scan, people),
      };
    });
    const withRoster = plans.filter((p) => p.items.length);
    const covered = new Set(withRoster.flatMap((p) => p.items.map((i) => i.userId)));
    return { groupPlans: withRoster, solo: missing.filter((x) => !covered.has(x.userId)) };
  }

  /** 催今日日报计划：没排班的人根本不算应发（不报进名单也不打扰），发送前还会重扫一次 */
  private async planDailyChase(me: CurrentUserPayload, scope: any, action: any) {
    const clarify = (field: string, reason: string) => ({ kind: 'DAILY_CHASE', needClarify: field, reason });
    const projectName = String(action?.projectName ?? '').trim();
    const roster = await this.dailyChaseRoster(me, scope, projectName);
    if ((roster as any).error) return clarify('projectName', (roster as any).error);
    const scan = await this.scanDailyMissing((roster as any).ids);
    if (!scan.plannedCount) {
      return clarify('none', `${scan.date}（${scan.weekdayName}）${(roster as any).scopeLabel}里没一个人排了工作时间——按口径今天都不算应发日报，不能催`);
    }
    if (!scan.missing.length) {
      return clarify('none', `${scan.date}（${scan.weekdayName}）${(roster as any).scopeLabel}：应发 ${scan.plannedCount} 人已全部交完，今天不用催`);
    }
    const personProj = await this.personProjectMap(scope);
    const wanted: string[] = [];
    for (const gn of Array.isArray(action?.groupNames) ? action.groupNames : []) {
      const g = this.resolveGroup(scope, gn);
      if (g instanceof Error) continue;
      if (!wanted.includes(g.conversationId)) wanted.push(g.conversationId);
    }
    const { groupPlans, solo } = this.buildDailyGroupPlans(scope, scan.missing, personProj, me, scan, wanted.length ? wanted : undefined);
    return {
      kind: 'DAILY_CHASE',
      date: scan.date,
      weekdayName: scan.weekdayName,
      scopeLabel: (roster as any).scopeLabel,
      plannedCount: scan.plannedCount,
      wroteCount: scan.wroteCount,
      noPlanCount: scan.noPlanCount,
      missingCount: scan.missing.length,
      missingNames: scan.missing.map((m) => m.name),
      groupIds: groupPlans.map((p) => p.conversationId),
      groupNames: groupPlans.map((p) => p.groupName),
      groupPlans,
      soloNames: solo.map((s) => s.name),
      personIds: scan.missing.map((m) => m.userId),
      personNames: scan.missing.map((m) => m.name),
      label: `催 ${scan.missing.length} 人交今日日报：${groupPlans.map((p) => `${p.groupName}点名 ${p.people.length} 人`).join('；') || '无对应项目群'}${solo.length ? `；${solo.length} 人只发站内信` : ''}`,
      note: `没排班的不算应发（${scan.noPlanCount} 人今天不被打扰）；站内信会给全部 ${scan.missing.length} 人，发送前系统重扫一遍`,
    };
  }

  /**
   * 风险项目快照：默认只取 AI 判定 RED（高风险），includeAttention=true 时把 YELLOW（需关注）也算进来
   * 只从 scope.projects 里取（本身就是可见范围），保密项目再过 canSeeProject 一道 NDA 门槛
   */
  private async scanRiskProjects(me: CurrentUserPayload, scope: any, opts: { includeAttention?: boolean; projectNames?: string[] } = {}) {
    const cands = (scope.projects as any[]).filter((p) => !p.archived);
    const ids = cands.map((p) => p.id);
    if (!ids.length) return [] as any[];
    const rows = await this.prisma.project.findMany({
      where: { id: { in: ids }, healthLevel: opts.includeAttention ? { in: ['RED', 'YELLOW'] } : 'RED' },
      select: {
        id: true, name: true, healthLevel: true, healthPercent: true, healthSummary: true, healthRisks: true,
        ownerId: true, dingtalkConversationId: true, dingtalkGroupName: true,
      },
    });
    let out = rows;
    if (opts.projectNames?.length) {
      const want = opts.projectNames.map((n) => normName(n));
      out = out.filter((p) => want.some((n) => normName(p.name).includes(n) || n.includes(normName(p.name))));
    }
    const visible: any[] = [];
    for (const p of out) {
      if (await this.canSeeProject(me, p)) visible.push(p);
    }
    return visible.sort((a, b) => (a.healthPercent ?? 100) - (b.healthPercent ?? 100));
  }

  /** 风险提醒文案：逐项目一行（等级 + 健康度 + 首要风险）+ 项目页入口 */
  private composeRiskText(byName: string, date: string, mine: any[]): string {
    const lines = mine.map((p, i) => {
      const lv = p.healthLevel === 'RED' ? '高风险' : '需关注';
      const hp = p.healthPercent === null || p.healthPercent === undefined ? '' : `，健康度 ${p.healthPercent}%`;
      const risk = String(p.healthRisks ?? '').split('\n').map((x) => x.trim()).filter(Boolean)[0];
      return `${i + 1}. ${p.name}（${lv}${hp}）${risk ? `：${truncate(risk, 60)}` : ''}`;
    });
    return [
      `⚠️ 风险项目提醒（${date}，由 ${byName} 发出）`,
      '你负责的这些项目被系统判为有风险，请尽快看看进展与安排：',
      ...lines,
      '',
      `去项目页更新进展/安排任务：${webLink('/projects')}`,
      '—— 来自 MyOrgniz 团队协作系统',
    ].join('\n');
  }

  /**
   * 风险项目→对应负责人提醒计划（管理员/部门负责人专属）
   * project_risks 结果按项目负责人分组：一张卡看清楚「几位负责人、几个项目」，每个负责人只收到自己那几个项目
   */
  private async planRiskAlert(me: CurrentUserPayload, scope: any, action: any) {
    const clarify = (field: string, reason: string) => ({ kind: 'RISK_ALERT', needClarify: field, reason });
    if (me.role !== Role.ADMIN && me.role !== Role.DEPT_LEADER) {
      return clarify('permission', '风险项目提醒只对管理员/部门负责人开放；你是项目负责人，直接说「我项目最近有什么风险」就行');
    }
    const includeAttention = action?.includeAttention === true || String(action?.level ?? '').toUpperCase() === 'YELLOW';
    const names = Array.isArray(action?.projectNames) ? action.projectNames.map((x: unknown) => String(x)) : [];
    const rows = await this.scanRiskProjects(me, scope, { includeAttention, projectNames: names });
    if (!rows.length) {
      return clarify('none', includeAttention ? '可见范围里没有「高风险/需关注」的项目，无需提醒' : '可见范围里没有 AI 判定高风险的项目；要把「需关注」的也提一提，说“需关注的项目也提醒”');
    }
    const leaderIds = [...new Set(rows.map((p: any) => p.ownerId))];
    const users = await this.prisma.user.findMany({ where: { id: { in: leaderIds }, active: true }, select: { id: true, name: true } });
    const nameById = new Map(users.map((u) => [u.id, u.name]));
    const groupById = new Map<string, any>((scope.groups as any[]).map((g) => [g.conversationId, g]));
    const leaders = leaderIds
      .map((id) => {
        const mine = rows.filter((p: any) => p.ownerId === id);
        const gIds = [...new Set(mine.map((p: any) => p.dingtalkConversationId).filter(Boolean))] as string[];
        return {
          userId: id,
          name: nameById.get(id) ?? '',
          projectNames: mine.map((p: any) => p.name),
          projectCount: mine.length,
          groupIds: gIds,
          groupNames: gIds.map((cid) => groupById.get(cid)?.groupName ?? '').filter(Boolean),
          text: this.composeRiskText(me.name, fmtBeijingDate(new Date()), mine),
        };
      })
      .filter((l) => l.name);
    if (!leaders.length) return clarify('none', '这些风险项目的负责人当前不在职，发不了提醒');
    const noGroup = leaders.filter((l) => !l.groupIds.length);
    return {
      kind: 'RISK_ALERT',
      date: fmtBeijingDate(new Date()),
      includeAttention,
      projectCount: rows.length,
      leaderCount: leaders.length,
      items: rows.map((p: any) => ({
        project: p.name,
        level: p.healthLevel === 'RED' ? '高风险' : '需关注',
        healthPercent: p.healthPercent ?? null,
        topRisk: String(p.healthRisks ?? '').split('\n').map((x) => x.trim()).filter(Boolean)[0] ?? null,
        leader: nameById.get(p.ownerId) ?? '（不在职）',
        group: p.dingtalkGroupName ?? null,
      })),
      leaders,
      personIds: leaders.map((l) => l.userId),
      groupIds: [...new Set(leaders.flatMap((l) => l.groupIds))],
      groupNames: [...new Set(leaders.flatMap((l) => l.groupNames))],
      label: `提醒 ${leaders.length} 位负责人处理 ${rows.length} 个风险项目：${leaders.map((l) => `${l.name}（${l.projectNames.join('、')}）`).join('；')}`,
      note: `每位负责人只收到自己那几个项目；项目群能对上就同时发群${noGroup.length ? `，${noGroup.map((l) => l.name).join('、')}没有绑定项目群、只发站内信` : ''}`,
    };
  }

  /** 催交执行：服务端重扫缺交名单，只对「仍缺交」的人发站内信（幂等防幻觉） */
  async chaseWeekly(me: CurrentUserPayload, payload: { periodStart?: string; names?: string[] }) {
    await this.assertManager(me);
    const agg = await this.reports.weeklyAggregate(me, { periodStart: payload?.periodStart });
    const missing = agg.sections.filter((s: any) => !s.submitted);
    const asked: string[] = Array.from(new Set((payload?.names ?? []).map((x) => String(x ?? '').trim()).filter(Boolean)));
    const targets = missing.filter((m: any) => !asked.length || asked.some((q) => normName(m.name) === normName(q) || normName(m.name).includes(normName(q))));
    if (!targets.length) return { ok: true, chased: [], skipped: true, reason: '对方本周已不再缺交，无需催办' };
    await this.notifications.createMany((targets as any[]).map((t) => t.userId), {
      type: 'SYSTEM',
      title: `请尽快补交本周周报（${agg.weekLabel}）`,
      content: `${me.name} 通过管理助手提醒你提交本周周报，请到「周报」页撰写发布。`,
      link: '/reports',
    });
    this.logger.log(`Agent 催交周报 by=${me.name} week=${agg.weekDate} targets=${(targets as any[]).map((t) => t.name).join('、')}`);
    return { ok: true, chased: (targets as any[]).map((t) => t.name), skipped: false };
  }

  /** 周报发群执行（确认后）：把已存在的本周某归属周报原文再发一次到指定群（不修改记录） */
  async weeklyToGroup(me: CurrentUserPayload, payload: { periodStart?: string; scopeKey?: string; groupIds?: string[] }) {
    await this.assertManager(me);
    const ids = Array.from(new Set((payload?.groupIds ?? []).map((s) => String(s ?? '').trim()).filter(Boolean)));
    if (!ids.length) throw new BadRequestException('请至少选择一个发送群');
    const base = payload?.periodStart ? new Date(payload.periodStart) : new Date();
    const monday = beijingMondayOf(Number.isNaN(base.getTime()) ? new Date() : base);
    const scopeKey = String(payload?.scopeKey ?? '');
    const r = await this.reports.resendWeeklyToGroups(me.id, monday, scopeKey, ids);
    const failed = ((r.groups ?? []) as any[]).filter((g) => g && g.ok === false);
    this.logger.log(`Agent 周报发群 by=${me.name} week=${beijingMondayDate(monday)} groups=${ids.length} failed=${failed.length}`);
    return { ok: true, sent: (r.groups ?? []).length - failed.length, failed: failed.map((g) => g.groupName ?? g.conversationId), groups: r.groups };
  }

  // ---- 动作执行（卡片确认后由前端调用；服务端二次校验权限，与 chase-weekly 同款直连模式） ----

  /** 任务下发执行：逐条创建（复用 TasksService.create 的看板落位/活动记录），成功后给被指派人推站内信+钉钉私聊 */
  async createTasks(me: CurrentUserPayload, payload: { tasks?: any[] }) {
    await this.assertManager(me);
    const list = Array.isArray(payload?.tasks) ? payload.tasks.slice(0, 10) : [];
    if (!list.length) throw new BadRequestException('没有要创建的任务');
    const scope = await this.buildScope(me);
    const results: { ok: boolean; id?: string; title: string; assigneeName?: string | null; error?: string }[] = [];
    let notified = 0;
    for (const t of list) {
      const title = truncate(String(t?.title ?? ''), 60);
      const project = scope.projects.find((p: any) => p.id === String(t?.projectId ?? ''));
      if (!title || !project) {
        results.push({ ok: false, title: title || '（缺标题）', error: '项目不存在或不在你的可见范围' });
        continue;
      }
      const assigneeId = t?.assigneeId ? String(t.assigneeId) : null;
      if (assigneeId) {
        const isOwner = project.ownerId === assigneeId;
        const member = await this.prisma.projectMember.findUnique({ where: { projectId_userId: { projectId: project.id, userId: assigneeId } }, select: { userId: true } });
        if (!isOwner && !member) {
          results.push({ ok: false, title, error: `指派对象不是项目「${project.name}」的成员` });
          continue;
        }
      }
      try {
        const task = await this.tasks.create({ id: me.id, role: me.role }, {
          projectId: project.id,
          title: String(t.title).trim(),
          description: t?.description ? String(t.description) : undefined,
          priority: t?.priority ? String(t.priority) : undefined,
          assigneeId: assigneeId ?? undefined,
          dueDate: t?.dueDate ? String(t.dueDate) : null,
        });
        results.push({ ok: true, id: task.id, title: task.title, assigneeName: t?.assigneeName ?? null });
        // 通知被指派人：站内信 + 钉钉私聊双通道；任一失败不阻断任务创建成功
        if (assigneeId) {
          const dueLabel = task.dueDate ? fmtBeijingDate(task.dueDate) : null;
          const nm = await this.prisma.user.findUnique({ where: { id: assigneeId }, select: { id: true, name: true, phone: true } });
          if (nm) {
            const inboxText = `${me.name} 通过管理助手给你指派了任务，项目：${project.name}${dueLabel ? `，截止 ${dueLabel}` : ''}。请及时确认并开始推进。`;
            let inboxOk = false;
            try {
              await this.notifications.createMany([nm.id], { type: 'SYSTEM', title: `新任务：${truncate(task.title, 40)}`, content: inboxText, link: '/tasks' });
              inboxOk = true;
            } catch (e: any) {
              this.logger.warn(`Agent 建任务站内信失败 task=${task.id}: ${e?.message ?? e}`);
            }
            try {
              await this.dm.notifyUser(nm, `【新任务】${task.title}\n项目：${project.name}${dueLabel ? `\n截止：${dueLabel}` : ''}\n${inboxText}`);
            } catch (e: any) {
              this.logger.warn(`Agent 建任务钉钉私聊失败 task=${task.id}: ${e?.message ?? e}`);
            }
            if (inboxOk) notified++;
          }
        }
      } catch (e: any) {
        results.push({ ok: false, title, error: String(e?.message ?? e).slice(0, 120) });
      }
    }
    const created = results.filter((r) => r.ok).length;
    this.logger.log(`Agent 任务下发 by=${me.name} created=${created}/${list.length} notified=${notified}`);
    if (!created) throw new BadRequestException(results.find((r) => r.error)?.error ?? '任务创建失败');
    return { ok: true, created, notified, tasks: results };
  }

  /** 逾期催办执行：重扫仍逾期且已指派的任务，按「分人分群」硬规则每个群只发自己项目成员的名单（防确认延迟期间状态变化/防文案篡改） */
  async chaseOverdue(me: CurrentUserPayload, payload: { groupIds?: string[]; names?: string[] }) {
    await this.assertManager(me);
    const scope = await this.buildScope(me);
    const ids = Array.from(new Set((payload?.groupIds ?? []).map((s) => String(s ?? '').trim()).filter(Boolean)));
    if (!ids.length) throw new BadRequestException('请至少选择一个发送群');
    const groupById = new Map<any, any>(scope.groups.map((g: any) => [g.conversationId, g]));
    const allowed = ids.filter((cid) => groupById.has(cid));
    if (!allowed.length) throw new ForbiddenException('所选群不在你的可见范围');
    let items = (await this.scanOverdue(me, scope)).filter((t) => t.who !== '未指派');
    const asked = Array.from(new Set((payload?.names ?? []).map((x) => String(x ?? '').trim()).filter(Boolean)));
    if (asked.length) items = items.filter((t) => asked.some((q) => normName(t.who) === normName(q) || normName(t.who).includes(normName(q))));
    if (!items.length) return { ok: true, sent: 0, skipped: true, reason: '这些人当前已不再逾期，无需催办' };
    const out: { conversationId: string; groupName: string; ok: boolean; people: string[]; error?: string }[] = [];
    for (const cid of allowed) {
      const g = groupById.get(cid);
      // 硬规则：只给该群发自己绑定项目内成员的逾期名单；无命中则跳过不发
      const gItems = items.filter((t) => ((g?.projectIds ?? []) as string[]).includes(t.projectId)).slice(0, 20);
      const people = [...new Set(gItems.map((t) => t.who))];
      if (!gItems.length) {
        out.push({ conversationId: cid, groupName: g?.groupName ?? cid, ok: true, people: [] });
        continue;
      }
      try {
        const r = await this.dm.sendGroup(cid, this.composeOverdueText(me.name, gItems));
        out.push({ conversationId: cid, groupName: g?.groupName ?? cid, ok: !!r.ok, people, error: r.error });
      } catch (e: any) {
        out.push({ conversationId: cid, groupName: g?.groupName ?? cid, ok: false, people, error: String(e?.message ?? e) });
      }
    }
    const failed = out.filter((x) => !x.ok).map((x) => x.groupName);
    const withRoster = out.filter((x) => x.people.length);
    this.logger.log(`Agent 逾期催办 by=${me.name} groups=${withRoster.length} failed=${failed.length}`);
    return { ok: true, sent: withRoster.length - failed.length, failed, groups: out, people: [...new Set(items.slice(0, 20).map((t) => t.who))] };
  }

  /** 通知文案追加可点击处理入口（钉钉里相对路径点不开）：已含完整链接则不重复追加 */
  private appendEntryLink(text: string): string {
    const body = String(text ?? '').trim();
    if (!body) return body;
    if (/https?:\/\//i.test(body)) return body;
    const path = /日报|周报/.test(body) ? '/reports' : /任务|逾期|完成|进度/.test(body) ? '/tasks' : '/';
    return `${body}\n\n处理入口：${webLink(path)}`;
  }

  /** 统一通知执行：群目标逐群取文（优先分群文案，否则主文案），人目标私聊+站内信；逐目标返回结果 */
  async broadcastNotify(me: CurrentUserPayload, payload: { content?: string; groupIds?: string[]; personIds?: string[]; groupContents?: { conversationId?: string; content?: string }[] }) {
    await this.assertManager(me);
    const content = String(payload?.content ?? '').trim().slice(0, 2000);
    const perGroup = new Map<string, string>((payload?.groupContents ?? []).map((gc): [string, string] => [String(gc?.conversationId ?? ''), String(gc?.content ?? '').trim().slice(0, 2000)]).filter(([, v]) => v));
    if (!content && !perGroup.size) throw new BadRequestException('通知内容为空');
    const scope = await this.buildScope(me);
    const nameOf = new Map<string, string>(scope.groups.map((g: any) => [g.conversationId, g.groupName]));
    const groupIds = Array.from(new Set((payload?.groupIds ?? []).map(String))).filter((cid) => nameOf.has(cid));
    const personIds = Array.from(new Set((payload?.personIds ?? []).map(String))).filter((pid) => scope.members.some((m: any) => m.id === pid));
    if (!groupIds.length && !personIds.length) throw new ForbiddenException('通知目标不在可见范围');
    const groups: { conversationId: string; groupName: string; ok: boolean; error?: string }[] = [];
    for (const cid of groupIds) {
      const text = this.appendEntryLink(perGroup.get(cid) || content);
      try {
        const r = await this.dm.sendGroup(cid, text);
        groups.push({ conversationId: cid, groupName: nameOf.get(cid) ?? cid, ok: !!r.ok, error: r.error });
      } catch (e: any) {
        groups.push({ conversationId: cid, groupName: nameOf.get(cid) ?? cid, ok: false, error: String(e?.message ?? e) });
      }
    }
    const persons: { name: string; dmOk: boolean; inboxOk: boolean }[] = [];
    if (personIds.length) {
      const users = await this.prisma.user.findMany({ where: { id: { in: personIds } }, select: { id: true, name: true, phone: true } });
      let inboxOk = false;
      try {
        await this.notifications.createMany(users.map((u) => u.id), { type: 'SYSTEM', title: `${me.name} 的通知`, content: content || '相关通知已发到项目群，详见钉钉', link: '/' });
        inboxOk = true;
      } catch (e: any) {
        this.logger.warn(`Agent 通知站内信失败: ${e?.message ?? e}`);
      }
      for (const u of users) {
        let dmOk = false;
        try {
          const r = await this.dm.notifyUser(u, `【团队通知】${this.appendEntryLink(content || groups.map((g) => g.groupName).join('、'))}`);
          dmOk = !!r?.sent;
        } catch (e: any) {
          this.logger.warn(`Agent 通知私聊失败 user=${u.name}: ${e?.message ?? e}`);
        }
        persons.push({ name: u.name, dmOk, inboxOk });
      }
    }
    this.logger.log(`Agent 通知下发 by=${me.name} groups=${groups.length} persons=${persons.length}`);
    return { ok: true, groups, persons, sentGroups: groups.filter((g) => g.ok).length };
  }

  /** 日报催办执行：重扫「今天排了班 ∧ 还没写」的人，每群只发自己项目成员的名单 + 给全部被催的人发站内信 */
  async chaseDaily(me: CurrentUserPayload, payload: { projectName?: string; groupIds?: string[]; personIds?: string[] }) {
    await this.assertManager(me);
    const scope = await this.buildScope(me);
    const roster = await this.dailyChaseRoster(me, scope, String(payload?.projectName ?? '').trim());
    if ((roster as any).error) throw new ForbiddenException((roster as any).error);
    const scan = await this.scanDailyMissing((roster as any).ids);
    let missing = scan.missing;
    const askedIds = (payload?.personIds ?? []).map(String).filter(Boolean);
    if (askedIds.length) missing = missing.filter((m) => askedIds.includes(m.userId));
    if (!missing.length) return { ok: true, sent: 0, chased: [], skipped: true, reason: '这些人现在已经都交过日报了，无需催办' };
    const askedGroups = (payload?.groupIds ?? []).map(String).filter(Boolean);
    const personProj = await this.personProjectMap(scope);
    const { groupPlans, solo } = this.buildDailyGroupPlans(scope, missing, personProj, me, scan, askedGroups.length ? askedGroups : undefined);
    const groups: { groupName: string; ok: boolean; people: string[]; error?: string }[] = [];
    for (const p of groupPlans) {
      try {
        const r = await this.dm.sendGroup(p.conversationId, p.text);
        groups.push({ groupName: p.groupName, ok: !!r.ok, people: p.people, error: r.error });
      } catch (e: any) {
        groups.push({ groupName: p.groupName, ok: false, people: p.people, error: String(e?.message ?? e) });
      }
    }
    let inboxOk = false;
    try {
      await this.notifications.createMany(missing.map((m) => m.userId), {
        type: 'SYSTEM',
        title: `请尽快补写今天的日报（${scan.date} ${scan.weekdayName}）`,
        content: `${me.name} 通过管理助手提醒你：你今天排了工作时间，但日报还没提交，请到「工作管理」页补写。`,
        link: '/reports',
      });
      inboxOk = true;
    } catch (e: any) {
      this.logger.warn(`Agent 日报催办站内信失败: ${e?.message ?? e}`);
    }
    const failed = groups.filter((g) => !g.ok).map((g) => g.groupName);
    this.logger.log(
      `Agent 日报催办 by=${me.name} scope=${(roster as any).scopeLabel} people=${missing.length} groups=${groups.length} failed=${failed.length} inbox=${inboxOk}`,
    );
    return {
      ok: true,
      sent: groups.length - failed.length,
      failed,
      groups,
      chased: missing.map((m) => m.name),
      inboxOk,
      soloNames: solo.map((s) => s.name),
      skipped: false,
    };
  }

  /** 风险项目提醒执行：重扫风险名单，按负责人分组发站内信（+ 他项目绑定的群），每人只收到自己的项目 */
  async riskAlert(me: CurrentUserPayload, payload: { userIds?: string[]; includeAttention?: boolean }) {
    await this.assertManager(me);
    if (me.role !== Role.ADMIN && me.role !== Role.DEPT_LEADER) throw new ForbiddenException('风险项目提醒只对管理员/部门负责人开放');
    const scope = await this.buildScope(me);
    const rows = await this.scanRiskProjects(me, scope, { includeAttention: !!payload?.includeAttention });
    if (!rows.length) return { ok: true, sent: 0, leaders: [], skipped: true, reason: '当前可见范围内没有风险项目，无需提醒' };
    const asked = (payload?.userIds ?? []).map(String).filter(Boolean);
    const groupById = new Map<string, any>((scope.groups as any[]).map((g) => [g.conversationId, g]));
    const date = fmtBeijingDate(new Date());
    const leaderIds = [...new Set(rows.map((p: any) => p.ownerId))].filter((id) => !asked.length || asked.includes(id));
    const users = await this.prisma.user.findMany({ where: { id: { in: leaderIds }, active: true }, select: { id: true, name: true } });
    const nameById = new Map(users.map((u) => [u.id, u.name]));
    const out: { name: string; projects: string[]; inboxOk: boolean; groups: { groupName: string; ok: boolean }[] }[] = [];
    let sentGroups = 0;
    let failedGroups = 0;
    for (const id of leaderIds) {
      const mine = rows.filter((p: any) => p.ownerId === id);
      const name = nameById.get(id);
      if (!name) continue;
      const text = this.composeRiskText(me.name, date, mine);
      let inboxOk = false;
      try {
        await this.notifications.createMany([id], { type: 'SYSTEM', title: `你有 ${mine.length} 个项目被标为有风险，请看一下`, content: text.replace(/\n+/g, ' ').slice(0, 200), link: '/projects' });
        inboxOk = true;
      } catch (e: any) {
        this.logger.warn(`Agent 风险提醒站内信失败 leader=${name}: ${e?.message ?? e}`);
      }
      const gs: { groupName: string; ok: boolean }[] = [];
      for (const cid of [...new Set(mine.map((p: any) => p.dingtalkConversationId).filter(Boolean))] as string[]) {
        try {
          const r = await this.dm.sendGroup(cid, text);
          const ok = !!r.ok;
          gs.push({ groupName: groupById.get(cid)?.groupName ?? cid, ok });
          if (ok) sentGroups++;
          else failedGroups++;
        } catch (e: any) {
          gs.push({ groupName: groupById.get(cid)?.groupName ?? cid, ok: false });
          failedGroups++;
        }
      }
      out.push({ name, projects: mine.map((p: any) => p.name), inboxOk, groups: gs });
    }
    if (!out.length) return { ok: true, sent: 0, leaders: [], skipped: true, reason: '这些风险项目的负责人当前不在职，发不了提醒' };
    this.logger.log(`Agent 风险项目提醒 by=${me.name} leaders=${out.length} groups=${sentGroups} failed=${failedGroups}`);
    return { ok: true, leaders: out, sentGroups, failedGroups, projectCount: rows.length };
  }

  // ---- 首屏概览（/agent/overview：问候 + 今日速览，确定性拼文案、不走大模型）----

  /**
   * 智能体助手首屏数据：待办/逾期、今日会议、今日日报是否已写、我的两项排名、今天是否排班
   * 口径全部复用现有 service（TasksService.myTasks / ReportsService 榜单 / WorkScheduleService），
   * 不在此重写 where；各块独立 catch，某块挂了只降级该块，不能白屏
   */
  async overview(me: CurrentUserPayload) {
    const cfg = await this.config(me);
    if (!cfg.visible) throw new ForbiddenException('小助手未开启（后台总闸或员工档已关闭）');
    const now = new Date();
    const today = fmtBeijingDate(now);
    const todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(todayStart.getTime() + 86400000);

    const tasksP = this.tasks.myTasks({ id: me.id, role: me.role }).catch(() => null);
    const meetP = this.prisma.meeting
      .findMany({
        where: {
          deletedAt: null,
          status: { not: 'CANCELLED' },
          startAt: { gte: todayStart, lt: dayEnd },
          OR: [{ ownerId: me.id }, { status: { not: 'DRAFT' }, participantIds: { has: me.id } }, { materials: { some: { userId: me.id } } }],
        },
        select: { id: true, title: true, startAt: true, endAt: true, status: true },
        orderBy: { startAt: 'asc' },
        take: 8,
      })
      .catch(() => [] as any[]);
    const dailyP = this.prisma.report
      .count({ where: { ownerId: me.id, type: 'DAILY', periodStart: { gte: todayStart, lt: dayEnd } } })
      .catch(() => 0);
    const schedP = this.workSchedule.getMine(me.id).catch(() => null);
    const hoursP = this.reports.hoursRanking(me, { scope: 'month', all: true }).catch(() => null);
    const countP = this.reports.reportCountRanking(me, { scope: 'month', all: true }).catch(() => null);
    const [r, meetings, wroteToday, sched, hoursRank, countRank] = await Promise.all([tasksP, meetP, dailyP, schedP, hoursP, countP]);

    const meH = hoursRank?.rows.find((x: any) => x.userId === me.id) ?? null;
    const meC = countRank?.rows.find((x: any) => x.userId === me.id) ?? null;
    return {
      name: me.name,
      tier: cfg.tier,
      bucket: cfg.bucket,
      date: today,
      todo: r ? { count: r.todo.length, overdue: r.overdue, hidden: r.hidden } : null,
      meetings: {
        count: meetings.length,
        items: meetings.map((m) => ({ id: m.id, title: truncate(m.title, 30), time: `${fmtBeijing(m.startAt).slice(11, 16)}~${fmtBeijing(m.endAt).slice(11, 16)}`, draft: m.status === 'DRAFT' })),
      },
      daily: { wrote: wroteToday > 0, plannedToday: (sched?.todaySlots?.length ?? 0) > 0, todayHours: sched?.todayHours ?? 0 },
      ranking: {
        hoursRank: meH?.rank ?? null,
        hoursTotal: hoursRank?.memberCount ?? 0,
        myHours: meH?.hours ?? 0,
        reportRank: meC?.rank ?? null,
        reportTotal: countRank?.memberCount ?? 0,
        myReportCount: meC?.count ?? 0,
        label: countRank?.label ?? '本月',
      },
      workSchedule: sched ? { totalSlots: sched.totalSlots, todayLabel: sched.todayLabel, todayRanges: sched.todaySlots.map((s: any) => slotRangeLabel(s.startMin, s.endMin)) } : null,
    };
  }

  // ---- 移动助手入口主动播报（/mobile 每天第一次打开即推：待办明细 + 能力引导） ----

  /**
   * 小助手打招呼：确定性拼文案（明细直接查库，不走大模型——快、稳、数字绝不会编错），
   * 口径复用 TasksService.myTasks，与首页「我的待办」完全一致，不会出现两边数不上；
   * 首行带北京日期戳：前端按「会话里最后一条播报是否同一天的」跨设备判定今天播没播过
   */
  async mobileGreet(me: CurrentUserPayload) {
    const tier = await this.assertVisible(me);
    const now = new Date();
    const today = fmtBeijing(now).slice(0, 10);
    const r = await this.tasks.myTasks({ id: me.id, role: me.role });
    const overdue = r.todo.filter((t: any) => t.dueDate && t.dueDate.getTime() < now.getTime());
    const dueToday = r.todo.filter(
      (t: any) => t.dueDate && t.dueDate.getTime() >= now.getTime() && fmtBeijing(t.dueDate).slice(0, 10) === today,
    );
    const rest = r.todo.length - overdue.length - dueToday.length;

    const lines: string[] = [`📅 ${today} 每日播报`, `你好，${me.name}！我是项目助理小助手。☀️`];
    if (!r.todo.length) {
      lines.push('', '📌 待任务：你手里目前没有未完成任务，手头很清爽。');
    } else {
      lines.push('', `📌 待任务播报（共 ${r.todo.length} 条未完成情况）：`);
      const push = (title: string, items: any[]) => {
        if (!items.length) return;
        lines.push(`· ${title}（${items.length} 条）`);
        for (const t of items.slice(0, 8)) {
          const due = t.dueDate ? fmtBeijing(t.dueDate).slice(5, 10) : '未定';
          const days = t.dueDate && t.dueDate.getTime() < now.getTime() ? `，逾期 ${Math.max(1, Math.floor((now.getTime() - t.dueDate.getTime()) / 86400000))} 天` : '';
          lines.push(`  - ${t.title}（${t.project?.name ?? '未归项目'} · 截止 ${due}${days}）`);
        }
        if (items.length > 8) lines.push(`  …等共 ${items.length} 条`);
      };
      push('⚠️ 已逾期', overdue);
      push('🔔 今日到期', dueToday);
      if (rest > 0) lines.push(`· 其余 ${rest} 条在未来几天陆续到期，可问我「我手里还有哪些待办？」看全量`);
      if (!overdue.length && !dueToday.length && rest > 0)
        lines.push('  今天和往日都没有到期压力，按计划推进即可 👍');
    }

    lines.push('', this.guideForRole(me.role, tier));
    const links: { label: string; to: string }[] = [{ label: '我的待办列表', to: '/tasks?scope=mine' }];
    if (overdue.length) links.push({ label: '去处理逾期任务', to: '/tasks?scope=mine' });
    return { reply: lines.join('\n'), tier, links };
  }

  /**
   * 主动播报的能力引导：按角色四档给不同的话，绝不承诺该角色做不到的事
   * - ADMIN / DEPT_LEADER：全站视角（进度/风险/交报情况/催办/发会）
   * - PROJECT_LEADER：本项目视角（我项目进度/谁没交日报周报/发我项目的会，同时自己也要交日报周报）
   * - MEMBER：员工视角（我的待办/写我日报/我的周报/我有没有会）——不含任何看别人进度的引导
   */
  private guideForRole(role: string, tier: string): string {
    if (tier === 'member' || role === 'MEMBER') {
      return [
        '我还能帮你这些事，直接说或点下方快捷提问：',
        '· 我的待办：我手里还有哪些任务、今天该做什么',
        '· 写日报：口述一句今天干了什么，我帮你写成日报并提交',
        '· 我的周报：这周周报还没交？让我帮你梳理要点、提交周报',
        '· 我的排名：我在公司的工时排名、日报篇数排名（本月/本周都可以问）',
        '· 我的工作时间：查或改我的整周工作安排（没排班就不算应发日报、也不会被提醒）',
        '· 我的会议：我今天/这周有没有会要参加',
        '· 找沉淀：知识库与 SOP 检索',
      ].join('\n');
    }
    if (role === 'PROJECT_LEADER') {
      return [
        '作为项目负责人，我还能帮你这些事：',
        '· 项目进度：我当前项目的进展、风险和未完成任务',
        '· 团队日报：我项目下今天还有谁没交日报、谁还没补',
        '· 催今日日报：把今天该写还没写的人点名发到项目群（没排班的不算应发、不打扰）',
        '· 团队排行：我项目里谁工时多、谁日报写得少（工时榜/日报篇数榜）',
        '· 组员任务：看组员今天交了什么、改组员任务的状态/截止（仍走确认卡）',
        '· 发群提醒：提醒我项目群交日报、或把逾期任务催办发到项目群（消息自带处理链接）',
        '· 团队周报：本周还有谁没交周报，需要的话帮你催一催',
        '· 开会：我今天/这周有哪些会，也能帮你发起周会并发布、通知参会人',
        '· 我自己的：口述写今天的日报、提交本周周报、查我的公司排名、改我的工作时间',
        '· 找沉淀：知识库与 SOP 检索',
      ].join('\n');
    }
    // ADMIN / DEPT_LEADER：全站视角
    return [
      '我还能帮你这些事，直接说或点下方快捷提问：',
      '· 查情况：全站/各项目的进度、风险、谁的任务逾期了',
      '· 交报情况：这周谁还没交周报、今天哪个项目有人没交日报',
      '· 催今日日报：一句话把全公司（或某项目）该写还没写的人点名发到各自项目群',
      '· 排行：全站/部门/项目的工时榜与日报篇数榜，谁多谁少',
      '· 风险预警：把 AI 判为高风险的项目按负责人分组，自动提醒对应的 leader',
      '· 开会：帮你发起会议并发布、通知参会人',
      '· 派活与催办：给别人下发任务、把逾期任务催办发到项目群',
      '· 发公司群：一句话把通知/提醒发到「' + COMPANY_GROUP_NAME + '」（自动附处理链接）',
      '· 我自己的：写今天的日报、标任务完成、改截止时间、查我的排名与工作时间',
      '· 找沉淀：知识库与 SOP 检索',
    ].join('\n');
  }

  // ---- 会话历史（服务端持久；跨设备/刷新可查看与继续） ----

  /** 每个会话最多保留的消息条数（超出截断：保留最近 200 条） */
  private static readonly MAX_SESSION_MSGS = 200;
  /** 每人最多保留的会话数（超出自动裁剪最旧） */
  private static readonly MAX_SESSIONS_PER_USER = 50;

  // ---- 约时间动作计划 ----

  /** 可约时段点选卡：把老师真实空档整理成可点击按钮（不写库）；用户点选一个时段 → 下一轮出 BOOKING_CREATE 确认卡 */
  private async planBookingSlotPick(me: CurrentUserPayload, bot: AgentBotDef | undefined, action: any) {
    const owner = await this.resolveBotOwner(bot);
    if (!owner) return { kind: 'BOOKING_SLOT_PICK', needClarify: 'owner', reason: `被约人「${bot?.ownerName ?? ''}」账号还没绑定或已停用，暂时不能预约，请联系管理员` };
    if (owner.id === me.id) {
      return { kind: 'BOOKING_SLOT_PICK', needClarify: 'self', reason: '你是被约老师本人，不用预约自己；想登记可约时间直接说「周三下午2点后有空」' };
    }
    const slots = Array.from(
      new Set((Array.isArray(action?.slots) ? action.slots : []).map((s: any) => String(s ?? '').trim()).filter(Boolean)),
    ).slice(0, 6);
    if (!slots.length) {
      return { kind: 'BOOKING_SLOT_PICK', needClarify: 'slots', reason: '时段列表是空的：先用 owner_availability 查到老师的真实空档，再把 2-4 个候选时段写进 slots' };
    }
    return {
      kind: 'BOOKING_SLOT_PICK',
      label: `选择${owner.name}老师的可约时段`,
      ownerName: owner.name,
      slots,
      hint: '点一个时段，我按它生成预约确认卡；也可以直接打字说另一个时间',
    };
  }

  /** 可约时间表卡（可视化）：服务端直接算未来 7 天空档结构化返回，用户点选时段 → 下一轮出 BOOKING_CREATE 确认卡 */
  private async planBookingAvailGrid(me: CurrentUserPayload, bot: AgentBotDef | undefined, action: any) {
    const owner = await this.resolveBotOwner(bot);
    if (!owner) return { kind: 'BOOKING_AVAIL_GRID', needClarify: 'owner', reason: `被约人「${bot?.ownerName ?? ''}」账号还没绑定或已停用，暂时不能预约，请联系管理员` };
    if (owner.id === me.id) {
      return { kind: 'BOOKING_AVAIL_GRID', needClarify: 'self', reason: '你是被约老师本人，不需要看约你的时间表；想登记可约时间直接说「周三下午2点后有空」' };
    }
    const from = this.bjDayStart(new Date());
    const to = this.addDays(from, 6);
    const data = await this.computeAvailability(owner.id, from, to);
    const days = data.days.map((d) => ({
      date: d.date,
      weekday: d.weekday,
      slots: d.freeRanges.map((r) => ({ range: slotRangeLabel(r.startMin, r.endMin), startMin: r.startMin, endMin: r.endMin })),
      note: d.note ?? null,
    }));
    const freeCount = days.reduce((n, d) => n + d.slots.length, 0);
    // 空档全无：提醒老师去登记可约时间（每人每日最多一次），同时卡片上给用户兜底话术
    if (!freeCount) await this.remindOwnerSchedule(owner.id, owner.name, me.name);
    return {
      kind: 'BOOKING_AVAIL_GRID',
      label: `${owner.name}老师 · 未来 7 天可约时间`,
      ownerName: owner.name,
      days,
      empty: !freeCount,
      hint: freeCount
        ? '绿色为老师开放的可约时段，点击直接发起预约（还需确认一次）；时段完全来自老师登记的可约时间'
        : `${owner.name}老师暂未开放可约时间，我已提醒老师尽快在「我的日程」登记；你可以先把要沟通的事由告诉我，我转告老师`,
    };
  }

  /** 有人想约但老师没登记可约时间：提醒老师去登记（站内信+钉钉私聊，Setting 频控每人每日最多一次） */
  private async remindOwnerSchedule(ownerId: string, ownerName: string, requesterName: string) {
    try {
      const key = `schedule-remind:${ownerId}`;
      const today = fmtBeijingDate(new Date());
      const prev = await this.prisma.setting.findUnique({ where: { key } });
      if ((prev?.value as any)?.date === today) return;
      await this.prisma.setting.upsert({ where: { key }, create: { key, value: { date: today } }, update: { value: { date: today } } });
      await this.notifications.create(ownerId, {
        type: NotificationType.SYSTEM,
        title: '有人想约你，但你还没开放可约时间',
        content: `${requesterName} 想约你沟通，但系统里没有你的可约时间。去「我的日程」把有空的时间点「开放可约」，成员就能直接看到并预约了。`,
        link: '/',
      });
      const u = await this.prisma.user.findFirst({ where: { id: ownerId }, select: { id: true, name: true, phone: true } });
      if (u) {
        const target = await this.dm.resolveTarget(u);
        await this.dm.sendDm(
          target.to,
          `【可约时间提醒】${requesterName} 想约你沟通，但你在系统里还没登记可约时间。\n请到「我的日程」把有空的时间点「开放可约」（或每周排班里维护固定时间），成员约时间时就能直接看到你的空档。\n${webLink('/')}`,
        );
      }
    } catch (e: any) {
      this.logger.warn(`可约时间登记提醒发送失败（${ownerName}）：${e?.message ?? e}`);
    }
  }

  private async planBookingCreate(me: CurrentUserPayload, bot: AgentBotDef | undefined, action: any) {
    const owner = await this.resolveBotOwner(bot);
    if (!owner) return { kind: 'BOOKING_CREATE', needClarify: 'owner', reason: `被约人「${bot?.ownerName ?? ''}」账号还没绑定或已停用，暂时不能预约，请联系管理员` };
    if (owner.id === me.id) {
      return { kind: 'BOOKING_CREATE', needClarify: 'self', reason: '你是被约老师本人，不能预约自己；想看安排直接说「这周我的安排」' };
    }
    const a = action ?? {};
    const startAt = String(a.startAt ?? '').trim();
    const endAt = String(a.endAt ?? '').trim();
    const sv = new Date(startAt);
    const ev = new Date(endAt);
    if (!startAt || !endAt || Number.isNaN(sv.getTime()) || Number.isNaN(ev.getTime()) || ev.getTime() <= sv.getTime()) {
      return { kind: 'BOOKING_CREATE', needClarify: 'startAt/endAt', reason: '预约时间缺失或结束不晚于开始，请确认具体日期与时段（如「11月18日 15:00~15:30」）' };
    }
    const durationMin = Math.round((ev.getTime() - sv.getTime()) / 60000);
    if (durationMin < 10) return { kind: 'BOOKING_CREATE', needClarify: 'duration', reason: '预约时长太短（至少 10 分钟），请与用户确认' };
    if (durationMin > 240) return { kind: 'BOOKING_CREATE', needClarify: 'duration', reason: '单次预约超过 4 小时，请与用户确认是否拆成多段' };
    if (sv.getTime() < Date.now() - 5 * 60000) return { kind: 'BOOKING_CREATE', needClarify: 'startAt', reason: '这个时间已经过去了，请换一个将来的时间' };
    const conflict = await this.findOwnerConflict(owner.id, sv, ev);
    if (conflict) {
      return { kind: 'BOOKING_CREATE', needClarify: 'time', reason: `${owner.name}该时段已被占用：${conflict}，请换一个空档（可用 owner_availability 重新查）` };
    }
    // 事项必填：让「约了什么事」在群里和老师那里都一目了然，模糊表述必须追问
    const title = String(a.title ?? '').trim().slice(0, 80);
    if (title.length < 2) {
      return { kind: 'BOOKING_CREATE', needClarify: 'title', reason: '请写清楚约的事项（如「评审三季度项目方案」「项目进度沟通」），太模糊我没办法帮你发预约' };
    }
    const note = String(a.note ?? '').trim().slice(0, 500) || null;
    // 项目沟通：附上「提前准备材料」提醒（确认卡 + 钉钉通知都会带上）
    const isProjectTalk = /项目|project/i.test(`${title} ${note ?? ''}`);
    const materialTip = isProjectTalk ? '请提前准备好项目材料（进展、问题、数据等）' : null;
    const insideFree = await this.insideOwnerFree(owner.id, sv, ev);
    return {
      kind: 'BOOKING_CREATE',
      label: '发起沟通预约',
      ownerId: owner.id,
      ownerName: owner.name,
      requesterName: me.name,
      title,
      note,
      materialTip,
      startAt: sv.toISOString(),
      endAt: ev.toISOString(),
      startLabel: fmtBeijing(sv).slice(0, 16),
      endLabel: fmtBeijing(ev).slice(11, 16),
      durationMin,
      insideFree,
      hint: [
        insideFree ? '这落在老师登记的可约时段内' : '注意：这不在老师登记的可约时段内，老师可能驳回',
        materialTip,
      ].filter(Boolean).join('；'),
    };
  }

  private async planTimeSlotSet(me: CurrentUserPayload, bot: AgentBotDef | undefined, action: any) {
    const owner = await this.resolveBotOwner(bot);
    if (!owner) return { kind: 'TIME_SLOT_SET', needClarify: 'owner', reason: `被约人「${bot?.ownerName ?? ''}」账号还没绑定，无法登记` };
    if (owner.id !== me.id) {
      return { kind: 'TIME_SLOT_SET', needClarify: 'owner', reason: `只有${owner.name}本人可以登记自己的可约时间；想看空档可以用 owner_availability` };
    }
    const a = action ?? {};
    const day = this.parseBjDay(String(a.date ?? '').slice(0, 10));
    if (!day) return { kind: 'TIME_SLOT_SET', needClarify: 'date', reason: '日期不明确，请确认是哪一天（如「11月18日」）' };
    const startMin = this.parseClockToMin(a.start ?? a.startTime ?? a.startMin);
    const endMin = this.parseClockToMin(a.end ?? a.endTime ?? a.endMin);
    if (startMin === null || endMin === null || endMin <= startMin) {
      return { kind: 'TIME_SLOT_SET', needClarify: 'time', reason: '时段不明确，请确认开始/结束时间（如「14:00-16:00」）' };
    }
    const kindCode = String(a.kind ?? 'FREE').toUpperCase() === 'BUSY' ? 'BUSY' : 'FREE';
    return {
      kind: 'TIME_SLOT_SET',
      label: kindCode === 'BUSY' ? '登记临时不可约时段' : '登记临时可约时段',
      date: fmtBeijingDate(day),
      weekday: weekdayLabel(this.bjWeekdayOf(day)),
      startMin,
      endMin,
      range: slotRangeLabel(startMin, endMin),
      kindCode,
      note: String(a.note ?? '').trim().slice(0, 100) || null,
    };
  }

  private async planBookingDecide(me: CurrentUserPayload, bot: AgentBotDef | undefined, action: any) {
    const owner = await this.resolveBotOwner(bot);
    if (!owner) return { kind: 'BOOKING_DECIDE', needClarify: 'owner', reason: `被约人「${bot?.ownerName ?? ''}」账号还没绑定，无法审批` };
    if (owner.id !== me.id) {
      return { kind: 'BOOKING_DECIDE', needClarify: 'owner', reason: `只有${owner.name}本人可以审批预约；你可以用 owner_bookings 查看自己预约的进度` };
    }
    const a = action ?? {};
    const sel = {
      id: true,
      title: true,
      note: true,
      startAt: true,
      endAt: true,
      status: true,
      requester: { select: { name: true } },
    } as const;
    let b: any = null;
    const id = String(a.bookingId ?? '').trim();
    if (id) {
      b = await this.prisma.meetingBooking.findFirst({ where: { id, ownerId: owner.id }, select: sel });
    } else {
      const rows = await this.prisma.meetingBooking.findMany({ where: { ownerId: owner.id, status: 'PENDING' }, orderBy: { startAt: 'asc' }, take: 30, select: sel });
      const who = normName(a.requesterName ?? '');
      if (rows.length === 1) b = rows[0];
      else if (who) b = rows.find((r) => normName(r.requester?.name).includes(who) || who.includes(normName(r.requester?.name))) ?? null;
    }
    if (!b) return { kind: 'BOOKING_DECIDE', needClarify: 'bookingId', reason: '没找到对应的待审批预约，请先用 owner_bookings 查一下（status=PENDING）是哪一条' };
    if (b.status !== 'PENDING') return { kind: 'BOOKING_DECIDE', needClarify: 'status', reason: `这条预约当前状态是 ${b.status}，不需要再审批` };
    const approve = a.approve !== false;
    return {
      kind: 'BOOKING_DECIDE',
      label: approve ? '批准预约' : '驳回预约',
      bookingId: b.id,
      requesterName: b.requester?.name ?? '',
      title: b.title,
      note: b.note,
      startLabel: fmtBeijing(b.startAt).slice(0, 16),
      endLabel: fmtBeijing(b.endAt).slice(11, 16),
      approve,
      decideNote: String(a.note ?? '').trim().slice(0, 200) || null,
    };
  }

  /** 我的日程动作计划：记日程/开放可约/登记占用；冲突不硬拦，确认卡里提示 */
  private async planEventCreate(me: CurrentUserPayload, action: any) {
    const a = action ?? {};
    const day = this.parseBjDay(String(a.date ?? '').slice(0, 10));
    if (!day) return { kind: 'EVENT_CREATE', needClarify: 'date', reason: '日期不明确，请确认是哪一天（如「11月19日」）' };
    const startMin = this.parseClockToMin(a.start ?? a.startTime ?? a.startMin);
    const endMin = this.parseClockToMin(a.end ?? a.endTime ?? a.endMin);
    if (startMin === null || endMin === null || endMin <= startMin) {
      return { kind: 'EVENT_CREATE', needClarify: 'time', reason: '时段不明确，请确认开始/结束时间（如「15:00-16:00」）' };
    }
    if (endMin > 1440) return { kind: 'EVENT_CREATE', needClarify: 'time', reason: '时段不能跨天，请拆成两条分别添加' };
    const kind = ['EVENT', 'FREE', 'BUSY', 'OUTING'].includes(String(a.kind ?? 'EVENT').toUpperCase()) ? String(a.kind).toUpperCase() : 'EVENT';
    const title = String(a.title ?? '').trim().slice(0, 80);
    if (kind === 'EVENT' && title.length < 2) {
      return { kind: 'EVENT_CREATE', needClarify: 'title', reason: '请写清楚这个时间要做什么（如「写季度总结」），不能只说「安排一下」' };
    }
    const sv = new Date(day.getTime() + startMin * 60000);
    const ev = new Date(day.getTime() + endMin * 60000);
    const conflict = await this.findOwnerConflict(me.id, sv, ev);
    return {
      kind: 'EVENT_CREATE',
      label: kind === 'FREE' ? '开放可约时段' : kind === 'BUSY' ? '登记占用时段' : '添加日程安排',
      date: fmtBeijingDate(day),
      weekday: weekdayLabel(this.bjWeekdayOf(day)),
      startMin,
      endMin,
      range: slotRangeLabel(startMin, endMin),
      kindCode: kind,
      kindCn: this.eventKindCn(kind),
      title: title || this.eventKindCn(kind),
      note: String(a.note ?? '').trim().slice(0, 300) || null,
      conflict: conflict ?? null,
      hint: conflict ? `注意：与已有安排冲突（${conflict}），确认后仍会保存` : null,
    };
  }

  /** 我的日程删除计划：按 eventId 或（日期+时段）匹配自己的日程 */
  private async planEventDelete(me: CurrentUserPayload, action: any) {
    const a = action ?? {};
    const id = String(a.eventId ?? '').trim();
    let row: any = null;
    if (id) {
      row = await this.prisma.personalEvent.findFirst({ where: { id, userId: me.id } });
    } else {
      const day = this.parseBjDay(String(a.date ?? '').slice(0, 10));
      if (!day) return { kind: 'EVENT_DELETE', needClarify: 'date', reason: '请确认要删除哪一天的日程（如「11月19日」）' };
      const startMin = this.parseClockToMin(a.start ?? a.startTime ?? a.startMin);
      const rows = await this.prisma.personalEvent.findMany({
        where: { userId: me.id, date: day, ...(startMin !== null ? { startMin } : {}) },
        orderBy: { startMin: 'asc' },
      });
      const kw = normName(a.title ?? '');
      row = rows.length === 1 ? rows[0] : kw ? rows.find((r) => normName(r.title).includes(kw)) ?? null : null;
    }
    if (!row) return { kind: 'EVENT_DELETE', needClarify: 'eventId', reason: '没找到对应的日程，请确认日期/时段/事项名（可用 my_schedule 查一遍）' };
    return {
      kind: 'EVENT_DELETE',
      label: '删除日程',
      eventId: row.id,
      date: fmtBeijingDate(row.date),
      range: slotRangeLabel(row.startMin, row.endMin),
      kindCn: this.eventKindCn(row.kind),
      title: row.title,
    };
  }

  // ---- 预约读写接口（前端确认卡片执行时调用） ----

  /** 我相关的预约：作为被约人（谁约了我）+ 作为发起人（我约了谁） */
  async listBookings(me: CurrentUserPayload) {
    await this.assertVisible(me);
    const sel = { id: true, title: true, note: true, startAt: true, endAt: true, status: true, decideNote: true, createdAt: true } as const;
    const [asOwner, asRequester] = await Promise.all([
      this.prisma.meetingBooking.findMany({
        where: { ownerId: me.id },
        orderBy: { startAt: 'desc' },
        take: 50,
        select: { ...sel, requester: { select: { name: true } } },
      }),
      this.prisma.meetingBooking.findMany({
        where: { requesterId: me.id },
        orderBy: { startAt: 'desc' },
        take: 50,
        select: { ...sel, owner: { select: { name: true } } },
      }),
    ]);
    const view = (b: any) => ({
      id: b.id,
      title: b.title,
      note: b.note,
      status: b.status,
      decideNote: b.decideNote,
      start: fmtBeijing(b.startAt).slice(0, 16),
      end: fmtBeijing(b.endAt).slice(11, 16),
      startAt: b.startAt,
      endAt: b.endAt,
      who: b.requester?.name ?? b.owner?.name ?? '',
    });
    return { asOwner: asOwner.map(view), asRequester: asRequester.map(view) };
  }

  /** 预约卡片时间行：'11月24日（周一）14:00-15:00'；跨天时结束侧带日期 */
  private bookingCardTime(sv: Date, ev: Date): string {
    const s = fmtBeijing(sv);
    const e = fmtBeijing(ev);
    const wd = '周' + '一二三四五六日'[new Date(sv.getTime() + CN_OFFSET_MS).getUTCDay()];
    const sameDay = s.slice(0, 10) === e.slice(0, 10);
    const endText = sameDay ? e.slice(11, 16) : `${Number(e.slice(5, 7))}月${Number(e.slice(8, 10))}日 ${e.slice(11, 16)}`;
    return `${Number(s.slice(5, 7))}月${Number(s.slice(8, 10))}日（${wd}）${s.slice(11, 16)}-${endText}`;
  }

  /** 预约群通知卡片（纯文本卡片式排版：谁约的/约的谁/时间/事项/状态；dws 群发仅支持纯文本） */
  private bookingCard(opts: {
    status: 'PENDING' | 'CONFIRMED' | 'REJECTED';
    requester: string;
    owner: string;
    time: string;
    title: string;
    note?: string | null;
    decideNote?: string | null;
  }): string {
    const head =
      opts.status === 'PENDING' ? '📋 沟通预约卡（待确认）' : opts.status === 'CONFIRMED' ? '✅ 沟通预约卡（已确认）' : '❌ 沟通预约卡（已取消）';
    const status =
      opts.status === 'PENDING'
        ? `⏳ 状态：待 ${opts.owner}老师 确认后生效`
        : opts.status === 'CONFIRMED'
          ? '✅ 状态：已确认，双方时间已锁定'
          : `🚫 状态：已取消，该时段空出${opts.decideNote ? `（原因：${opts.decideNote}）` : ''}`;
    const lines = [
      head,
      '──────────────',
      `👤 谁约的：${opts.requester}`,
      `🎯 约的谁：${opts.owner}老师`,
      `🕐 时间：${opts.time}`,
      `📝 事项：${opts.title}`,
    ];
    if (opts.note) lines.push(`📎 补充：${opts.note}`);
    lines.push(status);
    return lines.join('\n');
  }

  /** 发起预约（成员）：先查冲突再建单，钉钉私聊通知老师；老师确认后才算数 */
  async createBooking(me: CurrentUserPayload, body: { ownerId?: string; startAt?: string; endAt?: string; title?: string; note?: string }) {
    await this.assertVisible(me);
    const ownerId = String(body?.ownerId ?? '').trim();
    const owner = await this.prisma.user.findFirst({ where: { id: ownerId, active: true }, select: { id: true, name: true, phone: true } });
    if (!owner) throw new BadRequestException('被约人不存在或已停用');
    if (owner.id === me.id) throw new BadRequestException('不能预约自己');
    const sv = new Date(String(body?.startAt ?? ''));
    const ev = new Date(String(body?.endAt ?? ''));
    if (Number.isNaN(sv.getTime()) || Number.isNaN(ev.getTime()) || ev.getTime() <= sv.getTime()) throw new BadRequestException('预约时间不合法');
    if (sv.getTime() < Date.now() - 5 * 60000) throw new BadRequestException('预约时间已过去，请选择将来的时间');
    const conflict = await this.findOwnerConflict(owner.id, sv, ev);
    if (conflict) throw new BadRequestException(`${owner.name}该时段已被占用：${conflict}`);
    // 事项必填：约了什么事必须写清楚（群通知与老师审批都依赖它）
    const title = String(body?.title ?? '').trim().slice(0, 80);
    if (title.length < 2) throw new BadRequestException('请写清楚预约的事项（如「项目进度沟通」），不能留空');
    const note = String(body?.note ?? '').trim().slice(0, 500) || null;
    const isProjectTalk = /项目|project/i.test(`${title} ${note ?? ''}`);
    const materialTip = isProjectTalk ? '请提前准备好项目材料（进展、问题、数据等）' : null;
    const row = await this.prisma.meetingBooking.create({ data: { ownerId: owner.id, requesterId: me.id, title, note, startAt: sv, endAt: ev } });
    // 老师日历占位：待确认预约以「已预约待确认」出现在老师后台日程（kind=BUSY 占用时段，与 computeAvailability 同口径防撞车）；确认转正 / 驳回删除
    try {
      const dayStart = this.bjDayStart(sv);
      const sameDay = fmtBeijing(sv).slice(0, 10) === fmtBeijing(ev).slice(0, 10);
      const evRow = await this.prisma.personalEvent.create({
        data: {
          userId: owner.id,
          date: dayStart,
          startMin: Math.min(Math.max(Math.round((sv.getTime() - dayStart.getTime()) / 60000), 0), 1440),
          endMin: sameDay ? Math.min(Math.round((ev.getTime() - dayStart.getTime()) / 60000), 1440) : 1440,
          kind: 'BUSY',
          title: `【预约待确认】${me.name}：${title}`,
          note: note ?? undefined,
          source: 'booking',
        },
        select: { id: true },
      });
      await this.prisma.meetingBooking.update({ where: { id: row.id }, data: { ownerEventId: evRow.id } });
    } catch (e: any) {
      this.logger.warn(`预约日历占位创建失败（booking=${row.id}）：${e?.message ?? e}`);
    }
    // 站内信 + 钉钉私聊（通知失败不阻断业务）
    try {
      await this.notifications.create(owner.id, {
        type: NotificationType.BOOKING,
        title: `新的沟通预约：${me.name}`,
        content: `${fmtBeijing(sv).slice(0, 16)}-${fmtBeijing(ev).slice(11, 16)} 想约你沟通：${title}${note ? `（${note}）` : ''}`,
        link: '/',
      });
    } catch (e: any) {
      this.logger.warn(`预约站内信写入失败：${e?.message ?? e}`);
    }
    try {
      const target = await this.dm.resolveTarget(owner);
      await this.dm.sendDm(
        target.to,
        `【预约待确认】${me.name} 想约你 ${fmtBeijing(sv).slice(0, 16)}-${fmtBeijing(ev).slice(11, 16)}\n事由：${title}${
          note ? `\n补充：${note}` : ''
        }${materialTip ? `\n（${materialTip}）` : ''}\n\n打开 AI 悬浮窗里「约${owner.name}」的机器人，回复「同意」或「驳回」即可处理。\n${webLink('/')}`,
      );
    } catch (e: any) {
      this.logger.warn(`预约钉钉提醒发送失败（${owner.name}）：${e?.message ?? e}`);
    }
    // 同步推送到项目 PUSH 群：团队都知道老师这个时间被约了（失败不阻断）
    try {
      const push = await this.resolvePushGroup();
      if (push) {
        await this.dm.sendGroup(
          push.conversationId,
          this.bookingCard({
            status: 'PENDING',
            requester: me.name,
            owner: owner.name,
            time: this.bookingCardTime(sv, ev),
            title,
            note,
          }),
        );
      } else {
        this.logger.warn('项目PUSH群未解析到，预约群通知跳过');
      }
    } catch (e: any) {
      this.logger.warn(`预约群通知发送失败：${e?.message ?? e}`);
    }
    return { ok: true, id: row.id };
  }

  /** 老师审批预约：批准=确认，驳回=说明原因；结果钉钉私聊通知发起人 */
  async decideBooking(me: CurrentUserPayload, id: string, body: { approve?: boolean; note?: string }) {
    await this.assertVisible(me);
    const row = await this.prisma.meetingBooking.findUnique({
      where: { id: String(id ?? '') },
      select: {
        id: true,
        ownerId: true,
        requesterId: true,
        title: true,
        startAt: true,
        endAt: true,
        status: true,
        note: true,
        ownerEventId: true,
        owner: { select: { name: true } },
        requester: { select: { id: true, name: true, phone: true } },
      },
    });
    if (!row) throw new NotFoundException('预约不存在');
    if (row.ownerId !== me.id) throw new ForbiddenException('只有被约人本人可以审批预约');
    if (row.status !== 'PENDING') throw new BadRequestException(`该预约当前状态是 ${row.status}，不能重复审批`);
    const approve = body?.approve !== false;
    const note = String(body?.note ?? '').trim().slice(0, 200) || null;
    // 确认 → 日历占位转正为正式预约 + 生成会议记录（status=SCHEDULED，参会人=双方，「我的会议」可见）；驳回 → 删除日历占位，时段空出
    let meetingId: string | null = null;
    if (approve) {
      if (row.ownerEventId) {
        try {
          await this.prisma.personalEvent.update({
            where: { id: row.ownerEventId },
            data: { title: `【预约】${row.requester.name}：${row.title}` },
          });
        } catch (e: any) {
          this.logger.warn(`预约日历占位转正失败（booking=${row.id}）：${e?.message ?? e}`);
        }
      }
      try {
        const meeting = await this.prisma.meeting.create({
          data: {
            title: `${row.requester.name} 与 ${row.owner.name}：${row.title}`.slice(0, 100),
            scope: 'PERSONAL',
            type: 'OTHER',
            agenda: row.note || row.title,
            ownerId: row.ownerId,
            startAt: row.startAt,
            endAt: row.endAt,
            status: 'SCHEDULED',
            participantIds: [row.ownerId, row.requesterId],
          },
          select: { id: true },
        });
        meetingId = meeting.id;
      } catch (e: any) {
        this.logger.warn(`预约生成会议失败（booking=${row.id}）：${e?.message ?? e}`);
      }
    } else if (row.ownerEventId) {
      try {
        await this.prisma.personalEvent.delete({ where: { id: row.ownerEventId } });
      } catch (e: any) {
        this.logger.warn(`预约日历占位删除失败（booking=${row.id}）：${e?.message ?? e}`);
      }
    }
    await this.prisma.meetingBooking.update({
      where: { id: row.id },
      data: { status: approve ? 'CONFIRMED' : 'REJECTED', decideNote: note, decidedAt: new Date(), meetingId },
    });
    const timeText = `${fmtBeijing(row.startAt).slice(0, 16)}-${fmtBeijing(row.endAt).slice(11, 16)}`;
    try {
      await this.notifications.create(row.requesterId, {
        type: NotificationType.BOOKING,
        title: approve ? `预约已确认：${row.owner.name}` : `预约被驳回：${row.owner.name}`,
        content: `${timeText}（${row.title}）${approve ? '已确认' : `被驳回${note ? `：${note}` : ''}`}`,
        link: '/',
      });
    } catch (e: any) {
      this.logger.warn(`预约结果站内信写入失败：${e?.message ?? e}`);
    }
    try {
      const target = await this.dm.resolveTarget(row.requester);
      await this.dm.sendDm(
        target.to,
        approve
          ? `【预约已确认】${row.owner.name} 已确认你 ${timeText} 的沟通预约（${row.title}）。`
          : `【预约被驳回】${row.owner.name} 没有接受你 ${timeText} 的沟通预约（${row.title}）${note ? `\n原因：${note}` : ''}。可以换个时间再约。\n${webLink('/')}`,
      );
    } catch (e: any) {
      this.logger.warn(`预约结果钉钉提醒发送失败：${e?.message ?? e}`);
    }
    // 审批结果同步推送项目 PUSH 群（确认了=这段时间定了；驳回了=时间段空出来）
    try {
      const push = await this.resolvePushGroup();
      if (push) {
        await this.dm.sendGroup(
          push.conversationId,
          this.bookingCard({
            status: approve ? 'CONFIRMED' : 'REJECTED',
            requester: row.requester.name,
            owner: row.owner.name,
            time: this.bookingCardTime(row.startAt, row.endAt),
            title: row.title,
            decideNote: note,
          }),
        );
      }
    } catch (e: any) {
      this.logger.warn(`预约结果群通知发送失败：${e?.message ?? e}`);
    }
    return { ok: true, status: approve ? 'CONFIRMED' : 'REJECTED' };
  }

  // ---- 分身留言：成员经老师分身留言 → 老师钉钉/站内信提醒 → 打开自己的分身对话即已读 ----

  /** 发留言（前端确认卡执行时调用）：建 TwinMessage + 通知老师（站内信 + 钉钉私聊；失败不阻断） */
  async createTwinMessage(me: CurrentUserPayload, body: { ownerId?: string; content?: string; botKey?: string }) {
    await this.assertVisible(me);
    const owner = await this.prisma.user.findFirst({
      where: { id: String(body?.ownerId ?? '').trim(), active: true },
      select: { id: true, name: true, phone: true },
    });
    if (!owner) throw new BadRequestException('老师账号不存在或已停用');
    if (owner.id === me.id) throw new BadRequestException('不能给自己留言');
    const content = String(body?.content ?? '').trim().slice(0, 500);
    if (content.length < 2) throw new BadRequestException('留言内容太短，请把想说的说清楚');
    const botKey = ['twin-shushu', 'twin-yangli'].includes(String(body?.botKey ?? '')) ? String(body.botKey) : '';
    const row = await this.prisma.twinMessage.create({ data: { ownerId: owner.id, requesterId: me.id, botKey, content } });
    try {
      await this.notifications.create(owner.id, {
        type: NotificationType.BOOKING,
        title: `${me.name} 给你留了言`,
        content: content.length > 80 ? `${content.slice(0, 80)}…` : content,
        link: '/',
      });
    } catch (e: any) {
      this.logger.warn(`分身留言站内信写入失败：${e?.message ?? e}`);
    }
    try {
      const target = await this.dm.resolveTarget(owner);
      await this.dm.sendDm(
        target.to,
        `【分身留言】${me.name} 通过你的 AI 分身给你留言：\n${content}\n\n打开系统里你自己的分身对话即可查看全部留言并标记已读。\n${webLink('/')}`,
      );
    } catch (e: any) {
      this.logger.warn(`分身留言钉钉提醒发送失败（${owner.name}）：${e?.message ?? e}`);
    }
    this.logger.log(`分身留言已建（${me.name} → ${owner.name}，bot=${botKey || '-'}）`);
    return { ok: true, id: row.id };
  }

  /** 留言列表：老师=我收到的（含未读数），成员=我发出的 */
  async listTwinMessages(me: CurrentUserPayload) {
    await this.assertVisible(me);
    const sel = { id: true, content: true, botKey: true, status: true, createdAt: true } as const;
    const [inbox, sent] = await Promise.all([
      this.prisma.twinMessage.findMany({
        where: { ownerId: me.id },
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: { ...sel, requester: { select: { name: true } } },
      }),
      this.prisma.twinMessage.findMany({
        where: { requesterId: me.id },
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: { ...sel, owner: { select: { name: true } } },
      }),
    ]);
    const view = (b: any, whoField: string) => ({
      id: b.id,
      content: b.content,
      botKey: b.botKey,
      status: b.status,
      createdAt: b.createdAt,
      time: fmtBeijing(b.createdAt).slice(5, 16),
      who: b[whoField]?.name ?? '',
    });
    return {
      inbox: inbox.map((b) => view(b, 'requester')),
      sent: sent.map((b) => view(b, 'owner')),
      unreadCount: inbox.filter((b) => b.status === 'UNREAD').length,
    };
  }

  /** 标记留言已读：只有收件老师本人可标 */
  async markTwinMessageRead(me: CurrentUserPayload, id: string) {
    await this.assertVisible(me);
    const row = await this.prisma.twinMessage.findUnique({ where: { id: String(id ?? '') }, select: { id: true, ownerId: true, status: true } });
    if (!row) throw new NotFoundException('留言不存在');
    if (row.ownerId !== me.id) throw new ForbiddenException('只有留言收件人本人可以标记已读');
    if (row.status === 'READ') return { ok: true, status: 'READ' };
    await this.prisma.twinMessage.update({ where: { id: row.id }, data: { status: 'READ', readAt: new Date() } });
    return { ok: true, status: 'READ' };
  }

  /** 老师登记一次性时段（临时可约 / 临时不可约）：只能写自己的 */
  async setTimeSlot(me: CurrentUserPayload, body: { date?: string; startMin?: number | string; endMin?: number | string; kind?: string; note?: string }) {
    await this.assertVisible(me);
    const day = this.parseBjDay(String(body?.date ?? '').slice(0, 10));
    if (!day) throw new BadRequestException('日期不合法（YYYY-MM-DD）');
    const startMin = this.parseClockToMin(body?.startMin);
    const endMin = this.parseClockToMin(body?.endMin);
    if (startMin === null || endMin === null || endMin <= startMin) throw new BadRequestException('时段不合法（startMin/endMin）');
    const kind = String(body?.kind ?? 'FREE').toUpperCase() === 'BUSY' ? 'BUSY' : 'FREE';
    const note = String(body?.note ?? '').trim().slice(0, 100) || null;
    const row = await this.prisma.userTimeSlot.create({ data: { userId: me.id, date: day, startMin, endMin, kind, note } });
    return { ok: true, id: row.id, date: fmtBeijingDate(day), range: slotRangeLabel(startMin, endMin), kind };
  }

  /** 会话列表（不含正文，轻量）：按最近更新排序；带 bot 时只回该机器人的会话（分档案） */
  async listSessions(me: CurrentUserPayload, bot?: string) {
    await this.assertVisible(me);
    const rows = await this.prisma.agentSession.findMany({
      where: { userId: me.id, ...(bot ? { botType: normBotKey(bot) } : {}) },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, title: true, botType: true, messageCount: true, updatedAt: true, createdAt: true },
      take: 100,
    });
    return { sessions: rows };
  }

  /** 读取单个会话正文（须属于本人） */
  async getSession(me: CurrentUserPayload, id: string) {
    await this.assertVisible(me);
    const row = await this.prisma.agentSession.findFirst({ where: { id, userId: me.id } });
    if (!row) throw new NotFoundException('会话不存在或无权访问');
    return { id: row.id, title: row.title, botType: row.botType, messages: row.messages, updatedAt: row.updatedAt };
  }

  /** 保存/新建会话（upsert，仅本人）；messages 为前端消息模型数组，服务端裁剪条数并派生 title/count；bot 归属哪个机器人 */
  async saveSession(me: CurrentUserPayload, body: { id?: string; title?: string; messages?: any[]; bot?: string }) {
    await this.assertVisible(me);
    const msgs = Array.isArray(body?.messages) ? body.messages.slice(-AgentService.MAX_SESSION_MSGS) : [];
    const title = (String(body?.title ?? '').trim() || this.deriveTitle(msgs)).slice(0, 60) || '新会话';
    const botType = normBotKey(body?.bot);
    if (body?.id) {
      const owned = await this.prisma.agentSession.findFirst({ where: { id: body.id, userId: me.id }, select: { id: true } });
      // 会话已被删除/换了账号/被裁剪：不再报 404 打断用户，直接落成新会话（内容不丢，前端拿新 id 继续接续）
      if (owned) {
        const updated = await this.prisma.agentSession.update({
          where: { id: body.id },
          data: { title, messages: msgs as any, messageCount: msgs.length, botType },
        });
        return { ok: true, id: updated.id };
      }
    }
    const created = await this.prisma.agentSession.create({
      data: { userId: me.id, title, messages: msgs as any, messageCount: msgs.length, botType } as any,
    });
    await this.trimSessions(me.id);
    return { ok: true, id: created.id };
  }

  /** 删除自己的会话 */
  async deleteSession(me: CurrentUserPayload, id: string) {
    await this.assertVisible(me);
    const r = await this.prisma.agentSession.deleteMany({ where: { id, userId: me.id } });
    return { ok: true, deleted: r.count };
  }

  /** 会话标题：取首条真实用户问句（跳过「（系统回报）」动作回报行） */
  private deriveTitle(msgs: any[]): string {
    const firstUser = msgs.find((m) => m && m.role === 'user' && !String(m.text ?? '').startsWith('（系统回报）'));
    const t = String(firstUser?.text ?? '').replace(/\s+/g, ' ').trim();
    return t ? t.slice(0, 30) : '新会话';
  }

  /** 超过每人会话上限时自动裁剪最旧会话 */
  private async trimSessions(userId: string) {
    const count = await this.prisma.agentSession.count({ where: { userId } });
    if (count <= AgentService.MAX_SESSIONS_PER_USER) return;
    const stale = await this.prisma.agentSession.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
      skip: AgentService.MAX_SESSIONS_PER_USER,
      select: { id: true },
    });
    if (stale.length) await this.prisma.agentSession.deleteMany({ where: { id: { in: stale.map((s) => s.id) } } });
  }
}
