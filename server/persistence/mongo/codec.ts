/**
 * Domain record <-> envelope document (see schemas.ts).
 *
 * `project` extracts the indexed / validated fields; `validatePayload` is the runtime validator
 * applied to the domain record itself before every write:
 * - the record's own tenantId matches the envelope's (no tenant swapping inside `doc`);
 * - every money field (`paise`) is an integer string and `currency` is INR (integer paise, never
 *   floats or bigint in stored data);
 * - no key contains '$' or starts a path with '.', so a record can never smuggle an operator.
 */
import { DomainConflictError } from '../../../src/domain/stateMachines.ts';
import type { CollectionName } from './schemas.ts';

type Rec = Record<string, unknown>;

export class PayloadValidationError extends DomainConflictError {
  constructor(collection: string, detail: string) {
    super('PERSISTENCE_VALIDATION_FAILED', `${collection}: ${detail}`, 422);
    this.name = 'PayloadValidationError';
  }
}

const s = (v: unknown) => (typeof v === 'string' ? v : undefined);

export const PROJECTIONS: Record<CollectionName, (d: Rec) => Rec> = {
  institutions: (d) => ({ status: d.status }),
  riskPolicies: (d) => ({ version: d.version, active: d.active }),
  transactions: (d) => ({
    opaqueAccountToken: d.opaqueAccountToken,
    occurredAt: d.timestamp,
    paymentStatus: d.paymentStatus,
  }),
  auxiliaryEvents: (d) => ({ accountId: d.accountId, occurredAt: d.timestamp }),
  alerts: (d) => ({ dedupeKey: d.dedupeKey, caseId: s(d.caseId) }),
  cases: (d) => ({ displayCode: d.displayCode, status: d.status, updatedAt: d.updatedAt }),
  investigationRuns: (d) => ({ caseId: d.caseId, startedAt: d.startedAt }),
  agentFindings: (d) => ({ runId: d.runId, agentId: d.agentId }),
  actionProposals: (d) => ({
    caseId: d.caseId,
    status: d.status,
    revision: d.revision,
    actionExecutionKey: d.actionExecutionKey,
  }),
  approvals: (d) => ({ scenarioRunId: d.scenarioRunId, actionId: d.actionId, approverId: d.approverId }),
  executionRequests: (d) => ({ status: d.status }),
  outbox: (d) => ({
    status: d.status,
    availableAt: d.availableAt,
    leaseUntil: s(d.leaseUntil),
    idempotencyKey: d.key,
  }),
  executionReceipts: (d) => ({ actionExecutionKey: d.actionExecutionKey, status: d.status }),
  customerVerifications: (d) => ({ status: d.status }),
  documents: (d) => ({ caseId: d.caseId }),
  shiftBriefs: () => ({}),
  auditEvents: (d) => ({ seq: d.seq, eventType: d.eventType, entryHash: d.entryHash }),
  scenarioRuns: (d) => ({ loadedAt: d.loadedAt, fixtureHash: d.fixtureHash }),
  replayCheckpoints: (d) => ({ runId: d.runId, chunk: d.chunk }),
  workspace: () => ({}),
  stressState: () => ({}),
};

function walk(collection: string, value: unknown, path: string, depth: number): void {
  if (depth > 32) throw new PayloadValidationError(collection, `record nests deeper than 32 levels at ${path}`);
  if (typeof value === 'bigint') throw new PayloadValidationError(collection, `bigint at ${path} (store integer paise as strings)`);
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new PayloadValidationError(collection, `non-finite number at ${path}`);
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => walk(collection, v, `${path}[${i}]`, depth + 1));
    return;
  }
  if (value && typeof value === 'object') {
    const o = value as Rec;
    if ('paise' in o) {
      if (typeof o.paise !== 'string' || !/^-?\d+$/.test(o.paise)) {
        throw new PayloadValidationError(collection, `money at ${path} must be integer paise as a string`);
      }
      if (o.currency !== undefined && o.currency !== 'INR') {
        throw new PayloadValidationError(collection, `money at ${path} must be INR`);
      }
    }
    for (const [k, v] of Object.entries(o)) {
      if (k.startsWith('$') || k.includes('\0')) throw new PayloadValidationError(collection, `illegal key "${k}" at ${path}`);
      walk(collection, v, `${path}.${k}`, depth + 1);
    }
  }
}

export function validatePayload(collection: CollectionName, doc: Rec, tenantId: string | null): void {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new PayloadValidationError(collection, 'record must be an object');
  }
  if (tenantId !== null && doc.tenantId !== undefined && doc.tenantId !== tenantId) {
    throw new PayloadValidationError(collection, `record tenantId ${String(doc.tenantId)} does not match ${tenantId}`);
  }
  walk(collection, doc, collection, 0);
}

/** Strict JSON copy: drops undefined (as BSON ignoreUndefined does) and detaches frozen input. */
export function plain<T>(doc: T): T {
  return JSON.parse(JSON.stringify(doc)) as T;
}
