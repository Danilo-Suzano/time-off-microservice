import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import { HcmAuditLog, AuditDirection } from '../domain/entities/hcm-audit-log.entity';

interface AuditEntry {
  direction: AuditDirection;
  endpoint: string;
  requestBody?: unknown;
  responseBody?: unknown;
  statusCode?: number | null;
  latencyMs?: number | null;
  correlationId?: string | null;
}

const REDACTED_KEYS = new Set(['authorization', 'apikey', 'api_key', 'token', 'password']);

const redact = (val: unknown): unknown => {
  if (val == null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(redact);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[k] = REDACTED_KEYS.has(k.toLowerCase()) ? '[REDACTED]' : redact(v);
  }
  return out;
};

@Injectable()
export class HcmAuditService {
  constructor(@InjectRepository(HcmAuditLog) private readonly repo: Repository<HcmAuditLog>) {}

  async record(entry: AuditEntry): Promise<void> {
    const row = this.repo.create({
      id: uuidv4(),
      direction: entry.direction,
      endpoint: entry.endpoint,
      requestBody: entry.requestBody == null ? null : JSON.stringify(redact(entry.requestBody)),
      responseBody: entry.responseBody == null ? null : JSON.stringify(redact(entry.responseBody)),
      statusCode: entry.statusCode ?? null,
      latencyMs: entry.latencyMs ?? null,
      correlationId: entry.correlationId ?? null,
    });
    await this.repo.save(row);
  }
}
