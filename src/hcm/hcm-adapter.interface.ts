export interface HcmBalanceSnapshot {
  employeeId: string;
  locationId: string;
  leaveType: string;
  availableDays: number;
  asOf: Date;
}

export interface HcmSubmitPayload {
  employeeId: string;
  locationId: string;
  leaveType: string;
  startDate: string;
  endDate: string;
  requestedDays: number;
}

export interface HcmSubmitResponse {
  statusCode: number;
  hcmReferenceId: string | null;
  rawBody: string;
}

export interface HcmCancelPayload {
  hcmReferenceId: string;
  employeeId: string;
}

export interface HcmBatchPayload {
  batchId: string;
  generatedAt: Date;
  balances: HcmBalanceSnapshot[];
}

export const HCM_ADAPTER = Symbol('HCM_ADAPTER');

export interface HcmAdapter {
  getBalance(
    employeeId: string,
    locationId: string,
    leaveType: string,
  ): Promise<HcmBalanceSnapshot>;

  submitTimeOff(payload: HcmSubmitPayload, idempotencyKey: string): Promise<HcmSubmitResponse>;

  cancelTimeOff(payload: HcmCancelPayload, idempotencyKey: string): Promise<HcmSubmitResponse>;
}
