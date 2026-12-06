/**
 * Adapter-agnostic persistence contract (Phase 4). The same suite runs against the memory
 * adapter (tests/phase4-persistence-memory.test.ts) and MongoDB on a MongoMemoryReplSet
 * (tests/phase4-mongo.test.ts). A harness opens a fresh database and can "restart" it: memory
 * hands back the same store; Mongo closes the connection and reconnects to the same database.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { MockBankConnector } from '../../server/connectors/mockBankConnector.ts';
import { runWithContext, SYSTEM_ACTOR, withSystemContext } from '../../server/context/requestContext.ts';
import type { Database } from '../../server/persistence/database.ts';
import { AUDIT_GENESIS_HASH } from '../../server/persistence/memory/memoryRepositories.ts';
import { createServices, type CreateServicesOptions, type VyzeServices } from '../../server/services/index.ts';
import { DEMO_ACTORS, fixtureContextFor } from '../../server/store.ts';
import { computeAuditHash } from '../../src/domain/evidenceGuard.ts';
import { processDeterministicStressChunk } from '../../src/domain/scenarioKit.ts';
import { DomainConflictError } from '../../src/domain/stateMachines.ts';
import type { ActorContext, AuditLogEntry, TransactionRecord } from '../../src/domain/types.ts';

/** Records lookups so tests can prove reconciliation used the same key. */
export class TrackingBank extends MockBankConnector {
  readonly lookups: string[] = [];
  override async lookup(key: string) {
    this.lookups.push(key);
    return super.lookup(key);
  }
}

export interface AdapterHarness {
  name: string;
  open(): Promise<Database>;
  /** Simulates a process restart over the same stored data. */
  reopen(db: Database): Promise<Database>;
}

const asha = DEMO_ACTORS['actor-asha'];
const vikram = DEMO_ACTORS['actor-vikram'];
const meera = DEMO_ACTORS['actor-meera'];
const northstar = DEMO_ACTORS['actor-northstar'];

export const as = <T,>(actor: ActorContext, fn: () => Promise<T>) => runWithContext(fixtureContextFor(actor), fn);
export const sys = <T,>(fn: () => Promise<T>) => withSystemContext('contract-test', fn);

export async function boot(
  database: Database,
  extra: Partial<CreateServicesOptions> = {}
): Promise<VyzeServices> {
  const s = createServices({
    bootstrapActor: SYSTEM_ACTOR,
    database,
    connector: extra.connector ?? new MockBankConnector(),
    dispatcher: { autoDispatch: false, backoffMs: () => 0, ...(extra.dispatcher ?? {}) },
    ...extra,
  });
  await s.ready;
  return s;
}

export function verifyChains(entries: AuditLogEntry[]): void {
  const byTenant = new Map<string, AuditLogEntry[]>();
  for (const e of entries) byTenant.set(e.tenantId, [...(byTenant.get(e.tenantId) ?? []), e]);
  for (const [tenant, list] of byTenant) {
    const sorted = [...list].sort((a, b) => a.seq - b.seq);
    let prev = AUDIT_GENESIS_HASH;
    sorted.forEach((e, i) => {
      assert.equal(e.seq, i + 1, `${tenant}: contiguous seq`);
      assert.equal(e.prevHash, prev, `${tenant}: chain link at ${e.id}`);
      const payload = `${e.seq}|${e.tenantId}|${e.actorId}|${e.eventType}|${e.entityId}|${e.summary}|${e.timestamp}`;
      assert.equal(e.entryHash, computeAuditHash(prev, payload), `${tenant}: entry hash at ${e.id}`);
      prev = e.entryHash;
    });
  }
}

async function proposeHold(s: VyzeServices) {
  const caseId = (await as(asha, () => s.readModel.getSnapshot())).cases[0].id;
  return as(asha, () => s.actions.propose({ caseId, actionType: 'HOLD_PAYMENT', rationale: 'Contract probe.' }));
}

/** Stable projection of what a restart must preserve. */
async function durableView(s: VyzeServices) {
  const snap = await as(asha, () => s.readModel.getSnapshot());
  return {
    scenarioTier: snap.scenarioTier,
    financialTransactionCount: snap.financialTransactionCount,
    transactions: snap.transactions.map((t: TransactionRecord) => `${t.id}:${t.paymentStatus}:${t.amount.paise}`),
    alerts: snap.alerts.map((a) => `${a.id}:${a.dedupeKey}`),
    cases: snap.cases.map((c) => `${c.id}:${c.status}:${c.totalObservedExposure.paise}`),
    actions: snap.actions.map((a) => `${a.id}:${a.status}:${a.revision}:${a.actionExecutionKey}`),
    receipts: snap.receipts.map((r) => `${r.id}:${r.actionExecutionKey}:${r.status}`),
    audit: snap.auditLogs.map((e) => `${e.tenantId}#${e.seq}:${e.eventType}:${e.entryHash}`),
  };
}

export function runPersistenceContract(h: AdapterHarness, opts: { skip?: string | false; timeoutMs?: number } = {}): void {
  const t = (name: string, fn: () => Promise<void>, timeout = opts.timeoutMs ?? 60_000) =>
    test(`[${h.name}] ${name}`, { timeout, skip: opts.skip || false }, fn);

  t('tenant isolation: reads are scoped, cross-tenant writes and missing context are refused', async () => {
    const db = await h.open();
    const s = await boot(db);
    try {
      const veloraCase = (await as(asha, () => s.readModel.getSnapshot())).cases[0];
      assert.ok(veloraCase);
      assert.equal(await as(northstar, () => db.repos.cases.get(veloraCase.id)), null);
      assert.deepEqual(await as(northstar, () => db.repos.cases.listReadable()), []);
      assert.equal(await as(northstar, () => db.repos.cases.locate(veloraCase.id)), 'tenant-velora-demo');
      assert.equal((await as(northstar, () => db.repos.institutions.listReadable())).length, 1);

      await assert.rejects(
        as(northstar, () => db.uow.run(() => db.repos.cases.save({ ...veloraCase, status: 'CLOSED' }))),
        (e: unknown) => e instanceof DomainConflictError && e.code === 'TENANT_WRITE_FORBIDDEN'
      );
      assert.equal((await as(asha, () => db.repos.cases.get(veloraCase.id)))?.status, veloraCase.status);
      await assert.rejects(db.repos.cases.listReadable(), /TENANT_CONTEXT_MISSING|No verified tenant context/);
      await assert.rejects(as(asha, () => db.repos.cases.listAll()), /system context/);
      await assert.rejects(as(asha, () => db.uow.run(() => db.repos.cases.replaceAll([]))));
    } finally {
      await s.shutdown();
      await db.close();
    }
  });

  t('self-approval: refused, audited on the proposal tenant chain, survives the rollback', async () => {
    const db = await h.open();
    const s = await boot(db);
    try {
      const p = await proposeHold(s);
      // A second human in the same tenant proposes; the same human may not approve it.
      const selfApprover = { ...asha, role: 'APPROVER' as const };
      await assert.rejects(
        as(selfApprover, () => s.actions.approve(p.id, p.revision)),
        (e: unknown) => e instanceof DomainConflictError && e.code === 'FOUR_EYES_VIOLATION'
      );
      const entries = await sys(() => db.repos.audit.listReadable());
      const denied = entries.filter((e) => e.eventType === 'SELF_APPROVAL_PROHIBITED');
      assert.equal(denied.length, 1);
      assert.equal(denied[0].tenantId, p.tenantId);
      assert.equal(denied[0].actorId, asha.actorId);
      assert.equal(denied[0].entityId, p.id);
      assert.ok(denied[0].summary.includes(p.actionExecutionKey));
      // No approval, no execution request, proposal unchanged.
      assert.equal((await as(asha, () => db.repos.actions.get(p.id)))?.status, 'APPROVAL_REQUIRED');
      assert.equal(await sys(() => db.repos.executionRequests.get(p.actionExecutionKey)), null);
      verifyChains(entries);
      // A distinct approver still succeeds afterwards and the chain stays valid.
      await as(vikram, () => s.actions.approve(p.id, p.revision));
      verifyChains(await sys(() => db.repos.audit.listReadable()));
    } finally {
      await s.shutdown();
      await db.close();
    }
  });

  t('policy versions: append-only history, one active version, tenant-isolated', async () => {
    const db = await h.open();
    const s = await boot(db);
    try {
      await as(asha, () => s.policies.updateOwnPolicy({ outflowThresholdPaise: '50000000' } as never));
      await as(asha, () => s.policies.updateOwnPolicy({ aiKillSwitch: true }));
      const history = await as(asha, () => db.repos.policies.history('tenant-velora-demo'));
      assert.deepEqual(
        history.map((v) => [v.version, v.active]),
        [
          [1, false],
          [2, false],
          [3, true],
        ]
      );
      assert.equal(history[2].createdBy, asha.actorId);
      assert.equal(history[2].policy.aiKillSwitch, true);
      assert.equal(history[1].policy.outflowThresholdPaise, '50000000');
      assert.equal((await as(asha, () => db.repos.policies.get('tenant-velora-demo'))).aiKillSwitch, true);
      // Northstar's policy is untouched and Velora's history is not readable to Northstar in P0.
      assert.equal((await as(northstar, () => db.repos.policies.history('tenant-northstar-demo'))).length, 1);
      await assert.rejects(as(northstar, () => db.repos.policies.history('tenant-velora-demo')));
    } finally {
      await s.shutdown();
      await db.close();
    }
  });

  t('records: approvals, investigation runs, immutable findings, scenario runs, institutions', async () => {
    const db = await h.open();
    const s = await boot(db);
    try {
      const caseId = (await as(asha, () => s.readModel.getSnapshot())).cases[0].id;
      await as(asha, () => s.cases.runFullInvestigation(caseId));
      const runs = await as(asha, () => db.repos.investigationRuns.listReadable());
      assert.equal(runs.length, 1);
      assert.equal(runs[0].startedBy, asha.actorId);
      assert.equal(runs[0].scenarioRunId, 'RUN-0001');
      const findings = await as(asha, () => db.repos.agentFindings.listByRun(runs[0].id));
      assert.deepEqual(findings.map((f) => f.id).sort(), [...runs[0].findingIds].sort());
      assert.ok(findings.length >= 4);
      await assert.rejects(
        as(asha, () => db.uow.run(() => db.repos.agentFindings.insert({ ...findings[0], summary: 'rewritten' }))),
        (e: unknown) => e instanceof DomainConflictError && e.code === 'DUPLICATE_KEY'
      );
      assert.equal((await as(asha, () => db.repos.agentFindings.get(findings[0].id)))?.summary, findings[0].summary);
      assert.equal(await as(northstar, () => db.repos.agentFindings.get(findings[0].id)), null);

      const p = await proposeHold(s);
      const approved = await as(vikram, () => s.actions.approve(p.id, p.revision));
      const approval = await as(asha, () => db.repos.approvals.findByAction('RUN-0001', p.id));
      assert.equal(approval?.approverId, vikram.actorId);
      assert.equal(approval?.proposerId, asha.actorId);
      assert.equal(approval?.actionExecutionKey, approved.actionExecutionKey);
      await assert.rejects(
        as(vikram, () => db.uow.run(() => db.repos.approvals.insert({ ...approval!, approverId: 'someone-else' }))),
        (e: unknown) => e instanceof DomainConflictError && e.code === 'DUPLICATE_KEY'
      );

      const scenarioRuns = await sys(() => db.repos.scenarioRuns.listAll());
      assert.equal(scenarioRuns.length, 1);
      assert.equal(scenarioRuns[0].id, 'RUN-0001');
      assert.match(scenarioRuns[0].fixtureHash, /^[0-9a-f]{64}$/);
      assert.equal(scenarioRuns[0].financialTransactionCount, 200);
      assert.equal((await sys(() => db.repos.institutions.listAll())).length, 3);
    } finally {
      await s.shutdown();
      await db.close();
    }
  });

  t('scenario replay: reloading the fixture reproduces the same fixture hash and workspace; audit is kept', async () => {
    const db = await h.open();
    const s = await boot(db);
    try {
      const first = await durableView(s);
      await as(asha, () => s.scenarios.loadScenario('velora-p0-flagship'));
      const second = await durableView(s);
      const runs = await sys(() => db.repos.scenarioRuns.listAll());
      assert.deepEqual(
        runs.map((r) => r.id),
        ['RUN-0001', 'RUN-0002']
      );
      assert.equal(runs[0].fixtureHash, runs[1].fixtureHash, 'replay loads the identical fixture');
      assert.deepEqual(second.transactions, first.transactions);
      assert.deepEqual(second.alerts, first.alerts);
      assert.deepEqual(second.cases, first.cases);
      assert.ok(second.audit.length > first.audit.length, 'audit history is never truncated');
      assert.deepEqual(second.audit.slice(0, first.audit.length), first.audit);
      verifyChains(await sys(() => db.repos.audit.listReadable()));
    } finally {
      await s.shutdown();
      await db.close();
    }
  });

  t('concurrent 4-eyes approval: exactly one approver wins', async () => {
    const db = await h.open();
    const bank = new MockBankConnector();
    const s1 = await boot(db, { connector: bank });
    const s2 = await boot(db, { connector: bank });
    try {
      const p = await proposeHold(s1);
      const ravi = { ...vikram, actorId: 'usr_ravi', displayName: 'Ravi Iyer' };
      const results = await Promise.allSettled([
        as(vikram, () => s1.actions.approve(p.id, p.revision)),
        as(ravi, () => s2.actions.approve(p.id, p.revision)),
      ]);
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, JSON.stringify(results));
      const loser = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      assert.ok(loser.reason instanceof DomainConflictError, String(loser.reason));
      assert.equal(loser.reason.statusCode, 409);
      const approvals = (await as(asha, () => db.repos.approvals.listReadable())).filter((a) => a.actionId === p.id);
      assert.equal(approvals.length, 1);
      const requests = (await sys(() => db.repos.executionRequests.listAll())).filter((r) => r.actionId === p.id);
      assert.equal(requests.length, 1);
      await s1.dispatcher.drain();
      await s2.dispatcher.drain();
      assert.equal(bank.applications.length, 1);
    } finally {
      await s1.shutdown();
      await s2.shutdown();
      await db.close();
    }
  });

  t('outbox: T1 commits approval + request + outbox + audit together; T2 records receipt once', async () => {
    const db = await h.open();
    const bank = new MockBankConnector();
    const s = await boot(db, { connector: bank });
    try {
      const p = await proposeHold(s);
      const approved = await as(vikram, () => s.actions.approve(p.id, p.revision));
      const key = approved.actionExecutionKey;
      const [request, outbox] = await sys(async () => [
        await db.repos.executionRequests.get(key),
        (await db.repos.outbox.listAll()).find((o) => o.key === key),
      ] as const);
      assert.equal(request?.status, 'PENDING');
      assert.equal(outbox?.status, 'PENDING');
      assert.equal(bank.submissions.length, 0, 'no bank call inside T1');
      await s.dispatcher.drain();
      assert.equal((await sys(() => db.repos.executionRequests.get(key)))?.status, 'ACKNOWLEDGED');
      assert.equal((await sys(() => db.repos.outbox.listAll())).find((o) => o.key === key)?.status, 'DONE');
      const receipt = await sys(() => db.repos.receipts.findByExecutionKey(key));
      assert.ok(receipt);
      await assert.rejects(
        sys(() => db.uow.run(() => db.repos.receipts.insert({ ...receipt! }))),
        (e: unknown) => e instanceof DomainConflictError && e.code === 'DUPLICATE_KEY'
      );
      await s.dispatcher.drain();
      assert.equal(bank.submissions.length, 1);
    } finally {
      await s.shutdown();
      await db.close();
    }
  });

  t('ambiguous outcome is reconciled by lookup with the same key, never blindly re-sent', async () => {
    const db = await h.open();
    const bank = new TrackingBank();
    const s = await boot(db, { connector: bank, dispatcher: { autoDispatch: false, backoffMs: () => 0 } });
    try {
      const p = await proposeHold(s);
      const approved = await as(vikram, () => s.actions.approve(p.id, p.revision));
      bank.injectFault('TIMEOUT_AFTER_APPLY');
      await s.dispatcher.drain();
      const after = await sys(() => db.repos.executionRequests.get(approved.actionExecutionKey));
      assert.ok(after && ['ACKNOWLEDGED', 'EXECUTION_UNKNOWN', 'PENDING'].includes(after.status), after?.status);
      await s.dispatcher.drain();
      assert.equal((await sys(() => db.repos.executionRequests.get(approved.actionExecutionKey)))?.status, 'ACKNOWLEDGED');
      assert.equal(bank.applications.length, 1);
      assert.ok(bank.lookups.includes(approved.actionExecutionKey), 'reconciled by lookup');
      assert.equal(bank.submissions.filter((k) => k === approved.actionExecutionKey).length, 1);
    } finally {
      await s.shutdown();
      await db.close();
    }
  });

  t('restart persistence: workspace, audit chain, outbox, sessions of work and quotas survive', async () => {
    let db = await h.open();
    const bank = new MockBankConnector();
    let s = await boot(db, { connector: bank });
    const p = await proposeHold(s);
    const approved = await as(vikram, () => s.actions.approve(p.id, p.revision));
    await s.quotas.tts.consume('tenant-velora-demo');
    await s.quotas.tts.consume('tenant-velora-demo');
    const before = await durableView(s);
    await s.shutdown();

    db = await h.reopen(db);
    s = await boot(db, { connector: bank });
    try {
      const after = await durableView(s);
      assert.deepEqual(after, before, 'everything durable is unchanged after restart');
      assert.equal((await sys(() => db.repos.scenarioRuns.listAll())).length, 1, 'restart does not reload the fixture');
      assert.equal((await sys(() => db.repos.executionRequests.get(approved.actionExecutionKey)))?.status, 'PENDING');
      await s.dispatcher.drain();
      assert.equal((await sys(() => db.repos.executionRequests.get(approved.actionExecutionKey)))?.status, 'ACKNOWLEDGED');
      // The audit chain continues from the persisted head.
      await as(meera, () => s.readModel.getSnapshot());
      await as(asha, () => s.cases.transitionCaseStatus(p.caseId, 'ESCALATED'));
      verifyChains(await sys(() => db.repos.audit.listReadable()));
      // Quota counters persisted: 2 used before restart.
      const { remaining } = await s.quotas.tts.consume('tenant-velora-demo');
      assert.equal(remaining, s.quotas.tts.limit - 3);
    } finally {
      await s.shutdown();
      await db.close();
    }
  });

  t(
    'stress replay: a crash, a restart and a resume reproduce the clean run with no duplicate holds',
    async () => {
      // Clean reference run over the same deterministic chunks.
      const keys = new Set<string>();
      let flagged = 0;
      for (let c = 1; c <= 100; c += 1) flagged += processDeterministicStressChunk(c, 10_000, keys).newHoldKeys.length;

      let db = await h.open();
      let s = await boot(db);
      const started = await as(asha, () => s.stress.start(true));
      const deadline = Date.now() + 60_000;
      while ((await sys(() => db.repos.stress.get())).checkpoint.status !== 'CRASHED_SIMULATED') {
        if (Date.now() > deadline) throw new Error('stress run did not reach the simulated crash');
        await new Promise((r) => setTimeout(r, 50));
      }
      await s.shutdown();
      db = await h.reopen(db);
      s = await boot(db);
      try {
        await as(asha, () => s.stress.resume());
        while ((await sys(() => db.repos.stress.get())).checkpoint.status !== 'COMPLETED') {
          if (Date.now() > deadline) throw new Error('stress run did not complete');
          await new Promise((r) => setTimeout(r, 50));
        }
        const cp = (await sys(() => db.repos.stress.get())).checkpoint;
        assert.equal(cp.runId, started.runId);
        assert.equal(cp.uniqueHoldsProposed, keys.size);
        assert.equal(cp.flaggedCount, flagged);
        const checkpoints = await as(asha, () => db.repos.replayCheckpoints.listByRun(started.runId));
        assert.deepEqual(
          checkpoints.map((c) => c.chunk),
          Array.from({ length: 100 }, (_, i) => i + 1),
          'one durable checkpoint per chunk'
        );
        assert.deepEqual(
          checkpoints.filter((c) => c.replayed).map((c) => c.chunk),
          [50],
          'the overlap chunk is the only replay'
        );
      } finally {
        await s.shutdown();
        await db.close();
      }
    },
    120_000
  );
}
