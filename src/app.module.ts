import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BalancesModule } from './balances/balances.module';
import { buildDatabaseConfig } from './config/database.config';
import { HcmModule } from './hcm/hcm.module';
import { HealthModule } from './health/health.module';
import { IdempotencyModule } from './idempotency/idempotency.module';
import { OutboxModule } from './outbox/outbox.module';
import { ReconciliationModule } from './reconciliation/reconciliation.module';
import { RequestsModule } from './requests/requests.module';

@Module({
  imports: [
    TypeOrmModule.forRoot(buildDatabaseConfig()),
    ScheduleModule.forRoot(),
    HcmModule,
    IdempotencyModule,
    OutboxModule,
    BalancesModule,
    RequestsModule,
    ReconciliationModule,
    HealthModule,
  ],
})
export class AppModule {}
