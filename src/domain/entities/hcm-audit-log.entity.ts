import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

export type AuditDirection = 'OUTBOUND' | 'INBOUND';

@Entity('hcm_audit_log')
export class HcmAuditLog {
  @PrimaryColumn('text')
  id!: string;

  @Column('text')
  direction!: AuditDirection;

  @Column('text')
  endpoint!: string;

  @Column('text', { name: 'request_body', nullable: true })
  requestBody!: string | null;

  @Column('text', { name: 'response_body', nullable: true })
  responseBody!: string | null;

  @Column('integer', { name: 'status_code', nullable: true })
  statusCode!: number | null;

  @Column('integer', { name: 'latency_ms', nullable: true })
  latencyMs!: number | null;

  @Column('text', { name: 'correlation_id', nullable: true })
  correlationId!: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;
}
