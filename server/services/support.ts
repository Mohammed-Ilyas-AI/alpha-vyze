/**
 * Shared plumbing for the service layer: dependencies, after-commit events, audit helpers and
 * runtime telemetry.
 */
import type { LatencyClocks, TenantId } from '../../src/domain/types.ts';
import type { BankConnector } from '../connectors/mockBankConnector.ts';
import { currentContext } from '../context/requestContext.ts';
import { appendAuditDeferred } from '../persistence/memory/memoryRepositories.ts';
import { activeTransaction, type UnitOfWork } from '../persistence/memory/unitOfWork.ts';
import type { RealtimeHub } from '../realtime/realtimeHub.ts';
import type { AuditDraft, Repositories } from '../repositories/types.ts';
import type { ObjectStorage } from '../storage/objectStorage.ts';

/**
 * Latency clocks are process telemetry, not tenant data: they are not journaled and are shared
 * by every workspace view, exactly as before.
 */
export class Telemetry {
  private clocks: LatencyClocks = {
    detectionMs: 1.8,
    orchestrationMs: 142,
    voiceTtfbMs: 0,
    connectorMs: 0,
    updatedAt: new Date().toISOString(),
  };
  get(): LatencyClocks {
    return { ...this.clocks };
  }
  update(patch: Partial<LatencyClocks>): LatencyClocks {
    this.clocks = { ...this.clocks, ...patch };
    return this.get();
  }
}

export interface ServiceDeps {
  repos: Repositories;
  uow: UnitOfWork;
  hub: RealtimeHub;
  connector: BankConnector & { resetSandbox?: () => void };
  objects: ObjectStorage;
  telemetry: Telemetry;
  /** Tenants readable in the current context (scenario federation + grants). */
  readableTenants(): TenantId[];
}

/** Publishes after the current transaction commits, or immediately outside one. */
export function emit(deps: ServiceDeps, event: string, payload: unknown, tenantId?: TenantId): void {
  const tx = activeTransaction();
  if (tx) tx.afterCommit(() => deps.hub.publish(event, payload, tenantId));
  else deps.hub.publish(event, payload, tenantId);
}

/** Appends an audit entry inside the current transaction and broadcasts it after commit. */
export async function audit(deps: ServiceDeps, draft: AuditDraft) {
  const entry = await deps.repos.audit.append(draft);
  emit(deps, 'audit:new', entry, entry.tenantId);
  return entry;
}

/**
 * Records a denial that must survive the rollback of the operation being denied. Inside a
 * transaction it is applied right after that transaction settles; outside, in its own.
 */
export async function auditDenial(deps: ServiceDeps, draft: AuditDraft): Promise<void> {
  const tx = activeTransaction();
  if (tx) {
    tx.deferUntilSettled(() => {
      const entry = appendAuditDeferred(deps.repos, draft);
      activeTransaction()?.afterCommit(() => deps.hub.publish('audit:new', entry, entry.tenantId));
    });
    return;
  }
  currentContext('denial audit');
  await deps.uow.run(async () => {
    await audit(deps, draft);
  });
}

export function nowIso(): string {
  return new Date().toISOString();
}
