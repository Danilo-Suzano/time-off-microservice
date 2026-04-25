import { DiscrepancyClassification } from '../domain/enums/classification.enum';
import { classifyDiscrepancy } from './discrepancy-classifier';

describe('classifyDiscrepancy', () => {
  it('returns null when local and hcm agree within epsilon', () => {
    const r = classifyDiscrepancy({
      localValue: 10,
      hcmValue: 10.0001,
      readyonLedgerDeltaSum: 0,
      inFlightCount: 0,
      hasConfirmedSinceObserved: false,
    });
    expect(r.classification).toBeNull();
  });

  it('classifies anniversary credit (no local activity, hcm higher) as EXTERNAL_HCM_MUTATION', () => {
    const r = classifyDiscrepancy({
      localValue: 10,
      hcmValue: 15,
      readyonLedgerDeltaSum: 0,
      inFlightCount: 0,
      hasConfirmedSinceObserved: false,
    });
    expect(r.classification).toBe(DiscrepancyClassification.EXTERNAL_HCM_MUTATION);
    expect(r.delta).toBe(5);
  });

  it('classifies external debit (no local activity, hcm lower) as EXTERNAL_HCM_MUTATION', () => {
    const r = classifyDiscrepancy({
      localValue: 10,
      hcmValue: 7,
      readyonLedgerDeltaSum: 0,
      inFlightCount: 0,
      hasConfirmedSinceObserved: false,
    });
    expect(r.classification).toBe(DiscrepancyClassification.EXTERNAL_HCM_MUTATION);
  });

  it('classifies pending request not yet confirmed as IN_FLIGHT', () => {
    const r = classifyDiscrepancy({
      localValue: 10,
      hcmValue: 7,
      readyonLedgerDeltaSum: 3,
      inFlightCount: 1,
      hasConfirmedSinceObserved: false,
    });
    expect(r.classification).toBe(DiscrepancyClassification.IN_FLIGHT);
  });

  it('classifies HCM also did something extra as EXTERNAL_HCM_MUTATION', () => {
    const r = classifyDiscrepancy({
      localValue: 7,
      hcmValue: 12,
      readyonLedgerDeltaSum: 3,
      inFlightCount: 0,
      hasConfirmedSinceObserved: true,
    });
    expect(r.classification).toBe(DiscrepancyClassification.EXTERNAL_HCM_MUTATION);
  });

  it('classifies confirmed write missing on HCM as LOST_READYON_WRITE', () => {
    const r = classifyDiscrepancy({
      localValue: 7,
      hcmValue: 9,
      readyonLedgerDeltaSum: -3,
      inFlightCount: 0,
      hasConfirmedSinceObserved: true,
    });
    expect(r.classification).toBe(DiscrepancyClassification.LOST_READYON_WRITE);
  });
});
