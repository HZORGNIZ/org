import { Module } from '@nestjs/common';
import { PrismaService } from '../../common/prisma.service';
import { AiModule } from '../ai/ai.module';
import { FilesModule } from '../files/files.module';
import { IntegrationsModule } from '../integrations/integrations.module';
import { AiMgmtController } from './ai-mgmt.controller';
import { AiMgmtService } from './ai-mgmt.service';
import { AiTaskDecomposeService } from './ai-task-decompose.service';

@Module({
  imports: [IntegrationsModule, AiModule, FilesModule],
  controllers: [AiMgmtController],
  providers: [AiMgmtService, AiTaskDecomposeService, PrismaService],
  exports: [AiMgmtService],
})
export class AiMgmtModule {}
