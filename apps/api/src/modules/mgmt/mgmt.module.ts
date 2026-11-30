import { Module } from '@nestjs/common';
import { PrismaService } from '../../common/prisma.service';
import { MgmtController } from './mgmt.controller';
import { MgmtService } from './mgmt.service';

@Module({
  controllers: [MgmtController],
  providers: [MgmtService, PrismaService],
})
export class MgmtModule {}
