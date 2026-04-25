import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { DataSource, LessThanOrEqual } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import {
  Balance,
  BalanceLedger,
  Outbox,
  TimeOffRequest,
} from '../domain/entities';
import { LedgerSource } from '../domain/enums/ledger-source.enum';
import { OutboxEventType, OutboxStatus } from '../domain/enums/outbox-status.enum';
import { RequestStatus } from '../domain/enums/request-status.enum';
import { HCM_ADAPTER, HcmAdapter, HcmSubmitPayload } from '../hcm/hcm-adapter.interface';
import { HcmAuditService } from '../hcm/hcm-audit.service';
import { OutboxService } from './outbox.service';

const FP_EPSILON = 1e-3;

@Injectable()
export class OutboxWorkerService implements OnModuleDestroy {
  private readonly logger = new Logger(OutboxWorkerService.name);
  private isRunning = false;
  private isShutdown = false;

  constructor(
    private readonly dataSource: DataSource,
    @Inject(HCM_ADAPTER) private readonly hcm: HcmAdapter,
    private readonly audit: HcmAuditService,
    private readonly outboxService: OutboxService,
  ) {}

  async onModuleDestroy(): Promise<void> {
    this.isShutdown = true;
    const start = Date.now();
    while (this.isRunning && Date.now() - start < 5000) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  @Interval(500)
  async tick(): Promise<void> {
    if (this.isShutdown || this.isRunning) return;
    this.isRunning = true;
    try {
      await this.drainOnce();
    } catch (err) {
      this.logger.error(`Outbox tick error: ${(err as Error).message}`);
    } finally {
      this.isRunning = false;
    }
  }

  async drainOnce(limit = 10): Promise<number> {
    if (this.isShutdown) return 0;
    const rows = await this.dataSource.getRepository(Outbox).find({
      where: { status: OutboxStatus.PENDING, nextAttemptAt: LessThanOrEqual(new Date()) },
      order: { nextAttemptAt: 'ASC' },
      take: limit,
    });

    let processed = 0;
    for (const row of rows) {
      const claimed = await this.claim(row.id);
      if (!claimed) continue;
      await this.dispatch(claimed);
      processed++;
    }
    return processed;
  }

  private async claim(id: string): Promise<Outbox | null> {
    const result = await this.dataSource
      .getRepository(Outbox)
      .createQueryBuilder()
      .update()
      .set({ status: OutboxStatus.IN_FLIGHT })
      .where('id = :id AND status = :pending', { id, pending: OutboxStatus.PENDING })
      .execute();

    if (!result.affected) return null;
    return this.dataSource.getRepository(Outbox).findOneByOrFail({ id });
  }

  private async dispatch(row: Outbox): Promise<void> {
    switch (row.eventType) {
      case OutboxEventType.HCM_SUBMIT_REQUEST:
        return this.dispatchSubmit(row);
      case OutboxEventType.HCM_CANCEL_REQUEST:
        return this.dispatchCancel(row);
      case OutboxEventType.HCM_VERIFY_BALANCE:
        return this.dispatchVerify(row);
    }
  }

  private async dispatchSubmit(row: Outbox): Promise<void> {
    const payload = JSON.parse(row.payload) as HcmSubmitPayload & {
      requestId: string;
      balanceId: string;
    };
    const { requestId, balanceId, ...submitPayload } = payload;
    const correlationId = `outbox-${row.id}`;
    const start = Date.now();

    let writeStatus: number | null = null;
    let writeBody: unknown = null;
    let writeError: Error | null = null;
    let hcmReferenceId: string | null = null;

    try {
      const resp = await this.hcm.submitTimeOff(submitPayload, row.idempotencyKey);
      writeStatus = resp.statusCode;
      writeBody = resp.rawBody;
      hcmReferenceId = resp.hcmReferenceId;
    } catch (err) {
      writeError = err as Error;
    }

    await this.audit.record({
      direction: 'OUTBOUND',
      endpoint: 'submitTimeOff',
      requestBody: submitPayload,
      responseBody: writeBody ?? (writeError ? { error: writeError.message } : null),
      statusCode: writeStatus,
      latencyMs: Date.now() - start,
      correlationId,
    });

    if (writeStatus !== null && writeStatus >= 400 && writeStatus < 500) {
      await this.terminalReject(row, requestId, balanceId, `HCM ${writeStatus}: ${writeBody}`);
      return;
    }

    let readBack;
    try {
      readBack = await this.hcm.getBalance(
        submitPayload.employeeId,
        submitPayload.locationId,
        submitPayload.leaveType,
      );
    } catch (err) {
      await this.scheduleRetry(row, `read-back failed: ${(err as Error).message}`);
      return;
    }

    await this.audit.record({
      direction: 'INBOUND',
      endpoint: 'getBalance(read-back)',
      responseBody: readBack,
      statusCode: 200,
      correlationId,
    });

    const expectedPost = await this.computeExpectedPost(balanceId, submitPayload.requestedDays);
    const matched = Math.abs(readBack.availableDays - expectedPost) < FP_EPSILON;

    if (matched) {
      await this.confirmRequest(row, requestId, balanceId, submitPayload.requestedDays, hcmReferenceId, readBack.availableDays);
    } else {
      await this.scheduleRetry(
        row,
        `read-back mismatch: expected ${expectedPost}, got ${readBack.availableDays}`,
      );
    }
  }

  private async dispatchCancel(row: Outbox): Promise<void> {
    const payload = JSON.parse(row.payload) as {
      requestId: string;
      balanceId: string;
      hcmReferenceId: string;
      employeeId: string;
      requestedDays: number;
    };
    const correlationId = `outbox-${row.id}`;
    const start = Date.now();

    try {
      const resp = await this.hcm.cancelTimeOff(
        { hcmReferenceId: payload.hcmReferenceId, employeeId: payload.employeeId },
        row.idempotencyKey,
      );
      await this.audit.record({
        direction: 'OUTBOUND',
        endpoint: 'cancelTimeOff',
        requestBody: payload,
        responseBody: resp.rawBody,
        statusCode: resp.statusCode,
        latencyMs: Date.now() - start,
        correlationId,
      });

      if (resp.statusCode >= 200 && resp.statusCode < 300) {
        await this.applyCancellation(row, payload.requestId, payload.balanceId, payload.requestedDays);
      } else {
        await this.scheduleRetry(row, `cancel failed status=${resp.statusCode}`);
      }
    } catch (err) {
      await this.scheduleRetry(row, `cancel error: ${(err as Error).message}`);
    }
  }

  private async dispatchVerify(row: Outbox): Promise<void> {
    const payload = JSON.parse(row.payload) as {
      balanceId: string;
      employeeId: string;
      locationId: string;
      leaveType: string;
    };
    const start = Date.now();
    const correlationId = `outbox-${row.id}`;
    try {
      const snap = await this.hcm.getBalance(payload.employeeId, payload.locationId, payload.leaveType);
      await this.audit.record({
        direction: 'INBOUND',
        endpoint: 'getBalance(verify)',
        responseBody: snap,
        statusCode: 200,
        latencyMs: Date.now() - start,
        correlationId,
      });
      await this.adoptHcmValue(payload.balanceId, snap.availableDays, LedgerSource.HCM_REALTIME, 'verify');
      await this.markDone(row);
    } catch (err) {
      await this.scheduleRetry(row, `verify failed: ${(err as Error).message}`);
    }
  }

  private async computeExpectedPost(balanceId: string, requestedDays: number): Promise<number> {
    const bal = await this.dataSource.getRepository(Balance).findOneByOrFail({ id: balanceId });
    if (bal.hcmObservedValue == null) return bal.availableDays - requestedDays;
    return bal.hcmObservedValue - requestedDays;
  }

  private async confirmRequest(
    row: Outbox,
    requestId: string,
    balanceId: string,
    requestedDays: number,
    hcmReferenceId: string | null,
    hcmValue: number,
  ): Promise<void> {
    await this.dataSource.transaction(async (em) => {
      const bal = await em.getRepository(Balance).findOneByOrFail({ id: balanceId });
      const pre = bal.availableDays;
      bal.availableDays = hcmValue;
      bal.pendingDays = Math.max(0, bal.pendingDays - requestedDays);
      bal.hcmObservedAt = new Date();
      bal.hcmObservedValue = hcmValue;
      await em.save(bal);

      await em.save(em.create(BalanceLedger, {
        id: uuidv4(),
        balanceId,
        delta: hcmValue - pre,
        source: LedgerSource.READYON_REQUEST,
        reasonCode: 'request_confirmed',
        correlationId: requestId,
        preValue: pre,
        postValue: hcmValue,
      }));

      await em.update(TimeOffRequest, { id: requestId }, {
        status: RequestStatus.CONFIRMED,
        hcmReferenceId,
        confirmedAt: new Date(),
        submittedAt: new Date(),
      });

      await em.update(Outbox, { id: row.id }, {
        status: OutboxStatus.DONE,
        attempts: row.attempts + 1,
      });
    });
  }

  private async applyCancellation(
    row: Outbox,
    requestId: string,
    balanceId: string,
    requestedDays: number,
  ): Promise<void> {
    await this.dataSource.transaction(async (em) => {
      const bal = await em.getRepository(Balance).findOneByOrFail({ id: balanceId });
      const pre = bal.availableDays;
      bal.availableDays = pre + requestedDays;
      await em.save(bal);

      await em.save(em.create(BalanceLedger, {
        id: uuidv4(),
        balanceId,
        delta: requestedDays,
        source: LedgerSource.READYON_REQUEST,
        reasonCode: 'request_cancelled',
        correlationId: requestId,
        preValue: pre,
        postValue: bal.availableDays,
      }));

      await em.update(TimeOffRequest, { id: requestId }, { status: RequestStatus.CANCELLED });
      await em.update(Outbox, { id: row.id }, {
        status: OutboxStatus.DONE,
        attempts: row.attempts + 1,
      });
    });
  }

  private async adoptHcmValue(
    balanceId: string,
    hcmValue: number,
    source: LedgerSource,
    reason: string,
  ): Promise<void> {
    await this.dataSource.transaction(async (em) => {
      const bal = await em.getRepository(Balance).findOneByOrFail({ id: balanceId });
      const pre = bal.availableDays;
      bal.availableDays = hcmValue;
      bal.hcmObservedAt = new Date();
      bal.hcmObservedValue = hcmValue;
      await em.save(bal);
      if (Math.abs(hcmValue - pre) > FP_EPSILON) {
        await em.save(em.create(BalanceLedger, {
          id: uuidv4(),
          balanceId,
          delta: hcmValue - pre,
          source,
          reasonCode: reason,
          correlationId: null,
          preValue: pre,
          postValue: hcmValue,
        }));
      }
    });
  }

  private async terminalReject(
    row: Outbox,
    requestId: string,
    balanceId: string,
    reason: string,
  ): Promise<void> {
    await this.dataSource.transaction(async (em) => {
      const req = await em.getRepository(TimeOffRequest).findOneByOrFail({ id: requestId });
      const bal = await em.getRepository(Balance).findOneByOrFail({ id: balanceId });
      bal.pendingDays = Math.max(0, bal.pendingDays - req.requestedDays);
      await em.save(bal);
      await em.update(TimeOffRequest, { id: requestId }, {
        status: RequestStatus.REJECTED,
        failureReason: reason,
      });
      await em.update(Outbox, { id: row.id }, {
        status: OutboxStatus.FAILED_TERMINAL,
        attempts: row.attempts + 1,
        lastError: reason,
      });
    });
  }

  private async scheduleRetry(row: Outbox, error: string): Promise<void> {
    const nextAttempts = row.attempts + 1;
    if (nextAttempts >= OutboxService.MAX_ATTEMPTS) {
      await this.exhaustedRetries(row, error);
      return;
    }
    const backoffMs = this.outboxService.computeBackoffMs(nextAttempts - 1);
    await this.dataSource.getRepository(Outbox).update(
      { id: row.id },
      {
        status: OutboxStatus.PENDING,
        attempts: nextAttempts,
        nextAttemptAt: new Date(Date.now() + backoffMs),
        lastError: error,
      },
    );
  }

  private async exhaustedRetries(row: Outbox, error: string): Promise<void> {
    const payload = JSON.parse(row.payload) as { requestId?: string; balanceId?: string };
    if (row.eventType === OutboxEventType.HCM_SUBMIT_REQUEST && payload.requestId && payload.balanceId) {
      await this.dataSource.transaction(async (em) => {
        const req = await em.getRepository(TimeOffRequest).findOneByOrFail({ id: payload.requestId! });
        const bal = await em.getRepository(Balance).findOneByOrFail({ id: payload.balanceId! });
        bal.pendingDays = Math.max(0, bal.pendingDays - req.requestedDays);
        await em.save(bal);
        await em.update(TimeOffRequest, { id: req.id }, {
          status: RequestStatus.FAILED,
          failureReason: error,
        });
        await em.update(Outbox, { id: row.id }, {
          status: OutboxStatus.FAILED_TERMINAL,
          attempts: row.attempts + 1,
          lastError: error,
        });
      });
    } else {
      await this.dataSource.getRepository(Outbox).update(
        { id: row.id },
        {
          status: OutboxStatus.FAILED_TERMINAL,
          attempts: row.attempts + 1,
          lastError: error,
        },
      );
    }
  }

  private async markDone(row: Outbox): Promise<void> {
    await this.dataSource.getRepository(Outbox).update(
      { id: row.id },
      { status: OutboxStatus.DONE, attempts: row.attempts + 1 },
    );
  }
}
