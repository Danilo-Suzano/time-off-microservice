import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';
import { DiscrepancyClassification, DiscrepancyResolution } from '../enums/classification.enum';

@Entity('reconciliation_discrepancies')
export class ReconciliationDiscrepancy {
  @PrimaryColumn('text')
  id!: string;

  @Column('text', { name: 'run_id' })
  runId!: string;

  @Column('text', { name: 'balance_id' })
  balanceId!: string;

  @Column('real', { name: 'local_value' })
  localValue!: number;

  @Column('real', { name: 'hcm_value' })
  hcmValue!: number;

  @Column('real')
  delta!: number;

  @Column('text')
  classification!: DiscrepancyClassification;

  @Column('text', { default: DiscrepancyResolution.PENDING })
  resolution!: DiscrepancyResolution;

  @Column('datetime', { name: 'resolved_at', nullable: true })
  resolvedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;
}
