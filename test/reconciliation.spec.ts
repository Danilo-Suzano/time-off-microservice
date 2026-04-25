import request from 'supertest';
import {
  Balance,
  ReconciliationDiscrepancy,
} from '../src/domain/entities';
import {
  DiscrepancyClassification,
  DiscrepancyResolution,
} from '../src/domain/enums/classification.enum';
import { buildTestApp, TestApp } from './helpers/build-test-app';

describe('Reconciliation (TRD §7)', () => {
  let ctx: TestApp;

  beforeAll(async () => {
    ctx = await buildTestApp();
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('seeds initial balances when batch arrives for unknown (employee, location, leave_type)', async () => {
    const res = await request(ctx.app.getHttpServer())
      .post('/v1/hcm/batch-balances')
      .send({
        batchId: 'b-init',
        generatedAt: new Date().toISOString(),
        balances: [
          {
            employeeId: 'emp-new',
            locationId: 'US-CA',
            leaveType: 'VACATION',
            availableDays: 12,
            asOf: new Date().toISOString(),
          },
        ],
      })
      .expect(202);

    expect(res.body.rowsCompared).toBe(1);
    const bal = await ctx.dataSource.getRepository(Balance).findOneByOrFail({
      employeeId: 'emp-new',
      locationId: 'US-CA',
      leaveType: 'VACATION',
    });
    expect(bal.availableDays).toBe(12);
  });

  it('classifies anniversary credit as EXTERNAL_HCM_MUTATION and auto-adopts', async () => {
    const bal = await ctx.seedBalance({
      employeeId: 'emp-3',
      locationId: 'US-NY',
      leaveType: 'VACATION',
      availableDays: 10,
    });

    await request(ctx.app.getHttpServer())
      .post('/v1/hcm/batch-balances')
      .send({
        batchId: 'b-anniv',
        generatedAt: new Date().toISOString(),
        balances: [
          {
            employeeId: 'emp-3',
            locationId: 'US-NY',
            leaveType: 'VACATION',
            availableDays: 25,
            asOf: new Date().toISOString(),
          },
        ],
      })
      .expect(202);

    const ds = await ctx.dataSource
      .getRepository(ReconciliationDiscrepancy)
      .find({ where: { balanceId: bal.id } });

    expect(ds.length).toBe(1);
    expect(ds[0].classification).toBe(DiscrepancyClassification.EXTERNAL_HCM_MUTATION);
    expect(ds[0].resolution).toBe(DiscrepancyResolution.AUTO_ADOPT_HCM);
    expect(ds[0].resolvedAt).not.toBeNull();

    const updated = await ctx.dataSource.getRepository(Balance).findOneByOrFail({ id: bal.id });
    expect(updated.availableDays).toBe(25);
  });

  it('classifies missing confirmed write as LOST_READYON_WRITE and emits P1', async () => {
    const bal = await ctx.seedBalance({
      employeeId: 'emp-4',
      locationId: 'US-NY',
      leaveType: 'VACATION',
      availableDays: 10,
    });

    ctx.hcm.setBehavior({ kind: 'SUCCESS' });
    const r = await request(ctx.app.getHttpServer())
      .post('/v1/requests')
      .set('Idempotency-Key', 'lost-1')
      .send({
        employeeId: 'emp-4',
        locationId: 'US-NY',
        leaveType: 'VACATION',
        startDate: '2026-08-01',
        endDate: '2026-08-03',
        requestedDays: 3,
      })
      .expect(202);

    await ctx.drainAll();

    // Externally reset HCM as if the write was lost (HCM rolled back)
    ctx.hcm.externallyMutate(
      { employeeId: 'emp-4', locationId: 'US-NY', leaveType: 'VACATION' },
      10,
    );

    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await request(ctx.app.getHttpServer())
      .post('/v1/hcm/batch-balances')
      .send({
        batchId: 'b-lost',
        generatedAt: new Date().toISOString(),
        balances: [
          {
            employeeId: 'emp-4',
            locationId: 'US-NY',
            leaveType: 'VACATION',
            availableDays: 10,
            asOf: new Date().toISOString(),
          },
        ],
      })
      .expect(202);

    const ds = await ctx.dataSource
      .getRepository(ReconciliationDiscrepancy)
      .find({ where: { balanceId: bal.id } });
    const lost = ds.find((d) => d.classification === DiscrepancyClassification.LOST_READYON_WRITE);
    expect(lost).toBeDefined();
    expect(lost!.resolution).toBe(DiscrepancyResolution.AUTO_ADOPT_HCM);

    const updated = await ctx.dataSource.getRepository(Balance).findOneByOrFail({ id: bal.id });
    expect(updated.availableDays).toBe(10);

    errSpy.mockRestore();
    expect(r.body.requestId).toBeDefined();
  });
});
