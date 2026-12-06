/**
 * Mongoose tenant guard (ADR 0001 rev. 2 §3b).
 *
 * Every model is registered with this plugin and one of three scopes:
 * - `tenant`   — tenant-owned data. Reads are limited to the tenants readable in the current
 *                context; writes to the tenants the current transaction may write (own tenant
 *                for a user, all for a system context).
 * - `platform` — no tenant (workspace, stress state, counters, identity). Reads need a context;
 *                writes need a system context.
 * Plus flags: `immutable` (insert-only: auditEvents, approvals, agentFindings, scenarioRuns) and
 * `noHardDelete` (auditEvents, executionReceipts, outbox).
 *
 * Coverage — every path Mongoose offers to read or write documents:
 *   find / findOne / findById / exists / countDocuments / distinct / cursor / lean   (query hooks)
 *   updateOne / updateMany / replaceOne / findOneAnd{Update,Replace,Delete} /
 *   deleteOne / deleteMany                                                          (query hooks)
 *   estimatedDocumentCount                                                           (forbidden)
 *   save / create / insertMany / Document.updateOne / Document.deleteOne             (document hooks)
 *   bulkWrite                                                                        (op rewrite)
 *   aggregate incl. $lookup / $graphLookup / $unionWith / $facet                     (pipeline rewrite)
 *   populate                                                                         (runs find)
 *   watch                                                                            (pipeline prefix)
 *
 * There is no opt-out option. The only bypass is withSystemContext(). The tenant always comes from
 * the verified execution context, never from the request: a filter naming a tenant outside the
 * allowed set throws instead of being silently overridden.
 */
import mongoose, { type Schema } from 'mongoose';

import { DomainConflictError } from '../../../src/domain/stateMachines.ts';
import type { TenantId } from '../../../src/domain/types.ts';
import { currentContext, type ExecutionContext } from '../../context/requestContext.ts';
import { activeTransaction } from '../transaction.ts';
import { TenantWriteForbiddenError } from '../memory/memoryCollection.ts';

export type GuardScopeKind = 'tenant' | 'platform';

export interface GuardOptions {
  collection: string;
  scope: GuardScopeKind;
  immutable?: boolean;
  noHardDelete?: boolean;
  /** Tenants readable in a user context (scenario federation + grants). */
  readable: (ctx: ExecutionContext) => TenantId[];
}

export class TenantFilterConflictError extends DomainConflictError {
  constructor(collection: string, detail: string) {
    super('TENANT_FILTER_CONFLICT', `Access denied (403): ${collection} query names a tenant outside the caller's scope (${detail}).`, 403);
    this.name = 'TenantFilterConflictError';
  }
}

export class TenantGuardViolationError extends DomainConflictError {
  constructor(collection: string, detail: string) {
    super('TENANT_GUARD_VIOLATION', `Refused by the tenant guard on ${collection}: ${detail}.`, 403);
    this.name = 'TenantGuardViolationError';
  }
}

export class ImmutableRecordError extends DomainConflictError {
  constructor(collection: string, op: string) {
    super('IMMUTABLE_RECORD', `${collection} is append-only: ${op} is not permitted.`, 409);
    this.name = 'ImmutableRecordError';
  }
}

interface Scope {
  system: boolean;
  read: TenantId[];
  write: TenantId[];
}

const READ_QUERY_OPS = ['find', 'findOne', 'countDocuments', 'distinct'] as const;
const UPDATE_QUERY_OPS = ['updateOne', 'updateMany', 'findOneAndUpdate'] as const;
const REPLACE_QUERY_OPS = ['replaceOne', 'findOneAndReplace'] as const;
const DELETE_QUERY_OPS = ['deleteOne', 'deleteMany', 'findOneAndDelete'] as const;

/** Stages a user pipeline may never contain. */
const FORBIDDEN_USER_STAGES = new Set([
  '$out',
  '$merge',
  '$documents',
  '$collStats',
  '$indexStats',
  '$currentOp',
  '$listSessions',
  '$listLocalSessions',
  '$planCacheStats',
  '$changeStream',
  '$search',
  '$searchMeta',
  '$vectorSearch',
  '$geoNear',
]);

const TENANT_UPDATE_OPERATORS = ['$set', '$unset', '$setOnInsert', '$rename', '$inc', '$push', '$addToSet', '$pull', '$pop', '$max', '$min', '$mul', '$currentDate'];

function opName(q: unknown, fallback: string): string {
  return (q as { op?: string }).op ?? fallback;
}

function resolveScope(opts: GuardOptions, what: string): Scope {
  const ctx = currentContext(`${opts.collection}.${what}`);
  if (ctx.kind === 'system') return { system: true, read: [], write: [] };
  const tx = activeTransaction();
  const write =
    tx && tx.context.kind === 'user' ? ([...tx.lockedTenants] as TenantId[]) : [ctx.actor.tenantId];
  return { system: false, read: opts.readable(ctx), write };
}

/** Throws unless every tenant the filter value names is in `allowed`. */
function assertTenantFilter(collection: string, value: unknown, allowed: readonly string[]): void {
  const ok = (t: unknown) => typeof t === 'string' && allowed.includes(t);
  if (typeof value === 'string') {
    if (!ok(value)) throw new TenantFilterConflictError(collection, value);
    return;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 1) {
      const [op, v] = entries[0];
      if (op === '$eq' && ok(v)) return;
      if (op === '$in' && Array.isArray(v) && v.every(ok)) return;
    }
  }
  throw new TenantFilterConflictError(collection, `unsupported tenantId predicate ${JSON.stringify(value)}`);
}

/** Returns a filter limited to `allowed`; throws on a conflicting tenant predicate. */
export function scopeFilter(collection: string, filter: Record<string, unknown>, allowed: readonly string[]) {
  if (Object.prototype.hasOwnProperty.call(filter, 'tenantId')) {
    assertTenantFilter(collection, filter.tenantId, allowed);
    return filter;
  }
  return { ...filter, tenantId: { $in: [...allowed] } };
}

function assertNoTenantInUpdate(collection: string, update: unknown): void {
  if (!update || typeof update !== 'object') return;
  if (Array.isArray(update)) {
    // Aggregation-pipeline updates cannot be checked statically.
    throw new TenantGuardViolationError(collection, 'pipeline-style updates are not permitted');
  }
  const u = update as Record<string, unknown>;
  if ('tenantId' in u) throw new TenantGuardViolationError(collection, 'tenantId is immutable');
  for (const op of TENANT_UPDATE_OPERATORS) {
    const body = u[op];
    if (body && typeof body === 'object' && 'tenantId' in (body as object)) {
      throw new TenantGuardViolationError(collection, `tenantId may not be changed (${op})`);
    }
    if (op === '$rename' && body && typeof body === 'object' && Object.values(body as object).includes('tenantId')) {
      throw new TenantGuardViolationError(collection, 'tenantId may not be renamed into');
    }
  }
}

function assertDocTenant(opts: GuardOptions, scope: Scope, doc: Record<string, unknown>): void {
  if (opts.scope === 'platform') {
    if (!scope.system) throw new TenantWriteForbiddenError(opts.collection, null);
    return;
  }
  if (doc.tenantId === undefined || doc.tenantId === null) {
    if (scope.system || scope.write.length !== 1) {
      throw new TenantGuardViolationError(opts.collection, 'tenantId is required');
    }
    doc.tenantId = scope.write[0];
    return;
  }
  if (!scope.system && !scope.write.includes(doc.tenantId as TenantId)) {
    throw new TenantWriteForbiddenError(opts.collection, String(doc.tenantId));
  }
}

/** Rewrites an aggregation pipeline in place for a user scope. */
function scopePipeline(opts: GuardOptions, pipeline: Record<string, unknown>[], read: readonly string[], top: boolean): void {
  for (const stage of pipeline) {
    const [name] = Object.keys(stage);
    if (FORBIDDEN_USER_STAGES.has(name)) throw new TenantGuardViolationError(opts.collection, `${name} is not permitted`);
    const body = stage[name] as Record<string, unknown>;
    if (name === '$lookup') {
      const sub = Array.isArray(body.pipeline) ? (body.pipeline as Record<string, unknown>[]) : [];
      scopePipeline(opts, sub, read, false);
      body.pipeline = [{ $match: { tenantId: { $in: [...read] } } }, ...sub];
    } else if (name === '$unionWith') {
      const spec = typeof body === 'string' ? { coll: body } : body;
      const sub = Array.isArray(spec.pipeline) ? (spec.pipeline as Record<string, unknown>[]) : [];
      scopePipeline(opts, sub, read, false);
      stage[name] = { ...spec, pipeline: [{ $match: { tenantId: { $in: [...read] } } }, ...sub] };
    } else if (name === '$graphLookup') {
      const restrict = body.restrictSearchWithMatch as Record<string, unknown> | undefined;
      body.restrictSearchWithMatch = restrict
        ? { $and: [restrict, { tenantId: { $in: [...read] } }] }
        : { tenantId: { $in: [...read] } };
    } else if (name === '$facet') {
      for (const sub of Object.values(body)) scopePipeline(opts, sub as Record<string, unknown>[], read, false);
    }
  }
  if (top) pipeline.unshift({ $match: { tenantId: { $in: [...read] } } });
}

export function tenantGuardPlugin(schema: Schema, opts: GuardOptions): void {
  const coll = opts.collection;
  const tenantScoped = opts.scope === 'tenant';

  // ---- reads -------------------------------------------------------------------------------
  schema.pre([...READ_QUERY_OPS], function () {
    const scope = resolveScope(opts, opName(this, 'read'));
    if (scope.system || !tenantScoped) return;
    this.setQuery(scopeFilter(coll, this.getFilter() as Record<string, unknown>, scope.read));
  });

  schema.pre('estimatedDocumentCount', function () {
    const scope = resolveScope(opts, 'estimatedDocumentCount');
    if (tenantScoped && !scope.system) {
      throw new TenantGuardViolationError(coll, 'estimatedDocumentCount cannot be tenant-filtered');
    }
  });

  // ---- query writes ------------------------------------------------------------------------
  const guardQueryWrite = function (this: mongoose.Query<unknown, unknown>, kind: 'update' | 'replace' | 'delete') {
    const op = opName(this, kind);
    if (opts.immutable) throw new ImmutableRecordError(coll, op);
    if (kind === 'delete' && opts.noHardDelete) throw new ImmutableRecordError(coll, `hard delete (${op})`);
    const scope = resolveScope(opts, op);
    if (!tenantScoped) {
      if (!scope.system) throw new TenantWriteForbiddenError(coll, null);
      return;
    }
    if (kind === 'update') assertNoTenantInUpdate(coll, this.getUpdate());
    if (kind === 'replace') {
      const replacement = (this.getUpdate() ?? {}) as Record<string, unknown>;
      const filterTenant = (this.getFilter() as Record<string, unknown>).tenantId;
      if (replacement.tenantId !== undefined && typeof filterTenant === 'string' && replacement.tenantId !== filterTenant) {
        throw new TenantGuardViolationError(coll, 'replacement changes tenantId');
      }
      if (replacement.tenantId !== undefined && !scope.system && !scope.write.includes(replacement.tenantId as TenantId)) {
        throw new TenantWriteForbiddenError(coll, String(replacement.tenantId));
      }
    }
    if (scope.system) return;
    const filter = this.getFilter() as Record<string, unknown>;
    const upsert = Boolean((this.getOptions() as { upsert?: boolean }).upsert);
    if (upsert && !Object.prototype.hasOwnProperty.call(filter, 'tenantId')) {
      // Upserts must insert a concrete tenant: inject the single writable tenant.
      if (scope.write.length !== 1) throw new TenantGuardViolationError(coll, 'upsert needs an explicit tenantId');
      this.setQuery({ ...filter, tenantId: scope.write[0] });
      return;
    }
    if (upsert && typeof filter.tenantId !== 'string') {
      throw new TenantGuardViolationError(coll, 'upsert needs an equality tenantId');
    }
    this.setQuery(scopeFilter(coll, filter, scope.write));
  };
  schema.pre([...UPDATE_QUERY_OPS], { document: false, query: true }, function () {
    guardQueryWrite.call(this as mongoose.Query<unknown, unknown>, 'update');
  });
  schema.pre([...REPLACE_QUERY_OPS], { document: false, query: true }, function () {
    guardQueryWrite.call(this as mongoose.Query<unknown, unknown>, 'replace');
  });
  schema.pre([...DELETE_QUERY_OPS], { document: false, query: true }, function () {
    guardQueryWrite.call(this as mongoose.Query<unknown, unknown>, 'delete');
  });

  // ---- document writes ---------------------------------------------------------------------
  schema.pre('validate', function () {
    const doc = this as unknown as mongoose.Document & Record<string, unknown>;
    if (opts.immutable && !doc.isNew) throw new ImmutableRecordError(coll, 'update');
    const scope = resolveScope(opts, 'validate');
    const plain = doc as unknown as Record<string, unknown>;
    assertDocTenant(opts, scope, plain);
  });
  schema.pre('save', function () {
    const doc = this as unknown as mongoose.Document & Record<string, unknown>;
    if (opts.immutable && !doc.isNew) throw new ImmutableRecordError(coll, 'save');
    assertDocTenant(opts, resolveScope(opts, 'save'), doc as unknown as Record<string, unknown>);
  });
  schema.pre(['updateOne', 'deleteOne'], { document: true, query: false }, function () {
    const doc = this as unknown as Record<string, unknown>;
    if (opts.immutable) throw new ImmutableRecordError(coll, 'document write');
    const scope = resolveScope(opts, 'document write');
    if (!tenantScoped) {
      if (!scope.system) throw new TenantWriteForbiddenError(coll, null);
      return;
    }
    if (!scope.system && !scope.write.includes(doc.tenantId as TenantId)) {
      throw new TenantWriteForbiddenError(coll, String(doc.tenantId));
    }
  });
  schema.pre('insertMany', function (docs: unknown) {
    const scope = resolveScope(opts, 'insertMany');
    for (const d of Array.isArray(docs) ? docs : [docs]) assertDocTenant(opts, scope, d as Record<string, unknown>);
  });

  // ---- bulkWrite: every op is rewritten or refused -----------------------------------------
  schema.pre('bulkWrite', function (rawOps) {
    const ops = rawOps as unknown as Array<Record<string, Record<string, unknown>>>;
    const scope = resolveScope(opts, 'bulkWrite');
    for (const op of ops) {
      const [kind] = Object.keys(op);
      const body = op[kind];
      if (kind === 'insertOne') {
        assertDocTenant(opts, scope, body.document as Record<string, unknown>);
        continue;
      }
      if (opts.immutable) throw new ImmutableRecordError(coll, `bulkWrite ${kind}`);
      if ((kind === 'deleteOne' || kind === 'deleteMany') && opts.noHardDelete) {
        throw new ImmutableRecordError(coll, `bulkWrite ${kind}`);
      }
      if (!['updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany'].includes(kind)) {
        throw new TenantGuardViolationError(coll, `bulkWrite op ${kind} cannot be scoped`);
      }
      if (!tenantScoped) {
        if (!scope.system) throw new TenantWriteForbiddenError(coll, null);
        continue;
      }
      if (kind === 'updateOne' || kind === 'updateMany') assertNoTenantInUpdate(coll, body.update);
      if (kind === 'replaceOne') {
        const r = (body.replacement ?? {}) as Record<string, unknown>;
        if (!scope.system && r.tenantId !== undefined && !scope.write.includes(r.tenantId as TenantId)) {
          throw new TenantWriteForbiddenError(coll, String(r.tenantId));
        }
      }
      if (scope.system) continue;
      const filter = (body.filter ?? {}) as Record<string, unknown>;
      if (body.upsert) {
        if (!Object.prototype.hasOwnProperty.call(filter, 'tenantId') && scope.write.length === 1) {
          body.filter = { ...filter, tenantId: scope.write[0] };
          continue;
        }
        if (typeof filter.tenantId !== 'string') throw new TenantGuardViolationError(coll, 'bulk upsert needs an equality tenantId');
      }
      body.filter = scopeFilter(coll, filter, scope.write);
    }
  });

  // ---- aggregate ---------------------------------------------------------------------------
  schema.pre('aggregate', function () {
    const scope = resolveScope(opts, 'aggregate');
    if (scope.system) return;
    const pipeline = this.pipeline() as unknown as Record<string, unknown>[];
    if (!tenantScoped) {
      for (const stage of pipeline) {
        const [name] = Object.keys(stage);
        if (FORBIDDEN_USER_STAGES.has(name) || name === '$lookup' || name === '$unionWith' || name === '$graphLookup') {
          throw new TenantGuardViolationError(coll, `${name} on a platform collection is not permitted`);
        }
      }
      return;
    }
    scopePipeline(opts, pipeline, scope.read, true);
  });

  // ---- change streams ----------------------------------------------------------------------
  schema.statics.watch = function (this: mongoose.Model<unknown>, pipeline: Record<string, unknown>[] = [], options: Record<string, unknown> = {}) {
    const scope = resolveScope(opts, 'watch');
    if (scope.system) return mongoose.Model.watch.call(this, pipeline, options);
    if (!tenantScoped) throw new TenantGuardViolationError(coll, 'change streams on platform collections need a system context');
    const sub = pipeline.map((s) => ({ ...s }));
    scopePipeline(opts, sub, scope.read, false);
    return mongoose.Model.watch.call(
      this,
      [{ $match: { 'fullDocument.tenantId': { $in: [...scope.read] } } }, ...sub],
      { ...options, fullDocument: 'updateLookup' }
    );
  };
}
