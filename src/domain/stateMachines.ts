/**
 * ALPHA VYZE — 6 Strict Deterministic State Machines & Domain Invariant Guards
 */

import type {
  AgentTaskStatus,
  CaseStatus,
  CustomerVerificationStatus,
  FinancialActionProposal,
  FinancialActionStatus,
  PaymentStatus,
  VoiceSessionStatus,
} from './types.ts';

export class DomainConflictError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(code: string, message: string, statusCode = 409) {
    super(message);
    this.name = 'DomainConflictError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

// 1. Payment State Machine (Mock-Bank Authoritative)
const PAYMENT_TRANSITIONS: Record<PaymentStatus, PaymentStatus[]> = {
  PENDING: ['HELD', 'AUTHORIZED', 'DECLINED', 'CANCELLED'],
  HELD: ['PENDING', 'CANCELLED'],
  AUTHORIZED: ['SETTLED', 'FAILED', 'CANCELLED'],
  SETTLED: [], // Terminal: NEVER hold a SETTLED payment
  DECLINED: [],
  FAILED: [],
  CANCELLED: [],
};

export function assertPaymentTransition(
  current: PaymentStatus,
  next: PaymentStatus
): void {
  if (current === 'SETTLED' && next === 'HELD') {
    throw new DomainConflictError(
      'SETTLED_PAYMENT_CANNOT_BE_HELD',
      'Refused: payment is already SETTLED with external finality and cannot be placed on HOLD. Initiate dispute/recall workflow instead.',
      409
    );
  }
  const allowed = PAYMENT_TRANSITIONS[current] ?? [];
  if (!allowed.includes(next)) {
    throw new DomainConflictError(
      'INVALID_PAYMENT_TRANSITION',
      `Invalid payment state transition: ${current} -> ${next}`,
      409
    );
  }
}

// 2. Case State Machine
const CASE_TRANSITIONS: Record<CaseStatus, CaseStatus[]> = {
  NEW: ['INVESTIGATING', 'ESCALATED', 'CLOSED'],
  INVESTIGATING: ['ACTION_PENDING', 'AWAITING_CUSTOMER', 'RESOLVED', 'ESCALATED', 'CLOSED'],
  ACTION_PENDING: ['INVESTIGATING', 'AWAITING_CUSTOMER', 'RESOLVED', 'ESCALATED', 'CLOSED'],
  AWAITING_CUSTOMER: ['INVESTIGATING', 'ACTION_PENDING', 'RESOLVED', 'ESCALATED', 'CLOSED'],
  ESCALATED: ['INVESTIGATING', 'ACTION_PENDING', 'RESOLVED', 'CLOSED'],
  RESOLVED: ['CLOSED', 'INVESTIGATING'],
  CLOSED: ['INVESTIGATING'], // Reopenable ONLY with explicit audit reason
};

export function assertCaseTransition(
  current: CaseStatus,
  next: CaseStatus,
  reopenReason?: string
): void {
  if (current === next) return;
  const allowed = CASE_TRANSITIONS[current] ?? [];
  if (!allowed.includes(next)) {
    throw new DomainConflictError(
      'INVALID_CASE_TRANSITION',
      `Invalid case transition: ${current} -> ${next}`,
      409
    );
  }
  if (current === 'CLOSED' && (!reopenReason || reopenReason.trim().length < 5)) {
    throw new DomainConflictError(
      'REOPEN_REASON_REQUIRED',
      'Reopening a CLOSED case requires an explicit audit reason of at least 5 characters.',
      400
    );
  }
}

// 3. Financial Action State Machine
const ACTION_TRANSITIONS: Record<FinancialActionStatus, FinancialActionStatus[]> = {
  PROPOSED: ['POLICY_EVALUATED', 'REJECTED'],
  POLICY_EVALUATED: ['REJECTED', 'APPROVAL_REQUIRED', 'AUTO_PERMITTED'],
  APPROVAL_REQUIRED: ['APPROVED', 'REJECTED'],
  AUTO_PERMITTED: ['REQUESTED', 'REJECTED'],
  APPROVED: ['REQUESTED', 'REJECTED'],
  REQUESTED: ['ACKNOWLEDGED', 'FAILED', 'EXECUTION_UNKNOWN'],
  ACKNOWLEDGED: [],
  FAILED: ['REQUESTED'], // Safe retry with same actionExecutionKey
  EXECUTION_UNKNOWN: ['ACKNOWLEDGED', 'FAILED'], // Reconcile with same actionExecutionKey
  REJECTED: [],
};

export function assertActionTransition(
  current: FinancialActionStatus,
  next: FinancialActionStatus
): void {
  const allowed = ACTION_TRANSITIONS[current] ?? [];
  if (!allowed.includes(next)) {
    throw new DomainConflictError(
      'INVALID_ACTION_TRANSITION',
      `Invalid financial action transition: ${current} -> ${next}`,
      409
    );
  }
}

export function assertFourEyesApproval(
  proposal: FinancialActionProposal,
  approverId: string,
  expectedRevision: number,
  requireFourEyes: boolean,
  nowIso: string = new Date().toISOString()
): void {
  if (proposal.status !== 'APPROVAL_REQUIRED') {
    throw new DomainConflictError(
      'ACTION_NOT_AWAITING_APPROVAL',
      `Action ${proposal.id} is in state ${proposal.status} and cannot be approved.`,
      409
    );
  }
  if (proposal.revision !== expectedRevision) {
    throw new DomainConflictError(
      'REVISION_CONFLICT',
      `Stale revision ${expectedRevision}; current revision is ${proposal.revision}. Refresh before approving.`,
      409
    );
  }
  if (new Date(nowIso).getTime() > new Date(proposal.expiresAt).getTime()) {
    throw new DomainConflictError(
      'ACTION_EXPIRED',
      `Action proposal ${proposal.id} expired at ${proposal.expiresAt}. Create a fresh proposal.`,
      409
    );
  }
  if (requireFourEyes && proposal.proposerId === approverId) {
    throw new DomainConflictError(
      'FOUR_EYES_VIOLATION',
      `Four-eyes policy enforced: approver (${approverId}) must be distinct from proposer (${proposal.proposerId}). Switch to the Independent Approver role to approve.`,
      403
    );
  }
}

// 4. Customer Verification State Machine
const CUSTOMER_TRANSITIONS: Record<CustomerVerificationStatus, CustomerVerificationStatus[]> = {
  NOT_STARTED: ['CONTACT_SENT'],
  CONTACT_SENT: ['RESPONSE_RECEIVED_UNVERIFIED', 'TIMED_OUT', 'VERIFIED', 'REJECTED', 'ESCALATED'],
  RESPONSE_RECEIVED_UNVERIFIED: ['VERIFIED', 'REJECTED', 'ESCALATED', 'TIMED_OUT'],
  TIMED_OUT: ['CONTACT_SENT', 'ESCALATED', 'REJECTED'],
  VERIFIED: [],
  REJECTED: ['ESCALATED'],
  ESCALATED: ['VERIFIED', 'REJECTED'],
};

export function assertCustomerVerificationTransition(
  current: CustomerVerificationStatus,
  next: CustomerVerificationStatus,
  channel: 'SMS_SANDBOX' | 'WHATSAPP_SANDBOX' | 'EMAIL_SANDBOX' | 'TRUSTED_BANK_APP'
): void {
  if (next === 'VERIFIED' && channel !== 'TRUSTED_BANK_APP') {
    throw new DomainConflictError(
      'UNVERIFIED_CHANNEL_CANNOT_VERIFY',
      `Hard truth rule: ${channel} replies can never verify identity (stays RESPONSE_RECEIVED_UNVERIFIED). Only TRUSTED_BANK_APP signed step-up can reach VERIFIED.`,
      409
    );
  }
  const allowed = CUSTOMER_TRANSITIONS[current] ?? [];
  if (!allowed.includes(next)) {
    throw new DomainConflictError(
      'INVALID_CUSTOMER_VERIFICATION_TRANSITION',
      `Invalid customer verification transition: ${current} -> ${next}`,
      409
    );
  }
}

// 5. Agent Task State Machine
const AGENT_TRANSITIONS: Record<AgentTaskStatus, AgentTaskStatus[]> = {
  NOT_APPLICABLE: ['QUEUED'],
  QUEUED: ['RUNNING', 'CANCELLED'],
  RUNNING: ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'],
  COMPLETED: ['QUEUED'],
  FAILED: ['QUEUED'],
  TIMED_OUT: ['QUEUED'],
  CANCELLED: ['QUEUED'],
};

export function assertAgentTaskTransition(
  current: AgentTaskStatus,
  next: AgentTaskStatus
): void {
  const allowed = AGENT_TRANSITIONS[current] ?? [];
  if (!allowed.includes(next)) {
    throw new DomainConflictError(
      'INVALID_AGENT_TASK_TRANSITION',
      `Invalid agent task transition: ${current} -> ${next}`,
      409
    );
  }
}

// 6. Voice Session State Machine
const VOICE_TRANSITIONS: Record<VoiceSessionStatus, VoiceSessionStatus[]> = {
  DISARMED: ['ARMING', 'DEGRADED_TEXT_ONLY'],
  ARMING: ['READY', 'DEGRADED_TEXT_ONLY', 'CLOSED'],
  READY: ['LISTENING', 'THINKING', 'SPEAKING', 'MUTED', 'DEGRADED_TEXT_ONLY', 'CLOSED'],
  LISTENING: ['READY', 'THINKING', 'SPEAKING', 'INTERRUPTED', 'MUTED', 'DEGRADED_TEXT_ONLY', 'CLOSED'],
  THINKING: ['READY', 'LISTENING', 'SPEAKING', 'INTERRUPTED', 'MUTED', 'DEGRADED_TEXT_ONLY', 'CLOSED'],
  SPEAKING: ['READY', 'LISTENING', 'THINKING', 'INTERRUPTED', 'MUTED', 'DEGRADED_TEXT_ONLY', 'CLOSED'],
  INTERRUPTED: ['READY', 'LISTENING', 'THINKING', 'SPEAKING', 'MUTED', 'DEGRADED_TEXT_ONLY', 'CLOSED'],
  MUTED: ['READY', 'LISTENING', 'THINKING', 'SPEAKING', 'DEGRADED_TEXT_ONLY', 'CLOSED'],
  DEGRADED_TEXT_ONLY: ['ARMING', 'READY', 'CLOSED', 'DISARMED'],
  CLOSED: ['DISARMED', 'ARMING'],
};

export function assertVoiceTransition(
  current: VoiceSessionStatus,
  next: VoiceSessionStatus
): void {
  if (current === next) return;
  const allowed = VOICE_TRANSITIONS[current] ?? [];
  if (!allowed.includes(next)) {
    throw new DomainConflictError(
      'INVALID_VOICE_TRANSITION',
      `Invalid voice session transition: ${current} -> ${next}`,
      409
    );
  }
}

// Security invariant: never store/log OTP codes, PINs, or passwords
const FORBIDDEN_SECRET_PATTERNS = [
  /\b(?:otp|pin|passcode|password)\s*(?:is|=|:)\s*\d{4,8}\b/i,
  /\b(?:cvv|cvc)\s*(?:is|=|:)\s*\d{3,4}\b/i,
];

export function assertNoSensitiveSecrets(text: string): void {
  for (const pattern of FORBIDDEN_SECRET_PATTERNS) {
    if (pattern.test(text)) {
      throw new DomainConflictError(
        'SENSITIVE_CREDENTIAL_BLOCKED',
        'Security invariant violated: ALPHA VYZE never requests, stores, or logs OTP values, PINs, CVVs, or passwords.',
        400
      );
    }
  }
}
