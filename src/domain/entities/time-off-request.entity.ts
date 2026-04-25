import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';
import { RequestStatus } from '../enums/request-status.enum';

@Entity('time_off_requests')
@Index('IDX_request_employee_status', ['employeeId', 'status'])
@Index('UQ_request_idempotency', ['idempotencyKey'], { unique: true })
export class TimeOffRequest {
  @PrimaryColumn('text')
  id!: string;

  @Column('text', { name: 'employee_id' })
  employeeId!: string;

  @Column('text', { name: 'location_id' })
  locationId!: string;

  @Column('text', { name: 'leave_type' })
  leaveType!: string;

  @Column('text', { name: 'balance_id' })
  balanceId!: string;

  @Column('date', { name: 'start_date' })
  startDate!: string;

  @Column('date', { name: 'end_date' })
  endDate!: string;

  @Column('real', { name: 'requested_days' })
  requestedDays!: number;

  @Column('text', { default: RequestStatus.PENDING })
  status!: RequestStatus;

  @Column('text', { name: 'idempotency_key' })
  idempotencyKey!: string;

  @Column('text', { name: 'hcm_reference_id', nullable: true })
  hcmReferenceId!: string | null;

  @Column('text', { name: 'failure_reason', nullable: true })
  failureReason!: string | null;

  @Column('datetime', { name: 'submitted_at', nullable: true })
  submittedAt!: Date | null;

  @Column('datetime', { name: 'confirmed_at', nullable: true })
  confirmedAt!: Date | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
