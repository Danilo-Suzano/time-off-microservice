import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import { Outbox } from '../domain/entities';
import { OutboxEventType, OutboxStatus } from '../domain/enums/outbox-status.enum';

export interface EnqueueParams {
  aggregateType: string;
  aggregateId: string;
  eventType: OutboxEventType;
  payload: unknown;
  idempotencyKey: string;
}

@Injectable()
export class OutboxService {
  async enqueue(em: EntityManager, params: EnqueueParams): Promise<Outbox> {
    const row = em.create(Outbox, {
      id: uuidv4(),
      aggregateType: params.aggregateType,
      aggregateId: params.aggregateId,
      eventType: params.eventType,
      payload: JSON.stringify(params.payload),
      idempotencyKey: params.idempotencyKey,
      status: OutboxStatus.PENDING,
      attempts: 0,
      nextAttemptAt: new Date(),
      lastError: null,
    });
    return em.save(row);
  }

  computeBackoffMs(attempt: number): number {
    const schedule = [1_000, 4_000, 16_000, 60_000, 300_000, 1_800_000];
    const base = schedule[Math.min(attempt, schedule.length - 1)];
    const jitter = Math.floor(Math.random() * Math.min(1000, base * 0.1));
    return base + jitter;
  }

  static readonly MAX_ATTEMPTS = 12;
}
