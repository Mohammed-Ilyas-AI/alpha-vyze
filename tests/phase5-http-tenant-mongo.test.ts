/**
 * Phase 5 — the Mongoose tenant guard exercised through the real HTTP routes, on MongoDB.
 *
 * The full stack (createApp, SessionService, MongoIdentityStore, services on a Mongo database)
 * is driven over HTTP with real session cookies. A Northstar analyst tries every way of naming
 * another tenant that a client controls — path ids, query parameters, request headers, body
 * fields — and the database state is then read back directly to prove nothing changed.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { withSystemContext } from '../server/context/requestContext.ts';
import { MongoIdentityStore } from '../server/persistence/mongo/identityStore.ts';
import type { MongoDatabase } from '../server/persistence/mongo/repositories.ts';
import type { AuditLogEntry } from '../src/domain/types.ts';
import { closeAll, openTestDatabase, stopReplSet } from './helpers/mongo.ts';
import { verifyChains } from './helpers/persistenceContract.ts';
import { createTestStack, type Jar, type TestStack } from './helpers/stack.ts';

const V = 'tenant-velora-demo';
const N = 'tenant-northstar-demo';
const SMUGGLE_HEADERS = {
  'x-tenant-id': V,
  'x-vyze-tenant': V,
  'x-tenant': V,
  'x-bank-id': V,
  'x-forwarded-tenant': V,
  'x-actor-id': 'usr_asha',
  'x-user-id': 'usr_asha',
  'x-role': 'APPROVER',
};

let db: MongoDatabase;
let stack: TestStack;
let priya: Jar;
let asha: Jar;
let veloraCaseId: string;
let veloraProposal: { id: string; revision: number };

type Snap = { actor: { tenantId: string; actorId: string; role: string }; cases: Array<{ id: string; tenantId: string; status: string }>; alerts: Array<{ tenantId: string }>; auditLogs: Array<{ tenantId: string }> };

const sys = <T,>(fn: () => Promise<T>) => withSystemContext('http-tenant-test', async () => await fn());

before(async () => {
  db = await openTestDatabase();
  stack = await createTestStack({ services: { database: db }, identityStore: new MongoIdentityStore(db) });
  asha = await stack.signIn('usr_asha');
  priya = await stack.signIn('usr_priya');
  const snap = await stack.json<Snap>('GET', '/api/snapshot', { jar: asha });
  veloraCaseId = snap.body.cases[0].id;
  const proposed = await stack.json<{ proposal: { id: string; revision: number } }>('POST', '/api/actions/propose', {
    jar: asha,
    body: { caseId: veloraCaseId, actionType: 'HOLD_PAYMENT', rationale: 'Victim tenant proposal.' },
  });
  assert.equal(proposed.status, 201);
  veloraProposal = proposed.body.proposal;
});

after(async () => {
  await stack?.close();
  await closeAll();
  await stopReplSet();
});

test('reads: path ids, query and headers naming another tenant never widen the scope', async () => {
  const caseRead = await stack.json<{ error: string }>('GET', `/api/cases/${veloraCaseId}?tenantId=${V}`, { jar: priya, headers: SMUGGLE_HEADERS });
  assert.equal(caseRead.status, 403);
  assert.equal(caseRead.body.error, 'TENANT_ISOLATION_VIOLATION');
  const graph = await stack.json('GET', `/api/cases/${veloraCaseId}/graph`, { jar: priya, headers: SMUGGLE_HEADERS });
  assert.equal(graph.status, 403);

  const snap = await stack.json<Snap>('GET', `/api/snapshot?tenantId=${V}&tenant=${V}`, { jar: priya, headers: SMUGGLE_HEADERS });
  assert.equal(snap.status, 200);
  assert.equal(snap.body.actor.tenantId, N);
  assert.equal(snap.body.actor.actorId, 'usr_priya', 'headers cannot change the actor');
  assert.equal(snap.body.actor.role, 'ANALYST', 'headers cannot change the role');
  for (const c of snap.body.cases) assert.equal(c.tenantId, N);
  for (const a of snap.body.alerts) assert.equal(a.tenantId, N);
  for (const e of snap.body.auditLogs) assert.equal(e.tenantId, N);
  assert.ok(!snap.body.cases.some((c) => c.id === veloraCaseId));

  // The denial was audited on Priya's own chain, naming the target.
  const audit = await sys(() => db.repos.audit.listReadable());
  assert.ok(audit.some((e) => e.eventType === 'TENANT_ACCESS_DENIED' && e.tenantId === N && e.entityId === V && e.actorId === 'usr_priya'));
});

test('writes: body tenantId fields and headers cannot write into another tenant; the database is unchanged', async () => {
  const caseBefore = await sys(() => db.repos.cases.get(veloraCaseId));
  const proposalBefore = await sys(() => db.repos.actions.get(veloraProposal.id));
  const policyBefore = await sys(() => db.repos.policies.history(V));
  const auditBefore = (await sys(() => db.repos.audit.listReadable())).filter((e) => e.tenantId === V);

  const attempts = [
    stack.json('PATCH', `/api/cases/${veloraCaseId}/status`, { jar: priya, headers: SMUGGLE_HEADERS, body: { status: 'CLOSED', tenantId: V } }),
    stack.json('POST', `/api/cases/${veloraCaseId}/investigate`, { jar: priya, headers: SMUGGLE_HEADERS, body: { tenantId: V } }),
    stack.json('POST', '/api/actions/propose', {
      jar: priya,
      headers: SMUGGLE_HEADERS,
      body: { caseId: veloraCaseId, actionType: 'HOLD_PAYMENT', rationale: 'Cross-tenant write probe.', tenantId: V },
    }),
    stack.json('POST', `/api/actions/${veloraProposal.id}/approve`, {
      jar: priya,
      headers: SMUGGLE_HEADERS,
      body: { expectedRevision: veloraProposal.revision, tenantId: V },
    }),
    stack.json('POST', `/api/actions/${veloraProposal.id}/reject`, { jar: priya, headers: SMUGGLE_HEADERS, body: { reason: 'Cross-tenant reject probe.', tenantId: V } }),
    stack.json('POST', `/api/customer/${veloraCaseId}/contact`, { jar: priya, headers: SMUGGLE_HEADERS, body: { tenantId: V } }),
  ];
  for (const r of await Promise.all(attempts)) {
    assert.ok(r.status === 403 || r.status === 400 || r.status === 404, `refused, got ${r.status} ${JSON.stringify(r.body)}`);
  }
  // A policy patch naming the other tenant only ever changes the caller's own tenant.
  const policy = await stack.json<{ policy: { tenantId: string } }>('PATCH', '/api/admin/policy', {
    jar: priya,
    headers: SMUGGLE_HEADERS,
    body: { tenantId: V, aiKillSwitch: true },
  });
  if (policy.status === 200) assert.equal(policy.body.policy.tenantId, N);
  else assert.ok([400, 403].includes(policy.status), JSON.stringify(policy.body));

  // Read back from MongoDB directly.
  assert.deepEqual(await sys(() => db.repos.cases.get(veloraCaseId)), caseBefore);
  assert.deepEqual(await sys(() => db.repos.actions.get(veloraProposal.id)), proposalBefore);
  assert.deepEqual(await sys(() => db.repos.policies.history(V)), policyBefore);
  assert.equal(await sys(() => db.repos.executionRequests.get(proposalBefore!.actionExecutionKey)), null);
  const auditAfter = (await sys(() => db.repos.audit.listReadable())).filter((e) => e.tenantId === V);
  assert.deepEqual(
    auditAfter.slice(0, auditBefore.length),
    auditBefore,
    'the victim tenant chain is untouched (no entries rewritten)'
  );
  assert.ok(
    auditAfter.slice(auditBefore.length).every((e: AuditLogEntry) => e.actorId !== 'usr_priya'),
    'no entry on the victim chain is attributed to the attacker'
  );
  verifyChains(await sys(() => db.repos.audit.listReadable()));
});

test('identity cannot be asserted by headers or body: no session means 401 whatever is claimed', async () => {
  const r = await stack.json('GET', '/api/snapshot', { headers: SMUGGLE_HEADERS });
  assert.equal(r.status, 401);
  const w = await stack.json('PATCH', `/api/cases/${veloraCaseId}/status`, {
    headers: SMUGGLE_HEADERS,
    body: { status: 'CLOSED', tenantId: V, actorId: 'usr_asha' },
  });
  assert.ok([401, 403].includes(w.status));
  // Switching to a membership of another user is refused even with a matching tenant header.
  const sw = await stack.json('POST', '/api/auth/active-membership', {
    jar: priya,
    headers: SMUGGLE_HEADERS,
    body: { membershipId: 'mem_asha_velora' },
  });
  assert.equal(sw.status, 403);
});

test('the victim tenant still works normally for its own user over the same Mongo stack', async () => {
  const snap = await stack.json<Snap>('GET', '/api/snapshot', { jar: asha });
  assert.equal(snap.status, 200);
  assert.ok(snap.body.cases.some((c) => c.id === veloraCaseId));
  const caseRead = await stack.json('GET', `/api/cases/${veloraCaseId}`, { jar: asha });
  assert.equal(caseRead.status, 200);
});
