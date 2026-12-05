/**
 * Tenant guard: which tenants the current context may READ.
 *
 * Writes are guarded separately by the collection layer (own tenant only for user contexts).
 *
 * Read scope (unchanged from Phase 1 `getPermittedBanksForActor`, now expressed per context):
 * - P0 (single-bank fixture): Velora operators and lawful oversight see Velora; every other
 *   operator sees only their own tenant.
 * - P1 (cross-bank fixture): Velora operators (federation) and lawful oversight see all three demo
 *   banks; partner operators see only their own tenant.
 * - Lawful oversight additionally requires an unexpired READ grant in the context (ADR 0002 §2.5);
 *   without one it reads nothing.
 * - System contexts read everything.
 */
import { activeGrants, currentContext, type ExecutionContext } from '../context/requestContext.ts';
import type { ActorContext, TenantId } from '../../src/domain/types.ts';

export const DEMO_TENANTS: TenantId[] = ['tenant-velora-demo', 'tenant-northstar-demo', 'tenant-orbis-demo'];
export const FEDERATED_SCENARIO_ID = 'cross-bank-10k';
export const FEDERATION_HUB_TENANT: TenantId = 'tenant-velora-demo';

export function permittedTenantsForActor(
  actor: ActorContext,
  activeScenarioId: string,
  oversightGrantActive = true
): TenantId[] {
  if (actor.role === 'LAWFUL_OVERSIGHT' && !oversightGrantActive) return [];
  const federated = actor.role === 'LAWFUL_OVERSIGHT' || actor.tenantId === FEDERATION_HUB_TENANT;
  if (activeScenarioId !== FEDERATED_SCENARIO_ID) {
    return federated ? [FEDERATION_HUB_TENANT] : [actor.tenantId];
  }
  return federated ? [...DEMO_TENANTS] : [actor.tenantId];
}

export function readableTenantsForContext(ctx: ExecutionContext, activeScenarioId: string): TenantId[] {
  if (ctx.kind === 'system') return [...DEMO_TENANTS];
  return permittedTenantsForActor(ctx.actor, activeScenarioId, activeGrants(ctx).length > 0);
}

export function assertSystemContext(what: string): void {
  const ctx = currentContext(what);
  if (ctx.kind !== 'system') {
    throw new Error(`${what} requires a system context (current: user ${ctx.actor.actorId}).`);
  }
}
