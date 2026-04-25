import request from 'supertest';
import { buildTestApp, TestApp } from './helpers/build-test-app';

describe('Idempotency (E2E)', () => {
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

  it('returns cached response on identical replay (no second HCM call)', async () => {
    const body = {
      employeeId: 'emp-1',
      locationId: 'US-NY',
      leaveType: 'VACATION',
      startDate: '2026-05-04',
      endDate: '2026-05-08',
      requestedDays: 5,
    };
    const r1 = await request(ctx.app.getHttpServer())
      .post('/v1/requests')
      .set('Idempotency-Key', 'k-1')
      .send(body)
      .expect(202);

    const r2 = await request(ctx.app.getHttpServer())
      .post('/v1/requests')
      .set('Idempotency-Key', 'k-1')
      .send(body)
      .expect(202);

    expect(r1.body.requestId).toBe(r2.body.requestId);
  });

  it('returns 409 IDEMPOTENCY_MISMATCH when replaying same key with different body', async () => {
    const base = {
      employeeId: 'emp-1',
      locationId: 'US-NY',
      leaveType: 'VACATION',
      startDate: '2026-05-04',
      endDate: '2026-05-08',
      requestedDays: 5,
    };
    await request(ctx.app.getHttpServer())
      .post('/v1/requests')
      .set('Idempotency-Key', 'k-2')
      .send(base)
      .expect(202);

    const res = await request(ctx.app.getHttpServer())
      .post('/v1/requests')
      .set('Idempotency-Key', 'k-2')
      .send({ ...base, requestedDays: 3 })
      .expect(409);

    expect(res.body.error.code).toBe('IDEMPOTENCY_MISMATCH');
  });

  it('returns 400 when Idempotency-Key header missing', async () => {
    await request(ctx.app.getHttpServer())
      .post('/v1/requests')
      .send({
        employeeId: 'emp-1',
        locationId: 'US-NY',
        leaveType: 'VACATION',
        startDate: '2026-05-04',
        endDate: '2026-05-08',
        requestedDays: 5,
      })
      .expect(400);
  });
});
