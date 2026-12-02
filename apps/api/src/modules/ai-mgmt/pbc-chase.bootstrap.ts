import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { AiPbcAdminService } from './ai-pbc-admin.service';

/** 启动时按 Setting 注册 PBC 填写/自评定时群催办 */
@Injectable()
export class PbcChaseBootstrap implements OnApplicationBootstrap {
  private readonly logger = new Logger(PbcChaseBootstrap.name);

  constructor(private pbcAdmin: AiPbcAdminService) {}

  onApplicationBootstrap() {
    void this.pbcAdmin
      .bootstrapChaseSchedules()
      .catch((e) => this.logger.error(`注册 PBC 催办定时失败: ${(e as Error).message}`));
  }
}
