/**
 * Golden fixture oracle (Phase 3, migration step 1).
 *
 * Captured on the Phase 1 code BEFORE the repository-seam refactor and re-run after it. It drives
 * the server-authoritative workspace through P0 (200 txns + 16 aux), P1 (10,000 txns), every
 * SC-01..SC-14 typology, and the action / customer / document / policy flows, then compares a
 * canonical projection with tests/golden/fixture-oracle.json.
 *
 * Recorded: event counts, alert dedupe keys, exposures in paise, fund-graph provenance totals,
 * payment / case / action / customer state transitions, action and receipt outcomes, and the
 * audit event sequence. Wall-clock time is frozen; latency figures (performance.now based) and
 * audit hashes (which cover those latency strings) are excluded. Audit chains are verified
 * separately.
 *
 * The test only uses the store facade and awaits every call, so the same file runs against the
 * synchronous Phase 1 store and the async Phase 3 facade.
 *
 * Regenerate deliberately with: UPDATE_GOLDEN=1 npx tsx --test tests/fixture-oracle.test.ts
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { mock } from 'node:test';

import { computeAuditHash } from '../src/domain/evidenceGuard.ts';
import { DomainConflictError } from '../src/domain/stateMachines.ts';
import type { ActorContext, AuditLogEntry } from '../src/domain/types.ts';

const GOLDEN_PATH = path.join(import.meta.dirname, 'golden', 'fixture-oracle.json');
const FROZEN_NOW = new Date('2026-11-22T09:30:00.000Z');
const SCENARIO_CODES = Array.from({ length: 14 }, (_, i) => `SC-${String(i + 1).padStart(2, '0')}`);

/** Keys whose values are wall-clock latencies (performance.now) or derived from them. */
const VOLATILE_KEYS = new Set([
  'detectionMs',
  'orchestrationMs',
  'connectorMs',
  'connectorLatencyMs',
  'voiceTtfbMs',
  'durationMs',
  'eventsPerSec',
  'entryHash',
  'prevHash',
  'geminiAvailable',
  'voiceStatus',
]);

function normalizeString(s: string): string {
  return s.replace(/\b\d+(?:\.\d+)?ms\b/g, '<n>ms');
}

function canonical(value: unknown): unknown {
  if (typeof value === 'string') return normalizeString(value);
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (VOLATILE_KEYS.has(key)) continue;
      const v = (value as Record<string, unknown>)[key];
      if (v === undefined) continue;
      out[key] = canonical(v);
    }
    return out;
  }
  return value;
}

function digest(value: unknown): { count: number; sha256: string } {
  const arr = Array.isArray(value) ? value : [];
  return {
    count: arr.length,
    sha256: createHash('sha256').update(JSON.stringify(canonical(arr))).digest('hex'),
  };
}

// The store facade is loaded lazily so env + frozen time are in place first.
type StoreModule = typeof import('../server/store.ts');
let mod: StoreModule;
type AnyStore = InstanceType<StoreModule['AlphaVyzeStore']>;

async function freshStore(): Promise<AnyStore> {
  const store = new mod.AlphaVyzeStore();
  await (store as unknown as { ready?: Promise<void> }).ready;
  return store;
}

function actor(id: string): ActorContext {
  return mod.DEMO_ACTORS[id];
}

async function snapshotProjection(store: AnyStore, who: ActorContext) {
  const snap = await store.getSnapshot(who);
  const { transactions, partnerFeedTransactions, auxiliaryEvents, auditLogs, ...rest } = snap;
  return canonical({
    ...rest,
    transactions: digest(transactions),
    partnerFeedTransactions: digest(partnerFeedTransactions),
    auxiliaryEvents: digest(auxiliaryEvents),
    auditLogs: (auditLogs as AuditLogEntry[]).map((e) => ({
      seq: e.seq,
      tenantId: e.tenantId,
      actorId: e.actorId,
      actorRole: e.actorRole,
      eventType: e.eventType,
      entityType: e.entityType,
      entityId: e.entityId,
      summary: e.summary,
    })),
  });
}

async function fundGraphs(store: AnyStore, who: ActorContext) {
  const snap = await store.getSnapshot(who);
  const out: Record<string, unknown> = {};
  for (const c of snap.cases) {
    out[c.id] = canonical(await store.getFundGraph(c.id, who));
  }
  return out;
}

async function captureError(fn: () => unknown): Promise<unknown> {
  try {
    await fn();
    return { ok: true };
  } catch (err) {
    if (err instanceof DomainConflictError) {
      return { code: err.code, statusCode: err.statusCode, message: normalizeString(err.message) };
    }
    return { error: String(err) };
  }
}

function verifyChains(entries: AuditLogEntry[]): void {
  const byTenant = new Map<string, AuditLogEntry[]>();
  for (const e of entries) byTenant.set(e.tenantId, [...(byTenant.get(e.tenantId) ?? []), e]);
  for (const list of byTenant.values()) {
    const sorted = [...list].sort((a, b) => a.seq - b.seq);
    let prev = sorted[0]?.prevHash;
    for (const e of sorted) {
      assert.equal(e.prevHash, prev, `audit chain link broken at ${e.id}`);
      assert.equal(
        e.entryHash,
        computeAuditHash(
          e.prevHash,
          `${e.seq}|${e.tenantId}|${e.actorId}|${e.eventType}|${e.entityId}|${e.summary}|${e.timestamp}`
        ),
        `audit entry hash invalid at ${e.id}`
      );
      prev = e.entryHash;
    }
  }
}

async function captureOracle(): Promise<Record<string, unknown>> {
  const asha = actor('actor-asha');
  const vikram = actor('actor-vikram');
  const meera = actor('actor-meera');
  const northstar = actor('actor-northstar');
  const orbis = actor('actor-orbis');
  const lawful = actor('actor-lawful');
  const oracle: Record<string, unknown> = {};

  // ---- P0: 200 financial transactions + 16 auxiliary events ----
  {
    const store = await freshStore();
    oracle.p0 = {
      asha: await snapshotProjection(store, asha),
      northstar: await snapshotProjection(store, northstar),
      lawful: await snapshotProjection(store, lawful),
      fundGraphs: await fundGraphs(store, asha),
    };
  }

  // ---- P1: 10,000 cross-bank transactions ----
  {
    const store = await freshStore();
    await store.loadScenario('cross-bank-10k', asha);
    oracle.p1 = {
      asha: await snapshotProjection(store, asha),
      northstar: await snapshotProjection(store, northstar),
      orbis: await snapshotProjection(store, orbis),
      lawful: await snapshotProjection(store, lawful),
      fundGraphs: await fundGraphs(store, asha),
      northstarFundGraphs: await fundGraphs(store, northstar),
    };
  }

  // ---- SC-01..SC-14 typology injections, each on a fresh P0 workspace ----
  {
    const scenarios: Record<string, unknown> = {};
    for (const code of SCENARIO_CODES) {
      const store = await freshStore();
      const res = await store.injectTypologyScenario(code, asha);
      const snap = await store.getSnapshot(asha);
      scenarios[code] = canonical({
        result: {
          alertId: res.alert?.id ?? null,
          alertDedupeKey: res.alert?.dedupeKey ?? null,
          addedTxCount: res.addedTxCount,
          message: res.message,
        },
        financialTransactionCount: snap.financialTransactionCount,
        auxiliaryEventCount: snap.auxiliaryEventCount,
        connectedBanks: snap.connectedBanks,
        alerts: snap.alerts,
        cases: snap.cases,
        customerVerifications: snap.customerVerifications,
        transactions: digest(snap.transactions),
        auditEvents: snap.auditLogs.map((e) => `${e.tenantId}#${e.seq}:${e.eventType}:${e.entityId}`),
        fundGraphs: await fundGraphs(store, asha),
      });
    }
    oracle.typologies = scenarios;
  }

  // ---- Financial action lifecycle (P0): propose -> 4-eyes -> execute -> replay; SETTLED refusal ----
  {
    const store = await freshStore();
    const steps: Record<string, unknown> = {};
    const caseId = (await store.getSnapshot(asha)).cases[0].id;

    steps.auditorPropose = await captureError(() =>
      store.proposeAction({ caseId, actionType: 'HOLD_PAYMENT', rationale: 'auditor attempt', actor: meera })
    );
    steps.otpRationale = await captureError(() =>
      store.proposeAction({ caseId, actionType: 'HOLD_PAYMENT', rationale: 'customer OTP is 482913', actor: asha })
    );

    const hold = await store.proposeAction({
      caseId,
      actionType: 'HOLD_PAYMENT',
      rationale: 'Hold pending rapid-drain leg pending customer step-up.',
      actor: asha,
    });
    steps.proposed = canonical(hold);
    steps.selfApprove = await captureError(() => store.approveAction(hold.id, hold.revision, asha));
    steps.staleRevision = await captureError(() => store.approveAction(hold.id, hold.revision + 7, vikram));
    steps.executeBeforeApproval = await captureError(() => store.executeApprovedAction(hold.id, vikram));
    const approved = await store.approveAction(hold.id, hold.revision, vikram);
    steps.approved = canonical(approved);
    const executed = await store.executeApprovedAction(hold.id, vikram);
    steps.executed = canonical(executed);
    const replay = await store.executeApprovedAction(hold.id, vikram);
    steps.replay = canonical(replay);

    const settledTx = (await store.getSnapshot(asha)).transactions.find(
      (t) => t.paymentStatus === 'SETTLED' && t.category !== 'ORDINARY'
    );
    assert.ok(settledTx, 'P0 fixture must contain a settled suspicious leg');
    const settledHold = await store.proposeAction({
      caseId,
      actionType: 'HOLD_PAYMENT',
      targetTransactionId: settledTx.id,
      rationale: 'Attempt hold on settled leg (should be refused by finality guard).',
      actor: asha,
    });
    steps.settledProposed = canonical(settledHold);
    await store.approveAction(settledHold.id, settledHold.revision, vikram);
    steps.settledExecute = await captureError(() => store.executeApprovedAction(settledHold.id, vikram));
    steps.settledExecuteAgain = await captureError(() => store.executeApprovedAction(settledHold.id, vikram));

    const freeze = await store.proposeAction({
      caseId,
      actionType: 'FREEZE_BENEFICIARY',
      rationale: 'Second proposal to be rejected.',
      actor: asha,
    });
    const rejected = await store.rejectAction(freeze.id, vikram, 'Insufficient grounds');
    steps.rejected = canonical(rejected);
    steps.rejectAgain = await captureError(() => store.rejectAction(freeze.id, vikram, 'again'));

    steps.snapshot = await snapshotProjection(store, asha);
    steps.northstarSnapshotActions = canonical((await store.getSnapshot(northstar)).actions);
    steps.crossTenantApprove = await captureError(() => store.approveAction(hold.id, 2, northstar));
    oracle.actions = steps;
  }

  // ---- Customer assurance, case lifecycle, investigation, documents, policy, exports ----
  {
    const store = await freshStore();
    const steps: Record<string, unknown> = {};
    const caseId = (await store.getSnapshot(asha)).cases[0].id;

    steps.contactSent = canonical(await store.sendCustomerContact(caseId, 'SMS_SANDBOX', undefined, asha));
    steps.otpContact = await captureError(() =>
      store.sendCustomerContact(caseId, 'SMS_SANDBOX', 'Please share your OTP 123456', asha)
    );
    steps.smsYes = canonical(await store.recordCustomerReply(caseId, 'SMS_SANDBOX', 'YES', undefined, asha));
    steps.stepUp = canonical(
      await store.recordCustomerReply(caseId, 'TRUSTED_BANK_APP', 'Biometric step-up', 'CONFIRMED_FRAUD', asha)
    );
    steps.auditorReply = await captureError(() =>
      store.recordCustomerReply(caseId, 'SMS_SANDBOX', 'YES', undefined, meera)
    );

    steps.investigation = canonical(await store.runFullInvestigation(caseId, asha));
    steps.auditorInvestigate = await captureError(() => store.runFullInvestigation(caseId, meera));

    steps.escalate = canonical(await store.transitionCaseStatus(caseId, 'ESCALATED', asha));
    steps.close = canonical(await store.transitionCaseStatus(caseId, 'CLOSED', asha));
    steps.reopenWithoutReason = await captureError(() => store.transitionCaseStatus(caseId, 'INVESTIGATING', asha));
    steps.reopen = canonical(
      await store.transitionCaseStatus(caseId, 'INVESTIGATING', asha, 'New partner attestation received')
    );

    const doc = await store.registerAnalyzedDocument({
      caseId,
      fileName: 'bank-statement.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Statement: TXN-V-0191 INR 95,000 to Northstar ••••0034 on 2026-11-22.'),
      actor: asha,
    });
    steps.document = canonical(doc);
    steps.documentQa = canonical(await store.askDocumentQuestion(doc.id, 'Which transaction is listed?', asha));
    steps.northstarDocQa = await captureError(() => store.askDocumentQuestion(doc.id, 'peek', northstar));

    steps.northstarPolicy = canonical(
      await store.updateTenantPolicy(northstar, { aiKillSwitch: true, tenantId: 'tenant-velora-demo' } as never)
    );
    steps.veloraPolicyAfterNorthstar = canonical(await store.getTenantPolicy('tenant-velora-demo'));
    steps.auditorPolicy = await captureError(() => store.updateTenantPolicy(meera, { aiKillSwitch: true }));
    steps.veloraThreshold = canonical(
      await store.updateTenantPolicy(asha, { outflowThresholdPaise: '50000000' } as never)
    );
    steps.afterThreshold = await snapshotProjection(store, asha);

    steps.northstarLoad = await captureError(() => store.loadScenario('cross-bank-10k', northstar));
    steps.lawfulCaseRead = canonical((await store.getCaseOrThrow(caseId, lawful)).id);
    steps.orbisCaseRead = await captureError(() => store.getCaseOrThrow(caseId, orbis));

    const bundle = await store.buildComplianceExport(asha);
    const { exportedAt: _exportedAt, auditLogs, ...bundleRest } = bundle;
    steps.export = canonical({
      ...bundleRest,
      auditEvents: auditLogs.map((e: AuditLogEntry) => `${e.tenantId}#${e.seq}:${e.eventType}:${e.entityId}`),
    });
    const report = await store.buildMarkdownExecutiveReport(asha);
    steps.reportLines = normalizeString(report)
      .split('\n')
      .filter((l) => !l.startsWith('- **Exported At**') && !l.includes('Hash `'));

    const all = await store.getSnapshot(lawful);
    verifyChains(all.auditLogs);
    steps.reloadPreservesAudit = await (async () => {
      const before = (await store.getSnapshot(asha)).auditLogs.length;
      await store.loadScenario('velora-p0-flagship', asha);
      const after = await store.getSnapshot(asha);
      verifyChains(after.auditLogs);
      return { before, afterAtLeast: after.auditLogs.length >= before + 1 };
    })();
    oracle.flows = steps;
  }

  return oracle;
}

test('golden fixture oracle: P0, P1, SC-01..SC-14 and lifecycle outputs are unchanged', async () => {
  process.env.GEMINI_API_KEY = '';
  mock.timers.enable({ apis: ['Date'], now: FROZEN_NOW });
  try {
    mod = await import('../server/store.ts');
    const oracle = await captureOracle();
    const serialized = `${JSON.stringify(oracle, null, 1)}\n`;
    if (process.env.UPDATE_GOLDEN === '1' || !fs.existsSync(GOLDEN_PATH)) {
      fs.mkdirSync(path.dirname(GOLDEN_PATH), { recursive: true });
      fs.writeFileSync(GOLDEN_PATH, serialized);
      return;
    }
    const golden = JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8'));
    assert.deepStrictEqual(JSON.parse(serialized), golden);
  } finally {
    mock.timers.reset();
  }
});
