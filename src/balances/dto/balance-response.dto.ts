import { Balance } from '../../domain/entities';

export class BalanceResponseDto {
  balanceId!: string;
  employeeId!: string;
  locationId!: string;
  leaveType!: string;
  availableDays!: number;
  pendingDays!: number;
  displayDays!: number;
  hcmObservedAt!: string | null;
  stalenessSeconds!: number | null;

  static from(b: Balance): BalanceResponseDto {
    const dto = new BalanceResponseDto();
    dto.balanceId = b.id;
    dto.employeeId = b.employeeId;
    dto.locationId = b.locationId;
    dto.leaveType = b.leaveType;
    dto.availableDays = b.availableDays;
    dto.pendingDays = b.pendingDays;
    dto.displayDays = b.displayDays;
    dto.hcmObservedAt = b.hcmObservedAt ? b.hcmObservedAt.toISOString() : null;
    dto.stalenessSeconds = b.hcmObservedAt
      ? Math.floor((Date.now() - b.hcmObservedAt.getTime()) / 1000)
      : null;
    return dto;
  }
}
