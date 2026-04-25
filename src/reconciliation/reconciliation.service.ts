import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, MoreThan, Repository } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import {
  Balance,
  BalanceLedger,
  Outbox,
  ReconciliationDiscrepancy,
  ReconciliationRun,
  TimeOffRequest,
} from '../domain/entities';
import {
  DiscrepancyClassification,
  DiscrepancyResolution,
  ReconciliationKind,
  ReconciliationStatus,
} from '../domain/enums/classification.enum';
import { LedgerSource } from '../domain/enums/ledger-source.enum';
import { OutboxStatus } from '../domain/enums/outbox-status.enum';
import { RequestStatus } from '../domain/enums/request-status.enum';
import { BalancesService } from '../balances/balances.service';
import { classifyDiscrepancy } from './discrepancy-classifier';

export interface BatchBalance {
  employeeId: string;
  locationId: string;
  leaveType: string;
  availableDays: number;
  asOf: string;
}

export interface BatchPayload {
  batchId: string;
  generatedAt: string;
  balances: BatchBalance[];
}

@Injectable()
export class ReconciliationService {
  private readonly logger = new Logger(ReconciliationService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectRepository(ReconciliationRun) private readonly runs: Repository<ReconciliationRun>,
    @InjectRepository(ReconciliationDiscrepancy)
    private readonly discrepancies: Repository<ReconciliationDiscrepancy>,
    private readonly balancesService: BalancesService,
  ) {}

  async ingestBatch(payload: BatchPayload): Promise<ReconciliationRun> {
    const run = this.runs.create({
      id: uuidv4(),
      kind: ReconciliationKind.BATCH_INGEST,
      status: ReconciliationStatus.RUNNING,
      batchId: payload.batchId,
      rowsCompared: 0,
      discrepanciesFound: 0,
    });
    await this.runs.save(run);

    let compared = 0;
    let found = 0;

    for (const item of payload.balances) {
      compared++;
      const local = await this.balancesService.findByCompositeKey(
        item.employeeId,
        item.locationId,
        item.leaveType,
      );

      if (!local) {
        await this.balancesService.upsertFromHcm(
          item.employeeId,
          item.locationId,
          item.leaveType,
          item.availableDays,
          LedgerSource.HCM_BATCH,
          'batch_initial_seed',
          run.id,
        );
        continue;
      }

      const sinceTs = local.lastBatchObservedAt ?? new Date(0);
      const ledgerRows = await this.dataSource.getRepository(BalanceLedger).find({
        where: {
          balanceId: local.id,
          source: LedgerSource.READYON_REQUEST,
          recordedAt: MoreThan(sinceTs),
        },
      });
      const readyonLedgerDeltaSum = ledgerRows.reduce((s, r) => s + r.delta, 0);

      const inFlightOutbox = await this.dataSource.getRepository(Outbox).count({
        where: [
          { aggregateId: local.id, status: OutboxStatus.PENDING },
          { aggregateId: local.id, status: OutboxStatus.IN_FLIGHT },
        ],
      });

      const inFlightRequests = await this.dataSource.getRepository(TimeOffRequest).count({
        where: {
          balanceId: local.id,
          status: In([RequestStatus.PENDING, RequestStatus.SUBMITTED]),
        },
      });

      const result = classifyDiscrepancy({
        localValue: local.availableDays,
        hcmValue: item.availableDays,
        readyonLedgerDeltaSum,
        inFlightCount: inFlightOutbox + inFlightRequests,
        hasConfirmedSinceObserved: ledgerRows.length > 0,
      });

      if (result.classification === null) {
        const observedAt = new Date(item.asOf);
        local.hcmObservedAt = observedAt;
        local.hcmObservedValue = item.availableDays;
        local.lastBatchObservedAt = observedAt;
        await this.dataSource.getRepository(Balance).save(local);
        continue;
      }

      found++;
      const resolution = this.resolutionFor(result.classification);
      const discrepancy = this.discrepancies.create({
        id: uuidv4(),
        runId: run.id,
        balanceId: local.id,
        localValue: local.availableDays,
        hcmValue: item.availableDays,
        delta: result.delta,
        classification: result.classification,
        resolution,
        resolvedAt: null,
      });
      await this.discrepancies.save(discrepancy);

      if (resolution === DiscrepancyResolution.AUTO_ADOPT_HCM) {
        const reasonCode = `recon_${result.classification.toLowerCase()}`;
        await this.balancesService.upsertFromHcm(
          item.employeeId,
          item.locationId,
          item.leaveType,
          item.availableDays,
          LedgerSource.RECONCILIATION_ADJUSTMENT,
          reasonCode,
          run.id,
        );
        discrepancy.resolvedAt = new Date();
        await this.discrepancies.save(discrepancy);
      }

      if (result.classification === DiscrepancyClassification.LOST_READYON_WRITE) {
        this.logger.error(
          `[P1] LOST_READYON_WRITE on balance ${local.id}: local=${local.availableDays} hcm=${item.availableDays}`,
        );
      }
    }

    run.rowsCompared = compared;
    run.discrepanciesFound = found;
    run.status = ReconciliationStatus.COMPLETED;
    run.finishedAt = new Date();
    await this.runs.save(run);

    return run;
  }

  private resolutionFor(c: DiscrepancyClassification): DiscrepancyResolution {
    switch (c) {
      case DiscrepancyClassification.EXTERNAL_HCM_MUTATION:
      case DiscrepancyClassification.LOST_READYON_WRITE:
        return DiscrepancyResolution.AUTO_ADOPT_HCM;
      case DiscrepancyClassification.IN_FLIGHT:
      case DiscrepancyClassification.UNKNOWN:
        return DiscrepancyResolution.MANUAL_REVIEW;
    }
  }

  async listRuns(limit = 50): Promise<ReconciliationRun[]> {
    return this.runs.find({ order: { startedAt: 'DESC' }, take: limit });
  }

  async getRun(
    id: string,
  ): Promise<{ run: ReconciliationRun | null; discrepancies: ReconciliationDiscrepancy[] }> {
    const run = await this.runs.findOne({ where: { id } });
    if (!run) return { run: null, discrepancies: [] };
    const ds = await this.discrepancies.find({ where: { runId: id } });
    return { run, discrepancies: ds };
  }

  async resolveDiscrepancy(
    id: string,
    resolution: DiscrepancyResolution,
  ): Promise<ReconciliationDiscrepancy> {
    const d = await this.discrepancies.findOneByOrFail({ id });
    d.resolution = resolution;
    d.resolvedAt = new Date();
    await this.discrepancies.save(d);
    return d;
  }
}
