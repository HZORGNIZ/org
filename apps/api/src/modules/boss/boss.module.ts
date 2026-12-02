import { Module } from '@nestjs/common';
import { PrismaService } from '../../common/prisma.service';
import { AiModule } from '../ai/ai.module';
import { BossMinutesController } from './boss-minutes.controller';
import { BossMinutesService } from './boss-minutes.service';

@Module({
  imports: [AiModule],
  controllers: [BossMinutesController],
  providers: [BossMinutesService, PrismaService],
  exports: [BossMinutesService],
})
export class BossModule {}
