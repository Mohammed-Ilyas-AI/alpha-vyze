/**
 * Phase 4.1 A4 — multi-instance ordering on MongoDB: two separate Node processes
 * (tests/helpers/concurrencyWorker.ts) share one replica set and race:
 *   - denial audits on two tenant chains (per-tenant hash-chain serialisation, unique seq,
 *     unique AUD ids, _ord == commit order),
 *   - approval of the same proposal at the same revision (optimistic concurrency: exactly one
 *     approval, one approval record, one execution request),
 *   - the same case status transition (no lost update: exactly one CASE_STATUS_CHANGED).
 * The in-process KeyedMutex does not span processes; correctness here comes from the database
 * (transactions, write conflicts, unique indexes).
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { after, test } from 'node:test';

import { withSystemContext } from '../server/context/requestContext.ts';
import { DEMO_ACTORS } from '../server/store.ts';
import type { AuditLogEntry } from '../src/domain/types.ts';
import { as, boot, verifyChains } from './helpers/persistenceContract.ts';
import { closeAll, openTestDatabase, replSetUri, stopReplSet } from './helpers/mongo.ts';

after(async () => {
  await closeAll();
  await stopReplSet();
});

const DENIALS_PER_TENANT = 12;

interface WorkerResult {
  pid: number;
  fatal?: string;
  denialOutcomes: Record<string, number>;
  approve: { ok: boolean; code?: string };
  caseMove: { ok: boolean; code?: string };
}

function startWorker(args: string[]): { child: ChildProcessWithoutNullStreams; ready: Promise<void>; done: Promise<WorkerResult> } {
  const child = spawn(process.execPath, ['--import', 'tsx', path.resolve('tests/helpers/concurrencyWorker.ts'), ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
  });
  let out = '';
  let err = '';
  let readyResolve!: () => void;
  const ready = new Promise<void>((r) => (readyResolve = r));
  child.stdout.on('data', (d: Buffer) => {
    out += d.toString();
    if (out.includes('ready\n')) readyResolve();
  });
  child.stderr.on('data', (d: Buffer) => (err += d.toString()));
  const done = new Promise<WorkerResult>((resolve, reject) => {
    child.on('exit', (code) => {
      const line = out.split('\n').filter((l) => l.startsWith('{')).pop();
      if (!line) return reject(new Error(`worker exited ${code} without result. stderr:\n${err}`));
      const parsed = JSON.parse(line) as WorkerResult;
      if (parsed.fatal) return reject(new Error(`worker fatal: ${parsed.fatal}\n${err}`));
      resolve(parsed);
    });
  });
  return { child, ready, done };
}

test('two processes: per-tenant audit chains, optimistic concurrency and unique sequences hold', { timeout: 240_000 }, async (t) => {
  const uri = await replSetUri();
  const db = await openTestDatabase();
  const s = await boot(db);
  const asha = DEMO_ACTORS['actor-asha'];
  const snap0 = await as(asha, () => s.readModel.getSnapshot());
  const proposal = await as(asha, () =>
    s.actions.propose({ caseId: snap0.cases[0].id, actionType: 'HOLD_PAYMENT', rationale: 'Two-process race probe.' })
  );
  // P0 has one case: the processes race status changes on the same case the approval touches.
  const raceCase = (await as(asha, () => s.readModel.getSnapshot())).cases[0];
  if (raceCase.status === 'NEW') await as(asha, () => s.cases.transitionCaseStatus(raceCase.id, 'INVESTIGATING'));
  const current = (await as(asha, () => db.repos.cases.get(raceCase.id)))!.status;
  assert.ok(['INVESTIGATING', 'ACTION_PENDING', 'AWAITING_CUSTOMER'].includes(current), current);
  const caseId = raceCase.id;
  const auditBefore = (await withSystemContext('mp', async () => await db.repos.audit.listReadable())).length;
  await s.shutdown();

  const args = [uri, db.dbName, proposal.id, String(proposal.revision), caseId, String(DENIALS_PER_TENANT)];
  const a = startWorker([...args, 'ESCALATED']);
  const b = startWorker([...args, 'RESOLVED']);
  await Promise.all([a.ready, b.ready]);
  a.child.stdin.write('go\n');
  b.child.stdin.write('go\n');
  const [ra, rb] = await Promise.all([a.done, b.done]);
  assert.notEqual(ra.pid, rb.pid);

  // Every denial was refused (never allowed) and audited.
  for (const r of [ra, rb]) {
    assert.equal(r.denialOutcomes.UNEXPECTED_ALLOW, undefined);
    assert.equal(r.denialOutcomes.TENANT_ISOLATION_VIOLATION, DENIALS_PER_TENANT * 2, JSON.stringify(r.denialOutcomes));
  }

  const entries = await withSystemContext('mp', async () => await db.repos.audit.listReadable());
  const denials = entries.filter((e) => e.eventType === 'TENANT_ACCESS_DENIED');
  assert.equal(denials.length, DENIALS_PER_TENANT * 4, 'every denial from both processes is in the chain');
  // Per-tenant chains: contiguous seq from 1, each prevHash links, each hash recomputes.
  verifyChains(entries);
  // Unique AUD ids; listing order (_ord) equals per-tenant seq order.
  assert.equal(new Set(entries.map((e) => e.id)).size, entries.length);
  const byTenant = new Map<string, AuditLogEntry[]>();
  for (const e of entries) byTenant.set(e.tenantId, [...(byTenant.get(e.tenantId) ?? []), e]);
  for (const [tenant, list] of byTenant) {
    assert.deepEqual(
      list.map((e) => e.seq),
      list.map((_, i) => i + 1),
      `${tenant}: listing order follows the chain across processes`
    );
  }

  // Optimistic concurrency on the proposal: exactly one approval.
  const approvals = [ra.approve, rb.approve];
  assert.equal(approvals.filter((x) => x.ok).length, 1, JSON.stringify(approvals));
  const loser = approvals.find((x) => !x.ok);
  assert.ok(
    ['REVISION_CONFLICT', 'ACTION_NOT_AWAITING_APPROVAL', 'DUPLICATE_KEY', 'AUDIT_CHAIN_CONFLICT'].includes(String(loser?.code)),
    `loser fails with a conflict, not a corruption: ${loser?.code}`
  );
  assert.equal(entries.filter((e) => e.eventType === 'ACTION_APPROVED' && e.entityId === proposal.id).length, 1);
  const approvalRows = await withSystemContext('mp', async () => await db.repos.approvals.listReadable());
  assert.equal(approvalRows.filter((r) => r.actionId === proposal.id).length, 1);
  assert.ok(await withSystemContext('mp', async () => await db.repos.executionRequests.get(proposal.actionExecutionKey)));

  // No lost update on the case: every successful transition is audited, in commit order, and
  // the persisted status is the one named by the last committed entry.
  const moves = [ra.caseMove, rb.caseMove];
  const caseEntries = entries.filter((e) => e.eventType === 'CASE_STATUS_CHANGED' && e.entityId === caseId);
  const okMoves = moves.filter((x) => x.ok).length;
  assert.ok(okMoves >= 1, JSON.stringify(moves));
  for (const m of moves) if (!m.ok) assert.equal(m.code, 'INVALID_CASE_TRANSITION', JSON.stringify(moves));
  const racedEntries = caseEntries.filter((e) => /-> (ESCALATED|RESOLVED)\.$/.test(e.summary));
  assert.equal(racedEntries.length, okMoves);
  const finalCase = await as(asha, () => db.repos.cases.get(caseId));
  assert.ok(racedEntries.at(-1)!.summary.endsWith(`-> ${finalCase!.status}.`), `${racedEntries.at(-1)!.summary} vs ${finalCase!.status}`);

  t.diagnostic(`race outcomes: ${JSON.stringify({ approve: [ra.approve, rb.approve], caseMove: [ra.caseMove, rb.caseMove], audit: entries.length })}`);
  assert.equal(entries.length, auditBefore + DENIALS_PER_TENANT * 4 + 1 + okMoves);
});
