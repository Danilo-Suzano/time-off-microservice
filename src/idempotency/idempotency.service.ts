import { createHash } from 'crypto';
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { IdempotencyKey } from '../domain/entities';
import { IdempotencyMismatchError } from '../domain/errors/domain.errors';

export interface CachedResponse {
  status: number;
  body: unknown;
}

@Injectable()
export class IdempotencyService {
  constructor(
    @InjectRepository(IdempotencyKey)
    private readonly repo: Repository<IdempotencyKey>,
  ) {}

  hash(body: unknown): string {
    const canonical = JSON.stringify(body, Object.keys(body as object).sort());
    return createHash('sha256').update(canonical).digest('hex');
  }

  async lookup(key: string, requestBody: unknown): Promise<CachedResponse | null> {
    const row = await this.repo.findOne({ where: { key } });
    if (!row) return null;

    const incomingHash = this.hash(requestBody);
    if (row.requestHash !== incomingHash) {
      throw new IdempotencyMismatchError(key);
    }

    return {
      status: row.responseStatus,
      body: JSON.parse(row.responseBody),
    };
  }

  async store(
    key: string,
    requestBody: unknown,
    response: CachedResponse,
  ): Promise<void> {
    const row = this.repo.create({
      key,
      requestHash: this.hash(requestBody),
      responseStatus: response.status,
      responseBody: JSON.stringify(response.body),
    });
    await this.repo.save(row);
  }
}
