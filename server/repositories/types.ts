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
  get(tenantId: TenantId): Promise<TenantRiskPolicy>;
  save(policy: TenantRiskPolicy): Promise<TenantRiskPolicy>;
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
}

/** Computes the tenants readable in the current context (depends on scenario + grants). */
export type ReadScopeResolver = () => TenantId[];
