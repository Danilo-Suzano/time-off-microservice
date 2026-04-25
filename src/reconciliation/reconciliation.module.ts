import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BalancesModule } from '../balances/balances.module';
import {
  Balance,
  BalanceLedger,
  Outbox,
  ReconciliationDiscrepancy,
  ReconciliationRun,
  TimeOffRequest,
} from '../domain/entities';
import { ReconciliationController } from './reconciliation.controller';
import { ReconciliationService } from './reconciliation.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Balance,
      BalanceLedger,
      Outbox,
      TimeOffRequest,
      ReconciliationRun,
      ReconciliationDiscrepancy,
    ]),
    BalancesModule,
  ],
  providers: [ReconciliationService],
  controllers: [ReconciliationController],
  exports: [ReconciliationService],
})
export class ReconciliationModule {}
