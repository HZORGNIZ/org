import { Module } from '@nestjs/common';
import { PrismaService } from '../../common/prisma.service';
import { IntegrationsModule } from '../integrations/integrations.module';
import { AiModule } from '../ai/ai.module';
import { PbcAutoReviewQueue } from './pbc-auto-review.queue';
import { PbcAutoReviewWorker } from './pbc-auto-review.worker';
import { PbcController } from './pbc.controller';
import { PbcService } from './pbc.service';

@Module({
  imports: [IntegrationsModule, AiModule],
  controllers: [PbcController],
  providers: [PbcService, PbcAutoReviewQueue, PbcAutoReviewWorker, PrismaService],
  exports: [PbcService],
})
export class PbcModule {}
