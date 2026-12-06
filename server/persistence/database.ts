/**
 * A persistence adapter: repositories + unit of work + read-scope inputs.
 * PERSISTENCE=memory (default, unit tests) or mongo (Phase 4 foundation; not the default).
 */
import type { TenantId } from '../../src/domain/types.ts';
import type { QuotaStore } from '../quota.ts';
import type { Repositories } from '../repositories/types.ts';
import type { UnitOfWork } from './transaction.ts';

export interface Database {
  readonly kind: 'memory' | 'mongo';
  repos: Repositories;
  uow: UnitOfWork;
  knownTenants(): TenantId[];
  /** Scenario that determines federation read scope (synchronous; cached by the Mongo adapter). */
  activeScenarioId(): string;
  /** Per-tenant quota counters (memory: in-process; mongo: `quotas` collection). */
  quotaStore: QuotaStore;
  /** Readiness for GET /api/health/ready (never includes the URI or credentials). */
  readiness(): Promise<DatabaseReadiness>;
  close(): Promise<void>;
}

export interface DatabaseReadiness {
  ready: boolean;
  persistence: 'memory' | 'mongo';
  mongo?: { state: string; ping: boolean; pingMs: number | null; replicaSet: boolean };
  /** Phase 5 (servers opened with requireMigrations): migrations applied and indexes in sync. */
  schema?: { current: boolean; pending: string[]; indexDrift: string[] };
}
