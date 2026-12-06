/**
 * Phase 5 — explicit, idempotent provisioning commands (scripts/db.ts `seed ...`).
 *
 * Every function here is an UPSERT run by an operator with the migration user; none deletes,
 * reloads fixtures, or touches audit history. Each runs as a named system operation through the
 * guarded models and repositories (no raw driver access). Records that already exist keep their
 * createdAt; only the stated fields change.
 */
import { withSystemContext } from '../../context/requestContext.ts';
import { DEMO_PERSONAS, LAWFUL_GRANT_ID, seedIdentityStore } from '../../identity/devIdentitySeed.ts';
import type { MembershipRole } from '../../identity/identityStore.ts';
import type { InstitutionRecord } from '../../repositories/types.ts';
import { createServices } from '../../services/index.ts';
import { MockBankConnector } from '../../connectors/mockBankConnector.ts';
import { SYSTEM_ACTOR } from '../../context/requestContext.ts';
import { DEMO_TENANTS } from '../tenantGuard.ts';
import { MongoIdentityStore } from './identityStore.ts';
import type { MongoDatabase } from './repositories.ts';
import { TENANT_ID_PATTERN } from './schemas.ts';

const ROLES: MembershipRole[] = ['ANALYST', 'APPROVER', 'AUDITOR', 'LAWFUL_OVERSIGHT'];
const sys = <T>(what: string, fn: () => Promise<T>) => withSystemContext(`provision:${what}`, async () => await fn());

export interface SeedResult {
  action: 'created' | 'updated' | 'unchanged';
  id: string;
  warning?: string;
}

export async function seedOrganization(db: MongoDatabase, o: { organizationId: string; name: string }): Promise<SeedResult> {
  return sys('organization', async () => {
    const before = await db.models.raw.organizations.findOne({ organizationId: o.organizationId }).lean();
    await db.models.raw.organizations.updateOne(
      { organizationId: o.organizationId },
      {
        $set: { name: o.name },
        $setOnInsert: { organizationId: o.organizationId, status: 'ACTIVE', tenantIds: [], createdAt: new Date().toISOString() },
      },
      { upsert: true, runValidators: true }
    );
    return { action: !before ? 'created' : before.name === o.name ? 'unchanged' : 'updated', id: o.organizationId };
  });
}

export async function seedInstitution(
  db: MongoDatabase,
  i: { tenantId: string; legalName: string; shortName?: string; organizationId: string }
): Promise<SeedResult> {
  if (!TENANT_ID_PATTERN.test(i.tenantId)) throw new Error(`Invalid tenant id "${i.tenantId}" (expected tenant-<slug>).`);
  return sys('institution', async () => {
    const org = await db.models.raw.organizations.findOne({ organizationId: i.organizationId }).lean();
    if (!org) throw new Error(`Organization ${i.organizationId} does not exist. Seed it first.`);
    const tenantId = i.tenantId as InstitutionRecord['tenantId'];
    const existing = await db.repos.institutions.listAll().then((all) => all.find((x) => x.tenantId === tenantId) ?? null);
    const next: InstitutionRecord = {
      id: tenantId,
      tenantId,
      legalName: i.legalName,
      shortName: i.shortName ?? i.legalName.split(' ')[0],
      kind: 'BANK',
      country: 'IN',
      status: existing?.status ?? 'ACTIVE',
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    const same = existing && existing.legalName === next.legalName && existing.shortName === next.shortName;
    if (!same) await db.uow.run(async () => void (await db.repos.institutions.upsert(next)));
    await db.models.raw.organizations.updateOne({ organizationId: i.organizationId }, { $addToSet: { tenantIds: tenantId } });
    return {
      action: !existing ? 'created' : same ? 'unchanged' : 'updated',
      id: tenantId,
      warning: DEMO_TENANTS.includes(tenantId)
        ? undefined
        : 'The running application serves the fixed demo tenant set; this institution is stored but not yet served (Phase 6 tenant onboarding).',
    };
  });
}

export async function seedUser(
  db: MongoDatabase,
  u: { userId: string; firebaseUid: string; email: string; displayName: string }
): Promise<SeedResult> {
  const store = new MongoIdentityStore(db);
  const existing = await store.getUser(u.userId);
  const byUid = await store.findUserByFirebaseUid(u.firebaseUid);
  if (byUid && byUid.userId !== u.userId) throw new Error(`Firebase uid is already bound to ${byUid.userId}.`);
  await store.upsertUser({ ...u, status: existing?.status ?? 'ACTIVE', createdAt: existing?.createdAt ?? new Date().toISOString() });
  const same = existing && existing.email === u.email && existing.displayName === u.displayName && existing.firebaseUid === u.firebaseUid;
  return { action: !existing ? 'created' : same ? 'unchanged' : 'updated', id: u.userId };
}

export async function seedMembership(
  db: MongoDatabase,
  m: { membershipId: string; userId: string; tenantId: string; roles: string[]; organizationId: string }
): Promise<SeedResult> {
  const roles = m.roles.map((r) => r.trim().toUpperCase()) as MembershipRole[];
  for (const r of roles) if (!ROLES.includes(r)) throw new Error(`Unknown role ${r} (expected ${ROLES.join(', ')}).`);
  const store = new MongoIdentityStore(db);
  if (!(await store.getUser(m.userId))) throw new Error(`User ${m.userId} does not exist. Seed it first.`);
  const institution = await sys('membership-institution', async () =>
    (await db.repos.institutions.listAll()).find((i) => i.tenantId === m.tenantId)
  );
  if (!institution) throw new Error(`Institution ${m.tenantId} does not exist. Seed it first.`);
  const org = await sys('membership-org', async () => await db.models.raw.organizations.findOne({ organizationId: m.organizationId }).lean());
  if (!org) throw new Error(`Organization ${m.organizationId} does not exist. Seed it first.`);
  const existing = await store.getMembership(m.membershipId);
  const sameTenantUser = (await store.listMemberships(m.userId)).find((x) => x.tenantId === m.tenantId);
  if (sameTenantUser && sameTenantUser.membershipId !== m.membershipId) {
    throw new Error(
      `${m.userId} already has membership ${sameTenantUser.membershipId} in ${m.tenantId} (one per tenant and user). Update that membership's roles instead.`
    );
  }
  await store.upsertMembership({
    membershipId: m.membershipId,
    userId: m.userId,
    organizationId: m.organizationId,
    tenantId: institution.tenantId,
    bankName: institution.legalName,
    roles,
    status: existing?.status ?? 'ACTIVE',
    createdAt: existing?.createdAt ?? new Date().toISOString(),
  });
  const same = existing && existing.roles.join(',') === roles.join(',');
  return { action: !existing ? 'created' : same ? 'unchanged' : 'updated', id: m.membershipId };
}

/**
 * First-run workspace initialisation (policies, demo institutions, initial scenario). Refuses
 * nothing destructive: a database that already has a workspace is left exactly as it is.
 */
export async function seedWorkspace(db: MongoDatabase): Promise<SeedResult> {
  const ws = await sys('workspace-check', () => db.repos.workspace.get());
  if (ws.scenarioRunCounter > 0) return { action: 'unchanged', id: 'workspace' };
  const services = createServices({
    database: db,
    bootstrapActor: SYSTEM_ACTOR,
    connector: new MockBankConnector(),
    dispatcher: { autoDispatch: false },
    bootstrapWorkspace: true,
  });
  await services.ready;
  await services.shutdown();
  return { action: 'created', id: 'workspace' };
}

/**
 * Development only: the synthetic demo organisations, personas, memberships and the simulated
 * lawful-oversight grant (the same data the Firebase Auth EMULATOR accounts sign in as).
 */
export async function seedDemo(db: MongoDatabase): Promise<SeedResult[]> {
  const out: SeedResult[] = [];
  for (const tenantId of DEMO_TENANTS) {
    out.push(await seedOrganization(db, { organizationId: `org_${tenantId}`, name: `${tenantId} (demo organisation)` }));
  }
  out.push(await seedWorkspace(db));
  for (const tenantId of DEMO_TENANTS) {
    await sys('demo-org-link', async () => {
      await db.models.raw.organizations.updateOne({ organizationId: `org_${tenantId}` }, { $addToSet: { tenantIds: tenantId } });
    });
  }
  const store = new MongoIdentityStore(db);
  const before = new Set((await Promise.all(DEMO_PERSONAS.map((p) => store.getUser(p.userId)))).filter(Boolean).map((u) => u!.userId));
  await seedIdentityStore(store);
  for (const p of DEMO_PERSONAS) out.push({ action: before.has(p.userId) ? 'updated' : 'created', id: p.userId });
  out.push({ action: 'updated', id: LAWFUL_GRANT_ID });
  return out;
}
