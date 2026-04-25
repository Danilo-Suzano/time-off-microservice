import { Injectable, Logger } from '@nestjs/common';
import {
  HcmAdapter,
  HcmBalanceSnapshot,
  HcmCancelPayload,
  HcmSubmitPayload,
  HcmSubmitResponse,
} from './hcm-adapter.interface';

export type MockBehavior =
  | { kind: 'SUCCESS' }
  | { kind: 'WRITE_LIES_NO_OP' }
  | { kind: 'WRITE_500_BUT_APPLIED' }
  | { kind: 'WRITE_TIMEOUT_NOT_APPLIED' }
  | { kind: 'WRITE_TIMEOUT_APPLIED' }
  | { kind: 'VALIDATION_ERROR'; reason: string }
  | { kind: 'UNAVAILABLE' };

interface BalanceKey {
  employeeId: string;
  locationId: string;
  leaveType: string;
}

const balanceKey = (k: BalanceKey) => `${k.employeeId}::${k.locationId}::${k.leaveType}`;

@Injectable()
export class MockHcmAdapter implements HcmAdapter {
  private readonly logger = new Logger(MockHcmAdapter.name);
  private balances = new Map<string, number>();
  private idempotencyCache = new Map<string, HcmSubmitResponse>();
  private behavior: MockBehavior = { kind: 'SUCCESS' };
  private nextRefIdCounter = 1;

  setBehavior(behavior: MockBehavior): void {
    this.behavior = behavior;
  }

  resetBehavior(): void {
    this.behavior = { kind: 'SUCCESS' };
  }

  seedBalance(key: BalanceKey, days: number): void {
    this.balances.set(balanceKey(key), days);
  }

  externallyMutate(key: BalanceKey, newValue: number): void {
    this.balances.set(balanceKey(key), newValue);
  }

  reset(): void {
    this.balances.clear();
    this.idempotencyCache.clear();
    this.behavior = { kind: 'SUCCESS' };
    this.nextRefIdCounter = 1;
  }

  async getBalance(
    employeeId: string,
    locationId: string,
    leaveType: string,
  ): Promise<HcmBalanceSnapshot> {
    const k = balanceKey({ employeeId, locationId, leaveType });
    const value = this.balances.get(k) ?? 0;
    return {
      employeeId,
      locationId,
      leaveType,
      availableDays: value,
      asOf: new Date(),
    };
  }

  async submitTimeOff(
    payload: HcmSubmitPayload,
    idempotencyKey: string,
  ): Promise<HcmSubmitResponse> {
    const cached = this.idempotencyCache.get(idempotencyKey);
    if (cached) return cached;

    const key = balanceKey(payload);
    const current = this.balances.get(key) ?? 0;
    const post = current - payload.requestedDays;

    let response: HcmSubmitResponse;

    switch (this.behavior.kind) {
      case 'SUCCESS': {
        this.balances.set(key, post);
        const refId = `hcm-ref-${this.nextRefIdCounter++}`;
        response = { statusCode: 200, hcmReferenceId: refId, rawBody: JSON.stringify({ refId }) };
        break;
      }
      case 'WRITE_LIES_NO_OP': {
        response = {
          statusCode: 200,
          hcmReferenceId: `hcm-ref-${this.nextRefIdCounter++}`,
          rawBody: JSON.stringify({ status: 'ok' }),
        };
        break;
      }
      case 'WRITE_500_BUT_APPLIED': {
        this.balances.set(key, post);
        response = {
          statusCode: 500,
          hcmReferenceId: null,
          rawBody: JSON.stringify({ error: 'internal' }),
        };
        break;
      }
      case 'WRITE_TIMEOUT_NOT_APPLIED': {
        throw new Error('ETIMEDOUT');
      }
      case 'WRITE_TIMEOUT_APPLIED': {
        this.balances.set(key, post);
        throw new Error('ETIMEDOUT');
      }
      case 'VALIDATION_ERROR': {
        response = {
          statusCode: 422,
          hcmReferenceId: null,
          rawBody: JSON.stringify({ error: this.behavior.reason }),
        };
        break;
      }
      case 'UNAVAILABLE': {
        throw new Error('ECONNREFUSED');
      }
    }

    this.idempotencyCache.set(idempotencyKey, response);
    return response;
  }

  async cancelTimeOff(
    payload: HcmCancelPayload,
    idempotencyKey: string,
  ): Promise<HcmSubmitResponse> {
    const cached = this.idempotencyCache.get(idempotencyKey);
    if (cached) return cached;

    if (this.behavior.kind === 'UNAVAILABLE') throw new Error('ECONNREFUSED');

    const response: HcmSubmitResponse = {
      statusCode: 200,
      hcmReferenceId: payload.hcmReferenceId,
      rawBody: JSON.stringify({ cancelled: true }),
    };
    this.idempotencyCache.set(idempotencyKey, response);
    return response;
  }
}
