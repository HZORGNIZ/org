import { Module } from '@nestjs/common';
import { PrismaService } from '../../common/prisma.service';
import { OfficeVisitController } from './office-visit.controller';
import { OfficeVisitService } from './office-visit.service';

@Module({
  controllers: [OfficeVisitController],
  providers: [OfficeVisitService, PrismaService],
})
export class OfficeVisitModule {}
