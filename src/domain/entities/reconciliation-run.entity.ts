import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';
import { ReconciliationKind, ReconciliationStatus } from '../enums/classification.enum';

@Entity('reconciliation_runs')
export class ReconciliationRun {
  @PrimaryColumn('text')
  id!: string;

  @Column('text')
  kind!: ReconciliationKind;

  @CreateDateColumn({ name: 'started_at' })
  startedAt!: Date;

  @Column('datetime', { name: 'finished_at', nullable: true })
  finishedAt!: Date | null;

  @Column('integer', { name: 'rows_compared', default: 0 })
  rowsCompared!: number;

  @Column('integer', { name: 'discrepancies_found', default: 0 })
  discrepanciesFound!: number;

  @Column('text', { default: ReconciliationStatus.RUNNING })
  status!: ReconciliationStatus;

  @Column('text', { name: 'batch_id', nullable: true })
  batchId!: string | null;
}
