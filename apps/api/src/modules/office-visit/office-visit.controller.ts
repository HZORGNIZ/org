import { Body, Controller, Delete, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { CurrentUser, CurrentUserPayload } from '../../common/current-user.decorator';
import { JwtAuthGuard, RolesGuard } from '../../common/guards';
import { Roles } from '../../common/roles.decorator';
import { OfficeVisitService } from './office-visit.service';

/** 到岗预约：近 7 天开放可来 + 成员登记 */
@Controller('office-visits')
@UseGuards(JwtAuthGuard, RolesGuard)
export class OfficeVisitController {
  constructor(private office: OfficeVisitService) {}

  /** 近 7 天总览（开放窗 + 预约） */
  @Get('week')
  week(@CurrentUser() me: CurrentUserPayload, @Query('from') from?: string) {
    return this.office.week(me, from);
  }

  /** 到岗看板：过去 3 天 + 未来 7 天（实践计划名单 + 实际到岗着色） */
  @Get('board')
  board(@CurrentUser() me: CurrentUserPayload) {
    return this.office.board(me);
  }

  /** 今日实践计划到岗名单（首页轮播） */
  @Get('today-planned')
  todayPlanned(@CurrentUser() me: CurrentUserPayload) {
    return this.office.todayPlanned(me);
  }

  /** 更多记录（今天之前，默认 30 天） */
  @Get('history')
  history(@CurrentUser() me: CurrentUserPayload, @Query('days') days?: string) {
    return this.office.history(me, days);
  }

  /** 管理员/部门负责人开放可来时段（成员只读窗、在窗内预约） */
  @Post('opens')
  @Roles(Role.DEPT_LEADER)
  createOpen(
    @CurrentUser() me: CurrentUserPayload,
    @Body() body: { date?: string; startMin?: number | string; endMin?: number | string; note?: string },
  ) {
    return this.office.createOpen(me, body ?? {});
  }

  /** 管理员/部门负责人删除开放时段 */
  @Delete('opens/:id')
  @Roles(Role.DEPT_LEADER)
  deleteOpen(@CurrentUser() me: CurrentUserPayload, @Param('id') id: string) {
    return this.office.deleteOpen(me, id);
  }

  /** 全员登记到岗（须落在已开放时段内） */
  @Post()
  createVisit(
    @CurrentUser() me: CurrentUserPayload,
    @Body() body: { date?: string; startMin?: number | string; endMin?: number | string; note?: string; openSlotId?: string },
  ) {
    return this.office.createVisit(me, body ?? {});
  }

  /** 取消到岗登记 */
  @Post(':id/cancel')
  cancelVisit(@CurrentUser() me: CurrentUserPayload, @Param('id') id: string) {
    return this.office.cancelVisit(me, id);
  }
}
