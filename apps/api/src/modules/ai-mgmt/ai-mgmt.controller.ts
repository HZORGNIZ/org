import { Body, Controller, Delete, Get, Param, Patch, Post, Put, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard, RolesGuard } from '../../common/guards';
import { Roles } from '../../common/roles.decorator';
import { AiJobPatch, AiMgmtService } from './ai-mgmt.service';

/** AI 管理（仅系统管理员） */
@Controller('ai-mgmt')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
export class AiMgmtController {
  constructor(private aiMgmt: AiMgmtService) {}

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

  /** 向已关联群发测试消息，确认能调通 */
  @Post('groups/probe')
  probeGroup(@Body() body: { conversationId?: string; displayName?: string }) {
    return this.aiMgmt.probeGroup(String(body?.conversationId || ''), body?.displayName);
  }

  /** 新增纯 AI 提醒群（须已验证关联 + 连通性探测通过） */
  @Post('groups')
  createGroup(
    @Body() body: { conversationId?: string; groupName?: string; alias: string; note?: string; probed?: boolean },
  ) {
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
}
