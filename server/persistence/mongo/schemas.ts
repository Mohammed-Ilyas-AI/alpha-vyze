/**
 * MongoDB collections, schemas, validators and indexes (ADR 0001 rev. 2 §3).
 *
 * Envelope layout for repository-managed collections:
 *   { _id, key, tenantId, _ord, _live?, _supersededAt?, <projected index fields>, doc }
 * - `doc` holds the domain record exactly as services see it (validated by codec.ts before
 *   every write); `key` is its domain id. Reads return `doc`.
 * - Projected fields (status, caseId, dedupeKey, seq, ...) exist for indexes and server-side
 *   filters and carry runtime validators (types, enums, formats).
 * - Nothing is hard-deleted by the repositories: replacing a fixture or deleting a record sets
 *   `_supersededAt` and unsets `_live`. Unique constraints are partial on `_live: true`, so a
 *   superseded record never blocks its replacement while live data stays unique.
 * - `_ord` keeps insertion order (memory-adapter parity).
 *
 * Every model is registered with the tenant guard plugin. Identity collections and singletons
 * are platform scope; everything else is tenant scope.
 */
import { Schema, type Connection, type Model, type SchemaDefinition } from 'mongoose';

import type { TenantId } from '../../../src/domain/types.ts';
import type { ExecutionContext } from '../../context/requestContext.ts';
import { tenantGuardPlugin, type GuardScopeKind } from './tenantGuardPlugin.ts';

export const TENANT_ID_PATTERN = /^tenant-[a-z0-9-]{2,64}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const LIVE = { partialFilterExpression: { _live: true } };

const tenantIdField = {
  type: String,
  required: true,
  immutable: true,
  match: TENANT_ID_PATTERN,
} as const;
const isoField = (required = false) => ({ type: String, required, match: ISO_PATTERN });

export interface CollectionSpec {
  name: string;
  scope: GuardScopeKind;
  immutable?: boolean;
  noHardDelete?: boolean;
  /** Projected, validated fields stored beside `doc`. */
  fields: SchemaDefinition;
  indexes: Array<[Record<string, 1 | -1>, Record<string, unknown>?]>;
  /** Envelope collections hold { key, doc }; raw collections define their own shape. */
  envelope: boolean;
  ttl?: { field: string; expireAfterSeconds: number };
}

const S = (
  name: string,
  fields: SchemaDefinition,
  indexes: CollectionSpec['indexes'],
  extra: Partial<CollectionSpec> = {}
): CollectionSpec => ({ name, scope: 'tenant', fields, indexes, envelope: true, ...extra });

/** Domain collections (tenant scope unless stated). */
export const COLLECTIONS = {
  institutions: S('institutions', { status: { type: String, enum: ['ACTIVE', 'SUSPENDED'] } }, [[{ tenantId: 1 }, { unique: true, ...LIVE }]]),
  riskPolicies: S(
    'riskPolicies',
    { version: { type: Number, required: true, min: 1 }, active: { type: Boolean, required: true } },
    [
      [{ tenantId: 1, version: 1 }, { unique: true }],
      // Exactly one active version per tenant, enforced by the database.
      [{ tenantId: 1 }, { unique: true, partialFilterExpression: { active: true }, name: 'one_active_policy_per_tenant' }],
    ]
  ),
  transactions: S(
    'transactions',
    {
      opaqueAccountToken: { type: String, required: true },
      occurredAt: isoField(true),
      paymentStatus: { type: String, required: true },
    },
    [[{ tenantId: 1, opaqueAccountToken: 1, occurredAt: 1 }], [{ tenantId: 1, key: 1 }, { unique: true, ...LIVE }]]
  ),
  auxiliaryEvents: S('auxiliaryEvents', { accountId: { type: String, required: true }, occurredAt: isoField(true) }, [
    [{ tenantId: 1, accountId: 1, occurredAt: 1 }],
  ]),
  alerts: S('alerts', { dedupeKey: { type: String, required: true }, caseId: String }, [
    [{ tenantId: 1, dedupeKey: 1 }, { unique: true, ...LIVE }],
  ]),
  cases: S(
    'cases',
    {
      displayCode: { type: String, required: true },
      status: { type: String, required: true },
      updatedAt: isoField(true),
    },
    [
      [{ tenantId: 1, displayCode: 1 }, { unique: true, ...LIVE }],
      [{ tenantId: 1, status: 1, updatedAt: -1 }],
    ]
  ),
  investigationRuns: S('investigationRuns', { caseId: { type: String, required: true }, startedAt: isoField(true) }, [
    [{ tenantId: 1, caseId: 1, startedAt: 1 }],
  ]),
  agentFindings: S(
    'agentFindings',
    { runId: { type: String, required: true }, agentId: { type: String, required: true, match: /^A\d{2}$/ } },
    [[{ tenantId: 1, runId: 1, agentId: 1 }, { unique: true }]],
    { immutable: true }
  ),
  actionProposals: S(
    'actionProposals',
    {
      caseId: { type: String, required: true },
      status: { type: String, required: true },
      revision: { type: Number, required: true, min: 0 },
      actionExecutionKey: { type: String, required: true },
    },
    [[{ tenantId: 1, caseId: 1, status: 1 }], [{ tenantId: 1, actionExecutionKey: 1 }, { unique: true, ...LIVE }]]
  ),
  approvals: S(
    'approvals',
    {
      scenarioRunId: { type: String, required: true, match: /^RUN-\d{4,}$/ },
      actionId: { type: String, required: true },
      approverId: { type: String, required: true },
    },
    [[{ tenantId: 1, scenarioRunId: 1, actionId: 1 }, { unique: true }]],
    { immutable: true }
  ),
  executionRequests: S(
    'executionRequests',
    {
      status: {
        type: String,
        required: true,
        enum: ['PENDING', 'DISPATCHING', 'ACKNOWLEDGED', 'FAILED', 'EXECUTION_UNKNOWN', 'MANUAL_REVIEW'],
      },
    },
    [[{ tenantId: 1, key: 1 }, { unique: true, ...LIVE }], [{ tenantId: 1, status: 1 }]]
  ),
  outbox: S(
    'outbox',
    {
      status: { type: String, required: true, enum: ['PENDING', 'LEASED', 'DONE', 'DEAD'] },
      availableAt: isoField(true),
      leaseUntil: isoField(false),
      idempotencyKey: { type: String, required: true },
    },
    [
      [{ tenantId: 1, idempotencyKey: 1 }, { unique: true, ...LIVE }],
      [{ status: 1, availableAt: 1 }],
      [{ status: 1, leaseUntil: 1 }],
    ],
    { noHardDelete: true }
  ),
  executionReceipts: S(
    'executionReceipts',
    { actionExecutionKey: { type: String, required: true }, status: { type: String, required: true } },
    [[{ tenantId: 1, actionExecutionKey: 1 }, { unique: true, ...LIVE }]],
    { noHardDelete: true }
  ),
  customerVerifications: S('customerVerifications', { status: { type: String, required: true } }, [
    [{ tenantId: 1, key: 1 }, { unique: true, ...LIVE }],
  ]),
  documents: S('documents', { caseId: { type: String, required: true } }, [[{ tenantId: 1, caseId: 1 }]]),
  shiftBriefs: S('shiftBriefs', {}, [[{ tenantId: 1 }, { unique: true, ...LIVE }]]),
  auditEvents: S(
    'auditEvents',
    {
      seq: { type: Number, required: true, min: 1 },
      eventType: { type: String, required: true, match: /^[A-Z0-9_]+$/ },
      entryHash: { type: String, required: true },
    },
    [[{ tenantId: 1, seq: 1 }, { unique: true }], [{ tenantId: 1, eventType: 1 }]],
    { immutable: true, noHardDelete: true }
  ),
  scenarioRuns: S(
    'scenarioRuns',
    { loadedAt: isoField(true), fixtureHash: { type: String, required: true, match: /^[0-9a-f]{64}$/ } },
    [[{ tenantId: 1, loadedAt: 1 }]],
    { immutable: true }
  ),
  replayCheckpoints: S(
    'replayCheckpoints',
    { runId: { type: String, required: true }, chunk: { type: Number, required: true, min: 1 } },
    [[{ tenantId: 1, runId: 1, chunk: 1 }, { unique: true, ...LIVE }]]
  ),
  // ---- platform singletons ----
  workspace: S('workspace', {}, [], { scope: 'platform' }),
  stressState: S('stressState', {}, [], { scope: 'platform' }),
} satisfies Record<string, CollectionSpec>;

export type CollectionName = keyof typeof COLLECTIONS;

/** Non-envelope collections. */
export const RAW_COLLECTIONS = {
  counters: {
    name: 'counters',
    scope: 'platform',
    envelope: false,
    fields: { key: { type: String, required: true }, value: { type: Number, required: true } },
    indexes: [[{ key: 1 }, { unique: true }]],
  },
  quotas: {
    name: 'quotas',
    scope: 'tenant',
    envelope: false,
    fields: {
      tenantId: tenantIdField,
      quota: { type: String, required: true },
      windowStart: { type: Number, required: true },
      count: { type: Number, required: true, min: 0 },
      expiresAt: { type: Date, required: true },
    },
    indexes: [[{ tenantId: 1, quota: 1, windowStart: 1 }, { unique: true }]],
    ttl: { field: 'expiresAt', expireAfterSeconds: 0 },
  },
  organizations: {
    // Phase 5: the customer organisation that owns one or more institutions (bank tenants).
    // Created only by the explicit seed command (scripts/db.ts seed organization).
    name: 'organizations',
    scope: 'platform',
    envelope: false,
    fields: {
      organizationId: { type: String, required: true, match: /^org_[a-z0-9-]{2,80}$/ },
      name: { type: String, required: true },
      tenantIds: { type: [{ type: String, match: TENANT_ID_PATTERN }], default: [] },
      status: { type: String, required: true, enum: ['ACTIVE', 'SUSPENDED'] },
      createdAt: isoField(true),
    },
    indexes: [[{ organizationId: 1 }, { unique: true }], [{ tenantIds: 1 }]],
  },
  users: {
    name: 'users',
    scope: 'platform',
    envelope: false,
    fields: {
      userId: { type: String, required: true },
      firebaseUid: { type: String, required: true },
      emailLower: { type: String, required: true, lowercase: true },
      email: { type: String, required: true },
      displayName: { type: String, required: true },
      status: { type: String, required: true, enum: ['ACTIVE', 'DISABLED'] },
      createdAt: isoField(true),
    },
    indexes: [
      [{ userId: 1 }, { unique: true }],
      [{ firebaseUid: 1 }, { unique: true }],
      [{ emailLower: 1 }, { unique: true }],
    ],
  },
  memberships: {
    name: 'memberships',
    scope: 'platform',
    envelope: false,
    fields: {
      membershipId: { type: String, required: true },
      userId: { type: String, required: true },
      organizationId: { type: String, required: true },
      tenantId: { type: String, required: true, match: TENANT_ID_PATTERN },
      bankName: { type: String, required: true },
      roles: {
        type: [{ type: String, enum: ['ANALYST', 'APPROVER', 'AUDITOR', 'LAWFUL_OVERSIGHT'] }],
        required: true,
        validate: {
          validator: (v: string[]) => Array.isArray(v) && v.length > 0 && new Set(v).size === v.length,
          message: 'roles must be a non-empty list without duplicates',
        },
      },
      status: { type: String, required: true, enum: ['ACTIVE', 'SUSPENDED', 'REVOKED'] },
      createdAt: isoField(true),
    },
    indexes: [
      [{ membershipId: 1 }, { unique: true }],
      // ADR 0002 §2.1: exactly one membership per (tenant, user); the roles the user holds there
      // are in roles[] and the session selects the active one. 4-eyes compares the canonical userId.
      [{ tenantId: 1, userId: 1 }, { unique: true }],
      [{ userId: 1 }],
    ],
  },
  tenantAccessGrants: {
    name: 'tenantAccessGrants',
    scope: 'platform',
    envelope: false,
    fields: {
      grantId: { type: String, required: true },
      membershipId: { type: String, required: true },
      grantorTenantId: { type: String, required: true, match: TENANT_ID_PATTERN },
      granteeTenantId: { type: String, required: true, match: TENANT_ID_PATTERN },
      scope: { type: String, required: true, enum: ['READ', 'FEDERATED_READ'] },
      lawfulRequestId: String,
      expiresAt: isoField(true),
      expiresAtDate: { type: Date, required: true },
      revokedAt: isoField(false),
    },
    indexes: [[{ grantId: 1 }, { unique: true }], [{ granteeTenantId: 1, expiresAt: 1 }], [{ membershipId: 1 }]],
    // No TTL (Phase 4.1): expired and revoked grants are KEPT, because audit entries written under
    // lawful oversight reference them. A reviewed, explicit retention policy will replace this.
  },
  sessions: {
    name: 'sessions',
    scope: 'platform',
    envelope: false,
    fields: {
      sessionIdHash: { type: String, required: true, match: /^[0-9a-f]{64}$/ },
      sessionId: { type: String, required: true },
      userId: { type: String, required: true },
      firebaseUid: { type: String, required: true },
      activeMembershipId: { type: String, required: true },
      activeRole: { type: String, enum: ['ANALYST', 'APPROVER', 'AUDITOR', 'LAWFUL_OVERSIGHT'] },
      csrfToken: { type: String, required: true },
      createdAt: isoField(true),
      expiresAt: isoField(true),
      expiresAtDate: { type: Date, required: true },
      lastSeenAt: isoField(true),
      revokedAt: isoField(false),
      revokedReason: String,
      userAgent: String,
      ipHash: String,
    },
    indexes: [[{ sessionIdHash: 1 }, { unique: true }], [{ sessionId: 1 }, { unique: true }], [{ userId: 1 }]],
    // Expired sessions are purged one day after expiry; they are already refused at expiry.
    ttl: { field: 'expiresAtDate', expireAfterSeconds: 24 * 3600 },
  },
} satisfies Record<string, CollectionSpec>;

export type RawCollectionName = keyof typeof RAW_COLLECTIONS;

export type EnvelopeModel = Model<Record<string, unknown>>;

export interface VyzeModels {
  envelope: Record<CollectionName, EnvelopeModel>;
  raw: Record<RawCollectionName, EnvelopeModel>;
  all: EnvelopeModel[];
}

export function buildModels(conn: Connection, readable: (ctx: ExecutionContext) => TenantId[]): VyzeModels {
  const make = (spec: CollectionSpec): EnvelopeModel => {
    const definition: SchemaDefinition = spec.envelope
      ? {
          key: { type: String, required: true, maxlength: 200 },
          ...(spec.scope === 'tenant' ? { tenantId: tenantIdField } : {}),
          _ord: { type: Number, required: true },
          _live: { type: Boolean },
          _supersededAt: isoField(false),
          doc: { type: Schema.Types.Mixed, required: true },
          ...spec.fields,
        }
      : spec.fields;
    const schema = new Schema(definition, {
      collection: spec.name,
      minimize: false,
      versionKey: false,
      strict: 'throw',
      autoIndex: false,
      autoCreate: false,
      id: false,
      strictQuery: false,
    });
    if (spec.envelope) {
      schema.index({ key: 1 }, { unique: true, ...LIVE });
      if (spec.scope === 'tenant') schema.index({ tenantId: 1, _ord: 1 }, LIVE);
      else schema.index({ _ord: 1 });
    }
    for (const [fields, options] of spec.indexes) schema.index(fields, options ?? {});
    if (spec.ttl) schema.index({ [spec.ttl.field]: 1 }, { expireAfterSeconds: spec.ttl.expireAfterSeconds });
    schema.plugin(tenantGuardPlugin, {
      collection: spec.name,
      scope: spec.scope,
      immutable: spec.immutable,
      noHardDelete: spec.noHardDelete,
      readable,
    });
    // Models are registered per connection, never on the global mongoose instance.
    return conn.model(spec.name, schema) as unknown as EnvelopeModel;
  };
  const envelope = Object.fromEntries(
    Object.entries(COLLECTIONS).map(([k, spec]) => [k, make(spec as CollectionSpec)])
  ) as Record<CollectionName, EnvelopeModel>;
  const raw = Object.fromEntries(
    Object.entries(RAW_COLLECTIONS).map(([k, spec]) => [k, make(spec as unknown as CollectionSpec)])
  ) as Record<RawCollectionName, EnvelopeModel>;
  return { envelope, raw, all: [...Object.values(envelope), ...Object.values(raw)] };
}
