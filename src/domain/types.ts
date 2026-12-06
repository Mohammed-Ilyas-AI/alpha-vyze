/**
 * ALPHA VYZE — VYZE Command
 * Core domain types, MoneyINR exact integer-paise arithmetic, and 6 strict state machines.
 */

export interface MoneyINR {
  /** Exact integer paise as decimal string (e.g. "30000000" = ₹3,00,000.00) */
  paise: string;
  currency: 'INR';
}

export function paiseBigInt(value: MoneyINR | string | bigint): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string') return BigInt(value);
  return BigInt(value.paise);
}

export function addMoney(a: MoneyINR, b: MoneyINR): MoneyINR {
  return {
    paise: (BigInt(a.paise) + BigInt(b.paise)).toString(),
    currency: 'INR',
  };
}

export function moneyFromRupees(rupees: number): MoneyINR {
  return {
    paise: BigInt(Math.round(rupees * 100)).toString(),
    currency: 'INR',
  };
}

export function formatINR(value: MoneyINR | string | bigint): string {
  const raw = paiseBigInt(value);
  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const rupees = abs / 100n;
  const paise = abs % 100n;

  const rupeeStr = rupees.toString();
  let formattedRupees = rupeeStr;
  if (rupeeStr.length > 3) {
    const last3 = rupeeStr.slice(-3);
    const rest = rupeeStr.slice(0, -3);
    const grouped = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',');
    formattedRupees = `${grouped},${last3}`;
  }

  const paiseStr = paise.toString().padStart(2, '0');
  return `${negative ? '-' : ''}₹${formattedRupees}.${paiseStr}`;
}

export function formatCompactINR(value: MoneyINR | string | bigint): string {
  const raw = Number(paiseBigInt(value)) / 100;
  if (Math.abs(raw) >= 1_00_00_000) {
    return `₹${(raw / 1_00_00_000).toFixed(2)} Cr`;
  }
  if (Math.abs(raw) >= 1_00_000) {
    return `₹${(raw / 1_00_000).toFixed(2)} L`;
  }
  return formatINR(value);
}

// --- 6 Strict State Machines ---

export type PaymentStatus =
  | 'PENDING'
  | 'HELD'
  | 'AUTHORIZED'
  | 'SETTLED'
  | 'DECLINED'
  | 'FAILED'
  | 'CANCELLED';

export type CaseStatus =
  | 'NEW'
  | 'INVESTIGATING'
  | 'ACTION_PENDING'
  | 'AWAITING_CUSTOMER'
  | 'RESOLVED'
  | 'ESCALATED'
  | 'CLOSED';

export type FinancialActionStatus =
  | 'PROPOSED'
  | 'POLICY_EVALUATED'
  | 'REJECTED'
  | 'APPROVAL_REQUIRED'
  | 'AUTO_PERMITTED'
  | 'APPROVED'
  | 'REQUESTED'
  | 'ACKNOWLEDGED'
  | 'FAILED'
  | 'EXECUTION_UNKNOWN';

export type CustomerVerificationStatus =
  | 'NOT_STARTED'
  | 'CONTACT_SENT'
  | 'RESPONSE_RECEIVED_UNVERIFIED'
  | 'TIMED_OUT'
  | 'VERIFIED'
  | 'REJECTED'
  | 'ESCALATED';

export type AgentTaskStatus =
  | 'NOT_APPLICABLE'
  | 'QUEUED'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'TIMED_OUT'
  | 'CANCELLED';

export type VoiceSessionStatus =
  | 'DISARMED'
  | 'ARMING'
  | 'READY'
  | 'LISTENING'
  | 'THINKING'
  | 'SPEAKING'
  | 'INTERRUPTED'
  | 'MUTED'
  | 'DEGRADED_TEXT_ONLY'
  | 'CLOSED';

export interface VoiceGatewayStatus {
  configured: boolean;
  availability: 'AVAILABLE' | 'NOT_CONFIGURED' | 'AI_KILL_SWITCH';
  missingEnvVars: string[];
  liveModel: string;
  textModel: string;
  ttsModel: string;
  wsPath: string;
  message: string;
  /** Set when the last text call fell back to a lighter model (primary busy / rate-limited). */
  textModelNote?: { primary: string; used: string; fellBack: boolean; reason: string | null; at: string } | null;
}

export interface ConnectedBankSummary {
  id: TenantId;
  name: string;
  shortName: string;
  status: 'LIVE' | 'PARTNER_LINKED';
  syntheticHubCity: string;
  syntheticCoords: { lat: number; lng: number };
  transactionCount: number;
  flaggedCount: number;
}

// --- Provenance & Governance ---

export type ProvenanceTier =
  | 'OBSERVED'
  | 'PARTNER_ATTESTED'
  | 'INFERRED'
  | 'UNKNOWN_BOUNDARY';

export type RiskDisposition = 'ALLOW' | 'REVIEW' | 'HOLD_RECOMMENDED';

export type Severity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export type TenantId =
  | 'tenant-velora-demo'
  | 'tenant-northstar-demo'
  | 'tenant-orbis-demo';

export type BankScope = 'ALL_AUTHORIZED' | TenantId;

export interface RiskHotspotRecord {
  id: string;
  bankId: TenantId;
  bankName: string;
  bankShortName: string;
  locationLabel: string;
  coords: { lat: number; lng: number };
  isInstitutionHub: boolean;
  severity: Severity | 'NORMAL';
  activeAlertCount: number;
  relatedCaseId?: string;
  relatedTransactionId?: string;
  latestActivitySummary: string;
  latestTimestamp: string;
}

export interface RiskSignalArc {
  id: string;
  fromCoords: { lat: number; lng: number };
  toCoords: { lat: number; lng: number };
  fromLabel: string;
  toLabel: string;
  bankId: TenantId;
  severity: 'HIGH_RISK' | 'REVIEW' | 'VERIFIED_REL' | 'INFERRED' | 'BOUNDARY';
  provenance: ProvenanceTier;
  relatedCaseId?: string;
  relatedTransactionId?: string;
  label: string;
}

export type ActorRole =
  | 'ANALYST'
  | 'APPROVER'
  | 'AUDITOR'
  | 'LAWFUL_OVERSIGHT';

export interface ActorContext {
  actorId: string;
  displayName: string;
  role: ActorRole;
  tenantId: TenantId;
  bankName: string;
  lawfulRequestId?: string;
}

export type TruthStageId =
  | 'OBSERVATION'
  | 'RISK_ASSESSMENT'
  | 'ACTION_PROPOSAL'
  | 'APPROVAL'
  | 'CONNECTOR_REQUEST'
  | 'EXECUTION_RECEIPT'
  | 'EXTERNAL_FINALITY';

export interface TruthStageStatus {
  stage: TruthStageId;
  label: string;
  reached: boolean;
  detail: string;
  timestamp?: string;
}

// --- Core Entities ---

export interface TransactionRecord {
  id: string;
  evidenceId: string;
  tenantId: TenantId;
  bankName: string;
  customerId: string;
  accountId: string;
  maskedAccount: string;
  opaqueAccountToken: string;
  counterpartyName: string;
  counterpartyBankId: TenantId | 'external-unknown';
  counterpartyBankName: string;
  counterpartyMasked: string;
  counterpartyOpaqueToken: string;
  channel: 'IMPS' | 'UPI' | 'NEFT' | 'RTGS' | 'CARD';
  amount: MoneyINR;
  timestamp: string;
  paymentStatus: PaymentStatus;
  riskDisposition: RiskDisposition;
  riskScore: number;
  triggeredRules: string[];
  category: 'ORDINARY' | 'BENIGN_UNUSUAL' | 'TARGET_INTENT' | 'CROSS_BANK_HOP';
  memo: string;
  isNegativeControl?: boolean;
  scenarioCode?: string;
  deviceId?: string;
  geoCity?: string;
}

export interface AuxiliaryEvent {
  id: string;
  evidenceId: string;
  tenantId: TenantId;
  customerId: string;
  accountId: string;
  group: 'SECURITY' | 'BENEFICIARY' | 'OPERATIONAL';
  eventType:
    | 'NEW_DEVICE_LOGIN'
    | 'LOGIN_GEO_ANOMALY'
    | 'OTP_CHALLENGE_ISSUED'
    | 'SESSION_TOKEN_REFRESH'
    | 'NEW_BENEFICIARY_ADDED'
    | 'BENEFICIARY_LIMIT_RAISED'
    | 'CUSTOMER_CALLBACK_LOG'
    | 'LATE_SETTLEMENT_NOTICE'
    | 'RULE_POLICY_SNAPSHOT';
  timestamp: string;
  summary: string;
  metadata: Record<string, string | number | boolean>;
}

export interface AlertRecord {
  id: string;
  dedupeKey: string;
  tenantId: TenantId;
  caseId: string;
  customerId: string;
  accountId: string;
  maskedAccount: string;
  severity: Severity;
  disposition: RiskDisposition;
  title: string;
  summary: string;
  windowOutflow: MoneyINR;
  intentCount: number;
  triggeredRules: string[];
  evidenceIds: string[];
  createdAt: string;
  acknowledged: boolean;
  scenarioCode: string;
}

export type SpecialistAgentId =
  | 'A01'
  | 'A02'
  | 'A03'
  | 'A04'
  | 'A05'
  | 'A06'
  | 'A07'
  | 'A08'
  | 'A09'
  | 'A10';

export interface AgentTaskRecord {
  agentId: SpecialistAgentId;
  name: string;
  scope: 'PURE' | 'SCOPED' | 'MODEL';
  status: AgentTaskStatus;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  summary: string;
  findings: string[];
  citedEvidenceIds: string[];
  strippedFabricatedIds?: string[];
  usedModel: boolean;
  isCounterevidence?: boolean;
}

export interface FundGraphNode {
  /** Strictly keyed by bankId::opaqueAccountToken, NEVER masked suffix */
  nodeKey: string;
  bankId: TenantId | 'external-unknown';
  bankName: string;
  opaqueAccountToken: string;
  maskedLabel: string;
  holderLabel: string;
  role: 'SOURCE' | 'INTERMEDIARY' | 'MULE_SUSPECT' | 'BENEFICIARY' | 'UNKNOWN_BOUNDARY';
  provenance: ProvenanceTier;
  hopDistance: number;
  totalInflow: MoneyINR;
  totalOutflow: MoneyINR;
  suffixCollisionGroup?: string;
}

export interface FundGraphEdge {
  id: string;
  evidenceId: string;
  fromNodeKey: string;
  toNodeKey: string;
  amount: MoneyINR;
  timestamp: string;
  channel: string;
  provenance: ProvenanceTier;
  paymentStatus: PaymentStatus;
  hopIndex: number;
  note: string;
}

export interface FundGraphSnapshot {
  caseId: string;
  maxHops: number;
  maxEdges: number;
  truncated: boolean;
  nodes: FundGraphNode[];
  edges: FundGraphEdge[];
  observedTotal: MoneyINR;
  partnerAttestedTotal: MoneyINR;
  inferredTotal: MoneyINR;
  unknownBoundaryCount: number;
  lawfulOversightActive: boolean;
}

export type ActionType =
  | 'HOLD_PAYMENT'
  | 'FREEZE_BENEFICIARY'
  | 'STEP_UP_CHALLENGE'
  | 'ESCALATE_TIER2';

export interface FinancialActionProposal {
  id: string;
  caseId: string;
  tenantId: TenantId;
  actionType: ActionType;
  targetTransactionId?: string;
  targetAccountMasked: string;
  amount?: MoneyINR;
  rationale: string;
  citedEvidenceIds: string[];
  status: FinancialActionStatus;
  proposerId: string;
  proposerName: string;
  approverId?: string;
  approverName?: string;
  actionExecutionKey: string;
  revision: number;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
  policyNote: string;
  executionMode: 'SIMULATED_EXECUTION';
  receiptId?: string;
  failureReason?: string;
}

export interface ExecutionReceipt {
  id: string;
  actionId: string;
  caseId: string;
  tenantId: TenantId;
  actionExecutionKey: string;
  actionType: ActionType;
  targetTransactionId?: string;
  previousPaymentStatus?: PaymentStatus;
  resultingPaymentStatus?: PaymentStatus;
  bankConnectorRef: string;
  executionMode: 'SIMULATED_EXECUTION';
  status: 'ACKNOWLEDGED' | 'FAILED' | 'EXECUTION_UNKNOWN';
  executedAt: string;
  connectorLatencyMs: number;
  message: string;
}

export interface CustomerMessage {
  id: string;
  direction: 'OUTBOUND_DRAFT' | 'OUTBOUND_SENT' | 'INBOUND_UNVERIFIED' | 'TRUSTED_APP_STEP_UP';
  channel: 'SMS_SANDBOX' | 'WHATSAPP_SANDBOX' | 'EMAIL_SANDBOX' | 'TRUSTED_BANK_APP';
  text: string;
  timestamp: string;
  verificationImpact: string;
}

export interface CustomerVerificationRecord {
  caseId: string;
  tenantId: TenantId;
  customerId: string;
  customerName: string;
  maskedPhone: string;
  status: CustomerVerificationStatus;
  draftText: string;
  messages: CustomerMessage[];
  lastUpdatedAt: string;
  note: string;
}

export interface AnalyzedDocumentRecord {
  id: string;
  evidenceId: string;
  caseId: string;
  tenantId: TenantId;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  uploadedAt: string;
  uploadedBy: string;
  summary: string;
  keyPoints: string[];
  extractedEntities: Array<{
    entityType: string;
    value: string;
    context: string;
    riskFlag: 'NONE' | 'WATCH' | 'HIGH';
  }>;
  extractedTextPreview: string;
  qaHistory: Array<{
    question: string;
    answer: string;
    groundedCitations: string[];
    askedAt: string;
  }>;
  modelUsed: string;
}

export interface CaseRecord {
  id: string;
  displayCode: string;
  tenantId: TenantId;
  bankName: string;
  customerId: string;
  customerName: string;
  accountId: string;
  maskedAccount: string;
  opaqueAccountToken: string;
  title: string;
  scenarioCode: string;
  severity: Severity;
  status: CaseStatus;
  disposition: RiskDisposition;
  totalObservedExposure: MoneyINR;
  createdAt: string;
  updatedAt: string;
  evidenceIds: string[];
  supervisorSynthesis: string;
  counterevidenceHighlight: string;
  agentTasks: AgentTaskRecord[];
  orchestrationBudget: {
    maxConcurrentModelTasks: number;
    maxModelCallsPerCase: number;
    modelCallsUsed: number;
    maxAgentTasksPerCase: number;
    agentTasksRun: number;
  };
  truthChain: TruthStageStatus[];
  reopenHistory: Array<{ reason: string; actorName: string; timestamp: string }>;
}

export interface TenantRiskPolicy {
  tenantId: TenantId;
  windowMinutes: number;
  outflowThresholdPaise: string;
  minTransferIntents: number;
  newBeneficiaryWindowMinutes: number;
  newDeviceWindowMinutes: number;
  requireFourEyesApproval: boolean;
  actionExpiryMinutes: number;
  aiKillSwitch: boolean;
  maxModelCallsPerCase: number;
  maxConcurrentModelTasks: number;
}

export interface AuditLogEntry {
  id: string;
  seq: number;
  tenantId: TenantId;
  actorId: string;
  actorName: string;
  actorRole: ActorRole;
  eventType: string;
  entityType: 'TRANSACTION' | 'ALERT' | 'CASE' | 'ACTION' | 'RECEIPT' | 'CUSTOMER' | 'DOCUMENT' | 'POLICY' | 'STRESS_RUN' | 'ACCESS';
  entityId: string;
  summary: string;
  timestamp: string;
  prevHash: string;
  entryHash: string;
}

export interface LatencyClocks {
  detectionMs: number;
  orchestrationMs: number;
  voiceTtfbMs: number;
  connectorMs: number;
  updatedAt: string;
}

export interface StressRunCheckpoint {
  runId: string;
  status: 'IDLE' | 'RUNNING' | 'CRASHED_SIMULATED' | 'RESUMING' | 'COMPLETED';
  totalTargetEvents: number;
  processedEvents: number;
  lastCheckpointChunk: number;
  totalChunks: number;
  flaggedCount: number;
  uniqueHoldsProposed: number;
  duplicateHoldsPrevented: number;
  geminiCallsMade: number;
  eventsPerSec: number;
  totalVolumePaise: string;
  startedAt?: string;
  completedAt?: string;
  crashSimulatedAtChunk?: number;
}

export interface ScenarioDescriptor {
  code: string;
  name: string;
  tier: 'P0' | 'P1' | 'TYPOLOGY';
  category: string;
  description: string;
  expectedDisposition: RiskDisposition;
}

export interface WorkspaceSnapshot {
  actor: ActorContext;
  activeScenarioId: string;
  scenarioTier: 'P0' | 'P1';
  authorizedBanks: TenantId[];
  activeBankScope: BankScope;
  financialTransactionCount: number;
  auxiliaryEventCount: number;
  connectedBanks: ConnectedBankSummary[];
  riskHotspots: RiskHotspotRecord[];
  riskSignalArcs: RiskSignalArc[];
  transactions: TransactionRecord[];
  partnerFeedTransactions: TransactionRecord[];
  auxiliaryEvents: AuxiliaryEvent[];
  alerts: AlertRecord[];
  cases: CaseRecord[];
  actions: FinancialActionProposal[];
  receipts: ExecutionReceipt[];
  customerVerifications: Record<string, CustomerVerificationRecord>;
  documents: AnalyzedDocumentRecord[];
  policy: TenantRiskPolicy;
  clocks: LatencyClocks;
  stressRun: StressRunCheckpoint;
  auditLogs: AuditLogEntry[];
  shiftBrief: {
    text: string;
    generatedAt: string;
    source: 'GEMINI' | 'DETERMINISTIC';
  };
  geminiAvailable: boolean;
  voiceStatus: VoiceGatewayStatus;
}
