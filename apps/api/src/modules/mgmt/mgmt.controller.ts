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

  /** 部门到岗：GET /mgmt/attendance/by-department?month=YYYY-MM */
  @Get('attendance/by-department')
  attendanceByDepartment(@Query('month') month?: string) {
    return this.mgmt.attendanceByDepartment(month);
  }

  /** 项目到岗：GET /mgmt/attendance/by-project?month=YYYY-MM&week=YYYY-MM-DD */
  @Get('attendance/by-project')
  attendanceByProject(@Query('month') month?: string, @Query('week') week?: string) {
    return this.mgmt.attendanceByProject(month, week);
  }

  /** 成员实践计划一览：每周循环时段，按天/人/部门/项目 */
  @Get('practice-plan')
  practicePlan() {
    return this.mgmt.practicePlan();
  }
}
