/**
 * MongoDB identity store (ADR 0002 §2.1): users, memberships, tenantAccessGrants, sessions.
 *
 * Identity data is platform scope and is read before any user context exists (session
 * resolution), so every call runs as a named system operation. Nothing here trusts request
 * input for authority: callers pass ids resolved from a verified Firebase token or from the
 * opaque session cookie hash.
 *
 * Sessions persist across restarts; expired sessions are purged by a TTL index one day after
 * expiry (they are already refused at expiry by SessionService).
 */
import { withSystemContext } from '../../context/requestContext.ts';
import type {
  GrantRecord,
  IdentityStore,
  MembershipRecord,
  SessionRecord,
  UserRecord,
} from '../../identity/identityStore.ts';
import type { MongoDatabase } from './repositories.ts';

type Rec = Record<string, unknown>;

const strip = <T>(row: Rec | null | undefined, drop: string[]): T | null => {
  if (!row) return null;
  const out: Rec = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === '_id' || drop.includes(k) || v === null || v === undefined) continue;
    out[k] = v;
  }
  return out as T;
};

export class MongoIdentityStore implements IdentityStore {
  constructor(private readonly db: MongoDatabase) {}

  private get m() {
    return this.db.models.raw;
  }
  private sys<T>(what: string, fn: () => Promise<T>): Promise<T> {
    return withSystemContext(`identity:${what}`, fn);
  }

  findUserByFirebaseUid(uid: string) {
    return this.sys('user-by-uid', async () => strip<UserRecord>(await this.m.users.findOne({ firebaseUid: uid }).lean(), ['emailLower']));
  }
  getUser(userId: string) {
    return this.sys('user', async () => strip<UserRecord>(await this.m.users.findOne({ userId }).lean(), ['emailLower']));
  }
  upsertUser(user: UserRecord) {
    return this.sys('upsert-user', async () => {
      await this.m.users.updateOne(
        { userId: user.userId },
        { $set: { ...user, emailLower: user.email.toLowerCase() } },
        { upsert: true, runValidators: true }
      );
    });
  }
  listMemberships(userId: string) {
    return this.sys('memberships', async () =>
      (await this.m.memberships.find({ userId }, null, { sort: { membershipId: 1 } }).lean()).map(
        (r) => strip<MembershipRecord>(r, ['actingRole']) as MembershipRecord
      )
    );
  }
  getMembership(membershipId: string) {
    return this.sys('membership', async () =>
      strip<MembershipRecord>(await this.m.memberships.findOne({ membershipId }).lean(), ['actingRole'])
    );
  }
  upsertMembership(mem: MembershipRecord) {
    return this.sys('upsert-membership', async () => {
      await this.m.memberships.updateOne(
        { membershipId: mem.membershipId },
        // actingRole is the pre-ADR-0002 field; migration 002 removes it from old documents.
        { $set: { ...mem }, $unset: { actingRole: 1 } },
        { upsert: true, runValidators: true, strict: false }
      );
    });
  }
  listGrants(membershipId: string) {
    return this.sys('grants', async () =>
      (await this.m.tenantAccessGrants.find({ membershipId }).lean()).map(
        (r) => strip<GrantRecord>(r, ['expiresAtDate']) as GrantRecord
      )
    );
  }
  upsertGrant(g: GrantRecord) {
    return this.sys('upsert-grant', async () => {
      await this.m.tenantAccessGrants.updateOne(
        { grantId: g.grantId },
        { $set: { ...g, expiresAtDate: new Date(g.expiresAt) } },
        { upsert: true, runValidators: true }
      );
    });
  }
  createSession(s: SessionRecord) {
    return this.sys('create-session', async () => {
      await this.m.sessions.create([{ ...s, expiresAtDate: new Date(s.expiresAt) }]);
    });
  }
  getSessionByTokenHash(hash: string) {
    return this.sys('session-by-hash', async () =>
      strip<SessionRecord>(await this.m.sessions.findOne({ sessionIdHash: hash }).lean(), ['expiresAtDate'])
    );
  }
  getSession(sessionId: string) {
    return this.sys('session', async () =>
      strip<SessionRecord>(await this.m.sessions.findOne({ sessionId }).lean(), ['expiresAtDate'])
    );
  }
  updateSession(s: SessionRecord) {
    return this.sys('update-session', async () => {
      const unset: Rec = {};
      for (const k of ['revokedAt', 'revokedReason', 'userAgent', 'ipHash', 'activeRole'] as const) if (s[k] === undefined) unset[k] = 1;
      await this.m.sessions.updateOne(
        { sessionIdHash: s.sessionIdHash },
        { $set: { ...s, expiresAtDate: new Date(s.expiresAt) }, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
        { runValidators: true }
      );
    });
  }
  listSessionsForUser(userId: string) {
    return this.sys('sessions-for-user', async () =>
      (await this.m.sessions.find({ userId }).lean()).map((r) => strip<SessionRecord>(r, ['expiresAtDate']) as SessionRecord)
    );
  }
}
