/**
 * Phase 5 — database-enforced permissions on a real mongod with authentication enabled
 * (MongoMemoryReplSet, auth on, keyfile, single node replica set). Independent of the Mongoose
 * guard: these checks talk to the server as each database user.
 *
 * - provisionUsers creates the vyzeApp and vyzeMigrator roles and two distinct users.
 * - The MIGRATION user migrates and seeds; the APPLICATION user then runs the whole service
 *   stack (boot on the persisted workspace, propose / approve / dispatch, denial audits, quotas,
 *   sessions, a scenario reload that resets detached counters) with no extra privilege.
 * - The APPLICATION user is refused by the database for: updating or deleting audit records,
 *   approvals, agent findings and scenario runs; deleting any domain document; dropping
 *   collections or the database; creating collections or indexes.
 * Credentials are random per run and never printed.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';

import mongoose from 'mongoose';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';

import { runWithContext, SYSTEM_ACTOR, withSystemContext } from '../server/context/requestContext.ts';
import { MongoIdentityStore } from '../server/persistence/mongo/identityStore.ts';
import { seedDemo, seedWorkspace } from '../server/persistence/mongo/provisioning.ts';
import { createMongoDatabase, type MongoDatabase } from '../server/persistence/mongo/repositories.ts';
import { runMigrations } from '../server/persistence/mongo/system/migrations.ts';
import { provisionUsers, schemaCollectionAccess } from '../server/persistence/mongo/system/roles.ts';
import { createServices } from '../server/services/index.ts';
import { DEMO_ACTORS, fixtureContextFor } from '../server/store.ts';
import { DomainConflictError } from '../src/domain/stateMachines.ts';
import type { ActorContext, AuditLogEntry } from '../src/domain/types.ts';
import './helpers/mongo.ts'; // MONGOMS_VERSION / binary location defaults
import { verifyChains } from './helpers/persistenceContract.ts';

const DB = 'vyze_test_perm';
const secret = () => randomBytes(18).toString('base64url');
const ROOT = { user: 'vyze-test-root', pwd: secret() };
const APP = { user: 'vyze_app_test', pwd: secret() };
const MIG = { user: 'vyze_migrator_test', pwd: secret() };

let rs: MongoMemoryReplSet;
let baseUri: string;
const opened: MongoDatabase[] = [];

const uriFor = (u: { user: string; pwd: string }, authSource: string) => {
  const url = new URL(baseUri);
  url.username = encodeURIComponent(u.user);
  url.password = encodeURIComponent(u.pwd);
  url.searchParams.set('authSource', authSource);
  return url.toString();
};
const open = async (u: { user: string; pwd: string }, extra: Partial<Parameters<typeof createMongoDatabase>[0]> = {}) => {
  const db = await createMongoDatabase({ uri: uriFor(u, DB), dbName: DB, ensureIndexes: false, serverSelectionTimeoutMS: 15_000, ...extra });
  opened.push(db);
  return db;
};
const as = <T,>(actor: ActorContext, fn: () => Promise<T>) => runWithContext(fixtureContextFor(actor), async () => await fn());
const unauthorized = (e: unknown) => (e as { code?: number }).code === 13 || /not authorized|Unauthorized/i.test(String((e as Error)?.message));

before(async () => {
  const { MongoMemoryReplSet } = await import('mongodb-memory-server');
  rs = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger', auth: { enable: true, customRootName: ROOT.user, customRootPwd: ROOT.pwd } },
  });
  baseUri = rs.getUri();
  const admin = await mongoose.createConnection(uriFor(ROOT, 'admin'), { dbName: DB }).asPromise();
  try {
    const r = await provisionUsers(admin, {
      dbName: DB,
      collections: schemaCollectionAccess(),
      appUser: APP.user,
      appPassword: APP.pwd,
      migrationUser: MIG.user,
      migrationPassword: MIG.pwd,
    });
    assert.deepEqual(r.created.sort(), ['role vyzeApp', 'role vyzeMigrator', `user ${APP.user}`, `user ${MIG.user}`].sort());
    const again = await provisionUsers(admin, {
      dbName: DB,
      collections: schemaCollectionAccess(),
      appUser: APP.user,
      appPassword: APP.pwd,
      migrationUser: MIG.user,
      migrationPassword: MIG.pwd,
    });
    assert.equal(again.created.length, 0, 'provisioning is idempotent');
  } finally {
    await admin.close();
  }
});

after(async () => {
  for (const d of opened) await d.close().catch(() => undefined);
  await rs?.stop();
});

test('the application user cannot migrate (no DDL); the migration user can', async () => {
  const app = await open(APP);
  await assert.rejects(runMigrations(app.conn, app.models.all), unauthorized);
  const mig = await open(MIG);
  const r = await runMigrations(mig.conn, mig.models.all);
  assert.deepEqual(r.drift, []);
  assert.equal((await seedWorkspace(mig)).action, 'created');
  await seedDemo(mig);
});

test('the application user runs the full service stack with only vyzeApp privileges', async () => {
  const app = await open(APP, { requireMigrations: true });
  const ready = await app.readiness();
  assert.equal(ready.ready, true, JSON.stringify(ready));

  const s = createServices({ database: app, bootstrapWorkspace: false, dispatcher: { autoDispatch: false, backoffMs: () => 0 } });
  await s.ready;
  try {
    const asha = DEMO_ACTORS['actor-asha'];
    const vikram = DEMO_ACTORS['actor-vikram'];
    const northstar = DEMO_ACTORS['actor-northstar'];
    const caseId = (await as(asha, () => s.readModel.getSnapshot())).cases[0].id;
    const p = await as(asha, () => s.actions.propose({ caseId, actionType: 'HOLD_PAYMENT', rationale: 'Permission probe.' }));
    await assert.rejects(
      as({ ...asha, role: 'APPROVER' }, () => s.actions.approve(p.id, p.revision)),
      (e: unknown) => e instanceof DomainConflictError && e.code === 'FOUR_EYES_VIOLATION'
    );
    await as(vikram, () => s.actions.approve(p.id, p.revision));
    assert.ok((await withSystemContext('perm-test', () => s.dispatcher.drain())) >= 1, 'outbox dispatched');
    await assert.rejects(as(northstar, () => s.access.assertTenantAccess('tenant-velora-demo')));
    await s.quotas.tts.consume('tenant-velora-demo');
    // Scenario reload: soft supersede + detached counter reset (the one permitted remove).
    await withSystemContext('perm-test', () => s.scenarios.loadAsSystem('velora-p0-flagship', SYSTEM_ACTOR));

    const store = new MongoIdentityStore(app);
    assert.equal((await store.listMemberships('usr_ravi'))[0]?.roles.join(), 'ANALYST,APPROVER');
    const now = new Date();
    await store.createSession({
      sessionIdHash: 'b'.repeat(64),
      sessionId: 'ses_perm',
      userId: 'usr_asha',
      firebaseUid: 'fb-demo-asha',
      activeMembershipId: 'mem_asha_velora',
      csrfToken: 'c',
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      lastSeenAt: now.toISOString(),
    });
    const sess = await store.getSession('ses_perm');
    await store.updateSession({ ...sess!, revokedAt: now.toISOString(), revokedReason: 'LOGOUT' });

    const audit = await withSystemContext('perm-test', async () => await app.repos.audit.listReadable());
    assert.ok(audit.some((e) => e.eventType === 'SELF_APPROVAL_PROHIBITED'));
    assert.ok(audit.some((e) => e.eventType === 'ACTION_EXECUTED'));
    verifyChains(audit);
  } finally {
    await s.shutdown();
  }
});

test('the database refuses the application user any update/delete of audit history, deletes, drops and DDL', async (t) => {
  const app = await open(APP);
  const raw = (n: string) => app.conn.db!.collection(n);
  const countBefore = await raw('auditEvents').countDocuments();
  assert.ok(countBefore > 0);
  const snapshotBefore = await raw('auditEvents').find({}, { projection: { _id: 0 } }).sort({ _ord: 1 }).toArray();

  const refused: Array<[string, () => Promise<unknown>]> = [
    ['update auditEvents', () => raw('auditEvents').updateOne({}, { $set: { 'doc.summary': 'rewritten' } })],
    ['replace auditEvents', () => raw('auditEvents').replaceOne({}, { rewritten: true })],
    ['delete auditEvents', () => raw('auditEvents').deleteOne({})],
    ['deleteMany auditEvents', () => raw('auditEvents').deleteMany({})],
    ['findOneAndDelete auditEvents', () => raw('auditEvents').findOneAndDelete({})],
    ['update approvals', () => raw('approvals').updateOne({}, { $set: { 'doc.approverId': 'someone' } })],
    ['delete approvals', () => raw('approvals').deleteOne({})],
    ['update agentFindings', () => raw('agentFindings').updateOne({}, { $set: { x: 1 } })],
    ['update scenarioRuns', () => raw('scenarioRuns').updateOne({}, { $set: { x: 1 } })],
    ['delete cases', () => raw('cases').deleteMany({})],
    ['delete executionReceipts', () => raw('executionReceipts').deleteMany({})],
    ['delete memberships', () => raw('memberships').deleteMany({})],
    ['delete tenantAccessGrants', () => raw('tenantAccessGrants').deleteMany({})],
    ['drop auditEvents', () => raw('auditEvents').drop()],
    ['drop cases', () => raw('cases').drop()],
    ['dropDatabase', () => app.conn.db!.dropDatabase()],
    ['createCollection', () => app.conn.db!.createCollection('rogue')],
    ['createIndex', () => raw('auditEvents').createIndex({ summary: 1 })],
    ['dropIndexes', () => raw('auditEvents').dropIndexes()],
    ['collMod', () => app.conn.db!.command({ collMod: 'auditEvents', validator: {} })],
    ['schemaMigrations write', () => raw('schemaMigrations').insertOne({ id: 'rogue' })],
  ];
  const results: string[] = [];
  for (const [name, op] of refused) {
    try {
      await op();
      results.push(`${name}: ALLOWED`);
    } catch (e) {
      results.push(`${name}: ${unauthorized(e) ? 'refused (Unauthorized)' : `failed differently: ${(e as Error).message}`}`);
    }
  }
  for (const r of results) t.diagnostic(r);
  assert.deepEqual(
    results.filter((r) => !r.endsWith('refused (Unauthorized)')),
    [],
    results.join('\n')
  );

  const snapshotAfter = await raw('auditEvents').find({}, { projection: { _id: 0 } }).sort({ _ord: 1 }).toArray();
  assert.deepEqual(snapshotAfter, snapshotBefore, 'audit history unchanged');
  verifyChains(snapshotAfter.map((r) => r.doc as AuditLogEntry));
});
