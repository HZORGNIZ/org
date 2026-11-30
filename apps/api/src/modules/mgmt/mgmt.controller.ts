import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard, RolesGuard } from '../../common/guards';
import { Roles } from '../../common/roles.decorator';
import { MgmtService } from './mgmt.service';

/** 管理工作（仅系统管理员） */
@Controller('mgmt')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
export class MgmtController {
  constructor(private mgmt: MgmtService) {}

  /** 人员到岗：GET /mgmt/attendance?month=YYYY-MM */
  @Get('attendance')
  attendance(@Query('month') month?: string) {
    return this.mgmt.attendance(month);
  }
}
