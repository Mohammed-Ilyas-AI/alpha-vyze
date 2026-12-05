/**
 * Server-enforced role and tenant permissions.
 *
 * Permission matrix (Phase 2):
 * | Operation                                   | ANALYST | APPROVER | AUDITOR | LAWFUL_OVERSIGHT |
 * |---------------------------------------------|---------|----------|---------|------------------|
 * | Read workspace (readable tenants)           | yes     | yes      | yes     | yes, with grant  |
 * | Investigate, case status, customer, docs    | yes     | yes      | no      | no               |
 * | Propose action                              | yes     | yes      | no      | no               |
 * | Approve action (4-eyes, distinct userId)    | no      | yes      | no      | no               |
 * | Reject action                               | proposer| yes      | no      | no               |
 * | Execute status (/execute adapter)           | yes     | yes      | no      | no               |
 * | Tenant policy (own tenant only)             | yes     | yes      | no      | no               |
 * | Scenario / stress control (owning tenant)   | yes     | yes      | no      | no               |
 * Writes are additionally limited to the caller's own tenant by the repository write guard.
 */
import { DomainConflictError } from '../../src/domain/stateMachines.ts';
import type { ActorContext, TenantId } from '../../src/domain/types.ts';
import { currentActor } from '../context/requestContext.ts';
import { auditDenial, type ServiceDeps } from './support.ts';

export class AccessService {
  constructor(private readonly deps: ServiceDeps) {}

  /** Tenants readable by the current context (was getPermittedBanksForActor). */
  permittedTenants(): TenantId[] {
    return this.deps.readableTenants();
  }

  async assertTenantAccess(targetTenantId: TenantId): Promise<void> {
    if (this.permittedTenants().includes(targetTenantId)) return;
    const actor = currentActor();
    await auditDenial(this.deps, {
      actor,
      eventType: 'TENANT_ACCESS_DENIED',
      entityType: 'ACCESS',
      entityId: targetTenantId,
      summary: `403 Blocked unauthorized bank access attempt by ${actor.role} (${actor.tenantId}) against ${targetTenantId}.`,
      tenantId: actor.tenantId,
    });
    throw new DomainConflictError(
      'TENANT_ISOLATION_VIOLATION',
      `Access denied (403): Operator assigned to ${actor.bankName} (${actor.tenantId}) is not authorized to access ${targetTenantId}.`,
      403
    );
  }

  /** Auditor first (keeps the established error codes), then lawful oversight. */
  assertCanOperate(auditorMessage: string, actor: ActorContext = currentActor()): void {
    if (actor.role === 'AUDITOR') {
      throw new DomainConflictError('AUDITOR_READ_ONLY', auditorMessage, 403);
    }
    if (actor.role === 'LAWFUL_OVERSIGHT') {
      throw new DomainConflictError(
        'OVERSIGHT_READ_ONLY',
        'Lawful oversight access is read-only and cannot change bank workspace state.',
        403
      );
    }
  }

  assertApprover(actor: ActorContext = currentActor()): void {
    if (actor.role !== 'APPROVER') {
      throw new DomainConflictError(
        'APPROVER_ROLE_REQUIRED',
        'Only an independent approver membership may approve financial actions.',
        403
      );
    }
  }

  async assertScenarioControl(owningTenantId: TenantId, scenarioId: string): Promise<void> {
    const actor = currentActor();
    const allowedRole = actor.role === 'ANALYST' || actor.role === 'APPROVER';
    if (allowedRole && actor.tenantId === owningTenantId) return;
    await auditDenial(this.deps, {
      actor,
      eventType: 'SCENARIO_CONTROL_DENIED',
      entityType: 'ACCESS',
      entityId: scenarioId,
      summary: `403 Blocked scenario control "${scenarioId}" by ${actor.role} (${actor.tenantId}); owned by ${owningTenantId}.`,
      tenantId: actor.tenantId,
    });
    throw new DomainConflictError(
      'SCENARIO_CONTROL_FORBIDDEN',
      `Access denied (403): only an analyst or approver of ${owningTenantId} may run scenario "${scenarioId}".`,
      403
    );
  }

  /** Reads a tenant document; 404 if it does not exist, audited 403 if it is not readable. */
  async readOrThrow<T>(
    repo: { get(id: string): Promise<T | null>; locate(id: string): Promise<TenantId | null> },
    id: string,
    notFound: () => DomainConflictError
  ): Promise<T> {
    const doc = await repo.get(id);
    if (doc) return doc;
    const owner = await repo.locate(id);
    if (!owner) throw notFound();
    await this.assertTenantAccess(owner);
    throw notFound(); // unreachable: assertTenantAccess throws for unreadable tenants
  }
}
