/**
 * Development / test identity seed (ADR 0002 §2.7). Replaces the Phase 1 DEMO_ACTORS sign-in.
 *
 * Seeds demo users, memberships and the lawful-oversight grant into the identity store and,
 * in emulator mode, creates matching email/password accounts in the Firebase Auth EMULATOR.
 * Never runs against a real Firebase project: seedFirebaseEmulator refuses without an emulator
 * host, and the demo password below only works in the emulator.
 */
import type { TenantId } from '../../src/domain/types.ts';
import type { GrantRecord, IdentityStore, MembershipRecord, UserRecord } from './identityStore.ts';

/** Emulator-only credential. Not a secret: it is meaningless outside the local Auth emulator. */
export const DEMO_EMULATOR_PASSWORD = 'vyze-demo-emulator-only';

export interface DemoPersona {
  userId: string;
  firebaseUid: string;
  email: string;
  displayName: string;
  memberships: Array<{ membershipId: string; tenantId: TenantId; bankName: string; roles: MembershipRecord['roles'] }>;
}

const VELORA = { tenantId: 'tenant-velora-demo' as TenantId, bankName: 'Velora Demo Bank' };

export const DEMO_PERSONAS: DemoPersona[] = [
  {
    userId: 'usr_asha',
    firebaseUid: 'fb-demo-asha',
    email: 'asha.nair@velora.demo',
    displayName: 'Asha Nair',
    memberships: [{ membershipId: 'mem_asha_velora', ...VELORA, roles: ['ANALYST'] }],
  },
  {
    userId: 'usr_vikram',
    firebaseUid: 'fb-demo-vikram',
    email: 'vikram.menon@velora.demo',
    displayName: 'Vikram Menon',
    memberships: [{ membershipId: 'mem_vikram_velora', ...VELORA, roles: ['APPROVER'] }],
  },
  {
    userId: 'usr_meera',
    firebaseUid: 'fb-demo-meera',
    email: 'meera.krishnan@velora.demo',
    displayName: 'Meera Krishnan',
    memberships: [{ membershipId: 'mem_meera_velora', ...VELORA, roles: ['AUDITOR'] }],
  },
  {
    userId: 'usr_priya',
    firebaseUid: 'fb-demo-priya',
    email: 'priya.subramani@northstar.demo',
    displayName: 'Priya Subramani',
    memberships: [
      { membershipId: 'mem_priya_northstar', tenantId: 'tenant-northstar-demo', bankName: 'Northstar Demo Bank', roles: ['ANALYST'] },
    ],
  },
  {
    userId: 'usr_devon',
    firebaseUid: 'fb-demo-devon',
    email: 'devon.rao@orbis.demo',
    displayName: 'Devon Rao',
    memberships: [{ membershipId: 'mem_devon_orbis', tenantId: 'tenant-orbis-demo', bankName: 'Orbis Demo Bank', roles: ['ANALYST'] }],
  },
  {
    userId: 'usr_jco',
    firebaseUid: 'fb-demo-jco',
    email: 'oversight@jco.demo',
    displayName: 'Joint Cyber Oversight',
    memberships: [{ membershipId: 'mem_jco_velora', ...VELORA, roles: ['LAWFUL_OVERSIGHT'] }],
  },
  {
    // One human holding two roles in ONE membership (ADR 0002: unique per tenant and user). Proves
    // that 4-eyes compares the canonical userId across roles and sessions.
    userId: 'usr_ravi',
    firebaseUid: 'fb-demo-ravi',
    email: 'ravi.iyer@velora.demo',
    displayName: 'Ravi Iyer',
    memberships: [
      { membershipId: 'mem_ravi_velora', ...VELORA, roles: ['ANALYST', 'APPROVER'] },
    ],
  },
];

export const LAWFUL_GRANT_ID = 'grant_jco_velora_read';

export async function seedIdentityStore(store: IdentityStore, now = new Date()): Promise<void> {
  const createdAt = now.toISOString();
  for (const p of DEMO_PERSONAS) {
    const user: UserRecord = {
      userId: p.userId,
      firebaseUid: p.firebaseUid,
      email: p.email,
      displayName: p.displayName,
      status: 'ACTIVE',
      createdAt,
    };
    await store.upsertUser(user);
    for (const m of p.memberships) {
      await store.upsertMembership({
        membershipId: m.membershipId,
        userId: p.userId,
        organizationId: `org_${m.tenantId}`,
        tenantId: m.tenantId,
        bankName: m.bankName,
        roles: [...m.roles],
        status: 'ACTIVE',
        createdAt,
      });
    }
  }
  const grant: GrantRecord = {
    grantId: LAWFUL_GRANT_ID,
    membershipId: 'mem_jco_velora',
    grantorTenantId: 'tenant-velora-demo',
    granteeTenantId: 'tenant-velora-demo',
    scope: 'READ',
    lawfulRequestId: 'LAWFUL_REQUEST_SIMULATED-2026-884',
    expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString(),
  };
  await store.upsertGrant(grant);
}

/** Public persona list for the demo switcher (emulator mode only). */
export function demoPersonaDirectory() {
  return DEMO_PERSONAS.map((p) => ({
    actorId: p.userId,
    displayName: p.displayName,
    role: p.memberships[0].roles[0],
    tenantId: p.memberships[0].tenantId,
    bankName: p.memberships[0].bankName,
    email: p.email,
  }));
}

interface EmulatorAdmin {
  createUser(props: { uid: string; email: string; password: string; displayName: string; emailVerified: boolean }): Promise<unknown>;
  getUser(uid: string): Promise<unknown>;
}

/** Creates the demo accounts in the Firebase Auth EMULATOR (idempotent). */
export async function seedFirebaseEmulator(admin: EmulatorAdmin, emulatorHost: string | undefined): Promise<number> {
  if (!emulatorHost) throw new Error('seedFirebaseEmulator only runs against the Firebase Auth emulator.');
  let created = 0;
  for (const p of DEMO_PERSONAS) {
    try {
      await admin.getUser(p.firebaseUid);
    } catch {
      await admin.createUser({
        uid: p.firebaseUid,
        email: p.email,
        password: DEMO_EMULATOR_PASSWORD,
        displayName: p.displayName,
        emailVerified: true,
      });
      created += 1;
    }
  }
  return created;
}

interface HostedDemoAdmin extends EmulatorAdmin {
  updateUser(uid: string, props: { password: string; email: string; displayName: string; disabled: boolean }): Promise<unknown>;
}

/**
 * Hosted demo (VYZE_HOSTED_DEMO=true): makes the demo personas exist in the REAL Firebase
 * project with the operator-supplied shared password. Runs at boot, so a reviewer who changes a
 * demo account's password or email is undone on the next start. Demo-bank data only.
 */
export async function ensureHostedDemoAccounts(admin: HostedDemoAdmin, password: string): Promise<{ created: number; reset: number }> {
  if (password.length < 12) throw new Error('VYZE_DEMO_PASSWORD must be at least 12 characters.');
  let created = 0;
  let reset = 0;
  for (const p of DEMO_PERSONAS) {
    let exists = true;
    try {
      await admin.getUser(p.firebaseUid);
    } catch {
      exists = false;
    }
    if (exists) {
      await admin.updateUser(p.firebaseUid, { password, email: p.email, displayName: p.displayName, disabled: false });
      reset += 1;
    } else {
      await admin.createUser({ uid: p.firebaseUid, email: p.email, password, displayName: p.displayName, emailVerified: true });
      created += 1;
    }
  }
  return { created, reset };
}
