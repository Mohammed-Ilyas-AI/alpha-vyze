/**
 * Phase 5 — connection lifecycle on a dedicated replica set that the test stops and restarts:
 * startup against an unreachable server fails fast; a running stack reports not-ready (HTTP 503)
 * during an outage, refuses writes with an error instead of hanging, reconnects by itself when
 * the database returns, and keeps every committed record; shutdown closes cleanly.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import type { MongoMemoryReplSet } from 'mongodb-memory-server';

import { withSystemContext } from '../server/context/requestContext.ts';
import { MongoIdentityStore } from '../server/persistence/mongo/identityStore.ts';
import { createMongoDatabase, type MongoDatabase } from '../server/persistence/mongo/repositories.ts';
import { dropTestDatabase } from '../server/persistence/mongo/system/maintenance.ts';
import { DEMO_ACTORS } from '../server/store.ts';
import './helpers/mongo.ts';
import { as } from './helpers/persistenceContract.ts';
import { createTestStack, type TestStack } from './helpers/stack.ts';

let rs: MongoMemoryReplSet;
let db: MongoDatabase;
let stack: TestStack;

const waitFor = async (what: string, fn: () => Promise<boolean>, ms = 30_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timed out waiting for ${what}`);
};

before(async () => {
  const { MongoMemoryReplSet } = await import('mongodb-memory-server');
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  db = await createMongoDatabase({ uri: rs.getUri(), dbName: 'vyze_test_lifecycle', serverSelectionTimeoutMS: 2_000 });
  stack = await createTestStack({ services: { database: db }, identityStore: new MongoIdentityStore(db) });
});

after(async () => {
  await stack?.close().catch(() => undefined);
  if (db) {
    await dropTestDatabase(db.conn).catch(() => undefined);
    await db.close().catch(() => undefined);
  }
  await rs?.stop();
});

test('startup against an unreachable server fails fast with a clear error (no hang)', async () => {
  const started = Date.now();
  await assert.rejects(
    createMongoDatabase({ uri: 'mongodb://127.0.0.1:1/?replicaSet=none', dbName: 'vyze_test_unreachable', serverSelectionTimeoutMS: 1_000 }),
    /ECONNREFUSED|Server selection timed out|connect/i
  );
  assert.ok(Date.now() - started < 15_000);
});

test('outage: readiness 503, writes error out, automatic reconnection, nothing lost', { timeout: 180_000 }, async () => {
  const asha = DEMO_ACTORS['actor-asha'];
  const jar = await stack.signIn('usr_asha');
  const ready = await stack.json<{ status: string }>('GET', '/api/health/ready');
  assert.equal(ready.status, 200);
  const caseId = (await as(asha, () => stack.services.readModel.getSnapshot())).cases[0].id;
  const committed = await as(asha, () =>
    stack.services.actions.propose({ caseId, actionType: 'HOLD_PAYMENT', rationale: 'Committed before the outage.' })
  );
  const auditBefore = (await withSystemContext('lc', async () => await db.repos.audit.listReadable())).length;

  await rs.stop({ doCleanup: false, force: false });
  await waitFor('not ready', async () => (await stack.json('GET', '/api/health/ready')).status === 503);
  const during = await stack.json<{ status: string; mongo: { ping: boolean } }>('GET', '/api/health/ready');
  assert.equal(during.body.status, 'not_ready');
  assert.equal(during.body.mongo.ping, false);

  const started = Date.now();
  await assert.rejects(
    as(asha, () => stack.services.cases.transitionCaseStatus(caseId, 'ESCALATED')),
    'a write during the outage fails instead of pretending to succeed'
  );
  assert.ok(Date.now() - started < 60_000, 'and it does not hang');
  const http = await stack.json('GET', '/api/snapshot', { jar });
  assert.ok(http.status >= 500 || http.status === 401, `request during outage fails (${http.status})`);

  await rs.start();
  await waitFor('ready again', async () => (await stack.json('GET', '/api/health/ready')).status === 200, 90_000);

  // Same connection object, reconnected by the driver; committed data intact.
  assert.equal((await as(asha, () => db.repos.actions.get(committed.id)))?.status, 'APPROVAL_REQUIRED');
  const auditAfter = await withSystemContext('lc', async () => await db.repos.audit.listReadable());
  assert.equal(auditAfter.length, auditBefore, 'the failed write left no partial audit entry');
  // Writes work again, and the session cookie issued before the outage is still valid.
  await as(asha, () => stack.services.cases.transitionCaseStatus(caseId, 'ESCALATED'));
  const snap = await stack.json<{ cases: Array<{ id: string; status: string }> }>('GET', '/api/snapshot', { jar });
  assert.equal(snap.status, 200);
  assert.equal(snap.body.cases.find((c) => c.id === caseId)?.status, 'ESCALATED');
});

test('shutdown: services stop, the connection closes and readiness reports it', async () => {
  const extra = await createMongoDatabase({ uri: rs.getUri(), dbName: 'vyze_test_lifecycle', serverSelectionTimeoutMS: 2_000 });
  assert.equal((await extra.readiness()).ready, true);
  await extra.close();
  const r = await extra.readiness();
  assert.equal(r.ready, false);
  assert.notEqual(r.mongo?.state, 'connected');
});
