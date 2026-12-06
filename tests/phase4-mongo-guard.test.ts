/**
 * Phase 4 — MongoDB tenant guard coverage (ADR 0001 rev. 2 §3b) on MongoMemoryReplSet.
 *
 * Every access path gets a positive check and a cross-tenant negative check:
 * query reads, missing context, conflicting tenant filters, query writes and tenantId changes,
 * estimatedDocumentCount, document writes, insertMany, bulkWrite, aggregate ($lookup,
 * $unionWith, $graphLookup, $facet, $out/$merge), populate, change streams, platform
 * collections, immutable audit / approvals / findings, hard-delete bans, unique idempotency
 * constraints, schema validators, indexes, persistent sessions and readiness.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { Schema } from 'mongoose';

import { runWithContext, SYSTEM_ACTOR, withSystemContext } from '../server/context/requestContext.ts';
import { DEMO_PERSONAS, seedIdentityStore } from '../server/identity/devIdentitySeed.ts';
import { hashSessionToken } from '../server/identity/identityStore.ts';
import { MongoIdentityStore } from '../server/persistence/mongo/identityStore.ts';
import type { MongoDatabase } from '../server/persistence/mongo/repositories.ts';
import { tenantGuardPlugin } from '../server/persistence/mongo/tenantGuardPlugin.ts';
import { describeIndexes } from '../server/persistence/mongo/system/indexes.ts';
import { readableTenantsForContext } from '../server/persistence/tenantGuard.ts';
import { createServices } from '../server/services/index.ts';
import { DEMO_ACTORS, fixtureContextFor } from '../server/store.ts';
import { DomainConflictError } from '../src/domain/stateMachines.ts';
import type { ActorContext } from '../src/domain/types.ts';
import { closeAll, mongoHarness, openTestDatabase, stopReplSet } from './helpers/mongo.ts';

const asha = DEMO_ACTORS['actor-asha'];
const northstar = DEMO_ACTORS['actor-northstar'];
const V = 'tenant-velora-demo';
const N = 'tenant-northstar-demo';
const O = 'tenant-orbis-demo';

// Mongoose queries are lazy thenables: they must be awaited INSIDE the context, or the guard
// (correctly) sees no context and refuses. These helpers await inside.
const as = <T,>(actor: ActorContext, fn: () => PromiseLike<T> | T): Promise<T> =>
  runWithContext(fixtureContextFor(actor), async () => await fn());
const sys = <T,>(fn: () => PromiseLike<T> | T): Promise<T> => withSystemContext('guard-test', async () => await fn());
const code = (c: string) => (e: unknown) => e instanceof DomainConflictError && e.code === c;

let db: MongoDatabase;

/** Plants one live case envelope per tenant (system context), outside the services. */
async function plantCases(): Promise<void> {
  await sys(async () => {
    let ord = 10_000;
    for (const [tenantId, key] of [
      [V, 'G-CASE-V'],
      [N, 'G-CASE-N'],
      [O, 'G-CASE-O'],
    ] as const) {
      ord += 1;
      await db.models.envelope.cases.create([
        {
          key,
          tenantId,
          _ord: ord,
          _live: true,
          displayCode: `G-${tenantId.slice(7, 10).toUpperCase()}`,
          status: 'OPEN',
          updatedAt: '2026-11-22T09:30:00.000Z',
          doc: { id: key, tenantId, status: 'OPEN', ref: key },
        },
      ]);
    }
  });
}

before(async () => {
  db = await openTestDatabase();
  await plantCases();
});

after(async () => {
  await closeAll();
  await stopReplSet();
});

const cases = () => db.models.envelope.cases;

test('reads: find / findOne / countDocuments / distinct / cursor are scoped to readable tenants', async () => {
  const keys = await as(northstar, async () => (await cases().find({}).lean()).map((d) => d.key));
  assert.deepEqual(keys, ['G-CASE-N']);
  assert.equal(await as(northstar, () => cases().findOne({ key: 'G-CASE-V' }).lean()), null);
  assert.equal(await as(northstar, () => cases().countDocuments({})), 1);
  assert.deepEqual(await as(northstar, () => cases().distinct('tenantId')), [N]);
  assert.equal(await as(northstar, () => cases().exists({ key: 'G-CASE-V' })), null);
  const viaCursor: string[] = [];
  await as(northstar, () => cases().find({}).cursor().eachAsync((d) => void viaCursor.push(String(d.key))));
  assert.deepEqual(viaCursor, ['G-CASE-N']);
  // Velora (P0 hub) reads only Velora; the system reads everything.
  assert.deepEqual(await as(asha, async () => (await cases().find({}).lean()).map((d) => d.key)), ['G-CASE-V']);
  assert.equal(await sys(() => cases().countDocuments({ key: /^G-CASE-/ })), 3);
});

test('missing tenant context: every model operation refuses to run', async () => {
  await assert.rejects(cases().find({}).lean(), /No verified tenant context/);
  await assert.rejects(cases().countDocuments({}), /No verified tenant context/);
  await assert.rejects(cases().aggregate([{ $match: {} }]).exec(), /No verified tenant context/);
  await assert.rejects(cases().updateMany({}, { $set: { status: 'X' } }), /No verified tenant context/);
  await assert.rejects(db.repos.cases.listReadable(), /No verified tenant context/);
});

test('conflicting tenant filters throw instead of being silently overridden', async () => {
  await assert.rejects(as(northstar, () => cases().find({ tenantId: V }).lean()), code('TENANT_FILTER_CONFLICT'));
  await assert.rejects(as(northstar, () => cases().find({ tenantId: { $in: [N, V] } }).lean()), code('TENANT_FILTER_CONFLICT'));
  await assert.rejects(as(northstar, () => cases().find({ tenantId: { $ne: N } }).lean()), code('TENANT_FILTER_CONFLICT'));
  await assert.rejects(as(northstar, () => cases().find({ tenantId: { $exists: true } }).lean()), code('TENANT_FILTER_CONFLICT'));
  // A matching filter is fine.
  assert.equal((await as(northstar, () => cases().find({ tenantId: N }).lean())).length, 1);
  // $or cannot widen the scope: the injected tenant predicate is ANDed.
  assert.deepEqual(
    await as(northstar, async () => (await cases().find({ $or: [{ key: 'G-CASE-V' }, { key: 'G-CASE-N' }] }).lean()).map((d) => d.key)),
    ['G-CASE-N']
  );
});

test('query writes: scoped to the own tenant; tenantId can never be changed', async () => {
  const res = await as(northstar, () => cases().updateMany({}, { $set: { status: 'TOUCHED' } }));
  assert.equal(res.matchedCount, 1);
  assert.equal((await sys(() => cases().findOne({ key: 'G-CASE-V' }).lean()))?.status, 'OPEN');
  await assert.rejects(as(northstar, () => cases().updateOne({ key: 'G-CASE-V', tenantId: V }, { $set: { status: 'X' } })), code('TENANT_FILTER_CONFLICT'));
  await assert.rejects(as(northstar, () => cases().updateOne({ key: 'G-CASE-N' }, { $set: { tenantId: V } })), code('TENANT_GUARD_VIOLATION'));
  await assert.rejects(as(northstar, () => cases().updateOne({ key: 'G-CASE-N' }, { $unset: { tenantId: 1 } })), code('TENANT_GUARD_VIOLATION'));
  await assert.rejects(as(northstar, () => cases().updateOne({ key: 'G-CASE-N' }, { $rename: { status: 'tenantId' } })), code('TENANT_GUARD_VIOLATION'));
  await assert.rejects(as(northstar, () => cases().updateOne({ key: 'G-CASE-N' }, [{ $set: { tenantId: V } }], { updatePipeline: true } as never)), code('TENANT_GUARD_VIOLATION'));
  await assert.rejects(sys(() => cases().updateOne({ key: 'G-CASE-N' }, { $set: { tenantId: V } })), code('TENANT_GUARD_VIOLATION'));
  const del = await as(northstar, () => cases().deleteMany({ key: 'G-CASE-V' }));
  assert.equal(del.deletedCount, 0, 'cannot delete another tenant’s document');
  assert.equal(await as(northstar, () => cases().findOneAndUpdate({ key: 'G-CASE-V' }, { $set: { status: 'X' } }).lean()), null);
  await assert.rejects(as(northstar, () => cases().replaceOne({ key: 'G-CASE-N' }, { key: 'G-CASE-N', tenantId: V, _ord: 1, doc: {} })), code('TENANT_WRITE_FORBIDDEN'));
  // Upserts insert the caller's own tenant, never another.
  await as(northstar, () =>
    cases().updateOne(
      { key: 'G-UPSERT-N', _live: true },
      { $setOnInsert: { _ord: 99_000, displayCode: 'G-UPS', status: 'OPEN', updatedAt: '2026-11-22T09:30:00.000Z', doc: { id: 'G-UPSERT-N' } } },
      { upsert: true }
    )
  );
  assert.equal((await sys(() => cases().findOne({ key: 'G-UPSERT-N' }).lean()))?.tenantId, N);
});

test('estimatedDocumentCount is forbidden for users on tenant collections', async () => {
  await assert.rejects(as(northstar, () => cases().estimatedDocumentCount()), code('TENANT_GUARD_VIOLATION'));
  assert.ok((await sys(() => cases().estimatedDocumentCount())) >= 3);
});

test('document writes: create / save / insertMany set or check tenantId', async () => {
  const base = { _ord: 50_000, _live: true, status: 'OPEN', updatedAt: '2026-11-22T09:30:00.000Z' };
  await assert.rejects(
    as(northstar, () => cases().create([{ ...base, key: 'G-DOC-X', tenantId: V, displayCode: 'G-DX', doc: {} }])),
    code('TENANT_WRITE_FORBIDDEN')
  );
  const [created] = await as(northstar, () => cases().create([{ ...base, key: 'G-DOC-N', displayCode: 'G-DN', doc: {} }]));
  assert.equal(created.get('tenantId'), N, 'tenantId is set from the context when missing');
  await assert.rejects(
    as(northstar, () =>
      cases().insertMany([
        { ...base, key: 'G-IM-1', tenantId: N, displayCode: 'G-IM1', doc: {} },
        { ...base, key: 'G-IM-2', tenantId: V, displayCode: 'G-IM2', doc: {} },
      ])
    ),
    code('TENANT_WRITE_FORBIDDEN')
  );
  assert.equal(await sys(() => cases().countDocuments({ key: /^G-IM-/ })), 0, 'insertMany is all-or-nothing on a guard failure');
  // Document-level updateOne / deleteOne re-check the tenant.
  const veloraDoc = await sys(() => cases().findOne({ key: 'G-CASE-V' }));
  await assert.rejects(as(northstar, () => veloraDoc!.updateOne({ $set: { status: 'X' } })), code('TENANT_WRITE_FORBIDDEN'));
  await assert.rejects(as(northstar, () => veloraDoc!.deleteOne()), code('TENANT_WRITE_FORBIDDEN'));
  veloraDoc!.set('status', 'MUTATED');
  await assert.rejects(as(northstar, () => veloraDoc!.save()), code('TENANT_WRITE_FORBIDDEN'));
});

test('bulkWrite: every op is scoped; unscopable or cross-tenant ops are refused', async () => {
  const res = await as(northstar, () =>
    cases().bulkWrite([
      { updateMany: { filter: {}, update: { $set: { status: 'BULK' } } } },
      { updateOne: { filter: { key: 'G-CASE-V' }, update: { $set: { status: 'BULK' } } } },
      { deleteMany: { filter: { key: 'G-CASE-O' } } },
    ])
  );
  assert.equal(res.deletedCount, 0);
  assert.equal((await sys(() => cases().findOne({ key: 'G-CASE-V' }).lean()))?.status, 'OPEN');
  assert.equal((await sys(() => cases().findOne({ key: 'G-CASE-O' }).lean()))?.status, 'OPEN');
  await assert.rejects(
    as(northstar, () => cases().bulkWrite([{ insertOne: { document: { key: 'G-B', tenantId: V, _ord: 1, displayCode: 'G-B', status: 'OPEN', updatedAt: '2026-11-22T09:30:00.000Z', doc: {} } } }])),
    code('TENANT_WRITE_FORBIDDEN')
  );
  await assert.rejects(
    as(northstar, () => cases().bulkWrite([{ updateOne: { filter: { tenantId: V }, update: { $set: { status: 'X' } } } }])),
    code('TENANT_FILTER_CONFLICT')
  );
  await assert.rejects(
    as(northstar, () => cases().bulkWrite([{ updateOne: { filter: {}, update: { $set: { tenantId: V } } } }])),
    code('TENANT_GUARD_VIOLATION')
  );
  await assert.rejects(
    sys(() => db.models.envelope.auditEvents.bulkWrite([{ deleteMany: { filter: {} } }])),
    code('IMMUTABLE_RECORD')
  );
});

test('aggregate: $match is prepended; $lookup / $unionWith / $graphLookup / $facet are scoped; $out / $merge refused', async () => {
  const nCount = await sys(() => cases().countDocuments({ tenantId: N }));
  const plain = await as(northstar, () => cases().aggregate([{ $match: {} }, { $project: { key: 1, tenantId: 1 } }]).exec());
  assert.equal(plain.length, nCount);
  assert.ok(plain.every((d) => d.tenantId === N) && plain.some((d) => d.key === 'G-CASE-N'));

  const lookedUp = await as(northstar, () =>
    cases()
      .aggregate([
        { $match: { key: 'G-CASE-N' } },
        { $lookup: { from: 'cases', localField: 'doc.ref', foreignField: 'key', as: 'self' } },
        { $lookup: { from: 'cases', pipeline: [{ $match: {} }], as: 'everything' } },
      ])
      .exec()
  );
  assert.equal(lookedUp[0].everything.length, nCount);
  assert.ok(lookedUp[0].everything.every((d: { tenantId: string }) => d.tenantId === N));

  const unioned = await as(northstar, () =>
    cases().aggregate([{ $match: { key: 'G-CASE-N' } }, { $unionWith: { coll: 'cases', pipeline: [{ $match: { key: 'G-CASE-V' } }] } }]).exec()
  );
  assert.deepEqual(unioned.map((d) => d.key), ['G-CASE-N']);

  const graph = await as(northstar, () =>
    cases()
      .aggregate([
        { $match: { key: 'G-CASE-N' } },
        { $graphLookup: { from: 'cases', startWith: 'G-CASE-V', connectFromField: 'key', connectToField: 'key', as: 'reach' } },
      ])
      .exec()
  );
  assert.deepEqual(graph[0].reach, []);

  const faceted = await as(northstar, () =>
    cases()
      .aggregate([{ $facet: { a: [{ $lookup: { from: 'cases', pipeline: [], as: 'x' } }, { $project: { n: { $size: '$x' } } }] } }])
      .exec()
  );
  assert.ok(faceted[0].a.length === nCount && faceted[0].a.every((r: { n: number }) => r.n === nCount));

  await assert.rejects(as(northstar, () => cases().aggregate([{ $out: 'stolen' }]).exec()), code('TENANT_GUARD_VIOLATION'));
  await assert.rejects(as(northstar, () => cases().aggregate([{ $merge: { into: 'stolen' } }]).exec()), code('TENANT_GUARD_VIOLATION'));
  await assert.rejects(
    as(northstar, () => cases().aggregate([{ $unionWith: { coll: 'x', pipeline: [{ $documents: [{ tenantId: V }] }] } }]).exec()),
    code('TENANT_GUARD_VIOLATION')
  );
  await assert.rejects(
    as(northstar, () => db.models.envelope.workspace.aggregate([{ $lookup: { from: 'cases', pipeline: [], as: 'x' } }]).exec()),
    code('TENANT_GUARD_VIOLATION')
  );
});

test('populate: a reference planted to another tenant’s document populates as null', async () => {
  const schema = new Schema(
    { key: String, tenantId: String, _ord: Number, _live: Boolean, caseKey: String },
    { collection: 'guardProbeLinks', strict: 'throw', versionKey: false, toJSON: { virtuals: true }, toObject: { virtuals: true } }
  );
  schema.virtual('case', { ref: 'cases', localField: 'caseKey', foreignField: 'key', justOne: true });
  schema.plugin(tenantGuardPlugin, {
    collection: 'guardProbeLinks',
    scope: 'tenant',
    readable: (ctx) => readableTenantsForContext(ctx, db.activeScenarioId()),
  });
  const Links = db.conn.model('guardProbeLinks', schema);
  await sys(() => db.conn.createCollection('guardProbeLinks').then(() => undefined));
  await as(northstar, () =>
    Links.create([
      { key: 'L-OWN', _ord: 1, _live: true, caseKey: 'G-CASE-N' },
      { key: 'L-PLANTED', _ord: 2, _live: true, caseKey: 'G-CASE-V' },
    ])
  );
  const links = await as(northstar, () => Links.find({}).sort({ _ord: 1 }).populate('case').lean({ virtuals: true }));
  assert.equal((links[0] as { case?: { key: string } }).case?.key, 'G-CASE-N');
  assert.equal((links[1] as { case?: unknown }).case ?? null, null, 'cross-tenant populate is null, never the document');
});

test('change streams: users only see their own tenant’s documents', async () => {
  const seen: string[] = [];
  const stream = await as(northstar, async () => cases().watch());
  stream.on('change', (c: { fullDocument?: { key: string } }) => {
    if (c.fullDocument) seen.push(c.fullDocument.key);
  });
  await new Promise((r) => setTimeout(r, 300));
  await sys(async () => {
    await cases().create([
      { key: 'G-CS-V', tenantId: V, _ord: 70_001, _live: true, displayCode: 'G-CSV', status: 'OPEN', updatedAt: '2026-11-22T09:30:00.000Z', doc: {} },
      { key: 'G-CS-N', tenantId: N, _ord: 70_002, _live: true, displayCode: 'G-CSN', status: 'OPEN', updatedAt: '2026-11-22T09:30:00.000Z', doc: {} },
    ]);
  });
  const deadline = Date.now() + 5000;
  while (!seen.includes('G-CS-N') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  await stream.close();
  assert.deepEqual(seen, ['G-CS-N']);
  await assert.rejects(async () => as(northstar, async () => db.models.envelope.workspace.watch()), code('TENANT_GUARD_VIOLATION'));
});

test('platform collections: users may read with a context but never write', async () => {
  await assert.rejects(
    as(asha, () => db.models.envelope.workspace.updateOne({ key: 'current' }, { $set: { _live: true } })),
    code('TENANT_WRITE_FORBIDDEN')
  );
  await assert.rejects(as(asha, () => db.models.raw.counters.create([{ key: 'X', value: 1 }])), code('TENANT_WRITE_FORBIDDEN'));
  await assert.rejects(as(asha, () => db.models.raw.sessions.deleteMany({})), code('TENANT_WRITE_FORBIDDEN'));
});

test('immutability: audit events, approvals and agent findings are append-only; no hard deletes', async () => {
  const s = createServices({ bootstrapActor: SYSTEM_ACTOR, database: db, dispatcher: { autoDispatch: false } });
  await s.ready;
  try {
    const audit = db.models.envelope.auditEvents;
    const first = await sys(() => audit.findOne({}).lean());
    assert.ok(first);
    for (const attempt of <Array<() => PromiseLike<unknown>>>[
      () => audit.updateOne({ key: first.key }, { $set: { 'doc.summary': 'rewritten' } }),
      () => audit.updateMany({}, { $set: { eventType: 'X' } }),
      () => audit.replaceOne({ key: first.key }, { ...first }),
      () => audit.deleteOne({ key: first.key }),
      () => audit.deleteMany({}),
      () => audit.findOneAndUpdate({ key: first.key }, { $set: { seq: 999 } }),
      () => audit.findOneAndDelete({ key: first.key }),
    ]) {
      await assert.rejects(sys(attempt), code('IMMUTABLE_RECORD'), 'even a system context cannot rewrite audit');
    }
    const doc = await sys(() => audit.findOne({ key: first.key }));
    doc!.set('seq', 999);
    await assert.rejects(sys(() => doc!.save()), code('IMMUTABLE_RECORD'));
    // Duplicate seq in a chain is refused by unique(tenantId, seq).
    await assert.rejects(
      sys(() => audit.create([{ ...first, _id: undefined, key: 'AUD-FORGED' }])),
      (e: unknown) => (e as { code?: number }).code === 11000
    );
    for (const name of ['approvals', 'agentFindings', 'scenarioRuns'] as const) {
      await assert.rejects(sys(() => db.models.envelope[name].updateMany({}, { $set: { _live: false } })), code('IMMUTABLE_RECORD'));
    }
    for (const name of ['executionReceipts', 'outbox'] as const) {
      await assert.rejects(sys(() => db.models.envelope[name].deleteMany({})), code('IMMUTABLE_RECORD'));
    }
    assert.ok((await sys(() => audit.countDocuments({}))) >= 1);
  } finally {
    await s.shutdown();
  }
});

test('unique idempotency constraints hold at the database level', async () => {
  const outbox = db.models.envelope.outbox;
  const row = {
    key: 'OBX-ACT-UNIQ',
    tenantId: V,
    _ord: 80_001,
    _live: true,
    status: 'PENDING',
    availableAt: '2026-11-22T09:30:00.000Z',
    idempotencyKey: 'AEK-UNIQ',
    doc: {},
  };
  await sys(() => outbox.create([row]));
  await assert.rejects(
    sys(() => outbox.create([{ ...row, key: 'OBX-ACT-UNIQ-2', _ord: 80_002 }])),
    (e: unknown) => (e as { code?: number }).code === 11000,
    'unique(tenantId, idempotencyKey)'
  );
  const receipts = db.models.envelope.executionReceipts;
  const r = { key: 'RCPT-U1', tenantId: V, _ord: 1, _live: true, actionExecutionKey: 'AEK-UNIQ', status: 'ACKNOWLEDGED', doc: {} };
  await sys(() => receipts.create([r]));
  await assert.rejects(sys(() => receipts.create([{ ...r, key: 'RCPT-U2' }])), (e: unknown) => (e as { code?: number }).code === 11000);
});

test('schema validators reject malformed records before they reach the database', async () => {
  await assert.rejects(
    sys(() => cases().create([{ key: 'G-BAD', tenantId: 'velora', _ord: 1, _live: true, displayCode: 'B', status: 'OPEN', updatedAt: '2026-11-22T09:30:00.000Z', doc: {} }])),
    /tenantId/
  );
  await assert.rejects(
    sys(() => cases().create([{ key: 'G-BAD2', tenantId: V, _ord: 1, _live: true, displayCode: 'B2', status: 'OPEN', updatedAt: 'yesterday', doc: {} }])),
    /updatedAt/
  );
  await assert.rejects(
    sys(() => db.models.envelope.executionRequests.create([{ key: 'R-BAD', tenantId: V, _ord: 1, _live: true, status: 'MAYBE', doc: {} }])),
    /status/
  );
  await assert.rejects(
    sys(() => cases().create([{ key: 'G-BAD3', tenantId: V, _ord: 1, displayCode: 'B3', status: 'OPEN', updatedAt: '2026-11-22T09:30:00.000Z', doc: {}, smuggled: 1 }])),
    /smuggled|not in schema/
  );
  // Repository payload validation: integer paise strings only, record tenant must match.
  await assert.rejects(
    sys(() =>
      db.uow.run(() =>
        db.repos.cases.insert({ id: 'P-BAD', tenantId: V, totalObservedExposure: { paise: 12.5, currency: 'INR' } } as never)
      )
    ),
    code('PERSISTENCE_VALIDATION_FAILED')
  );
});

test('indexes: ADR 0001 unique and compound indexes exist', async () => {
  const idx = await describeIndexes(db.models.all);
  const has = (coll: string, key: Record<string, number>, unique = false) =>
    idx[coll].some((i) => JSON.stringify(i.key) === JSON.stringify(key) && (!unique || i.unique === true));
  assert.ok(has('auditEvents', { tenantId: 1, seq: 1 }, true));
  assert.ok(has('alerts', { tenantId: 1, dedupeKey: 1 }, true));
  assert.ok(has('cases', { tenantId: 1, displayCode: 1 }, true));
  assert.ok(has('cases', { tenantId: 1, status: 1, updatedAt: -1 }));
  assert.ok(has('transactions', { tenantId: 1, opaqueAccountToken: 1, occurredAt: 1 }));
  assert.ok(has('executionRequests', { tenantId: 1, key: 1 }, true));
  assert.ok(has('executionReceipts', { tenantId: 1, actionExecutionKey: 1 }, true));
  assert.ok(has('outbox', { tenantId: 1, idempotencyKey: 1 }, true));
  assert.ok(has('outbox', { status: 1, availableAt: 1 }));
  assert.ok(has('outbox', { status: 1, leaseUntil: 1 }));
  assert.ok(has('approvals', { tenantId: 1, scenarioRunId: 1, actionId: 1 }, true));
  assert.ok(has('agentFindings', { tenantId: 1, runId: 1, agentId: 1 }, true));
  assert.ok(has('riskPolicies', { tenantId: 1, version: 1 }, true));
  assert.ok(idx.riskPolicies.some((i) => i.name === 'one_active_policy_per_tenant' && i.unique));
  assert.ok(has('replayCheckpoints', { tenantId: 1, runId: 1, chunk: 1 }, true));
  assert.ok(has('customerVerifications', { tenantId: 1, key: 1 }, true));
  // Phase 4.1 / ADR 0002: one membership per (tenant, user); grants are never TTL-deleted.
  assert.ok(has('memberships', { tenantId: 1, userId: 1 }, true));
  assert.ok(!idx.memberships.some((i) => JSON.stringify(i.key).includes('actingRole')));
  assert.ok(!idx.tenantAccessGrants.some((i) => i.ttl !== undefined), 'no TTL on tenantAccessGrants');
  assert.ok(has('users', { emailLower: 1 }, true));
  assert.ok(idx.sessions.some((i) => i.ttl !== undefined));
  assert.ok(idx.quotas.some((i) => i.ttl === 0));
});

test('persistent sessions: identity data and sessions survive a restart', async () => {
  let store = new MongoIdentityStore(db);
  await seedIdentityStore(store);
  const ravi = DEMO_PERSONAS.find((p) => p.userId === 'usr_ravi')!;
  assert.equal((await store.listMemberships('usr_ravi')).length, ravi.memberships.length);
  const now = new Date();
  await store.createSession({
    sessionIdHash: hashSessionToken('opaque-cookie-value'),
    sessionId: 'sess_restart_probe',
    userId: 'usr_ravi',
    firebaseUid: ravi.firebaseUid,
    activeMembershipId: 'mem_ravi_velora',
    activeRole: 'APPROVER',
    csrfToken: 'csrf-probe',
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 3600_000).toISOString(),
    lastSeenAt: now.toISOString(),
  });
  const reopened = (await mongoHarness.reopen(db)) as MongoDatabase;
  db = reopened;
  store = new MongoIdentityStore(db);
  const s = await store.getSessionByTokenHash(hashSessionToken('opaque-cookie-value'));
  assert.equal(s?.sessionId, 'sess_restart_probe');
  assert.equal(s?.activeMembershipId, 'mem_ravi_velora');
  assert.equal(s?.activeRole, 'APPROVER');
  assert.equal((await store.getUser('usr_ravi'))?.email, ravi.email);
  const grants = await store.listGrants('mem_jco_velora');
  assert.equal(grants.length, 1);
  await store.updateSession({ ...s!, revokedAt: now.toISOString(), revokedReason: 'LOGOUT' });
  assert.equal((await store.getSession('sess_restart_probe'))?.revokedReason, 'LOGOUT');
  assert.equal((await db.health()).ping, true);
});
