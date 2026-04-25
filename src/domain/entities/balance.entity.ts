import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
  UpdateDateColumn,
  VersionColumn,
} from 'typeorm';

@Entity('balances')
@Index('UQ_balance_emp_loc_type', ['employeeId', 'locationId', 'leaveType'], { unique: true })
export class Balance {
  @PrimaryColumn('text')
  id!: string;

  @Column('text', { name: 'employee_id' })
  employeeId!: string;

  @Column('text', { name: 'location_id' })
  locationId!: string;

  @Column('text', { name: 'leave_type' })
  leaveType!: string;

  @Column('real', { name: 'available_days', default: 0 })
  availableDays!: number;

  @Column('real', { name: 'pending_days', default: 0 })
  pendingDays!: number;

  @Column('datetime', { name: 'hcm_observed_at', nullable: true })
  hcmObservedAt!: Date | null;

  @Column('real', { name: 'hcm_observed_value', nullable: true })
  hcmObservedValue!: number | null;

  @Column('datetime', { name: 'last_batch_observed_at', nullable: true })
  lastBatchObservedAt!: Date | null;

  @VersionColumn({ name: 'version' })
  version!: number;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;

  get displayDays(): number {
    return Number((this.availableDays - this.pendingDays).toFixed(4));
  }
}
