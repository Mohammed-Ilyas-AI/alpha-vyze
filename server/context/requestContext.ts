/**
 * Verified execution context (ADR 0002 §2.4, repository seam design §4).
 *
 * Every repository call runs inside exactly one of:
 * - a USER context, built ONLY by the session middleware from a verified server session and an
 *   active membership (or, in tests, by the compatibility facade from a fixture actor); or
 * - a SYSTEM context, entered explicitly with withSystemContext(reason) for fixture loads,
 *   global re-evaluation, the outbox dispatcher and the stress worker. Each entry is recorded in
 *   the in-process system-operations log.
 *
 * There is no ambient default: code that touches tenant data without a context throws
 * TenantContextMissingError.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import type { ActorContext, TenantId } from '../../src/domain/types.ts';

export type MembershipRole = ActorContext['role'];

export interface TenantAccessGrant {
  grantId: string;
  grantorTenantId: TenantId;
  granteeTenantId: TenantId;
  scope: 'READ' | 'FEDERATED_READ';
  lawfulRequestId?: string;
  expiresAt: string;
}

export interface UserContext {
  kind: 'user';
  requestId: string;
  /** actor.actorId is the canonical userId (Phase 2). Display fields are narrative only. */
  actor: ActorContext;
  userId: string;
  sessionId?: string;
  membershipId?: string;
  organizationId?: string;
  roles: MembershipRole[];
  grants: TenantAccessGrant[];
}

export interface SystemContext {
  kind: 'system';
  requestId: string;
  reason: string;
  /** The user whose request caused this system operation, if any (attribution only). */
  onBehalfOf?: ActorContext;
}

export type ExecutionContext = UserContext | SystemContext;

export class TenantContextMissingError extends Error {
  readonly code = 'TENANT_CONTEXT_MISSING';
  readonly statusCode = 500;
  constructor(what: string) {
    super(`No verified tenant context is active (${what}). Refusing to touch tenant data.`);
    this.name = 'TenantContextMissingError';
  }
}

const storage = new AsyncLocalStorage<ExecutionContext>();

export interface SystemOperationLogEntry {
  requestId: string;
  reason: string;
  onBehalfOf?: string;
  at: string;
}
const SYSTEM_LOG_LIMIT = 500;
const systemOperationLog: SystemOperationLogEntry[] = [];

export function getSystemOperationLog(): readonly SystemOperationLogEntry[] {
  return systemOperationLog;
}

export function maybeCurrentContext(): ExecutionContext | undefined {
  return storage.getStore();
}

export function currentContext(what = 'repository access'): ExecutionContext {
  const ctx = storage.getStore();
  if (!ctx) throw new TenantContextMissingError(what);
  return ctx;
}

export function currentUserContext(what = 'user operation'): UserContext {
  const ctx = currentContext(what);
  if (ctx.kind !== 'user') {
    throw new TenantContextMissingError(`${what} requires a user context, not system:${ctx.reason}`);
  }
  return ctx;
}

/** The acting principal: the user, or the user a system operation was started for. */
export function currentActor(what = 'actor attribution'): ActorContext {
  const ctx = currentContext(what);
  if (ctx.kind === 'user') return ctx.actor;
  if (ctx.onBehalfOf) return ctx.onBehalfOf;
  return SYSTEM_ACTOR;
}

export const SYSTEM_ACTOR: ActorContext = Object.freeze({
  actorId: 'system',
  displayName: 'VYZE System',
  role: 'AUDITOR',
  tenantId: 'tenant-velora-demo',
  bankName: 'Platform',
}) as ActorContext;

export function runWithContext<T>(ctx: ExecutionContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/**
 * Hook installed by the unit of work: entering a system context while a USER transaction is open
 * would let a tenant-scoped transaction write other tenants' data without holding their locks.
 */
let escalationGuard: (() => void) | null = null;
export function installEscalationGuard(guard: () => void): void {
  escalationGuard = guard;
}

export function withSystemContext<T>(reason: string, fn: () => T): T {
  escalationGuard?.();
  const outer = storage.getStore();
  const onBehalfOf = outer?.kind === 'user' ? outer.actor : outer?.kind === 'system' ? outer.onBehalfOf : undefined;
  const ctx: SystemContext = { kind: 'system', requestId: randomUUID(), reason, onBehalfOf };
  systemOperationLog.push({ requestId: ctx.requestId, reason, onBehalfOf: onBehalfOf?.actorId, at: new Date().toISOString() });
  if (systemOperationLog.length > SYSTEM_LOG_LIMIT) systemOperationLog.shift();
  return storage.run(ctx, fn);
}

/** Builds a user context for a verified actor. Only the session middleware and test facade call this. */
export function userContextFor(
  actor: ActorContext,
  extras: Partial<Omit<UserContext, 'kind' | 'actor'>> = {}
): UserContext {
  return {
    kind: 'user',
    requestId: extras.requestId ?? randomUUID(),
    actor,
    userId: extras.userId ?? actor.actorId,
    sessionId: extras.sessionId,
    membershipId: extras.membershipId,
    organizationId: extras.organizationId,
    roles: extras.roles ?? [actor.role],
    grants: extras.grants ?? [],
  };
}

export function activeGrants(ctx: UserContext, nowMs = Date.now()): TenantAccessGrant[] {
  return ctx.grants.filter((g) => new Date(g.expiresAt).getTime() > nowMs);
}
