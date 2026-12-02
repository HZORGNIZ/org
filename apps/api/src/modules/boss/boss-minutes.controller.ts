import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { CurrentUser, CurrentUserPayload } from '../../common/current-user.decorator';
import { JwtAuthGuard, RolesGuard } from '../../common/guards';
import { Roles } from '../../common/roles.decorator';
import { BossMinutesService } from './boss-minutes.service';

@Controller('boss/minutes')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN)
export class BossMinutesController {
  constructor(private minutes: BossMinutesService) {}

  @Get()
  list(
    @CurrentUser() user: CurrentUserPayload,
    @Query('q') q?: string,
    @Query('hasShushu') hasShushu?: string,
    @Query('projectId') projectId?: string,
    @Query('limit') limit?: string,
  ) {
    return this.minutes.list(user, {
      q,
      hasShushu,
      projectId,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('sources')
  async sources(@CurrentUser() _user: CurrentUserPayload) {
    const items = await this.minutes.listBoundSources();
    return { count: items.length, items };
  }

  @Post('sync')
  sync(@CurrentUser() user: CurrentUserPayload, @Body() body: { days?: number }) {
    return this.minutes.sync(user, body || {});
  }

  @Post('ai-brief')
  aiBrief(@CurrentUser() user: CurrentUserPayload, @Body() body: { ids?: string[] }) {
    return this.minutes.aiBrief(user, body || {});
  }

  @Get(':id')
  detail(@CurrentUser() user: CurrentUserPayload, @Param('id') id: string) {
    return this.minutes.detail(user, id);
  }
}
