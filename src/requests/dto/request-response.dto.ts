import { TimeOffRequest } from '../../domain/entities';

export class RequestResponseDto {
  requestId!: string;
  employeeId!: string;
  locationId!: string;
  leaveType!: string;
  startDate!: string;
  endDate!: string;
  requestedDays!: number;
  status!: string;
  hcmReferenceId!: string | null;
  failureReason!: string | null;
  balanceAfterEstimate?: number;

  static from(r: TimeOffRequest, balanceAfterEstimate?: number): RequestResponseDto {
    const dto = new RequestResponseDto();
    dto.requestId = r.id;
    dto.employeeId = r.employeeId;
    dto.locationId = r.locationId;
    dto.leaveType = r.leaveType;
    dto.startDate = r.startDate;
    dto.endDate = r.endDate;
    dto.requestedDays = r.requestedDays;
    dto.status = r.status;
    dto.hcmReferenceId = r.hcmReferenceId;
    dto.failureReason = r.failureReason;
    if (balanceAfterEstimate !== undefined) dto.balanceAfterEstimate = balanceAfterEstimate;
    return dto;
  }
}
