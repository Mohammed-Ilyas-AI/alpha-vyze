/**
 * Phase 4.1 — pre-cut-over corrections A1 (ADR 0002 membership model) and A2 (grant retention).
 *
 * A1: one membership per (tenantId, userId) with roles[]; the session's active role is validated
 *     against the membership on every request; the canonical userId stays the actor.
 * A2: tenantAccessGrants carry no TTL index; expired and revoked grants are kept.
 * Both are checked on the memory store and on MongoDB (MongoMemoryReplSet).
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { withSystemContext } from '../server/context/requestContext.ts';
import { seedIdentityStore } from '../server/identity/devIdentitySeed.ts';
import { MemoryIdentityStore, type IdentityStore, type MembershipRecord } from '../server/identity/identityStore.ts';
import { MongoIdentityStore } from '../server/persistence/mongo/identityStore.ts';
import { describeIndexes } from '../server/persistence/mongo/system/indexes.ts';
import { closeAll, openTestDatabase, stopReplSet } from './helpers/mongo.ts';
import { createTestStack } from './helpers/stack.ts';

after(async () => {
  await closeAll();
  await stopReplSet();
});

const ravi = (over: Partial<MembershipRecord> = {}): MembershipRecord => ({
  membershipId: 'mem_ravi_velora',
  userId: 'usr_ravi',
  organizationId: 'org_tenant-velora-demo',
  tenantId: 'tenant-velora-demo',
  bankName: 'Velora Demo Bank',
  roles: ['ANALYST', 'APPROVER'],
  status: 'ACTIVE',
  createdAt: '2026-12-06T00:00:00.000Z',
  ...over,
});

async function duplicateMembershipRefused(store: IdentityStore) {
  await seedIdentityStore(store);
  // A second membership for the same (tenant, user) is refused, whatever its role.
  await assert.rejects(store.upsertMembership(ravi({ membershipId: 'mem_ravi_second', roles: ['AUDITOR'] })));
  // Updating the existing membership's roles is allowed.
  await store.upsertMembership(ravi({ roles: ['APPROVER'] }));
  assert.deepEqual((await store.getMembership('mem_ravi_velora'))?.roles, ['APPROVER']);
  // The same user may hold a membership in another tenant.
  await store.upsertMembership(
    ravi({ membershipId: 'mem_ravi_orbis', tenantId: 'tenant-orbis-demo', organizationId: 'org_tenant-orbis-demo', bankName: 'Orbis Demo Bank', roles: ['ANALYST'] })
  );
  assert.equal((await store.listMemberships('usr_ravi')).length, 2);
  // Empty or duplicated role lists are refused.
  await assert.rejects(store.upsertMembership(ravi({ roles: [] })));
  await assert.rejects(store.upsertMembership(ravi({ roles: ['ANALYST', 'ANALYST'] })));
}

test('A1 memory: one membership per (tenant, user); roles[] validated', async () => {
  await duplicateMembershipRefused(new MemoryIdentityStore());
});

test('A1 mongo: unique (tenantId, userId) is enforced by the database', async () => {
  const db = await openTestDatabase();
  await duplicateMembershipRefused(new MongoIdentityStore(db));
  // Legacy actingRole fields are not returned and are removed on upsert.
  const row = await withSystemContext('test', async () => await db.models.raw.memberships.findOne({ membershipId: 'mem_ravi_velora' }).lean());
  assert.equal((row as Record<string, unknown>).actingRole, undefined);
});

test('A1: a role removed from the membership ends that role for live sessions (fail closed)', async () => {
  const stack = await createTestStack();
  try {
    const jar = await stack.signIn('usr_ravi', { role: 'APPROVER' });
    const before = await stack.json<{ actor: { role: string; actorId: string } }>('GET', '/api/auth/session', { jar });
    assert.equal(before.body.actor.role, 'APPROVER');
    assert.equal(before.body.actor.actorId, 'usr_ravi');

    await stack.identityStore.upsertMembership(ravi({ roles: ['ANALYST'] }));
    const denied = await stack.json<{ error: string }>('GET', '/api/snapshot', { jar });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, 'ROLE_NOT_IN_MEMBERSHIP');

    // The stale session cannot even switch role (it no longer resolves); a fresh sign-in gets a
    // role the membership still grants.
    const sw = await stack.json('POST', '/api/auth/active-membership', {
      jar,
      body: { membershipId: 'mem_ravi_velora', role: 'ANALYST' },
    });
    assert.equal(sw.status, 403);
    const fresh = await stack.signIn('usr_ravi');
    const now = await stack.json<{ actor: { role: string } }>('GET', '/api/auth/session', { jar: fresh });
    assert.equal(now.body.actor.role, 'ANALYST');
  } finally {
    await stack.close();
  }
});

test('A1: a session cannot select another user\'s membership even with a role it holds', async () => {
  const stack = await createTestStack();
  try {
    const asha = await stack.signIn('usr_asha');
    const r = await stack.json<{ error: string }>('POST', '/api/auth/active-membership', {
      jar: asha,
      body: { membershipId: 'mem_ravi_velora', role: 'ANALYST' },
    });
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'MEMBERSHIP_FORBIDDEN');
  } finally {
    await stack.close();
  }
});

test('A2 mongo: no TTL index on tenantAccessGrants; expired and revoked grants are retained', async () => {
  const db = await openTestDatabase();
  const idx = await describeIndexes(db.models.all);
  assert.ok(!idx.tenantAccessGrants.some((i) => i.ttl !== undefined), JSON.stringify(idx.tenantAccessGrants));

  const store = new MongoIdentityStore(db);
  const long = new Date('2020-01-01T00:00:00.000Z').toISOString();
  await store.upsertGrant({
    grantId: 'grant_expired_2020',
    membershipId: 'mem_jco_velora',
    grantorTenantId: 'tenant-velora-demo',
    granteeTenantId: 'tenant-velora-demo',
    scope: 'READ',
    lawfulRequestId: 'LAWFUL_REQUEST_SIMULATED-2020-001',
    expiresAt: long,
  });
  await store.upsertGrant({
    grantId: 'grant_revoked_2021',
    membershipId: 'mem_jco_velora',
    grantorTenantId: 'tenant-velora-demo',
    granteeTenantId: 'tenant-velora-demo',
    scope: 'READ',
    lawfulRequestId: 'LAWFUL_REQUEST_SIMULATED-2021-002',
    expiresAt: '2021-06-01T00:00:00.000Z',
    revokedAt: '2021-03-01T00:00:00.000Z',
  });
  const kept = (await store.listGrants('mem_jco_velora')).map((g) => g.grantId).sort();
  assert.deepEqual(kept, ['grant_expired_2020', 'grant_revoked_2021']);
});

test('A2 mongo: an existing TTL index from Phase 4 is dropped when indexes are synchronised', async () => {
  const first = await openTestDatabase();
  const name = first.dbName;
  // Recreate the Phase 4 TTL index, as an already-provisioned database would have it.
  await first.models.raw.tenantAccessGrants.collection.createIndex(
    { expiresAtDate: 1 },
    { expireAfterSeconds: 90 * 24 * 3600, name: 'expiresAtDate_1' }
  );
  assert.ok((await describeIndexes(first.models.all)).tenantAccessGrants.some((i) => i.ttl !== undefined));
  await first.close();
  const second = await openTestDatabase(name);
  assert.ok(!(await describeIndexes(second.models.all)).tenantAccessGrants.some((i) => i.ttl !== undefined));
});
