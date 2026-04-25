import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

@Entity('idempotency_keys')
export class IdempotencyKey {
  @PrimaryColumn('text')
  key!: string;

  @Column('text', { name: 'request_hash' })
  requestHash!: string;

  @Column('integer', { name: 'response_status' })
  responseStatus!: number;

  @Column('text', { name: 'response_body' })
  responseBody!: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;
}
