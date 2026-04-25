import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';
import { OutboxEventType, OutboxStatus } from '../enums/outbox-status.enum';

@Entity('outbox')
@Index('IDX_outbox_status_next', ['status', 'nextAttemptAt'])
export class Outbox {
  @PrimaryColumn('text')
  id!: string;

  @Column('text', { name: 'aggregate_type' })
  aggregateType!: string;

  @Column('text', { name: 'aggregate_id' })
  aggregateId!: string;

  @Column('text', { name: 'event_type' })
  eventType!: OutboxEventType;

  @Column('text')
  payload!: string;

  @Column('text', { name: 'idempotency_key' })
  idempotencyKey!: string;

  @Column('text', { default: OutboxStatus.PENDING })
  status!: OutboxStatus;

  @Column('integer', { default: 0 })
  attempts!: number;

  @Column('datetime', { name: 'next_attempt_at' })
  nextAttemptAt!: Date;

  @Column('text', { name: 'last_error', nullable: true })
  lastError!: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
