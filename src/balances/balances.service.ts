import { Inject, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import { Balance, BalanceLedger } from '../domain/entities';
import { LedgerSource } from '../domain/enums/ledger-source.enum';
import { BalanceNotFoundError } from '../domain/errors/domain.errors';
import { HCM_ADAPTER, HcmAdapter } from '../hcm/hcm-adapter.interface';
import { HcmAuditService } from '../hcm/hcm-audit.service';

const FP_EPSILON = 1e-3;

@Injectable()
export class BalancesService {
  private readonly logger = new Logger(BalancesService.name);
  private refreshTimestamps = new Map<string, number>();

  constructor(
    @InjectRepository(Balance) private readonly balances: Repository<Balance>,
    @InjectDataSource() private readonly dataSource: DataSource,
    @Inject(HCM_ADAPTER) private readonly hcm: HcmAdapter,
    private readonly audit: HcmAuditService,
  ) {}

  async findById(id: string): Promise<Balance> {
    const b = await this.balances.findOne({ where: { id } });
    if (!b) throw new BalanceNotFoundError(id);
    return b;
  }

  async listByEmployee(employeeId: string): Promise<Balance[]> {
    return this.balances.find({ where: { employeeId }, order: { locationId: 'ASC', leaveType: 'ASC' } });
  }

  async findByCompositeKey(
    employeeId: string,
    locationId: string,
    leaveType: string,
  ): Promise<Balance | null> {
    return this.balances.findOne({ where: { employeeId, locationId, leaveType } });
  }

  async upsertFromHcm(
    employeeId: string,
    locationId: string,
    leaveType: string,
    hcmValue: number,
    source: LedgerSource,
    reasonCode: string,
    correlationId: string | null,
  ): Promise<Balance> {
    return this.dataSource.transaction(async (em) => {
      let bal = await em.getRepository(Balance).findOne({
        where: { employeeId, locationId, leaveType },
      });

      const now = new Date();
      const isBatchSource =
        source === LedgerSource.HCM_BATCH || source === LedgerSource.RECONCILIATION_ADJUSTMENT;
      let pre = 0;
      if (!bal) {
        bal = em.create(Balance, {
          id: uuidv4(),
          employeeId,
          locationId,
          leaveType,
          availableDays: hcmValue,
          pendingDays: 0,
          hcmObservedAt: now,
          hcmObservedValue: hcmValue,
          lastBatchObservedAt: isBatchSource ? now : null,
        });
        await em.save(bal);
      } else {
        pre = bal.availableDays;
        bal.availableDays = hcmValue;
        bal.hcmObservedAt = now;
        bal.hcmObservedValue = hcmValue;
        if (isBatchSource) bal.lastBatchObservedAt = now;
        await em.save(bal);
      }

      const delta = hcmValue - pre;
      if (Math.abs(delta) > FP_EPSILON) {
        await em.save(em.create(BalanceLedger, {
          id: uuidv4(),
          balanceId: bal.id,
          delta,
          source,
          reasonCode,
          correlationId,
          preValue: pre,
          postValue: hcmValue,
        }));
      }

      return bal;
    });
  }

  async refreshFromHcm(balanceId: string): Promise<Balance> {
    const bal = await this.findById(balanceId);
    const k = `${bal.employeeId}::${bal.locationId}::${bal.leaveType}`;
    const last = this.refreshTimestamps.get(k) ?? 0;
    if (Date.now() - last < 60_000) {
      const e: Error & { status?: number; retryAfter?: number } = new Error('rate_limited');
      e.status = 429;
      e.retryAfter = Math.ceil((60_000 - (Date.now() - last)) / 1000);
      throw e;
    }
    this.refreshTimestamps.set(k, Date.now());

    const start = Date.now();
    const snap = await this.hcm.getBalance(bal.employeeId, bal.locationId, bal.leaveType);
    await this.audit.record({
      direction: 'INBOUND',
      endpoint: 'getBalance(refresh)',
      responseBody: snap,
      statusCode: 200,
      latencyMs: Date.now() - start,
      correlationId: `refresh-${balanceId}`,
    });

    return this.upsertFromHcm(
      bal.employeeId,
      bal.locationId,
      bal.leaveType,
      snap.availableDays,
      LedgerSource.HCM_REALTIME,
      'manual_refresh',
      null,
    );
  }
}
