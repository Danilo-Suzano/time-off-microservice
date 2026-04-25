import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Balance, BalanceLedger, Outbox, TimeOffRequest } from '../domain/entities';
import { HcmModule } from '../hcm/hcm.module';
import { OutboxWorkerService } from './outbox-worker.service';
import { OutboxService } from './outbox.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([Outbox, Balance, BalanceLedger, TimeOffRequest]),
    HcmModule,
  ],
  providers: [OutboxService, OutboxWorkerService],
  exports: [OutboxService, OutboxWorkerService],
})
export class OutboxModule {}
