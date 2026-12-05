/**
 * Repository interfaces (repository seam design §5). All methods are async so the Phase 4 MongoDB
 * adapter can implement the same contract.
 *
 * Rules every adapter enforces:
 * 1. Tenant-owned reads return only documents of the tenants readable in the current context
 *    (own tenant, plus scenario federation / unexpired oversight grants; all for system).
 * 2. Writes happen inside UnitOfWork.run(). A user context may write only its own tenant;
 *    cross-tenant writes and platform writes need a system context.
 * 3. No method accepts a tenant id that widens access. `locate()` reveals only which tenant owns
 *    an id, so services can answer 403 (and audit it) rather than 404, as the API always has.
 */
import type { CrossBankExtraLink } from '../../src/domain/fundGraph.ts';
import type {
  ActionType,
  ActorContext,
  AlertRecord,
  AnalyzedDocumentRecord,
  AuditLogEntry,
  AuxiliaryEvent,
  CaseRecord,
  CustomerVerificationRecord,
  ExecutionReceipt,
  FinancialActionProposal,
  SpecialistAgentId,
  StressRunCheckpoint,
  TenantId,
  TenantRiskPolicy,
  TransactionRecord,
  WorkspaceSnapshot,
} from '../../src/domain/types.ts';

export interface TenantDocRepository<T> {
  get(id: string): Promise<T | null>;
  locate(id: string): Promise<TenantId | null>;
  listReadable(): Promise<T[]>;
  /** System context only. */
  listAll(): Promise<T[]>;
  insert(doc: T, position?: 'first' | 'last'): Promise<T>;
  save(doc: T): Promise<T>;
  upsert(doc: T, position?: 'first' | 'last'): Promise<T>;
  delete(id: string): Promise<void>;
  /** System context only. */
  replaceAll(docs: T[]): Promise<void>;
}

export interface WorkspaceState {
  activeScenarioId: string;
  financialTransactionCount: number;
  extraCrossBankLinks: CrossBankExtraLink[];
  scenarioRunCounter: number;
}

export interface WorkspaceRepository {
  get(): Promise<WorkspaceState>;
  /** System context only. */
  save(next: WorkspaceState): Promise<void>;
}

export interface ShiftBriefRecord {
  tenantId: TenantId;
  /** SCENARIO_DEFAULT briefs follow executed holds; REFRESHED briefs are left as generated. */
  kind: 'SCENARIO_DEFAULT' | 'REFRESHED';
  brief: WorkspaceSnapshot['shiftBrief'];
}

export type ExecutionRequestStatus =
  | 'PENDING'
  | 'DISPATCHING'
  | 'ACKNOWLEDGED'
  | 'FAILED'
  | 'EXECUTION_UNKNOWN'
  | 'MANUAL_REVIEW';

/** ADR 0001 §3a: written in T1 with the approval; the dispatcher owns it afterwards. */
export interface ExecutionRequest {
  key: string; // actionExecutionKey (idempotency key, also sent to the bank)
  tenantId: TenantId;
  actionId: string;
  caseId: string;
  actionType: ActionType;
  targetTransactionId?: string;
  targetAccountMasked: string;
  status: ExecutionRequestStatus;
  attempts: number;
  requestedBy: ActorContext;
  requestedAt: string;
  updatedAt: string;
  receiptId?: string;
  failure?: { code: string; message: string; statusCode: number };
  /** Set when the legacy /execute status adapter has reported the outcome to a caller once. */
  reportedAt?: string;
}

export interface OutboxRecord {
  id: string;
  tenantId: TenantId;
  type: 'EXECUTE_ACTION';
  key: string;
  status: 'PENDING' | 'LEASED' | 'DONE' | 'DEAD';
  attempts: number;
  availableAt: string;
  leaseOwner?: string;
  leaseUntil?: string;
  createdAt: string;
  lastError?: string;
}

export interface AuditDraft {
  actor: ActorContext;
  eventType: string;
  entityType: AuditLogEntry['entityType'];
  entityId: string;
  summary: string;
  tenantId: TenantId;
}

export interface AuditRepository {
  append(draft: AuditDraft): Promise<AuditLogEntry>;
  listReadable(): Promise<AuditLogEntry[]>;
  headSeq(tenantId: TenantId): Promise<number>;
}

export interface PolicyRepository {
  /** The ACTIVE version's policy (or the default when the tenant has none yet). */
  get(tenantId: TenantId): Promise<TenantRiskPolicy>;
  /** Appends a new version and makes it the only active one. Earlier versions are kept. */
  save(policy: TenantRiskPolicy): Promise<TenantRiskPolicy>;
  /** Every version of a readable tenant's policy, oldest first. */
  history(tenantId: TenantId): Promise<PolicyVersionRecord[]>;
}

// ------------------------------------------------------------------ Phase 4 records (ADR 0001 §3)

/** A bank (tenant) registered on the platform. One per tenant; id === tenantId. */
export interface InstitutionRecord {
  id: TenantId;
  tenantId: TenantId;
  legalName: string;
  shortName: string;
  kind: 'BANK';
  country: 'IN';
  status: 'ACTIVE' | 'SUSPENDED';
  createdAt: string;
}

/** One orchestrated investigation of a case. */
export interface InvestigationRunRecord {
  id: string;
  tenantId: TenantId;
  caseId: string;
  scenarioRunId: string;
  /** Canonical userId of the person who started the run. */
  startedBy: string;
  modelUsed: string;
  usedRealModel: boolean;
  elapsedMs: number;
  startedAt: string;
  completedAt: string;
  status: 'COMPLETED';
  agentIds: SpecialistAgentId[];
  findingIds: string[];
}

/** Immutable output of one specialist agent in one run (never updated or deleted). */
export interface AgentFindingRecord {
  id: string; // `${runId}:${agentId}`
  tenantId: TenantId;
  runId: string;
  caseId: string;
  agentId: SpecialistAgentId;
  agentName: string;
  summary: string;
  findings: string[];
  citedEvidenceIds: string[];
  strippedFabricatedIds: string[];
  usedModel: boolean;
  createdAt: string;
}

/** Immutable record of one human approval (unique per tenant, scenario run and action). */
export interface ApprovalRecord {
  id: string; // `${scenarioRunId}:${actionId}`
  tenantId: TenantId;
  scenarioRunId: string;
  actionId: string;
  caseId: string;
  actionType: ActionType;
  proposerId: string;
  approverId: string;
  approverRole: ActorContext['role'];
  actionExecutionKey: string;
  approvedRevision: number;
  approvedAt: string;
}

/** One version of a tenant's risk policy. Exactly one version per tenant is active. */
export interface PolicyVersionRecord {
  id: string; // `${tenantId}:v${version}`
  tenantId: TenantId;
  version: number;
  active: boolean;
  policy: TenantRiskPolicy;
  createdBy: string;
  createdAt: string;
  supersededAt?: string;
}

/** One fixture load / replay of the workspace (RUN-xxxx). */
export interface ScenarioRunRecord {
  id: string; // RUN-xxxx
  tenantId: TenantId; // the scenario's primary (owning) tenant
  scenarioId: string;
  runNumber: number;
  startedBy: string;
  /** sha256 over the canonical fixture (transactions + auxiliary events). */
  fixtureHash: string;
  financialTransactionCount: number;
  auxiliaryEventCount: number;
  alertCount: number;
  caseCount: number;
  loadedAt: string;
}

/** Durable checkpoint of one processed stress/replay chunk (upserted on replay). */
export interface ReplayCheckpointRecord {
  id: string; // `${runId}:${chunk}`
  tenantId: TenantId;
  runId: string;
  chunk: number;
  processedEvents: number;
  flaggedCount: number;
  uniqueHoldsProposed: number;
  duplicateHoldsPrevented: number;
  totalVolumePaise: string;
  replayed: boolean;
  recordedAt: string;
}

/** Insert-only repository: no save, upsert, delete or replaceAll (immutable records). */
export interface AppendOnlyRepository<T> {
  get(id: string): Promise<T | null>;
  listReadable(): Promise<T[]>;
  insert(doc: T): Promise<T>;
}

export interface StressState {
  checkpoint: StressRunCheckpoint;
  holdKeys: string[];
}

export interface StressRepository {
  get(): Promise<StressState>;
  /** System context only. */
  save(state: StressState): Promise<void>;
}

export interface SequenceRepository {
  /** Monotonic, not rolled back (gaps are allowed, as with database counters). */
  next(name: string): Promise<number>;
  /** System context only. */
  reset(names: string[]): Promise<void>;
}

export interface Repositories {
  workspace: WorkspaceRepository;
  transactions: TenantDocRepository<TransactionRecord>;
  auxEvents: TenantDocRepository<AuxiliaryEvent>;
  alerts: TenantDocRepository<AlertRecord>;
  cases: TenantDocRepository<CaseRecord>;
  actions: TenantDocRepository<FinancialActionProposal>;
  receipts: TenantDocRepository<ExecutionReceipt> & {
    findByExecutionKey(key: string): Promise<ExecutionReceipt | null>;
  };
  executionRequests: TenantDocRepository<ExecutionRequest>;
  outbox: TenantDocRepository<OutboxRecord> & {
    /** System context only: the oldest due PENDING record, or the one for `key`. */
    nextDue(nowIso: string, key?: string): Promise<OutboxRecord | null>;
  };
  customerVerifications: TenantDocRepository<CustomerVerificationRecord>;
  documents: TenantDocRepository<AnalyzedDocumentRecord>;
  briefs: TenantDocRepository<ShiftBriefRecord>;
  audit: AuditRepository;
  policies: PolicyRepository;
  stress: StressRepository;
  sequences: SequenceRepository;
  institutions: TenantDocRepository<InstitutionRecord>;
  investigationRuns: TenantDocRepository<InvestigationRunRecord>;
  agentFindings: AppendOnlyRepository<AgentFindingRecord> & {
    listByRun(runId: string): Promise<AgentFindingRecord[]>;
  };
  approvals: AppendOnlyRepository<ApprovalRecord> & {
    findByAction(scenarioRunId: string, actionId: string): Promise<ApprovalRecord | null>;
  };
  scenarioRuns: AppendOnlyRepository<ScenarioRunRecord> & {
    /** System context only. */
    listAll(): Promise<ScenarioRunRecord[]>;
  };
  replayCheckpoints: TenantDocRepository<ReplayCheckpointRecord> & {
    listByRun(runId: string): Promise<ReplayCheckpointRecord[]>;
  };
}

/** RUN-xxxx id of the workspace's current scenario run. */
export function scenarioRunIdFor(counter: number): string {
  return `RUN-${String(counter).padStart(4, '0')}`;
}

/** Computes the tenants readable in the current context (depends on scenario + grants). */
export type ReadScopeResolver = () => TenantId[];
