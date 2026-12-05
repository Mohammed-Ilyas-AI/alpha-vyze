/**
 * In-memory repository adapter (Phase 3). Phase 4 adds a MongoDB adapter with the same contract.
 */
import { computeAuditHash } from '../../../src/domain/evidenceGuard.ts';
import { DEFAULT_VELORA_POLICY } from '../../../src/domain/riskEngine.ts';
import type {
  AlertRecord,
  AnalyzedDocumentRecord,
  AuditLogEntry,
  AuxiliaryEvent,
  CaseRecord,
  CustomerVerificationRecord,
  ExecutionReceipt,
  FinancialActionProposal,
  TenantId,
  TenantRiskPolicy,
  TransactionRecord,
} from '../../../src/domain/types.ts';
import { currentContext } from '../../context/requestContext.ts';
import type {
  AuditDraft,
  AuditRepository,
  ExecutionRequest,
  OutboxRecord,
  PolicyRepository,
  ReadScopeResolver,
  Repositories,
  SequenceRepository,
  ShiftBriefRecord,
  StressRepository,
  StressState,
  TenantDocRepository,
  WorkspaceRepository,
  WorkspaceState,
} from '../../repositories/types.ts';
import { assertSystemContext, DEMO_TENANTS, readableTenantsForContext } from '../tenantGuard.ts';
import { MemoryCollection, TenantWriteForbiddenError } from './memoryCollection.ts';
import { activeTransaction, NoActiveTransactionError } from './unitOfWork.ts';

export const AUDIT_GENESIS_HASH = 'VYZE-GENESIS-20261122';

class MemoryTenantRepository<T extends { tenantId: TenantId }> implements TenantDocRepository<T> {
  constructor(
    protected readonly coll: MemoryCollection<T>,
    protected readonly readable: ReadScopeResolver
  ) {}

  protected readableSet(): Set<TenantId> {
    return new Set(this.readable());
  }
  async get(id: string): Promise<T | null> {
    const doc = this.coll.get(id);
    return doc && this.readableSet().has(doc.tenantId) ? doc : null;
  }
  async locate(id: string): Promise<TenantId | null> {
    currentContext(`${this.coll.name}.locate`);
    return this.coll.get(id)?.tenantId ?? null;
  }
  async listReadable(): Promise<T[]> {
    const set = this.readableSet();
    return this.coll.values().filter((d) => set.has(d.tenantId));
  }
  async listAll(): Promise<T[]> {
    assertSystemContext(`${this.coll.name}.listAll`);
    return [...this.coll.values()];
  }
  async insert(doc: T, position: 'first' | 'last' = 'last'): Promise<T> {
    return this.coll.insert(doc, position);
  }
  async save(doc: T): Promise<T> {
    return this.coll.replace(doc);
  }
  async upsert(doc: T, position: 'first' | 'last' = 'last'): Promise<T> {
    return this.coll.upsert(doc, position);
  }
  async delete(id: string): Promise<void> {
    this.coll.delete(id);
  }
  async replaceAll(docs: T[]): Promise<void> {
    this.coll.replaceAll(docs);
  }
}

const DEFAULT_WORKSPACE: WorkspaceState = {
  activeScenarioId: 'velora-p0-flagship',
  financialTransactionCount: 0,
  extraCrossBankLinks: [],
  scenarioRunCounter: 0,
};

const IDLE_STRESS: StressState = {
  checkpoint: {
    runId: 'STRESS-IDLE',
    status: 'IDLE',
    totalTargetEvents: 1_000_000,
    processedEvents: 0,
    lastCheckpointChunk: 0,
    totalChunks: 100,
    flaggedCount: 0,
    uniqueHoldsProposed: 0,
    duplicateHoldsPrevented: 0,
    geminiCallsMade: 0,
    eventsPerSec: 0,
    totalVolumePaise: '0',
  },
  holdKeys: [],
};

interface Singleton<T> {
  id: string;
  value: T;
}

export interface MemoryDatabase {
  repos: Repositories;
  knownTenants(): TenantId[];
  /** Synchronous scenario lookup used by the read-scope resolver. */
  activeScenarioId(): string;
}

export function createMemoryDatabase(): MemoryDatabase {
  const platform = <T>(d: Singleton<T>) => (void d, null);
  const workspaceColl = new MemoryCollection<Singleton<WorkspaceState>>('workspace', (d) => d.id, platform);
  const stressColl = new MemoryCollection<Singleton<StressState>>('stress', (d) => d.id, platform);

  const activeScenarioId = () => workspaceColl.get('current')?.value.activeScenarioId ?? DEFAULT_WORKSPACE.activeScenarioId;
  const readable: ReadScopeResolver = () => readableTenantsForContext(currentContext('tenant read'), activeScenarioId());

  const byId = <T extends { id: string; tenantId: TenantId }>(name: string) =>
    new MemoryCollection<T>(name, (d) => d.id, (d) => d.tenantId);
  const repo = <T extends { id: string; tenantId: TenantId }>(name: string) =>
    new MemoryTenantRepository<T>(byId<T>(name), readable);

  const workspace: WorkspaceRepository = {
    async get() {
      return workspaceColl.get('current')?.value ?? DEFAULT_WORKSPACE;
    },
    async save(next) {
      assertSystemContext('workspace.save');
      workspaceColl.upsert({ id: 'current', value: next });
    },
  };

  const stress: StressRepository = {
    async get() {
      return stressColl.get('current')?.value ?? IDLE_STRESS;
    },
    async save(state) {
      assertSystemContext('stress.save');
      stressColl.upsert({ id: 'current', value: state });
    },
  };

  // --- receipts: indexed by execution key ---
  const receiptColl = byId<ExecutionReceipt>('receipts');
  const receipts = Object.assign(new MemoryTenantRepository<ExecutionReceipt>(receiptColl, readable), {
    async findByExecutionKey(key: string) {
      const set = new Set(readable());
      return receiptColl.values().find((r) => r.actionExecutionKey === key && set.has(r.tenantId)) ?? null;
    },
  });

  const executionRequests = new MemoryTenantRepository<ExecutionRequest & { id: string }>(
    new MemoryCollection<ExecutionRequest & { id: string }>('executionRequests', (d) => d.key, (d) => d.tenantId),
    readable
  ) as unknown as TenantDocRepository<ExecutionRequest>;

  const outboxColl = byId<OutboxRecord>('outbox');
  const outbox = Object.assign(new MemoryTenantRepository<OutboxRecord>(outboxColl, readable), {
    async nextDue(nowIso: string, key?: string) {
      assertSystemContext('outbox.nextDue');
      const now = new Date(nowIso).getTime();
      return (
        outboxColl
          .values()
          .find(
            (o) =>
              (key ? o.key === key : true) &&
              (o.status === 'PENDING' ||
                (o.status === 'LEASED' && o.leaseUntil !== undefined && new Date(o.leaseUntil).getTime() <= now)) &&
              (key ? true : new Date(o.availableAt).getTime() <= now)
          ) ?? null
      );
    },
  });

  const cvColl = new MemoryCollection<CustomerVerificationRecord>('customerVerifications', (d) => d.caseId, (d) => d.tenantId);
  const briefColl = new MemoryCollection<ShiftBriefRecord>('briefs', (d) => d.tenantId, (d) => d.tenantId);

  // --- audit: per-tenant hash chains, append-only (no update/delete API) ---
  const auditColl = byId<AuditLogEntry>('auditLogs');
  const auditHeads = new Map<TenantId, { seq: number; entryHash: string }>();
  let auditIdCounter = 0;
  const audit: AuditRepository = {
    async append(draft: AuditDraft) {
      return appendAuditSync(draft);
    },
    async listReadable() {
      const set = new Set(readable());
      return auditColl.values().filter((e) => set.has(e.tenantId));
    },
    async headSeq(tenantId) {
      return auditHeads.get(tenantId)?.seq ?? 0;
    },
  };
  function appendAuditSync(draft: AuditDraft): AuditLogEntry {
    const tx = activeTransaction();
    if (!tx) throw new NoActiveTransactionError('auditLogs');
    const tenantId = draft.tenantId;
    const head = auditHeads.get(tenantId);
    const seq = (head?.seq ?? 0) + 1;
    const prevHash = head?.entryHash ?? AUDIT_GENESIS_HASH;
    const timestamp = new Date().toISOString();
    const entryHash = computeAuditHash(
      prevHash,
      `${seq}|${tenantId}|${draft.actor.actorId}|${draft.eventType}|${draft.entityId}|${draft.summary}|${timestamp}`
    );
    const entry: AuditLogEntry = {
      id: `AUD-${String(auditIdCounter + 1).padStart(5, '0')}`,
      seq,
      tenantId,
      actorId: draft.actor.actorId,
      actorName: draft.actor.displayName,
      actorRole: draft.actor.role,
      eventType: draft.eventType,
      entityType: draft.entityType,
      entityId: draft.entityId,
      summary: draft.summary,
      timestamp,
      prevHash,
      entryHash,
    };
    auditColl.insert(entry); // tenant write guard applies here
    auditIdCounter += 1;
    auditHeads.set(tenantId, { seq, entryHash });
    tx.journal(() => {
      auditIdCounter -= 1;
      if (head) auditHeads.set(tenantId, head);
      else auditHeads.delete(tenantId);
    });
    return entry;
  }
  (audit as AuditRepository & { appendSync: typeof appendAuditSync }).appendSync = appendAuditSync;

  // --- policies: one per tenant ---
  const policyColl = new MemoryCollection<TenantRiskPolicy>('policies', (d) => d.tenantId, (d) => d.tenantId);
  const policies: PolicyRepository = {
    async get(tenantId) {
      const ctx = currentContext('policy read');
      if (ctx.kind === 'user' && tenantId !== ctx.actor.tenantId && !readable().includes(tenantId)) {
        throw new TenantWriteForbiddenError('policies', tenantId);
      }
      return policyColl.get(tenantId) ?? { ...DEFAULT_VELORA_POLICY, tenantId };
    },
    async save(policy) {
      return policyColl.upsert(policy);
    },
  };

  // --- sequences: platform counters, never rolled back ---
  const counters = new Map<string, number>();
  const sequences: SequenceRepository = {
    async next(name) {
      currentContext('sequence');
      const n = (counters.get(name) ?? 0) + 1;
      counters.set(name, n);
      return n;
    },
    async reset(names) {
      assertSystemContext('sequences.reset');
      for (const n of names) counters.delete(n);
    },
  };

  const repos: Repositories = {
    workspace,
    transactions: repo<TransactionRecord>('transactions'),
    auxEvents: repo<AuxiliaryEvent>('auxiliaryEvents'),
    alerts: repo<AlertRecord>('alerts'),
    cases: repo<CaseRecord>('cases'),
    actions: repo<FinancialActionProposal>('actions'),
    receipts,
    executionRequests,
    outbox,
    customerVerifications: new MemoryTenantRepository(cvColl, readable),
    documents: repo<AnalyzedDocumentRecord>('documents'),
    briefs: new MemoryTenantRepository(briefColl, readable),
    audit,
    policies,
    stress,
    sequences,
  };

  return {
    repos,
    knownTenants: () => [...DEMO_TENANTS],
    activeScenarioId,
  };
}

/** Synchronous audit append for deferred (rollback-surviving) denial records. */
export function appendAuditDeferred(repos: Repositories, draft: AuditDraft): AuditLogEntry {
  const fn = (repos.audit as AuditRepository & { appendSync?: (d: AuditDraft) => AuditLogEntry }).appendSync;
  if (!fn) throw new Error('Audit repository does not support deferred appends.');
  return fn(draft);
}
