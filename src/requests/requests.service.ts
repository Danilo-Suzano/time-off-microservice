import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { Brackets, DataSource, OptimisticLockVersionMismatchError, Repository } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import { Balance, Outbox, TimeOffRequest } from '../domain/entities';
import { OutboxEventType } from '../domain/enums/outbox-status.enum';
import { RequestStatus } from '../domain/enums/request-status.enum';
import {
  BalanceVersionConflictError,
  InsufficientBalanceError,
  OverlappingRequestError,
  RequestNotFoundError,
} from '../domain/errors/domain.errors';
import { OutboxService } from '../outbox/outbox.service';
import { CreateRequestDto } from './dto/create-request.dto';

const FP_EPSILON = 1e-3;
const MAX_VERSION_RETRIES = 8;

const RETRYABLE_SQLITE_PATTERNS = [
  'cannot start a transaction within a transaction',
  'Transaction is not started yet',
  'SQLITE_BUSY',
  'database is locked',
];

function isRetryableTransactionError(err: unknown): boolean {
  const msg = (err as Error)?.message ?? '';
  return RETRYABLE_SQLITE_PATTERNS.some((p) => msg.includes(p));
}

@Injectable()
export class RequestsService {
  private readonly logger = new Logger(RequestsService.name);
  private writeMutex: Promise<unknown> = Promise.resolve();

  constructor(
    @InjectRepository(TimeOffRequest) private readonly requests: Repository<TimeOffRequest>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly outboxService: OutboxService,
  ) {}

  private async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.writeMutex;
    let release!: () => void;
    this.writeMutex = new Promise<void>((r) => (release = r));
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async create(dto: CreateRequestDto, idempotencyKey: string): Promise<TimeOffRequest> {
    const existing = await this.requests.findOne({ where: { idempotencyKey } });
    if (existing) return existing;

    return this.runExclusive(() => this.createInner(dto, idempotencyKey));
  }

  private async createInner(dto: CreateRequestDto, idempotencyKey: string): Promise<TimeOffRequest> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < MAX_VERSION_RETRIES; attempt++) {
      try {
        return await this.dataSource.transaction(async (em) => {
          const balRepo = em.getRepository(Balance);
          const reqRepo = em.getRepository(TimeOffRequest);

          const bal = await balRepo.findOne({
            where: {
              employeeId: dto.employeeId,
              locationId: dto.locationId,
              leaveType: dto.leaveType,
            },
          });
          if (!bal) {
            throw new InsufficientBalanceError(0, dto.requestedDays);
          }

          const display = bal.availableDays - bal.pendingDays;
          if (dto.requestedDays > display + FP_EPSILON) {
            throw new InsufficientBalanceError(display, dto.requestedDays);
          }

          const overlap = await reqRepo
            .createQueryBuilder('r')
            .where('r.employee_id = :empId', { empId: dto.employeeId })
            .andWhere('r.leave_type = :lt', { lt: dto.leaveType })
            .andWhere('r.status IN (:...active)', {
              active: [RequestStatus.PENDING, RequestStatus.SUBMITTED, RequestStatus.CONFIRMED],
            })
            .andWhere(
              new Brackets((qb) => {
                qb.where('r.start_date <= :end AND r.end_date >= :start', {
                  start: dto.startDate,
                  end: dto.endDate,
                });
              }),
            )
            .getOne();

          if (overlap) throw new OverlappingRequestError(overlap.id);

          bal.pendingDays = bal.pendingDays + dto.requestedDays;
          await balRepo.save(bal);

          const req = reqRepo.create({
            id: uuidv4(),
            employeeId: dto.employeeId,
            locationId: dto.locationId,
            leaveType: dto.leaveType,
            balanceId: bal.id,
            startDate: dto.startDate,
            endDate: dto.endDate,
            requestedDays: dto.requestedDays,
            status: RequestStatus.PENDING,
            idempotencyKey,
            hcmReferenceId: null,
            failureReason: null,
            submittedAt: null,
            confirmedAt: null,
          });
          await reqRepo.save(req);

          await this.outboxService.enqueue(em, {
            aggregateType: 'TimeOffRequest',
            aggregateId: req.id,
            eventType: OutboxEventType.HCM_SUBMIT_REQUEST,
            payload: {
              requestId: req.id,
              balanceId: bal.id,
              employeeId: dto.employeeId,
              locationId: dto.locationId,
              leaveType: dto.leaveType,
              startDate: dto.startDate,
              endDate: dto.endDate,
              requestedDays: dto.requestedDays,
            },
            idempotencyKey: `req-${req.id}`,
          });

          return req;
        });
      } catch (err) {
        if (
          err instanceof OptimisticLockVersionMismatchError ||
          isRetryableTransactionError(err)
        ) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, 20 + Math.random() * 60));
          continue;
        }
        throw err;
      }
    }
    throw new BalanceVersionConflictError('unknown');
  }

  async findById(id: string): Promise<TimeOffRequest> {
    const r = await this.requests.findOne({ where: { id } });
    if (!r) throw new RequestNotFoundError(id);
    return r;
  }

  async listByEmployee(
    employeeId: string,
    filters: { status?: RequestStatus; from?: string; to?: string; limit?: number; cursor?: string },
  ): Promise<{ items: TimeOffRequest[]; nextCursor: string | null }> {
    const limit = Math.min(filters.limit ?? 50, 200);
    const qb = this.requests
      .createQueryBuilder('r')
      .where('r.employee_id = :empId', { empId: employeeId });
    if (filters.status) qb.andWhere('r.status = :status', { status: filters.status });
    if (filters.from) qb.andWhere('r.start_date >= :from', { from: filters.from });
    if (filters.to) qb.andWhere('r.end_date <= :to', { to: filters.to });
    if (filters.cursor) qb.andWhere('r.id > :cursor', { cursor: filters.cursor });
    qb.orderBy('r.id', 'ASC').take(limit + 1);

    const rows = await qb.getMany();
    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    return {
      items,
      nextCursor: hasMore ? items[items.length - 1].id : null,
    };
  }

  async cancel(id: string): Promise<TimeOffRequest> {
    return this.dataSource.transaction(async (em) => {
      const reqRepo = em.getRepository(TimeOffRequest);
      const balRepo = em.getRepository(Balance);
      const req = await reqRepo.findOne({ where: { id } });
      if (!req) throw new RequestNotFoundError(id);

      if (req.status === RequestStatus.PENDING) {
        const bal = await balRepo.findOneByOrFail({ id: req.balanceId });
        bal.pendingDays = Math.max(0, bal.pendingDays - req.requestedDays);
        await balRepo.save(bal);
        req.status = RequestStatus.CANCELLED;
        await reqRepo.save(req);
        await em
          .getRepository(Outbox)
          .createQueryBuilder()
          .delete()
          .where('aggregate_id = :id AND status = :pending', { id, pending: 'PENDING' })
          .execute();
        return req;
      }

      if (req.status === RequestStatus.SUBMITTED || req.status === RequestStatus.CONFIRMED) {
        if (!req.hcmReferenceId) throw new Error('Cannot cancel: no HCM reference id present');
        await this.outboxService.enqueue(em, {
          aggregateType: 'TimeOffRequest',
          aggregateId: req.id,
          eventType: OutboxEventType.HCM_CANCEL_REQUEST,
          payload: {
            requestId: req.id,
            balanceId: req.balanceId,
            hcmReferenceId: req.hcmReferenceId,
            employeeId: req.employeeId,
            requestedDays: req.requestedDays,
          },
          idempotencyKey: `cancel-${req.id}`,
        });
        return req;
      }

      return req;
    });
  }
}
