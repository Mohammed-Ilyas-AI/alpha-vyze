/**
 * Authorization data (ADR 0002 §2.1): users, memberships, tenant access grants and server
 * sessions. In-memory in Phase 2/3; the Phase 4 MongoDB adapter implements the same interface
 * (collections users, memberships, tenantAccessGrants, sessions).
 *
 * Firebase proves WHO the human is. Everything here decides WHAT they may do. Firebase custom
 * claims are never consulted.
 */
import { createHash } from 'node:crypto';

import type { ActorContext, TenantId } from '../../src/domain/types.ts';
import type { TenantAccessGrant } from '../context/requestContext.ts';

export type MembershipRole = ActorContext['role'];

export interface UserRecord {
  userId: string;
  firebaseUid: string;
  email: string;
  displayName: string;
  status: 'ACTIVE' | 'DISABLED';
  createdAt: string;
}

export interface MembershipRecord {
  membershipId: string;
  userId: string;
  organizationId: string;
  tenantId: TenantId;
  bankName: string;
  /**
   * Every role the user holds in this tenant (ADR 0002 §2.1). One membership per (tenantId,
   * userId); the session chooses which role is active, validated against this list. The first
   * role is the default when a session has not selected one.
   */
  roles: MembershipRole[];
  status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED';
  createdAt: string;
}

export interface GrantRecord extends TenantAccessGrant {
  /** Membership that holds the grant (oversight) — grants are never global. */
  membershipId: string;
  revokedAt?: string;
}

export interface SessionRecord {
  /** sha256 of the opaque cookie value; the raw value is never stored. */
  sessionIdHash: string;
  /** Public, non-secret session handle used for socket/stream binding and logs. */
  sessionId: string;
  userId: string;
  firebaseUid: string;
  activeMembershipId: string;
  /** Role the session is acting in; must be one of the active membership's roles. */
  activeRole?: MembershipRole;
  csrfToken: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string;
  revokedAt?: string;
  revokedReason?: string;
  userAgent?: string;
  ipHash?: string;
}

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface IdentityStore {
  findUserByFirebaseUid(uid: string): Promise<UserRecord | null>;
  getUser(userId: string): Promise<UserRecord | null>;
  upsertUser(user: UserRecord): Promise<void>;
  listMemberships(userId: string): Promise<MembershipRecord[]>;
  getMembership(membershipId: string): Promise<MembershipRecord | null>;
  upsertMembership(m: MembershipRecord): Promise<void>;
  listGrants(membershipId: string): Promise<GrantRecord[]>;
  upsertGrant(g: GrantRecord): Promise<void>;
  createSession(s: SessionRecord): Promise<void>;
  getSessionByTokenHash(hash: string): Promise<SessionRecord | null>;
  getSession(sessionId: string): Promise<SessionRecord | null>;
  updateSession(s: SessionRecord): Promise<void>;
  listSessionsForUser(userId: string): Promise<SessionRecord[]>;
}

export class MemoryIdentityStore implements IdentityStore {
  private users = new Map<string, UserRecord>();
  private memberships = new Map<string, MembershipRecord>();
  private grants = new Map<string, GrantRecord>();
  private sessionsByHash = new Map<string, SessionRecord>();
  private sessionsById = new Map<string, SessionRecord>();

  async findUserByFirebaseUid(uid: string) {
    for (const u of this.users.values()) if (u.firebaseUid === uid) return { ...u };
    return null;
  }
  async getUser(userId: string) {
    const u = this.users.get(userId);
    return u ? { ...u } : null;
  }
  async upsertUser(user: UserRecord) {
    this.users.set(user.userId, { ...user });
  }
  async listMemberships(userId: string) {
    return [...this.memberships.values()].filter((m) => m.userId === userId).map((m) => ({ ...m, roles: [...m.roles] }));
  }
  async getMembership(membershipId: string) {
    const m = this.memberships.get(membershipId);
    return m ? { ...m, roles: [...m.roles] } : null;
  }
  async upsertMembership(m: MembershipRecord) {
    // Mirrors the MongoDB unique index (tenantId, userId).
    for (const other of this.memberships.values()) {
      if (other.membershipId !== m.membershipId && other.tenantId === m.tenantId && other.userId === m.userId) {
        throw new Error(`MEMBERSHIP_DUPLICATE: ${m.userId} already has membership ${other.membershipId} in ${m.tenantId}`);
      }
    }
    if (m.roles.length === 0 || new Set(m.roles).size !== m.roles.length) {
      throw new Error('MEMBERSHIP_ROLES_INVALID: roles must be a non-empty list without duplicates');
    }
    this.memberships.set(m.membershipId, { ...m, roles: [...m.roles] });
  }
  async listGrants(membershipId: string) {
    return [...this.grants.values()].filter((g) => g.membershipId === membershipId).map((g) => ({ ...g }));
  }
  async upsertGrant(g: GrantRecord) {
    this.grants.set(g.grantId, { ...g });
  }
  async createSession(s: SessionRecord) {
    this.sessionsByHash.set(s.sessionIdHash, { ...s });
    this.sessionsById.set(s.sessionId, this.sessionsByHash.get(s.sessionIdHash) as SessionRecord);
  }
  async getSessionByTokenHash(hash: string) {
    const s = this.sessionsByHash.get(hash);
    return s ? { ...s } : null;
  }
  async getSession(sessionId: string) {
    const s = this.sessionsById.get(sessionId);
    return s ? { ...s } : null;
  }
  async updateSession(s: SessionRecord) {
    const stored = { ...s };
    this.sessionsByHash.set(s.sessionIdHash, stored);
    this.sessionsById.set(s.sessionId, stored);
  }
  async listSessionsForUser(userId: string) {
    return [...this.sessionsById.values()].filter((s) => s.userId === userId).map((s) => ({ ...s }));
  }
}
