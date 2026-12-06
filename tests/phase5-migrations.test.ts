/**
 * Phase 5 — versioned migrations, explicit seeding and server-mode startup gates (MongoDB).
 *
 * - Fresh database: the application-mode open (no DDL, requireMigrations) is NOT ready until
 *   migrate runs; migrate is idempotent, single-runner and checksum-protected.
 * - Phase 4 database: per-role memberships are merged (archived copies kept), grants and live
 *   sessions re-pointed, the TTL index dropped, and audit history left byte-identical.
 * - Seed commands are explicit upserts; nothing reloads fixtures; an uninitialised workspace is
 *   refused when bootstrapWorkspace is false.
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { withSystemContext } from '../server/context/requestContext.ts';
import { MongoIdentityStore } from '../server/persistence/mongo/identityStore.ts';
import {
  seedDemo,
  seedInstitution,
  seedMembership,
  seedOrganization,
  seedUser,
  seedWorkspace,
} from '../server/persistence/mongo/provisioning.ts';
import { createMongoDatabase, type MongoDatabase } from '../server/persistence/mongo/repositories.ts';
import { describeIndexes } from '../server/persistence/mongo/system/indexes.ts';
import { MIGRATIONS, migrationStatus, runMigrations } from '../server/persistence/mongo/system/migrations.ts';
import { createServices } from '../server/services/index.ts';
import type { AuditLogEntry } from '../src/domain/types.ts';
import { boot, verifyChains } from './helpers/persistenceContract.ts';
import { closeAll, openTestDatabase, replSetUri, stopReplSet } from './helpers/mongo.ts';

const appMode = async (dbName: string) =>
  createMongoDatabase({ uri: await replSetUri(), dbName, ensureIndexes: false, requireMigrations: true });

const opened: MongoDatabase[] = [];
after(async () => {
  // App-mode connections first, then the test databases, then the replica set.
  for (const d of opened) await d.close().catch(() => undefined);
  await closeAll();
  await stopReplSet();
});

test('fresh database: not ready until migrate; migrate is idempotent, locked and checksum-protected', async () => {
  const name = `vyze_test_mig_${Date.now().toString(36)}`;
  const app = await appMode(name);
  opened.push(app);
  const before = await app.readiness();
  assert.equal(before.ready, false);
  assert.deepEqual(before.schema?.pending, MIGRATIONS.map((m) => m.id));

  const migrator = await openTestDatabase(name); // a second connection (the migration user's)
  // openTestDatabase syncs indexes on open; the migration record is still what gates readiness.
  const r1 = await runMigrations(migrator.conn, migrator.models.all);
  assert.deepEqual(r1.applied, MIGRATIONS.map((m) => m.id));
  assert.deepEqual(r1.drift, []);
  const r2 = await runMigrations(migrator.conn, migrator.models.all);
  assert.deepEqual(r2.applied, [], 'second run applies nothing');
  assert.equal(r2.skipped.length, MIGRATIONS.length);

  const ready = await app.readiness();
  assert.equal(ready.ready, true, JSON.stringify(ready));
  assert.deepEqual(ready.schema, { current: true, pending: [], indexDrift: [] });

  // A second concurrent runner is refused while the lock is held.
  const migrations = migrator.conn.db!.collection('schemaMigrations');
  await migrations.insertOne({ _id: '__migration_lock__' as never, lockedAt: 'test' });
  await assert.rejects(runMigrations(migrator.conn, migrator.models.all), /holds the lock/);
  await migrations.deleteOne({ _id: '__migration_lock__' as never });

  // Editing an applied migration is detected.
  await migrations.updateOne({ id: MIGRATIONS[0].id }, { $set: { checksum: 'tampered' } });
  await assert.rejects(runMigrations(migrator.conn, migrator.models.all), /checksum mismatch/);
  const tampered = await app.readiness();
  assert.equal(tampered.ready, false);
  assert.match(tampered.schema!.pending.join(), /checksum mismatch/);
});

test('index drift (an unexpected index) makes the application-mode database not ready', async () => {
  const db = await openTestDatabase();
  await runMigrations(db.conn, db.models.all);
  const app = await appMode(db.dbName);
  opened.push(app);
  assert.equal((await app.readiness()).ready, true);
  await db.models.raw.tenantAccessGrants.collection.createIndex({ expiresAtDate: 1 }, { expireAfterSeconds: 60, name: 'rogue_ttl' });
  const r = await app.readiness();
  assert.equal(r.ready, false);
  assert.match(r.schema!.indexDrift.join(), /tenantAccessGrants/);
  // migrate does not "fix" drift silently by re-running an applied migration...
  const again = await runMigrations(db.conn, db.models.all);
  assert.deepEqual(again.applied, []);
  assert.equal(again.drift.length, 1, 'drift is reported by migrate');
});

test('Phase 4 database: memberships merged and archived, grants/sessions re-pointed, TTL dropped, audit untouched', async () => {
  const db = await openTestDatabase();
  const s = await boot(db);
  await s.shutdown();
  const raw = (n: string) => db.conn.db!.collection(n);
  // Recreate the Phase 4 shape: per-role memberships with actingRole, the old unique index and
  // the 90-day TTL on grants.
  await raw('memberships').dropIndexes();
  await raw('memberships').createIndex({ tenantId: 1, userId: 1, actingRole: 1 }, { unique: true });
  await raw('tenantAccessGrants').createIndex({ expiresAtDate: 1 }, { expireAfterSeconds: 90 * 24 * 3600 });
  const base = { userId: 'usr_ravi', organizationId: 'org_tenant-velora-demo', tenantId: 'tenant-velora-demo', bankName: 'Velora Demo Bank', status: 'ACTIVE' };
  await raw('memberships').insertMany([
    { ...base, membershipId: 'mem_ravi_analyst', roles: ['ANALYST'], actingRole: 'ANALYST', createdAt: '2026-11-01T00:00:00.000Z' },
    { ...base, membershipId: 'mem_ravi_approver', roles: ['APPROVER'], actingRole: 'APPROVER', createdAt: '2026-11-02T00:00:00.000Z' },
    { ...base, userId: 'usr_asha', membershipId: 'mem_asha_velora', roles: ['ANALYST'], actingRole: 'ANALYST', createdAt: '2026-11-01T00:00:00.000Z' },
  ]);
  await raw('tenantAccessGrants').insertOne({
    grantId: 'grant_legacy',
    membershipId: 'mem_ravi_approver',
    grantorTenantId: 'tenant-velora-demo',
    granteeTenantId: 'tenant-velora-demo',
    scope: 'READ',
    expiresAt: '2026-01-01T00:00:00.000Z',
    expiresAtDate: new Date('2026-01-01T00:00:00.000Z'),
  });
  await raw('sessions').insertOne({
    sessionIdHash: 'a'.repeat(64),
    sessionId: 'ses_legacy',
    userId: 'usr_ravi',
    firebaseUid: 'fb-demo-ravi',
    activeMembershipId: 'mem_ravi_approver',
    csrfToken: 'x',
    createdAt: '2026-12-01T00:00:00.000Z',
    expiresAt: '2026-12-31T00:00:00.000Z',
    expiresAtDate: new Date('2026-12-31T00:00:00.000Z'),
    lastSeenAt: '2026-12-01T00:00:00.000Z',
  });
  const auditBefore = await raw('auditEvents').find({}, { projection: { _id: 0 } }).sort({ _ord: 1 }).toArray();
  assert.ok(auditBefore.length > 0);

  const r = await runMigrations(db.conn, db.models.all);
  assert.deepEqual(r.drift, []);

  const store = new MongoIdentityStore(db);
  const ravi = await store.listMemberships('usr_ravi');
  assert.equal(ravi.length, 1);
  assert.equal(ravi[0].membershipId, 'mem_ravi_analyst', 'the oldest membership survives');
  assert.deepEqual(ravi[0].roles, ['ANALYST', 'APPROVER']);
  const archived = await raw('membershipsArchive').findOne({ membershipId: 'mem_ravi_approver' });
  assert.equal(archived?.mergedInto, 'mem_ravi_analyst');
  assert.equal(archived?.actingRole, 'APPROVER', 'the archived copy is the original row');
  assert.equal((await store.listGrants('mem_ravi_analyst'))[0]?.grantId, 'grant_legacy', 'expired grant kept and re-pointed');
  const session = await store.getSession('ses_legacy');
  assert.equal(session?.activeMembershipId, 'mem_ravi_analyst');
  assert.equal(session?.activeRole, 'APPROVER', 'the session keeps the role it was acting in');
  assert.equal(await raw('memberships').countDocuments({ actingRole: { $exists: true } }), 0);
  const idx = await describeIndexes(db.models.all);
  assert.ok(!idx.tenantAccessGrants.some((i) => i.ttl !== undefined));
  assert.ok(idx.memberships.some((i) => JSON.stringify(i.key) === '{"tenantId":1,"userId":1}' && i.unique));

  const auditAfter = await raw('auditEvents').find({}, { projection: { _id: 0 } }).sort({ _ord: 1 }).toArray();
  assert.deepEqual(auditAfter, auditBefore, 'audit history byte-identical');
  verifyChains(auditAfter.map((e) => e.doc as AuditLogEntry));
});

test('explicit seed commands are idempotent upserts with referential checks; no fixture reload', async () => {
  const db = await openTestDatabase();
  await runMigrations(db.conn, db.models.all);

  // Uninitialised workspace is refused in server mode...
  const refused = createServices({ database: db, bootstrapWorkspace: false, dispatcher: { autoDispatch: false } });
  await assert.rejects(refused.ready, /seed workspace/);
  // ...until the explicit command initialises it once.
  assert.equal((await seedWorkspace(db)).action, 'created');
  assert.equal((await seedWorkspace(db)).action, 'unchanged');
  const runs1 = await withSystemContext('t', async () => (await db.repos.scenarioRuns.listAll()).length);

  assert.equal((await seedOrganization(db, { organizationId: 'org_acme', name: 'Acme Holdings' })).action, 'created');
  assert.equal((await seedOrganization(db, { organizationId: 'org_acme', name: 'Acme Holdings' })).action, 'unchanged');
  await assert.rejects(seedInstitution(db, { tenantId: 'tenant-velora-demo', legalName: 'X', organizationId: 'org_missing' }), /does not exist/);
  await assert.rejects(seedInstitution(db, { tenantId: 'Not A Tenant', legalName: 'X', organizationId: 'org_acme' }), /Invalid tenant id/);
  const inst = await seedInstitution(db, { tenantId: 'tenant-acme-bank', legalName: 'Acme Bank Ltd', organizationId: 'org_acme' });
  assert.equal(inst.action, 'created');
  assert.match(inst.warning ?? '', /not yet served/);
  assert.equal((await seedInstitution(db, { tenantId: 'tenant-acme-bank', legalName: 'Acme Bank Ltd', organizationId: 'org_acme' })).action, 'unchanged');

  await assert.rejects(
    seedMembership(db, { membershipId: 'mem_x', userId: 'usr_nobody', tenantId: 'tenant-acme-bank', roles: ['ANALYST'], organizationId: 'org_acme' }),
    /User usr_nobody does not exist/
  );
  const u = { userId: 'usr_kiran', firebaseUid: 'fb-kiran', email: 'kiran@acme.test', displayName: 'Kiran' };
  assert.equal((await seedUser(db, u)).action, 'created');
  assert.equal((await seedUser(db, u)).action, 'unchanged');
  await assert.rejects(seedUser(db, { ...u, userId: 'usr_other' }), /already bound/);
  const m = { membershipId: 'mem_kiran_acme', userId: 'usr_kiran', tenantId: 'tenant-acme-bank', roles: ['ANALYST'], organizationId: 'org_acme' };
  assert.equal((await seedMembership(db, m)).action, 'created');
  assert.equal((await seedMembership(db, { ...m, roles: ['ANALYST', 'APPROVER'] })).action, 'updated');
  await assert.rejects(seedMembership(db, { ...m, membershipId: 'mem_kiran_second' }), /one per tenant and user/);
  await assert.rejects(seedMembership(db, { ...m, roles: ['ADMIN'] }), /Unknown role/);
  const kept = await new MongoIdentityStore(db).getMembership('mem_kiran_acme');
  assert.deepEqual(kept?.roles, ['ANALYST', 'APPROVER']);
  assert.equal(kept?.bankName, 'Acme Bank Ltd');

  // Demo seeding is additive and leaves the scenario history alone.
  await seedDemo(db);
  await seedDemo(db);
  const runs2 = await withSystemContext('t', async () => (await db.repos.scenarioRuns.listAll()).length);
  assert.equal(runs2, runs1, 'no fixture reload');
  assert.equal((await new MongoIdentityStore(db).listMemberships('usr_ravi')).length, 1);

  // And the server-mode boot now succeeds on the persisted workspace.
  const app = await appMode(db.dbName);
  opened.push(app);
  assert.equal((await app.readiness()).ready, true);
  const s = createServices({ database: app, bootstrapWorkspace: false, dispatcher: { autoDispatch: false } });
  await s.ready;
  await s.shutdown();
  assert.equal(await withSystemContext('t', async () => (await app.repos.scenarioRuns.listAll()).length), runs1);
  const status = await migrationStatus(app.conn);
  assert.deepEqual(status.pending, []);
});
