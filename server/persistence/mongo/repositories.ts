/**
 * MongoDB repository adapter (Phase 4). Implements the same contract as the memory adapter
 * (server/repositories/types.ts); tests/helpers/persistenceContract.ts and the golden fixture
 * oracle run against both.
 *
 * Every read and write goes through a guarded Mongoose model (tenantGuardPlugin.ts) and, inside
 * a unit of work, through that transaction's session. The repositories add the same explicit
 * write checks as the memory adapter (defence in depth), so both adapters fail the same way.
 */
import type { Connection } from 'mongoose';

import { computeAuditHash } from '../../../src/domain/evidenceGuard.ts';
import { DEFAULT_VAIGAI_POLICY } from '../../../src/domain/riskEngine.ts';
import { DomainConflictError } from '../../../src/domain/stateMachines.ts';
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
import { currentContext, maybeCurrentContext, withSystemContext, type ExecutionContext } from '../../context/requestContext.ts';
import type { QuotaStore } from '../../quota.ts';
import type {
  AgentFindingRecord,
  AppendOnlyRepository,
  ApprovalRecord,
  AuditDraft,
  AuditRepository,
  ExecutionRequest,
  InstitutionRecord,
  InvestigationRunRecord,
  OutboxRecord,
  PolicyRepository,
  PolicyVersionRecord,
  ReplayCheckpointRecord,
  Repositories,
  ScenarioRunRecord,
  SequenceRepository,
  ShiftBriefRecord,
  StressRepository,
  StressState,
  TenantDocRepository,
  WorkspaceRepository,
  WorkspaceState,
} from '../../repositories/types.ts';
import type { Database } from '../database.ts';
import { AUDIT_GENESIS_HASH } from '../memory/memoryRepositories.ts';
import { TenantWriteForbiddenError } from '../memory/memoryCollection.ts';
import { assertSystemContext, DEMO_TENANTS, readableTenantsForContext } from '../tenantGuard.ts';
import { activeTransaction, NoActiveTransactionError } from '../transaction.ts';
import { PROJECTIONS, plain, validatePayload } from './codec.ts';
import { closeConnection, openConnection, type MongoConnectionOptions } from './connection.ts';
import { buildModels, type CollectionName, type EnvelopeModel, type VyzeModels } from './schemas.ts';
import { nextDetached, nextInTransaction, resetDetached } from './system/counters.ts';
import { mongoHealth, type MongoHealth } from './system/health.ts';
import { ensureCollectionsAndIndexes, validateIndexes, type IndexReport } from './system/indexes.ts';
import { migrationStatus } from './system/migrations.ts';
import { locateTenant } from './system/locate.ts';
import { MongoTx, MongoUnitOfWork } from './unitOfWork.ts';

type Rec = Record<string, unknown>;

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

function session() {
  const tx = activeTransaction();
  return tx instanceof MongoTx ? tx.session : undefined;
}

function requireTx(collection: string): MongoTx {
  const tx = activeTransaction();
  if (!(tx instanceof MongoTx)) throw new NoActiveTransactionError(collection);
  return tx;
}

function assertWritable(tx: MongoTx, collection: string, tenantId: TenantId): void {
  if (tx.context.kind === 'user' && !tx.lockedTenants.has(tenantId)) {
    throw new TenantWriteForbiddenError(collection, tenantId);
  }
}

function isDuplicate(err: unknown): boolean {
  const e = err as { code?: number; writeErrors?: Array<{ code?: number }> } | null;
  return Boolean(e && (e.code === 11000 || e.writeErrors?.some((w) => w.code === 11000)));
}

function rethrow(err: unknown, collection: string, key: string): never {
  if (isDuplicate(err)) throw new DomainConflictError('DUPLICATE_KEY', `${collection}: ${key} already exists.`, 409);
  throw err;
}

/** `$set` the defined projections, `$unset` the undefined ones. */
function setUnset(fields: Rec): { $set: Rec; $unset?: Rec } {
  const $set: Rec = {};
  const $unset: Rec = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) $unset[k] = 1;
    else $set[k] = v;
  }
  return Object.keys($unset).length ? { $set, $unset } : { $set };
}

/** Per-collection insertion order (memory-adapter parity), seeded from the database at open. */
class OrderCounters {
  private hi = new Map<string, number>();
  private lo = new Map<string, number>();
  seed(name: string, hi: number, lo: number) {
    this.hi.set(name, hi);
    this.lo.set(name, lo);
  }
  next(name: string, position: 'first' | 'last'): number {
    if (position === 'first') {
      const v = (this.lo.get(name) ?? 0) - 1;
      this.lo.set(name, v);
      return v;
    }
    const v = (this.hi.get(name) ?? 0) + 1;
    this.hi.set(name, v);
    return v;
  }
}

class MongoTenantRepository<T extends { tenantId: TenantId }> implements TenantDocRepository<T> {
  constructor(
    protected readonly name: CollectionName,
    protected readonly model: EnvelopeModel,
    protected readonly keyOf: (doc: T) => string,
    protected readonly order: OrderCounters
  ) {}

  protected envelope(doc: T, position: 'first' | 'last'): Rec {
    validatePayload(this.name, doc as unknown as Rec, doc.tenantId);
    const d = plain(doc) as unknown as Rec;
    const projected = Object.fromEntries(Object.entries(PROJECTIONS[this.name](d)).filter(([, v]) => v !== undefined));
    return {
      key: this.keyOf(doc),
      tenantId: doc.tenantId,
      _ord: this.order.next(this.name, position),
      _live: true,
      doc: d,
      ...projected,
    };
  }

  protected async findDocs(filter: Rec, sort: Rec = { _ord: 1 }): Promise<T[]> {
    const rows = await this.model.find({ ...filter, _live: true }, { doc: 1, _id: 0 }, { session: session(), sort }).lean();
    return rows.map((r) => r.doc as T);
  }

  async get(id: string): Promise<T | null> {
    const row = await this.model.findOne({ key: id, _live: true }, { doc: 1, _id: 0 }, { session: session() }).lean();
    return (row?.doc as T | undefined) ?? null;
  }
  async locate(id: string): Promise<TenantId | null> {
    return locateTenant(this.model, id, session());
  }
  async listReadable(): Promise<T[]> {
    return this.findDocs({});
  }
  async listAll(): Promise<T[]> {
    assertSystemContext(`${this.name}.listAll`);
    return this.findDocs({});
  }
  async insert(doc: T, position: 'first' | 'last' = 'last'): Promise<T> {
    const tx = requireTx(this.name);
    assertWritable(tx, this.name, doc.tenantId);
    try {
      await this.model.create([this.envelope(doc, position)], { session: tx.session });
    } catch (err) {
      rethrow(err, this.name, this.keyOf(doc));
    }
    return doc;
  }
  async save(doc: T): Promise<T> {
    const tx = requireTx(this.name);
    assertWritable(tx, this.name, doc.tenantId);
    validatePayload(this.name, doc as unknown as Rec, doc.tenantId);
    const key = this.keyOf(doc);
    const d = plain(doc) as unknown as Rec;
    const update = setUnset({ doc: d, ...PROJECTIONS[this.name](d) });
    const res = await this.model
      .updateOne({ key, _live: true }, update, { session: tx.session, runValidators: true })
      .catch((err: unknown) => rethrow(err, this.name, key));
    if (res.matchedCount === 0) {
      const owner = await locateTenant(this.model, key, tx.session);
      if (owner && owner !== doc.tenantId) throw new TenantWriteForbiddenError(this.name, owner);
      throw new DomainConflictError('NOT_FOUND', `${this.name}: ${key} does not exist.`, 404);
    }
    return doc;
  }
  async upsert(doc: T, position: 'first' | 'last' = 'last'): Promise<T> {
    const tx = requireTx(this.name);
    const owner = await locateTenant(this.model, this.keyOf(doc), tx.session);
    return owner ? this.save(doc) : this.insert(doc, position);
  }
  /** Soft delete: the record is superseded, never removed. */
  async delete(id: string): Promise<void> {
    const tx = requireTx(this.name);
    const owner = await locateTenant(this.model, id, tx.session);
    if (!owner) return;
    assertWritable(tx, this.name, owner);
    await this.model.updateOne(
      { key: id, _live: true, tenantId: owner },
      { $unset: { _live: 1 }, $set: { _supersededAt: new Date().toISOString() } },
      { session: tx.session }
    );
  }
  /** System only: supersedes every live record and inserts the new set (history is kept). */
  async replaceAll(docs: T[]): Promise<void> {
    const tx = requireTx(this.name);
    if (tx.context.kind !== 'system') throw new TenantWriteForbiddenError(this.name, null);
    await this.model.updateMany(
      { _live: true },
      { $unset: { _live: 1 }, $set: { _supersededAt: new Date().toISOString() } },
      { session: tx.session }
    );
    const byKey = new Map<string, T>();
    for (const d of docs) byKey.set(this.keyOf(d), d);
    if (byKey.size === 0) return;
    const firstSeen: string[] = [];
    const seen = new Set<string>();
    for (const d of docs) {
      const k = this.keyOf(d);
      if (!seen.has(k)) {
        seen.add(k);
        firstSeen.push(k);
      }
    }
    const envelopes = firstSeen.map((k) => this.envelope(byKey.get(k) as T, 'last'));
    try {
      await this.model.insertMany(envelopes, { session: tx.session, ordered: true, lean: true });
    } catch (err) {
      rethrow(err, this.name, 'replaceAll');
    }
  }
}

class MongoAppendOnlyRepository<T extends { tenantId: TenantId }> implements AppendOnlyRepository<T> {
  protected readonly inner: MongoTenantRepository<T>;
  constructor(name: CollectionName, model: EnvelopeModel, keyOf: (doc: T) => string, order: OrderCounters) {
    this.inner = new MongoTenantRepository(name, model, keyOf, order);
  }
  get(id: string) {
    return this.inner.get(id);
  }
  listReadable() {
    return this.inner.listReadable();
  }
  insert(doc: T) {
    return this.inner.insert(doc);
  }
  protected find(filter: Rec, sort?: Rec) {
    return (this.inner as unknown as { findDocs(f: Rec, s?: Rec): Promise<T[]> }).findDocs(filter, sort);
  }
}

/** Platform singleton documents (workspace, stress state): system writes only. */
class MongoSingleton<T> {
  constructor(
    private readonly name: CollectionName,
    private readonly model: EnvelopeModel,
    private readonly fallback: T
  ) {}
  async get(): Promise<T> {
    const row = await this.model.findOne({ key: 'current', _live: true }, { doc: 1, _id: 0 }, { session: session() }).lean();
    return (row?.doc as T | undefined) ?? this.fallback;
  }
  async save(next: T): Promise<MongoTx> {
    assertSystemContext(`${this.name}.save`);
    const tx = requireTx(this.name);
    validatePayload(this.name, next as unknown as Rec, null);
    await this.model.updateOne(
      { key: 'current' },
      { $set: { doc: plain(next), _live: true }, $setOnInsert: { _ord: 0 } },
      { upsert: true, session: tx.session }
    );
    return tx;
  }
}

class MongoQuotaStore implements QuotaStore {
  constructor(private readonly model: EnvelopeModel) {}
  async hit(quota: string, key: string, windowStartMs: number, windowMs: number): Promise<number> {
    const run = async () => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          const doc = await this.model
            .findOneAndUpdate(
              { tenantId: key, quota, windowStart: windowStartMs },
              { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date(windowStartMs + windowMs + 60_000) } },
              { upsert: true, new: true }
            )
            .lean();
          return Number(doc?.count ?? 1);
        } catch (err) {
          if (isDuplicate(err) && attempt < 3) continue; // concurrent first hit in a window
          throw err;
        }
      }
    };
    return maybeCurrentContext() ? run() : withSystemContext('quota-counter', run);
  }
}

export type MongoDatabase = Database & {
  kind: 'mongo';
  conn: Connection;
  models: VyzeModels;
  uow: MongoUnitOfWork;
  indexReport: IndexReport[];
  dbName: string;
  health(): Promise<MongoHealth>;
  /** Read-only: migrations applied and indexes in sync with the schema. */
  schemaCheck(): Promise<{ current: boolean; pending: string[]; indexDrift: string[] }>;
};

export interface MongoDatabaseOptions extends MongoConnectionOptions {
  /**
   * Create collections and synchronise indexes at open (default true: tests and throwaway
   * databases). The server passes false: DDL belongs to the migration user (npm run db -- migrate).
   */
  ensureIndexes?: boolean;
  /**
   * Phase 5: readiness also requires every migration applied and no index drift (read-only
   * checks the application user may run). The server passes true.
   */
  requireMigrations?: boolean;
}

export async function createMongoDatabase(opts: MongoDatabaseOptions): Promise<MongoDatabase> {
  const conn = await openConnection(opts);
  let cachedScenarioId = DEFAULT_WORKSPACE.activeScenarioId;
  const activeScenarioId = (): string => {
    const tx = activeTransaction();
    const local = tx instanceof MongoTx ? tx.locals.get('activeScenarioId') : undefined;
    return typeof local === 'string' ? local : cachedScenarioId;
  };
  const readable = (ctx: ExecutionContext) => readableTenantsForContext(ctx, activeScenarioId());
  const models = buildModels(conn, readable);
  const m = models.envelope;
  const indexReport = opts.ensureIndexes === false ? [] : await ensureCollectionsAndIndexes(conn, models.all);

  const order = new OrderCounters();
  await withSystemContext('mongo-open', async () => {
    for (const [name, model] of Object.entries(m)) {
      const [agg] = await model.aggregate<{ hi: number; lo: number }>([
        { $group: { _id: null, hi: { $max: '$_ord' }, lo: { $min: '$_ord' } } },
      ]);
      order.seed(name, agg?.hi ?? 0, Math.min(0, agg?.lo ?? 0));
    }
    const ws = await m.workspace.findOne({ key: 'current', _live: true }, { doc: 1 }).lean();
    if (ws?.doc) cachedScenarioId = (ws.doc as WorkspaceState).activeScenarioId;
  });

  const repo = <T extends { tenantId: TenantId }>(name: CollectionName, keyOf: (d: T) => string = (d) => (d as unknown as { id: string }).id) =>
    new MongoTenantRepository<T>(name, m[name], keyOf, order);

  // ---- singletons ----
  const workspaceDoc = new MongoSingleton<WorkspaceState>('workspace', m.workspace, DEFAULT_WORKSPACE);
  const workspace: WorkspaceRepository = {
    get: () => workspaceDoc.get(),
    async save(next) {
      const tx = await workspaceDoc.save(next);
      tx.locals.set('activeScenarioId', next.activeScenarioId);
      tx.afterCommit(() => {
        cachedScenarioId = next.activeScenarioId;
      });
    },
  };
  const stressDoc = new MongoSingleton<StressState>('stressState', m.stressState, IDLE_STRESS);
  const stress: StressRepository = {
    get: () => stressDoc.get(),
    async save(state) {
      await stressDoc.save(state);
    },
  };

  // ---- receipts / outbox / requests ----
  const receiptRepo = repo<ExecutionReceipt>('executionReceipts');
  const receipts = Object.assign(receiptRepo, {
    async findByExecutionKey(key: string) {
      const [hit] = await (receiptRepo as unknown as { findDocs(f: Rec): Promise<ExecutionReceipt[]> }).findDocs({ actionExecutionKey: key });
      return hit ?? null;
    },
  });
  const outboxRepo = repo<OutboxRecord>('outbox');
  const outbox = Object.assign(outboxRepo, {
    async nextDue(nowIso: string, key?: string) {
      assertSystemContext('outbox.nextDue');
      const filter: Rec = {
        _live: true,
        $or: [{ status: 'PENDING' }, { status: 'LEASED', leaseUntil: { $lte: nowIso } }],
      };
      if (key) filter.idempotencyKey = key;
      else filter.availableAt = { $lte: nowIso };
      const row = await m.outbox.findOne(filter, { doc: 1, _id: 0 }, { session: session(), sort: { _ord: 1 } }).lean();
      return (row?.doc as OutboxRecord | undefined) ?? null;
    },
  });
  const executionRequests = repo<ExecutionRequest>('executionRequests', (d) => d.key);

  // ---- audit: per-tenant hash chains, append-only ----
  const audit: AuditRepository = {
    async append(draft: AuditDraft) {
      const tx = requireTx('auditEvents');
      assertWritable(tx, 'auditEvents', draft.tenantId);
      const tenantId = draft.tenantId;
      const head = await m.auditEvents
        .findOne({ tenantId }, { seq: 1, entryHash: 1, _id: 0 }, { session: tx.session, sort: { seq: -1 } })
        .lean();
      const seq = Number(head?.seq ?? 0) + 1;
      const prevHash = (head?.entryHash as string | undefined) ?? AUDIT_GENESIS_HASH;
      const timestamp = new Date().toISOString();
      const entryHash = computeAuditHash(
        prevHash,
        `${seq}|${tenantId}|${draft.actor.actorId}|${draft.eventType}|${draft.entityId}|${draft.summary}|${timestamp}`
      );
      const n = await nextInTransaction(models.raw.counters, 'AUD', tx.session);
      const entry: AuditLogEntry = {
        id: `AUD-${String(n).padStart(5, '0')}`,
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
      const env = {
        key: entry.id,
        tenantId,
        // The transactional AUD counter, not the per-process OrderCounters: concurrent writers in
        // other processes conflict on it, so commit order == _ord order across instances.
        _ord: n,
        _live: true,
        doc: plain(entry),
        ...PROJECTIONS.auditEvents(entry as unknown as Rec),
      };
      validatePayload('auditEvents', entry as unknown as Rec, tenantId);
      try {
        await m.auditEvents.create([env], { session: tx.session });
      } catch (err) {
        if (isDuplicate(err)) {
          throw new DomainConflictError('AUDIT_CHAIN_CONFLICT', `auditEvents: ${tenantId}#${seq} was appended concurrently.`, 409);
        }
        throw err;
      }
      return entry;
    },
    async listReadable() {
      const rows = await m.auditEvents.find({}, { doc: 1, _id: 0 }, { session: session(), sort: { _ord: 1 } }).lean();
      return rows.map((r) => r.doc as AuditLogEntry);
    },
    async headSeq(tenantId) {
      const head = await m.auditEvents.findOne({ tenantId }, { seq: 1, _id: 0 }, { session: session(), sort: { seq: -1 } }).lean();
      return Number(head?.seq ?? 0);
    },
  };

  // ---- policies: versioned, one active per tenant (also enforced by a partial unique index) ----
  const assertPolicyReadable = (tenantId: TenantId) => {
    const ctx = currentContext('policy read');
    if (ctx.kind === 'user' && tenantId !== ctx.actor.tenantId && !readable(ctx).includes(tenantId)) {
      throw new TenantWriteForbiddenError('policies', tenantId);
    }
  };
  const policyDocs = async (tenantId: TenantId) => {
    const rows = await m.riskPolicies
      .find({ tenantId }, { doc: 1, _id: 0 }, { session: session(), sort: { version: 1 } })
      .lean();
    return rows.map((r) => r.doc as PolicyVersionRecord);
  };
  const policies: PolicyRepository = {
    async get(tenantId) {
      assertPolicyReadable(tenantId);
      const row = await m.riskPolicies.findOne({ tenantId, active: true }, { doc: 1, _id: 0 }, { session: session() }).lean();
      return (row?.doc as PolicyVersionRecord | undefined)?.policy ?? { ...DEFAULT_VAIGAI_POLICY, tenantId };
    },
    async save(policy: TenantRiskPolicy) {
      const tx = requireTx('riskPolicies');
      assertWritable(tx, 'riskPolicies', policy.tenantId);
      validatePayload('riskPolicies', policy as unknown as Rec, policy.tenantId);
      const now = new Date().toISOString();
      const all = await policyDocs(policy.tenantId);
      for (const v of all.filter((x) => x.active)) {
        await m.riskPolicies.updateOne(
          { key: v.id, tenantId: policy.tenantId },
          { $set: { active: false, 'doc.active': false, 'doc.supersededAt': now } },
          { session: tx.session }
        );
      }
      const version = (all[all.length - 1]?.version ?? 0) + 1;
      const ctx = tx.context;
      const record: PolicyVersionRecord = {
        id: `${policy.tenantId}:v${version}`,
        tenantId: policy.tenantId,
        version,
        active: true,
        policy: plain(policy),
        createdBy: ctx.kind === 'user' ? ctx.userId : `system:${ctx.reason}`,
        createdAt: now,
      };
      await new MongoTenantRepository<PolicyVersionRecord>('riskPolicies', m.riskPolicies, (d) => d.id, order).insert(record);
      return policy;
    },
    async history(tenantId) {
      assertPolicyReadable(tenantId);
      return policyDocs(tenantId);
    },
  };

  // ---- sequences: detached platform counters ----
  const sequences: SequenceRepository = {
    async next(name) {
      currentContext('sequence');
      return nextDetached(models.raw.counters, `seq:${name}`);
    },
    async reset(names) {
      assertSystemContext('sequences.reset');
      await resetDetached(
        models.raw.counters,
        names.map((n) => `seq:${n}`)
      );
    },
  };

  class Findings extends MongoAppendOnlyRepository<AgentFindingRecord> {
    listByRun(runId: string) {
      return this.find({ runId });
    }
  }
  class Approvals extends MongoAppendOnlyRepository<ApprovalRecord> {
    async findByAction(scenarioRunId: string, actionId: string) {
      const [hit] = await this.find({ scenarioRunId, actionId });
      return hit ?? null;
    }
  }
  class ScenarioRuns extends MongoAppendOnlyRepository<ScenarioRunRecord> {
    listAll() {
      assertSystemContext('scenarioRuns.listAll');
      return this.find({});
    }
  }
  const checkpointRepo = repo<ReplayCheckpointRecord>('replayCheckpoints');
  const replayCheckpoints = Object.assign(checkpointRepo, {
    listByRun(runId: string) {
      return (checkpointRepo as unknown as { findDocs(f: Rec, s?: Rec): Promise<ReplayCheckpointRecord[]> }).findDocs({ runId }, { chunk: 1 });
    },
  });

  const repos: Repositories = {
    workspace,
    transactions: repo<TransactionRecord>('transactions'),
    auxEvents: repo<AuxiliaryEvent>('auxiliaryEvents'),
    alerts: repo<AlertRecord>('alerts'),
    cases: repo<CaseRecord>('cases'),
    actions: repo<FinancialActionProposal>('actionProposals'),
    receipts,
    executionRequests,
    outbox,
    customerVerifications: repo<CustomerVerificationRecord>('customerVerifications', (d) => d.caseId),
    documents: repo<AnalyzedDocumentRecord>('documents'),
    briefs: repo<ShiftBriefRecord>('shiftBriefs', (d) => d.tenantId),
    audit,
    policies,
    stress,
    sequences,
    institutions: repo<InstitutionRecord>('institutions'),
    investigationRuns: repo<InvestigationRunRecord>('investigationRuns'),
    agentFindings: new Findings('agentFindings', m.agentFindings, (d) => d.id, order),
    approvals: new Approvals('approvals', m.approvals, (d) => d.id, order),
    scenarioRuns: new ScenarioRuns('scenarioRuns', m.scenarioRuns, (d) => d.id, order),
    replayCheckpoints,
  };

  const knownTenants = () => [...DEMO_TENANTS];
  const uow = new MongoUnitOfWork(conn, knownTenants);
  const schemaCheck = async () => {
    try {
      const status = await migrationStatus(conn);
      const drift = await validateIndexes(models.all);
      const pending = [...status.pending, ...status.checksumMismatch.map((id) => `${id} (checksum mismatch)`)];
      const indexDrift = drift.map((d) =>
        d.missingCollection ? `${d.collection}: missing` : `${d.collection}: create ${d.toCreate.length}, drop ${d.toDrop.length}`
      );
      return { current: pending.length === 0 && indexDrift.length === 0, pending, indexDrift };
    } catch (err) {
      return { current: false, pending: [], indexDrift: [`schema check failed: ${err instanceof Error ? err.message : String(err)}`] };
    }
  };
  return {
    kind: 'mongo',
    conn,
    models,
    repos,
    uow,
    knownTenants,
    activeScenarioId,
    quotaStore: new MongoQuotaStore(models.raw.quotas),
    indexReport,
    dbName: opts.dbName,
    health: () => mongoHealth(conn),
    async readiness() {
      const h = await mongoHealth(conn);
      const up = h.state === 'connected' && h.ping && h.replicaSet;
      let schema: { current: boolean; pending: string[]; indexDrift: string[] } | undefined;
      if (opts.requireMigrations) {
        schema = up ? await schemaCheck() : { current: false, pending: [], indexDrift: ['database unavailable'] };
      }
      return {
        ready: up && (schema ? schema.current : true),
        persistence: 'mongo' as const,
        mongo: { state: h.state, ping: h.ping, pingMs: h.pingMs, replicaSet: h.replicaSet },
        ...(schema ? { schema } : {}),
      };
    },
    schemaCheck,
    async close() {
      await closeConnection(conn);
    },
  };
}
