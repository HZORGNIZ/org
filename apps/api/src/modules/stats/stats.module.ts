import { Module } from '@nestjs/common';
import { PrismaService } from '../../common/prisma.service';
import { AiMgmtModule } from '../ai-mgmt/ai-mgmt.module';
import { ReportsModule } from '../reports/reports.module';
import { StatsController } from './stats.controller';
import { StatsHubService } from './stats-hub.service';
import { StatsService } from './stats.service';

@Module({
  imports: [ReportsModule, AiMgmtModule],
  controllers: [StatsController],
  providers: [StatsService, StatsHubService, PrismaService],
})
export class StatsModule {}
