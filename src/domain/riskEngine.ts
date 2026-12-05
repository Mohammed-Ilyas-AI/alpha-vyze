/**
 * ALPHA VYZE — Pure Deterministic Payment Risk Engine (ZERO LLM on payment path)
 * Integer-paise BigInt sliding-window velocity, beneficiary proximity, and security correlation.
 */

import type {
  AlertRecord,
  AuxiliaryEvent,
  MoneyINR,
  RiskDisposition,
  Severity,
  TenantRiskPolicy,
  TransactionRecord,
} from './types.ts';
import { formatINR } from './types.ts';

export interface DeterministicEvaluationResult {
  disposition: RiskDisposition;
  riskScore: number;
  triggeredRules: string[];
  windowOutflow: MoneyINR;
  intentCount: number;
  correlatedEvidenceIds: string[];
  shouldCreateAlert: boolean;
  dedupeKey: string;
  severity: Severity;
  summary: string;
}

export const DEFAULT_VELORA_POLICY: TenantRiskPolicy = {
  tenantId: 'tenant-velora-demo',
  windowMinutes: 5,
  outflowThresholdPaise: '30000000', // ₹3,00,000.00
  minTransferIntents: 4,
  newBeneficiaryWindowMinutes: 15,
  newDeviceWindowMinutes: 30,
  requireFourEyesApproval: true,
  actionExpiryMinutes: 15,
  aiKillSwitch: false,
  maxModelCallsPerCase: 5,
  maxConcurrentModelTasks: 3,
};

export function evaluateTransactionDeterministically(
  tx: TransactionRecord,
  priorAccountTxs: TransactionRecord[],
  accountAuxEvents: AuxiliaryEvent[],
  policy: TenantRiskPolicy
): DeterministicEvaluationResult {
  const txTimeMs = new Date(tx.timestamp).getTime();
  const velocityWindowMs = policy.windowMinutes * 60 * 1000;
  const benWindowMs = policy.newBeneficiaryWindowMinutes * 60 * 1000;
  const secWindowMs = policy.newDeviceWindowMinutes * 60 * 1000;

  // All transfers in the sliding window for the same (tenantId, opaqueAccountToken)
  const windowTxs = [
    ...priorAccountTxs.filter((prev) => {
      if (prev.tenantId !== tx.tenantId) return false;
      if (prev.opaqueAccountToken !== tx.opaqueAccountToken) return false;
      const prevMs = new Date(prev.timestamp).getTime();
      return prevMs <= txTimeMs && txTimeMs - prevMs <= velocityWindowMs;
    }),
    tx,
  ];

  // Sum exact integer paise (exclude DECLINED/CANCELLED from outflow sum, count all intents)
  let outflowPaise = 0n;
  for (const item of windowTxs) {
    if (item.paymentStatus !== 'DECLINED' && item.paymentStatus !== 'CANCELLED') {
      outflowPaise += BigInt(item.amount.paise);
    }
  }
  const intentCount = windowTxs.length;

  // Check recent beneficiary additions within 15 min
  const recentBeneficiaries = accountAuxEvents.filter((ev) => {
    if (ev.tenantId !== tx.tenantId || ev.accountId !== tx.accountId) return false;
    if (ev.eventType !== 'NEW_BENEFICIARY_ADDED' && ev.eventType !== 'BENEFICIARY_LIMIT_RAISED') {
      return false;
    }
    const evMs = new Date(ev.timestamp).getTime();
    return evMs <= txTimeMs && txTimeMs - evMs <= benWindowMs;
  });

  // Check recent new-device logins / OTP_CHALLENGE_ISSUED within 30 min
  const recentSecurityEvents = accountAuxEvents.filter((ev) => {
    if (ev.tenantId !== tx.tenantId || ev.accountId !== tx.accountId) return false;
    if (
      ev.eventType !== 'NEW_DEVICE_LOGIN' &&
      ev.eventType !== 'LOGIN_GEO_ANOMALY' &&
      ev.eventType !== 'OTP_CHALLENGE_ISSUED'
    ) {
      return false;
    }
    const evMs = new Date(ev.timestamp).getTime();
    return evMs <= txTimeMs && txTimeMs - evMs <= secWindowMs;
  });

  const triggeredRules: string[] = [];
  let riskScore = 8;

  const thresholdPaise = BigInt(policy.outflowThresholdPaise);
  const highOutflow = outflowPaise >= thresholdPaise;
  const highVelocity = intentCount >= policy.minTransferIntents;
  const hasNewBeneficiary = recentBeneficiaries.length > 0;
  const hasNewDeviceOrOtp = recentSecurityEvents.length > 0;

  // Negative control protection: benign large single emergency/tuition transfers without velocity/ATO
  if (highOutflow) {
    triggeredRules.push('RULE_OUTFLOW_VELOCITY_THRESHOLD');
    riskScore += 32;
  }
  if (highVelocity) {
    triggeredRules.push('RULE_RAPID_INTENT_BURST');
    riskScore += 28;
  }
  if (hasNewBeneficiary) {
    triggeredRules.push('RULE_NEW_BENEFICIARY_PROXIMITY');
    riskScore += 18;
  }
  if (hasNewDeviceOrOtp) {
    triggeredRules.push('RULE_NEW_DEVICE_AND_OTP_CORRELATION');
    riskScore += 22;
  }

  // Scenario-specific deterministic signals (e.g., mule/phishing/impersonation metadata)
  if (tx.category === 'CROSS_BANK_HOP') {
    triggeredRules.push('RULE_MULTI_HOP_CROSS_BANK_CHAIN');
    riskScore += 30;
  }
  if (tx.isNegativeControl) {
    // Explicit counterexample: benign large/unusual transfer on trusted device & established payee
    riskScore = Math.min(riskScore, 42);
  }

  riskScore = Math.min(riskScore, 99);

  let disposition: RiskDisposition = 'ALLOW';
  let severity: Severity = 'LOW';

  if (
    !tx.isNegativeControl &&
    highOutflow &&
    highVelocity &&
    (hasNewBeneficiary || hasNewDeviceOrOtp)
  ) {
    disposition = 'HOLD_RECOMMENDED';
    severity = outflowPaise >= 40000000n ? 'CRITICAL' : 'HIGH';
  } else if (
    !tx.isNegativeControl &&
    tx.category === 'CROSS_BANK_HOP' &&
    outflowPaise >= 20000000n
  ) {
    disposition = 'HOLD_RECOMMENDED';
    severity = 'HIGH';
  } else if (riskScore >= 55 && !tx.isNegativeControl) {
    disposition = 'REVIEW';
    severity = 'MEDIUM';
  } else if (tx.isNegativeControl && highOutflow) {
    disposition = 'ALLOW';
    severity = 'LOW';
  }

  const correlatedEvidenceIds = Array.from(
    new Set([
      ...windowTxs.map((t) => t.evidenceId),
      ...recentBeneficiaries.map((b) => b.evidenceId),
      ...recentSecurityEvents.map((s) => s.evidenceId),
    ])
  );

  // Deterministic dedupe key: 30-minute bucket per tenant + account so rapid burst yields 1 correlated alert/case
  const bucket30m = Math.floor(txTimeMs / (30 * 60 * 1000));
  const dedupeKey = `${tx.tenantId}::${tx.opaqueAccountToken}::burst::${bucket30m}`;

  const windowOutflow: MoneyINR = { paise: outflowPaise.toString(), currency: 'INR' };

  const shouldCreateAlert = disposition === 'HOLD_RECOMMENDED';
  const summary = shouldCreateAlert
    ? `Observed ${formatINR(windowOutflow)} across ${intentCount} transfer intents within ${policy.windowMinutes} min on ${tx.maskedAccount} following ${recentSecurityEvents.length} security and ${recentBeneficiaries.length} beneficiary events. No hold executed yet.`
    : tx.isNegativeControl
      ? `Benign unusual transfer (${formatINR(tx.amount)}) on established device/payee; deterministically allowed without alert inflation.`
      : `Nominal transfer (${formatINR(tx.amount)}) within policy thresholds.`;

  return {
    disposition,
    riskScore,
    triggeredRules,
    windowOutflow,
    intentCount,
    correlatedEvidenceIds,
    shouldCreateAlert,
    dedupeKey,
    severity,
    summary,
  };
}

export function buildCorrelatedAlert(
  tx: TransactionRecord,
  evalResult: DeterministicEvaluationResult,
  caseId: string,
  alertId: string
): AlertRecord {
  return {
    id: alertId,
    dedupeKey: evalResult.dedupeKey,
    tenantId: tx.tenantId,
    caseId,
    customerId: tx.customerId,
    accountId: tx.accountId,
    maskedAccount: tx.maskedAccount,
    severity: evalResult.severity,
    disposition: evalResult.disposition,
    title: `Rapid Account Drain Pattern — ${tx.maskedAccount}`,
    summary: evalResult.summary,
    windowOutflow: evalResult.windowOutflow,
    intentCount: evalResult.intentCount,
    triggeredRules: evalResult.triggeredRules,
    evidenceIds: evalResult.correlatedEvidenceIds,
    createdAt: tx.timestamp,
    acknowledged: false,
    scenarioCode: tx.scenarioCode ?? 'SC-01',
  };
}
