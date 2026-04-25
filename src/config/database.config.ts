import { TypeOrmModuleOptions } from '@nestjs/typeorm';
import {
  Balance,
  BalanceLedger,
  HcmAuditLog,
  IdempotencyKey,
  Outbox,
  ReconciliationDiscrepancy,
  ReconciliationRun,
  TimeOffRequest,
} from '../domain/entities';

const ALL_ENTITIES = [
  Balance,
  TimeOffRequest,
  BalanceLedger,
  Outbox,
  IdempotencyKey,
  ReconciliationRun,
  ReconciliationDiscrepancy,
  HcmAuditLog,
];

export function buildDatabaseConfig(): TypeOrmModuleOptions {
  const dbPath = process.env.DB_PATH ?? 'time-off.sqlite';
  const isTest = process.env.NODE_ENV === 'test';

  return {
    type: 'sqlite',
    database: isTest ? ':memory:' : dbPath,
    entities: ALL_ENTITIES,
    synchronize: true,
    logging: process.env.DB_LOGGING === 'true',
  };
}
