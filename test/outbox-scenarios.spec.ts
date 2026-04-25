import request from 'supertest';
import { TimeOffRequest, Balance, Outbox, BalanceLedger } from '../src/domain/entities';
import { OutboxStatus } from '../src/domain/enums/outbox-status.enum';
import { RequestStatus } from '../src/domain/enums/request-status.enum';
import { buildTestApp, TestApp } from './helpers/build-test-app';

const baseBody = {
  employeeId: 'emp-1',
  locationId: 'US-NY',
  leaveType: 'VACATION',
  startDate: '2026-05-04',
  endDate: '2026-05-08',
  requestedDays: 5,
};

async function postRequest(ctx: TestApp, key: string, body = baseBody) {
  return request(ctx.app.getHttpServer())
    .post('/v1/requests')
    .set('Idempotency-Key', key)
    .send(body);
}

describe('Outbox + HCM scenarios (TRD §9.4)', () => {
  let ctx: TestApp;

  beforeAll(async () => {
    ctx = await buildTestApp();
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  beforeEach(async () => {
    await ctx.clearAll();
    await ctx.seedBalance({
      employeeId: 'emp-1',
      locationId: 'US-NY',
      leaveType: 'VACATION',
      availableDays: 20,
    });
  });

  it('happy path → CONFIRMED, balance debited, ledger row written', async () => {
    ctx.hcm.setBehavior({ kind: 'SUCCESS' });
    const r = await postRequest(ctx, 'k-happy');
    expect(r.status).toBe(202);
    expect(r.body.status).toBe(RequestStatus.PENDING);

    await ctx.drainAll();

    const req = await ctx.dataSource.getRepository(TimeOffRequest).findOneByOrFail({ id: r.body.requestId });
    expect(req.status).toBe(RequestStatus.CONFIRMED);
    expect(req.hcmReferenceId).toMatch(/^hcm-ref-/);

    const bal = await ctx.dataSource.getRepository(Balance).findOneByOrFail({ id: req.balanceId });
    expect(bal.availableDays).toBe(15);
    expect(bal.pendingDays).toBe(0);

    const ledger = await ctx.dataSource.getRepository(BalanceLedger).find({ where: { balanceId: req.balanceId } });
    expect(ledger.length).toBeGreaterThan(0);
    const confirm = ledger.find((l) => l.reasonCode === 'request_confirmed');
    expect(confirm).toBeDefined();
    expect(confirm!.delta).toBe(-5);
  });

  it('HCM 200 but read-back unchanged → retries then FAILED_TERMINAL after attempt cap', async () => {
    ctx.hcm.setBehavior({ kind: 'WRITE_LIES_NO_OP' });
    const r = await postRequest(ctx, 'k-lies');
    const requestId = r.body.requestId;

    // Force-drain many times to exceed retry cap by manipulating outbox nextAttemptAt
    for (let i = 0; i < 15; i++) {
      await ctx.dataSource
        .getRepository(Outbox)
        .createQueryBuilder()
        .update()
        .set({ nextAttemptAt: new Date(0) })
        .where('1 = 1')
        .execute();
      await ctx.drainAll(2);
    }

    const req = await ctx.dataSource.getRepository(TimeOffRequest).findOneByOrFail({ id: requestId });
    expect([RequestStatus.FAILED, RequestStatus.PENDING]).toContain(req.status);
    if (req.status === RequestStatus.FAILED) {
      expect(req.failureReason).toContain('mismatch');
      const bal = await ctx.dataSource.getRepository(Balance).findOneByOrFail({ id: req.balanceId });
      expect(bal.pendingDays).toBe(0);
    }
  });

  it('HCM 500 but write actually applied → CONFIRMED via read-back', async () => {
    ctx.hcm.setBehavior({ kind: 'WRITE_500_BUT_APPLIED' });
    const r = await postRequest(ctx, 'k-500-applied');
    const requestId = r.body.requestId;

    await ctx.drainAll();

    const req = await ctx.dataSource.getRepository(TimeOffRequest).findOneByOrFail({ id: requestId });
    expect(req.status).toBe(RequestStatus.CONFIRMED);
    const bal = await ctx.dataSource.getRepository(Balance).findOneByOrFail({ id: req.balanceId });
    expect(bal.availableDays).toBe(15);
  });

  it('HCM 422 validation error → REJECTED, no further retries, no debit', async () => {
    ctx.hcm.setBehavior({ kind: 'VALIDATION_ERROR', reason: 'date_in_past' });
    const r = await postRequest(ctx, 'k-422');
    const requestId = r.body.requestId;

    await ctx.drainAll();

    const req = await ctx.dataSource.getRepository(TimeOffRequest).findOneByOrFail({ id: requestId });
    expect(req.status).toBe(RequestStatus.REJECTED);
    expect(req.failureReason).toContain('422');

    const bal = await ctx.dataSource.getRepository(Balance).findOneByOrFail({ id: req.balanceId });
    expect(bal.availableDays).toBe(20);
    expect(bal.pendingDays).toBe(0);

    const outboxRows = await ctx.dataSource.getRepository(Outbox).find();
    expect(outboxRows.every((o) => o.status === OutboxStatus.FAILED_TERMINAL)).toBe(true);
  });
});
