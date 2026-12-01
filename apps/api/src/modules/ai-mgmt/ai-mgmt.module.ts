import { Module } from '@nestjs/common';
import { PrismaService } from '../../common/prisma.service';
import { IntegrationsModule } from '../integrations/integrations.module';
import { AiMgmtController } from './ai-mgmt.controller';
import { AiMgmtService } from './ai-mgmt.service';

@Module({
  imports: [IntegrationsModule],
  controllers: [AiMgmtController],
  providers: [AiMgmtService, PrismaService],
  exports: [AiMgmtService],
})
export class AiMgmtModule {}
