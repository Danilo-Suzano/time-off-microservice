import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { v4 as uuidv4 } from 'uuid';
import { BalancesModule } from '../../src/balances/balances.module';
import { Balance } from '../../src/domain/entities';
import { HCM_ADAPTER } from '../../src/hcm/hcm-adapter.interface';
import { HcmModule } from '../../src/hcm/hcm.module';
import { MockHcmAdapter } from '../../src/hcm/mock-hcm.adapter';
import { HealthModule } from '../../src/health/health.module';
import { IdempotencyModule } from '../../src/idempotency/idempotency.module';
import { OutboxWorkerService } from '../../src/outbox/outbox-worker.service';
import { OutboxModule } from '../../src/outbox/outbox.module';
import { ReconciliationModule } from '../../src/reconciliation/reconciliation.module';
import { RequestsModule } from '../../src/requests/requests.module';
import { DataSource } from 'typeorm';
import {
  BalanceLedger,
  HcmAuditLog,
  IdempotencyKey,
  Outbox,
  ReconciliationDiscrepancy,
  ReconciliationRun,
  TimeOffRequest,
} from '../../src/domain/entities';

const ENTITIES = [
  Balance,
  TimeOffRequest,
  BalanceLedger,
  Outbox,
  IdempotencyKey,
  ReconciliationRun,
  ReconciliationDiscrepancy,
  HcmAuditLog,
];

export interface TestApp {
  app: INestApplication;
  module: TestingModule;
  hcm: MockHcmAdapter;
  worker: OutboxWorkerService;
  dataSource: DataSource;
  drainAll: (maxIterations?: number) => Promise<void>;
  seedBalance: (params: SeedBalanceParams) => Promise<Balance>;
  clearAll: () => Promise<void>;
  cleanup: () => Promise<void>;
}

export interface SeedBalanceParams {
  employeeId: string;
  locationId: string;
  leaveType: string;
  availableDays: number;
  hcmInitialDays?: number;
}

export async function buildTestApp(): Promise<TestApp> {
  process.env.NODE_ENV = 'test';

  const module = await Test.createTestingModule({
    imports: [
      TypeOrmModule.forRoot({
        type: 'sqlite',
        database: ':memory:',
        entities: ENTITIES,
        synchronize: true,
        logging: false,
      }),
      HcmModule,
      IdempotencyModule,
      OutboxModule,
      BalancesModule,
      RequestsModule,
      ReconciliationModule,
      HealthModule,
    ],
  }).compile();

  const app = module.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();

  const hcm = module.get<MockHcmAdapter>(HCM_ADAPTER) as unknown as MockHcmAdapter;
  const worker = module.get(OutboxWorkerService);
  const dataSource = module.get(DataSource);

  const drainAll = async (maxIterations = 20) => {
    for (let i = 0; i < maxIterations; i++) {
      const processed = await worker.drainOnce(50);
      if (processed === 0) return;
    }
  };

  const seedBalance = async (p: SeedBalanceParams): Promise<Balance> => {
    const repo = dataSource.getRepository(Balance);
    const id = uuidv4();
    const past = new Date(Date.now() - 1000);
    const bal = repo.create({
      id,
      employeeId: p.employeeId,
      locationId: p.locationId,
      leaveType: p.leaveType,
      availableDays: p.availableDays,
      pendingDays: 0,
      hcmObservedAt: past,
      hcmObservedValue: p.availableDays,
      lastBatchObservedAt: past,
    });
    await repo.save(bal);
    hcm.seedBalance(
      { employeeId: p.employeeId, locationId: p.locationId, leaveType: p.leaveType },
      p.hcmInitialDays ?? p.availableDays,
    );
    return bal;
  };

  const clearAll = async () => {
    for (const entity of ENTITIES) {
      await dataSource.getRepository(entity).clear();
    }
    hcm.reset();
  };

  let closed = false;
  const cleanup = async () => {
    if (closed) return;
    closed = true;
    await app.close();
  };

  return { app, module, hcm, worker, dataSource, drainAll, seedBalance, clearAll, cleanup };
}
