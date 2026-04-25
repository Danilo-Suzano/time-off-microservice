import request from 'supertest';
import { buildTestApp, TestApp } from './helpers/build-test-app';

describe('Concurrent requests', () => {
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
      employeeId: 'emp-2',
      locationId: 'US-NY',
      leaveType: 'VACATION',
      availableDays: 5,
    });
  });

  it('two concurrent requests of 5 days against a 5-day balance → exactly one accepted, one 409', async () => {
    const body = {
      employeeId: 'emp-2',
      locationId: 'US-NY',
      leaveType: 'VACATION',
      startDate: '2026-06-01',
      endDate: '2026-06-05',
      requestedDays: 5,
    };
    const body2 = { ...body, startDate: '2026-07-01', endDate: '2026-07-05' };

    const [r1, r2] = await Promise.all([
      request(ctx.app.getHttpServer()).post('/v1/requests').set('Idempotency-Key', 'c-1').send(body),
      request(ctx.app.getHttpServer()).post('/v1/requests').set('Idempotency-Key', 'c-2').send(body2),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([202, 409]);

    const failure = [r1, r2].find((r) => r.status === 409);
    expect(failure!.body.error.code).toMatch(/INSUFFICIENT_BALANCE|BALANCE_VERSION_CONFLICT/);
  });
});
