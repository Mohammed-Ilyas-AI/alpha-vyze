/**
 * Server sessions (ADR 0002 §2.2–2.4).
 *
 * signIn(idToken):
 *   verify the Firebase ID token (signature, audience, issuer, expiry, revocation) ->
 *   require a recent sign-in (auth_time within 5 minutes) -> resolve the user by firebaseUid
 *   (unknown users get NO implicit access) -> require an active membership -> create a session
 *   record with a random opaque id (only its hash is stored) and a per-session CSRF token.
 * resolve(token): loads the session, checks expiry / idle timeout / revocation, re-loads the
 *   active membership and its grants, and builds the verified UserContext. Nothing from the
 *   request body, headers or query participates.
 * selectMembership(): a REQUEST to switch tenant and/or acting role; succeeds only for the
 *   user's own active membership and a role that membership holds.
 * Revocation (logout, "sign out everywhere", failed sensitive re-check) notifies listeners so
 * SSE streams and Live sockets bound to the session are closed.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { DomainConflictError } from '../../src/domain/stateMachines.ts';
import type { ActorContext } from '../../src/domain/types.ts';
import { activeGrants, userContextFor, type UserContext } from '../context/requestContext.ts';
import {
  hashSessionToken,
  type GrantRecord,
  type IdentityStore,
  type MembershipRecord,
  type MembershipRole,
  type SessionRecord,
  type UserRecord,
} from './identityStore.ts';
import type { IdentityVerifier } from './identityVerifier.ts';

export interface SessionOptions {
  /** Absolute lifetime. Default 8 hours. */
  ttlMs?: number;
  /** Idle timeout. Default 2 hours. */
  idleMs?: number;
  /** Maximum age of the Firebase sign-in when creating a session. Default 300 seconds. */
  recentAuthSec?: number;
}

export interface ResolvedSession {
  session: SessionRecord;
  user: UserRecord;
  membership: MembershipRecord;
  grants: GrantRecord[];
  context: UserContext;
}

export interface SessionSummary {
  sessionId: string;
  user: { userId: string; email: string; displayName: string };
  actor: ActorContext;
  activeMembershipId: string;
  memberships: Array<{
    membershipId: string;
    tenantId: string;
    bankName: string;
    role: ActorContext['role'];
    active: boolean;
  }>;
  expiresAt: string;
}

const unauthenticated = (message = 'No active session. Sign in again.') =>
  new DomainConflictError('UNAUTHENTICATED', message, 401);

export class SessionService {
  private readonly ttlMs: number;
  private readonly idleMs: number;
  private readonly recentAuthSec: number;
  private listeners: Array<(sessionId: string, reason: string) => void> = [];

  constructor(
    private readonly store: IdentityStore,
    private readonly verifier: IdentityVerifier,
    opts: SessionOptions = {}
  ) {
    this.ttlMs = opts.ttlMs ?? 8 * 60 * 60 * 1000;
    this.idleMs = opts.idleMs ?? 2 * 60 * 60 * 1000;
    this.recentAuthSec = opts.recentAuthSec ?? 300;
  }

  onRevoked(listener: (sessionId: string, reason: string) => void): void {
    this.listeners.push(listener);
  }

  private async activeMemberships(userId: string): Promise<MembershipRecord[]> {
    return (await this.store.listMemberships(userId)).filter((m) => m.status === 'ACTIVE');
  }

  async signIn(
    idToken: string,
    meta: { userAgent?: string; ip?: string } = {}
  ): Promise<{ token: string; session: SessionRecord }> {
    const identity = await this.verifier.verifyIdToken(idToken);
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec - identity.authTimeSec > this.recentAuthSec) {
      throw new DomainConflictError(
        'RECENT_SIGN_IN_REQUIRED',
        'Your sign-in is too old to start a new session. Sign in again.',
        401
      );
    }
    const user = await this.store.findUserByFirebaseUid(identity.firebaseUid);
    if (!user || user.status !== 'ACTIVE') {
      throw new DomainConflictError(
        'NO_ACCESS',
        'This account has no access to ALPHA VYZE. Ask a tenant administrator for an invitation.',
        403
      );
    }
    const memberships = await this.activeMemberships(user.userId);
    if (memberships.length === 0) {
      throw new DomainConflictError('NO_ACTIVE_MEMBERSHIP', 'This account has no active bank membership.', 403);
    }

    const token = randomBytes(32).toString('base64url');
    const now = new Date();
    const session: SessionRecord = {
      sessionIdHash: hashSessionToken(token),
      sessionId: `ses_${randomUUID()}`,
      userId: user.userId,
      firebaseUid: identity.firebaseUid,
      activeMembershipId: memberships[0].membershipId,
      activeRole: memberships[0].roles[0],
      csrfToken: randomBytes(24).toString('base64url'),
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.ttlMs).toISOString(),
      lastSeenAt: now.toISOString(),
      userAgent: meta.userAgent?.slice(0, 200),
      ipHash: meta.ip ? createHash('sha256').update(meta.ip).digest('hex').slice(0, 16) : undefined,
    };
    await this.store.createSession(session);
    return { token, session };
  }

  /** Verifies a session cookie value and builds the request's verified context. */
  async resolve(token: string | undefined | null, opts: { touch?: boolean } = {}): Promise<ResolvedSession> {
    if (!token || token.length < 20 || token.length > 200) throw unauthenticated();
    const session = await this.store.getSessionByTokenHash(hashSessionToken(token));
    if (!session) throw unauthenticated();
    return this.resolveRecord(session, opts);
  }

  /**
   * Re-authorizes a session by its public id (Live socket tool calls). The id alone is not a
   * credential: callers only use ids that were bound at upgrade time from a verified cookie.
   */
  async resolveById(sessionId: string | undefined, opts: { touch?: boolean } = {}): Promise<ResolvedSession> {
    if (!sessionId) throw unauthenticated();
    const session = await this.store.getSession(sessionId);
    if (!session) throw unauthenticated();
    return this.resolveRecord(session, opts);
  }

  private async resolveRecord(session: SessionRecord, opts: { touch?: boolean }): Promise<ResolvedSession> {
    const now = Date.now();
    if (session.revokedAt) throw unauthenticated('Your session was signed out. Sign in again.');
    if (new Date(session.expiresAt).getTime() <= now || new Date(session.lastSeenAt).getTime() + this.idleMs <= now) {
      await this.revoke(session.sessionId, 'EXPIRED');
      throw unauthenticated('Your session expired. Sign in again.');
    }
    const user = await this.store.getUser(session.userId);
    if (!user || user.status !== 'ACTIVE') {
      await this.revoke(session.sessionId, 'USER_DISABLED');
      throw unauthenticated('This account is disabled.');
    }
    const membership = await this.store.getMembership(session.activeMembershipId);
    if (!membership || membership.userId !== user.userId || membership.status !== 'ACTIVE') {
      throw new DomainConflictError(
        'MEMBERSHIP_INACTIVE',
        'Your active bank membership is no longer valid. Select another membership or sign in again.',
        403
      );
    }
    const grants = (await this.store.listGrants(membership.membershipId)).filter((g) => !g.revokedAt);
    const role = session.activeRole ?? membership.roles[0];
    if (!role || !membership.roles.includes(role)) {
      // The membership's roles changed after the role was selected: fail closed.
      throw new DomainConflictError(
        'ROLE_NOT_IN_MEMBERSHIP',
        'Your active role is no longer granted by this membership. Sign in again.',
        403
      );
    }
    const actor: ActorContext = {
      actorId: user.userId,
      displayName: user.displayName,
      role,
      tenantId: membership.tenantId,
      bankName: membership.bankName,
    };
    const context = userContextFor(actor, {
      userId: user.userId,
      sessionId: session.sessionId,
      membershipId: membership.membershipId,
      organizationId: membership.organizationId,
      roles: [...membership.roles],
      grants: grants.map(({ membershipId: _m, revokedAt: _r, ...g }) => g),
    });
    if (role === 'LAWFUL_OVERSIGHT') {
      const live = activeGrants(context, now);
      if (live.length === 0) {
        throw new DomainConflictError(
          'OVERSIGHT_GRANT_EXPIRED',
          'Lawful oversight access requires an active, unexpired grant.',
          403
        );
      }
      actor.lawfulRequestId = live[0].lawfulRequestId;
    }
    if (opts.touch !== false && now - new Date(session.lastSeenAt).getTime() > 30_000) {
      await this.store.updateSession({ ...session, lastSeenAt: new Date(now).toISOString() });
    }
    return { session, user, membership, grants, context };
  }

  async summary(resolved: ResolvedSession): Promise<SessionSummary> {
    const memberships = await this.activeMemberships(resolved.user.userId);
    return {
      sessionId: resolved.session.sessionId,
      user: { userId: resolved.user.userId, email: resolved.user.email, displayName: resolved.user.displayName },
      actor: resolved.context.actor,
      activeMembershipId: resolved.membership.membershipId,
      // One entry per (membership, role) so the existing switcher can offer every role the user
      // holds; the shape of each entry is unchanged.
      memberships: memberships.flatMap((m) =>
        m.roles.map((role) => ({
          membershipId: m.membershipId,
          tenantId: m.tenantId,
          bankName: m.bankName,
          role,
          active: m.membershipId === resolved.membership.membershipId && role === resolved.context.actor.role,
        }))
      ),
      expiresAt: resolved.session.expiresAt,
    };
  }

  /**
   * Tenant / role selection is a request: only the session user's own ACTIVE membership and a
   * role that membership holds are accepted. Omitting the role selects the membership's first.
   */
  async selectMembership(session: SessionRecord, membershipId: string, role?: MembershipRole): Promise<SessionRecord> {
    const m = await this.store.getMembership(membershipId);
    if (!m || m.userId !== session.userId || m.status !== 'ACTIVE') {
      throw new DomainConflictError(
        'MEMBERSHIP_FORBIDDEN',
        'Access denied (403): that membership does not belong to you or is not active.',
        403
      );
    }
    const activeRole = role ?? m.roles[0];
    if (!m.roles.includes(activeRole)) {
      throw new DomainConflictError(
        'ROLE_NOT_IN_MEMBERSHIP',
        'Access denied (403): that membership does not grant the requested role.',
        403
      );
    }
    const next: SessionRecord = {
      ...session,
      activeMembershipId: m.membershipId,
      activeRole,
      csrfToken: randomBytes(24).toString('base64url'),
    };
    await this.store.updateSession(next);
    return next;
  }

  async revoke(sessionId: string, reason: string): Promise<void> {
    const s = await this.store.getSession(sessionId);
    if (!s || s.revokedAt) return;
    await this.store.updateSession({ ...s, revokedAt: new Date().toISOString(), revokedReason: reason });
    for (const l of this.listeners) {
      try {
        l(sessionId, reason);
      } catch (err) {
        console.error('[session] revoke listener failed:', err);
      }
    }
  }

  /** "Sign out everywhere": revokes every server session and the user's Firebase refresh tokens. */
  async revokeAllForUser(userId: string, reason = 'SIGN_OUT_EVERYWHERE'): Promise<number> {
    const sessions = await this.store.listSessionsForUser(userId);
    let n = 0;
    for (const s of sessions) {
      if (!s.revokedAt) {
        await this.revoke(s.sessionId, reason);
        n += 1;
      }
    }
    const user = await this.store.getUser(userId);
    if (user) await this.verifier.revokeRefreshTokens(user.firebaseUid);
    return n;
  }

  /** Sensitive operations re-check the identity provider (cached 60 s). Fails closed. */
  async assertFreshIdentity(resolved: ResolvedSession): Promise<void> {
    const ok = await this.verifier.isUserActive(resolved.session.firebaseUid, new Date(resolved.session.createdAt).getTime());
    if (!ok) {
      await this.revoke(resolved.session.sessionId, 'IDENTITY_REVOKED');
      throw unauthenticated('Your sign-in was revoked. Sign in again.');
    }
  }
}
