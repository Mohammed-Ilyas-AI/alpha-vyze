/**
 * PolicyService (was AlphaVyzeStore.getTenantPolicy / updateTenantPolicy). A caller can only
 * change its OWN tenant's policy; a smuggled tenantId is ignored.
 *
 * The policy change and its audit entry commit together (user transaction, own tenant). The
 * global deterministic re-evaluation then runs as a separate system transaction, because alert
 * and case numbering is global across the demo tenants. Re-evaluation is a pure recompute, so
 * re-running it is always safe.
 */
import type { TenantId, TenantRiskPolicy } from '../../src/domain/types.ts';
import { formatINR } from '../../src/domain/types.ts';
import { DomainConflictError } from '../../src/domain/stateMachines.ts';
import { currentActor, withSystemContext } from '../context/requestContext.ts';
import type { ScenarioService } from './scenarioService.ts';
import { audit, emit, type ServiceDeps } from './support.ts';

export class PolicyService {
  constructor(
    private readonly deps: ServiceDeps,
    private readonly scenarios: ScenarioService
  ) {}

  async getTenantPolicy(tenantId: TenantId): Promise<TenantRiskPolicy> {
    return { ...(await this.deps.repos.policies.get(tenantId)) };
  }

  async updateOwnPolicy(patch: Partial<TenantRiskPolicy>): Promise<TenantRiskPolicy> {
    const actor = currentActor();
    if (actor.role === 'AUDITOR') {
      throw new DomainConflictError(
        'AUDITOR_READ_ONLY',
        'Compliance Auditor role is strictly read-only and cannot modify tenant risk policy.',
        403
      );
    }
    if (actor.role === 'LAWFUL_OVERSIGHT') {
      throw new DomainConflictError(
        'OVERSIGHT_READ_ONLY',
        'Lawful oversight access is read-only and cannot modify bank risk policy.',
        403
      );
    }
    const tenantId = actor.tenantId;
    const { tenantId: _ignoredTenant, ...safePatch } = patch;
    const next = await this.deps.uow.run(async () => {
      const policy: TenantRiskPolicy = { ...(await this.deps.repos.policies.get(tenantId)), ...safePatch, tenantId };
      await this.deps.repos.policies.save(policy);
      return policy;
    });

    await withSystemContext('policy-reevaluation', () => this.deps.uow.run(() => this.scenarios.reEvaluateAll()));

    await this.deps.uow.run(async () => {
      await audit(this.deps, {
        actor,
        eventType: 'POLICY_UPDATED',
        entityType: 'POLICY',
        entityId: tenantId,
        summary: `Policy updated for ${tenantId}: outflow threshold ${formatINR(next.outflowThresholdPaise)}, window ${next.windowMinutes}m, 4-eyes=${next.requireFourEyesApproval}, AI killSwitch=${next.aiKillSwitch}.`,
        tenantId,
      });
      emit(this.deps, 'policy:updated', next, tenantId);
    });
    return { ...next };
  }
}
