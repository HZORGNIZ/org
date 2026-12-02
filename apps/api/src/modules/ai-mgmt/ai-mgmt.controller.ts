import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { CurrentUser, CurrentUserPayload } from '../../common/current-user.decorator';
import { JwtAuthGuard, RolesGuard } from '../../common/guards';
import { Roles } from '../../common/roles.decorator';
import { PbcService } from '../pbc/pbc.service';
import { AiJobPatch, AiMgmtService } from './ai-mgmt.service';
import { AiPbcAdminService } from './ai-pbc-admin.service';
import { AiScheduleAdminService } from './ai-schedule-admin.service';
import { AiTaskDecomposeService, DecomposeMode, ProposedTask } from './ai-task-decompose.service';
import { AiTaskGapService } from './ai-task-gap.service';

/** AI 管理（仅系统管理员） */
@Controller('ai-mgmt')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
export class AiMgmtController {
  constructor(
    private aiMgmt: AiMgmtService,
    private taskDecompose: AiTaskDecomposeService,
    private taskGap: AiTaskGapService,
    private scheduleAdmin: AiScheduleAdminService,
    private pbcAdmin: AiPbcAdminService,
    private pbc: PbcService,
  ) {}

  /** 定时任务列表 + 快捷预设 */
  @Get('jobs')
  listJobs() {
    return this.aiMgmt.listJobs();
  }

  /** 更新单个定时任务（开关/频次时间/窗口/发群） */
  @Patch('jobs/:id')
  updateJob(@Param('id') id: string, @Body() body: AiJobPatch) {
    return this.aiMgmt.updateJob(id, body || {});
  }

  /** 立即执行 */
  @Post('jobs/:id/run')
  runJob(@Param('id') id: string) {
    return this.aiMgmt.runJob(id);
  }

  /** AI 提醒群聚合列表 */
  @Get('groups')
  listGroups() {
    return this.aiMgmt.listGroups();
  }

  /** 按群名验证钉钉群（唯一命中才返回 conversationId） */
  @Post('groups/resolve')
  resolveGroup(@Body() body: { name?: string }) {
    return this.aiMgmt.resolveGroup(String(body?.name || ''));
  }

  /** 新增纯 AI 提醒群（须已验证并关联钉钉群） */
  @Post('groups')
  createGroup(@Body() body: { conversationId?: string; groupName?: string; alias: string; note?: string }) {
    return this.aiMgmt.createGroup(body || ({} as any));
  }

  /** 给已有关联群补/改别名（按 conversationId upsert） */
  @Put('groups/alias')
  upsertAlias(@Body() body: { conversationId: string; alias: string; displayName?: string }) {
    return this.aiMgmt.upsertAlias(body || ({} as any));
  }

  @Patch('groups/:id')
  updateGroup(@Param('id') id: string, @Body() body: { alias?: string; note?: string | null; displayName?: string }) {
    return this.aiMgmt.updateGroup(id, body || {});
  }

  @Delete('groups/:id')
  deleteGroup(@Param('id') id: string) {
    return this.aiMgmt.deleteGroup(id);
  }

  // ---- AI 任务管理：一键分解 ----
  /** 范围选项（部门 / 项目） */
  @Get('task-decompose/options')
  taskDecomposeOptions() {
    return this.taskDecompose.options();
  }

  /** AI 预览分解（不落库） */
  @Post('task-decompose/preview')
  taskDecomposePreview(
    @CurrentUser() me: CurrentUserPayload,
    @Body()
    body: {
      mode?: DecomposeMode;
      projectIds?: string[];
      departmentId?: string | null;
      month?: string;
      notes?: string;
      pptNotes?: string;
      extraHint?: string;
    },
  ) {
    return this.taskDecompose.preview(me, body || {});
  }

  /** 确认创建任务并指派成员 */
  @Post('task-decompose/commit')
  taskDecomposeCommit(
    @CurrentUser() me: CurrentUserPayload,
    @Body() body: { tasks?: Array<Partial<ProposedTask>> },
  ) {
    return this.taskDecompose.commit(me, body || {});
  }

  /** 任务缺口扫描（按项目/部门） */
  @Get('task-gaps')
  taskGaps(
    @Query('scope') scope?: string,
    @Query('threshold') threshold?: string,
    @Query('onlySparse') onlySparse?: string,
    @Query('q') q?: string,
  ) {
    return this.taskGap.gaps({
      scope: scope === 'department' ? 'department' : 'project',
      threshold: threshold ? Number(threshold) : undefined,
      onlySparse: onlySparse === '0' || onlySparse === 'false' ? false : true,
      q,
    });
  }

  @Get('task-chase')
  taskChaseGet() {
    return this.taskGap.getChase();
  }

  @Post('task-chase')
  taskChaseSave(
    @Body()
    body: {
      template?: string | null;
      conversationIds?: string[];
      departmentIds?: string[];
      projectIds?: string[];
      threshold?: number;
    },
  ) {
    return this.taskGap.saveChase(body || {});
  }

  @Post('task-chase/remind/draft')
  taskChaseDraft(
    @Body()
    body: {
      scope?: 'project' | 'department';
      ids?: string[];
      threshold?: number;
      template?: string | null;
      conversationIds?: string[];
      departmentIds?: string[];
      projectIds?: string[];
    },
  ) {
    return this.taskGap.draftRemind(body || {});
  }

  @Post('task-chase/remind')
  taskChaseRemind(
    @Body()
    body: {
      content?: string;
      conversationIds?: string[];
      scope?: 'project' | 'department';
      ids?: string[];
      threshold?: number;
      template?: string | null;
    },
  ) {
    return this.taskGap.remind(body || {});
  }

  /** 自然语言布置：一段话 → 多项目任务预览（负责人 / 项目全员每人一条） */
  @Post('task-decompose/brief-preview')
  taskBriefPreview(
    @CurrentUser() me: CurrentUserPayload,
    @Body()
    body: {
      brief?: string;
      assignMode?: 'owner' | 'members';
      assignToOwner?: boolean;
      month?: string;
    },
  ) {
    return this.taskGap.briefPreview(me, body || {});
  }

  /** 对缺口项目一键预览分解 */
  @Post('task-decompose/gap-preview')
  taskGapPreview(
    @CurrentUser() me: CurrentUserPayload,
    @Body() body: { projectIds?: string[]; month?: string; notes?: string; extraHint?: string },
  ) {
    return this.taskGap.gapDecomposePreview(me, body || {});
  }

  /** AI 排期管理：缺排期 / 不合理 */
  @Get('schedule-overview')
  scheduleOverview(@Query('issue') issue?: string, @Query('q') q?: string) {
    return this.scheduleAdmin.overview({ issue, q });
  }

  /** AI 一键排期预览（勾选项目 + 补充说明） */
  @Post('schedule-auto/preview')
  scheduleAutoPreview(
    @Body() body: { projectIds?: string[]; notes?: string; replace?: boolean },
  ) {
    return this.scheduleAdmin.autoPreview(body || {});
  }

  /** AI 一键排期确认写入 */
  @Post('schedule-auto/commit')
  scheduleAutoCommit(@Body() body: { proposals?: any[] }) {
    return this.scheduleAdmin.autoCommit(body || {});
  }

  // ---- AI 管理 PBC ----
  @Get('pbc/options')
  pbcOptions() {
    return this.pbcAdmin.options();
  }

  @Get('pbc/overview')
  pbcOverview(
    @Query('month') month?: string,
    @Query('departmentId') departmentId?: string,
    @Query('projectId') projectId?: string,
  ) {
    return this.pbcAdmin.overview({ month, departmentId, projectId });
  }

  @Post('pbc/ai-summary')
  pbcAiSummary(
    @CurrentUser() me: CurrentUserPayload,
    @Body()
    body: {
      month?: string;
      departmentId?: string | null;
      projectId?: string | null;
      focus?: 'plan' | 'self' | 'both';
    },
  ) {
    return this.pbcAdmin.aiSummary(me, body || {});
  }

  @Post('pbc/remind/draft')
  pbcRemindDraft(
    @CurrentUser() me: CurrentUserPayload,
    @Body()
    body: {
      month?: string;
      kind?: 'plan' | 'self';
      userIds?: string[];
      departmentId?: string | null;
      projectId?: string | null;
      departmentIds?: string[];
      projectIds?: string[];
      conversationIds?: string[];
      autoMissing?: boolean;
      template?: string | null;
    },
  ) {
    return this.pbcAdmin.draftRemind(me, body || {});
  }

  @Post('pbc/remind')
  pbcRemind(
    @CurrentUser() me: CurrentUserPayload,
    @Body()
    body: {
      month?: string;
      kind?: 'plan' | 'self';
      userIds?: string[];
      departmentId?: string | null;
      projectId?: string | null;
      departmentIds?: string[];
      projectIds?: string[];
      conversationIds?: string[];
      autoMissing?: boolean;
      content?: string | null;
      channel?: 'group' | 'dm' | 'both';
    },
  ) {
    return this.pbcAdmin.remindBatch(me, body || {});
  }

  @Get('pbc/chase/:kind')
  pbcChaseGet(@Param('kind') kind: string) {
    const k = kind === 'self' ? 'self' : 'plan';
    return this.pbcAdmin.getChaseSettings(k);
  }

  @Post('pbc/chase/:kind')
  pbcChaseSave(
    @Param('kind') kind: string,
    @Body()
    body: {
      enabled?: boolean;
      time?: string;
      conversationIds?: string[];
      departmentIds?: string[];
      projectIds?: string[];
      template?: string | null;
    },
  ) {
    const k = kind === 'self' ? 'self' : 'plan';
    return this.pbcAdmin.saveChaseSettings(k, body || {});
  }

  /** AI PBC 自动代审配置 */
  @Get('pbc/auto-review')
  pbcAutoReviewGet() {
    return this.pbc.getAutoReviewSettings();
  }

  @Post('pbc/auto-review')
  pbcAutoReviewSave(
    @Body() body: { enabled?: boolean; delayMinutes?: number; autoDecompose?: boolean },
  ) {
    return this.pbc.saveAutoReviewSettings(body || {});
  }

  /** 待即时 AI 评审名单（SUBMITTED） */
  @Get('pbc/auto-review/pending')
  pbcAutoReviewPending(@Query('month') month?: string) {
    return this.pbc.listPendingAiReview(month);
  }

  /** 即时一键 AI 代审（可选拆解任务） */
  @Post('pbc/auto-review/run-now')
  pbcAutoReviewRunNow(
    @Body()
    body: {
      month?: string;
      userIds?: string[];
      allPending?: boolean;
      decompose?: boolean;
    },
  ) {
    return this.pbc.runAiReviewNow(String(body?.month || ''), {
      userIds: body?.userIds,
      allPending: body?.allPending !== false && !(body?.userIds || []).length,
      decompose: body?.decompose !== false,
    });
  }

  /** AI 代审记录 */
  @Get('pbc/auto-review/logs')
  pbcAutoReviewLogs(@Query('month') month?: string) {
    return this.pbc.listAiApproveLogs(month);
  }
}
