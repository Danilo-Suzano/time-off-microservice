import { HttpException, HttpStatus } from '@nestjs/common';

export abstract class DomainError extends HttpException {
  constructor(
    public readonly code: string,
    message: string,
    status: HttpStatus,
    public readonly details?: Record<string, unknown>,
  ) {
    super({ error: { code, message, details } }, status);
  }
}

export class InsufficientBalanceError extends DomainError {
  constructor(available: number, requested: number) {
    super(
      'INSUFFICIENT_BALANCE',
      `Requested ${requested} days, only ${available} available.`,
      HttpStatus.CONFLICT,
      { available, requested },
    );
  }
}

export class OverlappingRequestError extends DomainError {
  constructor(conflictId: string) {
    super(
      'OVERLAPPING_REQUEST',
      `An overlapping request already exists: ${conflictId}`,
      HttpStatus.CONFLICT,
      { conflictId },
    );
  }
}

export class BalanceVersionConflictError extends DomainError {
  constructor(balanceId: string) {
    super(
      'BALANCE_VERSION_CONFLICT',
      `Concurrent modification detected for balance ${balanceId}`,
      HttpStatus.CONFLICT,
      { balanceId },
    );
  }
}

export class IdempotencyMismatchError extends DomainError {
  constructor(key: string) {
    super(
      'IDEMPOTENCY_MISMATCH',
      `Idempotency key ${key} reused with a different request body`,
      HttpStatus.CONFLICT,
      { key },
    );
  }
}

export class HCMRejectedError extends DomainError {
  constructor(reason: string) {
    super('HCM_REJECTED', `HCM rejected the request: ${reason}`, HttpStatus.UNPROCESSABLE_ENTITY, {
      reason,
    });
  }
}

export class HCMUnavailableError extends DomainError {
  constructor(reason: string) {
    super('HCM_UNAVAILABLE', `HCM is unavailable: ${reason}`, HttpStatus.SERVICE_UNAVAILABLE, {
      reason,
    });
  }
}

export class BalanceNotFoundError extends DomainError {
  constructor(id: string) {
    super('BALANCE_NOT_FOUND', `Balance ${id} not found`, HttpStatus.NOT_FOUND, { id });
  }
}

export class RequestNotFoundError extends DomainError {
  constructor(id: string) {
    super('REQUEST_NOT_FOUND', `Request ${id} not found`, HttpStatus.NOT_FOUND, { id });
  }
}
