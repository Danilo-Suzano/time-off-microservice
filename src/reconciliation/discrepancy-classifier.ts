import { DiscrepancyClassification } from '../domain/enums/classification.enum';

export interface ClassifierInput {
  localValue: number;
  hcmValue: number;
  readyonLedgerDeltaSum: number;
  inFlightCount: number;
  hasConfirmedSinceObserved: boolean;
}

export interface ClassifierOutput {
  delta: number;
  classification: DiscrepancyClassification | null;
}

const EPSILON = 1e-3;

export function classifyDiscrepancy(input: ClassifierInput): ClassifierOutput {
  const delta = round(input.hcmValue - input.localValue);

  if (Math.abs(delta) < EPSILON) {
    return { delta, classification: null };
  }

  const ledgerSum = round(input.readyonLedgerDeltaSum);
  const noLocalActivity = Math.abs(ledgerSum) < EPSILON && input.inFlightCount === 0;

  if (noLocalActivity) {
    return { delta, classification: DiscrepancyClassification.EXTERNAL_HCM_MUTATION };
  }

  if (input.inFlightCount > 0 && Math.abs(delta + ledgerSum) < EPSILON) {
    return { delta, classification: DiscrepancyClassification.IN_FLIGHT };
  }

  if (input.inFlightCount > 0 && !input.hasConfirmedSinceObserved) {
    return { delta, classification: DiscrepancyClassification.IN_FLIGHT };
  }

  if (input.hasConfirmedSinceObserved) {
    if (Math.sign(delta) !== Math.sign(ledgerSum)) {
      return { delta, classification: DiscrepancyClassification.LOST_READYON_WRITE };
    }
    return { delta, classification: DiscrepancyClassification.EXTERNAL_HCM_MUTATION };
  }

  return { delta, classification: DiscrepancyClassification.UNKNOWN };
}

function round(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
