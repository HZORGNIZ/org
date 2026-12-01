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

  /** 近 7 天总览 */
  @Get('week')
  week(@CurrentUser() me: CurrentUserPayload, @Query('from') from?: string) {
    return this.office.week(me, from);
  }

  /** 管理员开放可来时段 */
  @Post('opens')
  @Roles(Role.ADMIN)
  createOpen(
    @CurrentUser() me: CurrentUserPayload,
    @Body() body: { date?: string; startMin?: number | string; endMin?: number | string; note?: string },
  ) {
    return this.office.createOpen(me, body ?? {});
  }

  /** 管理员删除开放时段 */
  @Delete('opens/:id')
  @Roles(Role.ADMIN)
  deleteOpen(@CurrentUser() me: CurrentUserPayload, @Param('id') id: string) {
    return this.office.deleteOpen(me, id);
  }

  /** 成员登记到岗 */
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
