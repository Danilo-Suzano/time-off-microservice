import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { HcmAuditLog } from '../domain/entities';
import { HCM_ADAPTER } from './hcm-adapter.interface';
import { HcmAuditService } from './hcm-audit.service';
import { MockHcmAdapter } from './mock-hcm.adapter';

@Module({
  imports: [TypeOrmModule.forFeature([HcmAuditLog])],
  providers: [
    MockHcmAdapter,
    HcmAuditService,
    { provide: HCM_ADAPTER, useExisting: MockHcmAdapter },
  ],
  exports: [HCM_ADAPTER, MockHcmAdapter, HcmAuditService],
})
export class HcmModule {}
