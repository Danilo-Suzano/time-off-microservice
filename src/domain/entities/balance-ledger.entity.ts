import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';
import { LedgerSource } from '../enums/ledger-source.enum';

@Entity('balance_ledger')
@Index('IDX_ledger_balance_recorded', ['balanceId', 'recordedAt'])
export class BalanceLedger {
  @PrimaryColumn('text')
  id!: string;

  @Column('text', { name: 'balance_id' })
  balanceId!: string;

  @Column('real')
  delta!: number;

  @Column('text')
  source!: LedgerSource;

  @Column('text', { name: 'reason_code' })
  reasonCode!: string;

  @Column('text', { name: 'correlation_id', nullable: true })
  correlationId!: string | null;

  @Column('real', { name: 'pre_value' })
  preValue!: number;

  @Column('real', { name: 'post_value' })
  postValue!: number;

  @CreateDateColumn({ name: 'recorded_at' })
  recordedAt!: Date;
}
