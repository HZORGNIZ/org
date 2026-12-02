import { Module } from '@nestjs/common';
import { PrismaService } from '../../common/prisma.service';
import { AiModule } from '../ai/ai.module';
import { FilesModule } from '../files/files.module';
import { IntegrationsModule } from '../integrations/integrations.module';
import { AiMgmtController } from './ai-mgmt.controller';
import { AiMgmtService } from './ai-mgmt.service';
import { AiScoreBootstrap } from './ai-score.bootstrap';
import { AiScoreController } from './ai-score.controller';
import { AiScoreQueue } from './ai-score.queue';
import { AiScoreService } from './ai-score.service';
import { AiScoreWorker } from './ai-score.worker';
import { PbcModule } from '../pbc/pbc.module';
import { AiPbcAdminService } from './ai-pbc-admin.service';
import { AiScheduleAdminService } from './ai-schedule-admin.service';
import { AiTaskDecomposeService } from './ai-task-decompose.service';
import { AiTaskGapService } from './ai-task-gap.service';
import { PbcChaseBootstrap } from './pbc-chase.bootstrap';
import { PbcChaseQueue } from './pbc-chase.queue';
import { PbcChaseWorker } from './pbc-chase.worker';

@Module({
  imports: [IntegrationsModule, AiModule, FilesModule, PbcModule],
  controllers: [AiMgmtController, AiScoreController],
  providers: [
    AiMgmtService,
    AiTaskDecomposeService,
    AiTaskGapService,
    AiScheduleAdminService,
    AiPbcAdminService,
    PbcChaseQueue,
    PbcChaseWorker,
    PbcChaseBootstrap,
    AiScoreService,
    AiScoreQueue,
    AiScoreWorker,
    AiScoreBootstrap,
    PrismaService,
  ],
  exports: [AiMgmtService, AiScoreService, AiScoreQueue, AiPbcAdminService, PbcChaseQueue],
})
export class AiMgmtModule {}
