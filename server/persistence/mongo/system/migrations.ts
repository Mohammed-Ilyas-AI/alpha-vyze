/**
 * Reviewed system infrastructure: versioned, idempotent schema migrations (Phase 5). See README.md.
 *
 * Run ONLY by the migration database user through `npm run db -- migrate` (scripts/db.ts), never
 * by the application at startup. The application user can only READ `schemaMigrations` and
 * refuses to start while a migration is pending or indexes have drifted.
 *
 * Rules every migration follows:
 * - Idempotent: re-running a migration (or the whole list) changes nothing the second time.
 * - Never deletes or rewrites audit history (auditEvents, approvals, agentFindings,
 *   scenarioRuns are not touched by any migration).
 * - Never reloads fixtures and never drops collections.
 * - Each applied migration is recorded with its checksum; a changed checksum for an applied id
 *   is refused (migrations are append-only, like the audit log).
 */
import { createHash } from 'node:crypto';

import type { Connection } from 'mongoose';

import type { EnvelopeModel } from '../schemas.ts';
import { ensureCollectionsAndIndexes, validateIndexes, type IndexDrift } from './indexes.ts';

export const MIGRATIONS_COLLECTION = 'schemaMigrations';
const LOCK_ID = '__migration_lock__';

export interface MigrationContext {
  conn: Connection;
  models: EnvelopeModel[];
  log: (line: string) => void;
}

export interface Migration {
  id: string;
  description: string;
  up(ctx: MigrationContext): Promise<void>;
}

type Rec = Record<string, unknown>;

const coll = (conn: Connection, name: string) => conn.db!.collection<Rec>(name);

/** Creates collections that do not exist yet (no indexes, no data). */
async function createMissingCollections({ conn, models, log }: MigrationContext): Promise<void> {
  const existing = new Set((await conn.db!.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  for (const m of models) {
    const name = m.collection.collectionName;
    if (!existing.has(name)) {
      await conn.db!.createCollection(name);
      log(`created collection ${name}`);
    }
  }
}

/**
 * ADR 0002 §2.1: one membership per (tenantId, userId). Phase 4 allowed one per acting role.
 * Duplicates are merged into the oldest membership (roles unioned, survivor's roles first);
 * merged-away rows are COPIED to membershipsArchive before removal, grants and live sessions are
 * re-pointed to the survivor (sessions keep the role they were acting in), and the legacy
 * `actingRole` field is removed.
 */
async function mergeMemberships({ conn, log }: MigrationContext): Promise<void> {
  const memberships = coll(conn, 'memberships');
  const groups = await memberships
    .aggregate<{ _id: { tenantId: string; userId: string }; rows: Rec[] }>([
      { $sort: { createdAt: 1, membershipId: 1 } },
      { $group: { _id: { tenantId: '$tenantId', userId: '$userId' }, rows: { $push: '$$ROOT' }, n: { $sum: 1 } } },
      { $match: { n: { $gt: 1 } } },
    ])
    .toArray();
  for (const g of groups) {
    const [survivor, ...others] = g.rows;
    const roles: string[] = [];
    const add = (r: unknown) => {
      if (typeof r === 'string' && !roles.includes(r)) roles.push(r);
    };
    for (const row of g.rows) {
      for (const r of (row.roles as unknown[]) ?? []) add(r);
      add(row.actingRole);
    }
    const survivorId = String(survivor.membershipId);
    const now = new Date().toISOString();
    for (const other of others) {
      const otherId = String(other.membershipId);
      const actingRole = String(other.actingRole ?? (other.roles as string[])?.[0] ?? '');
      await coll(conn, 'membershipsArchive').updateOne(
        { membershipId: otherId },
        { $setOnInsert: { ...other, _id: undefined, archivedAt: now, mergedInto: survivorId, reason: 'ADR0002_MERGE' } },
        { upsert: true, ignoreUndefined: true }
      );
      await coll(conn, 'tenantAccessGrants').updateMany({ membershipId: otherId }, { $set: { membershipId: survivorId } });
      await coll(conn, 'sessions').updateMany(
        { activeMembershipId: otherId },
        { $set: { activeMembershipId: survivorId, ...(actingRole ? { activeRole: actingRole } : {}) } }
      );
      await memberships.deleteOne({ membershipId: otherId });
      log(`merged membership ${otherId} into ${survivorId} (archived copy kept)`);
    }
    await memberships.updateOne({ membershipId: survivorId }, { $set: { roles } });
  }
  const unset = await memberships.updateMany({ actingRole: { $exists: true } }, { $unset: { actingRole: '' } });
  if (unset.modifiedCount) log(`removed legacy actingRole from ${unset.modifiedCount} membership(s)`);
}

/** Synchronises indexes with the schema (drops indexes the schema no longer declares). */
async function syncIndexes({ conn, models, log }: MigrationContext): Promise<void> {
  const report = await ensureCollectionsAndIndexes(conn, models);
  log(`synchronised indexes on ${report.length} collections`);
}

/** Ordered, append-only. Never edit an applied migration: add a new one. */
export const MIGRATIONS: Migration[] = [
  { id: '0001-baseline-collections', description: 'Create every collection declared by the schema.', up: createMissingCollections },
  {
    id: '0002-memberships-one-per-tenant-user',
    description: 'ADR 0002: merge per-role memberships into one per (tenantId, userId) with roles[]; archive merged rows.',
    up: mergeMemberships,
  },
  {
    id: '0003-indexes-phase-4-1',
    description: 'Unique memberships (tenantId, userId); no TTL on tenantAccessGrants; organizations collection.',
    up: syncIndexes,
  },
];

const checksum = (m: Migration) => createHash('sha256').update(`${m.id}\n${m.description}`).digest('hex').slice(0, 16);

export interface MigrationStatus {
  applied: Array<{ id: string; appliedAt: string; checksum: string }>;
  pending: string[];
  checksumMismatch: string[];
  latest: string;
}

/** Read-only; the application user can run it (find on schemaMigrations). */
export async function migrationStatus(conn: Connection): Promise<MigrationStatus> {
  const rows = await coll(conn, MIGRATIONS_COLLECTION)
    .find({ _id: { $ne: LOCK_ID as never } }, { projection: { _id: 0, id: 1, appliedAt: 1, checksum: 1 } })
    .toArray();
  const applied = rows.map((r) => ({ id: String(r.id), appliedAt: String(r.appliedAt), checksum: String(r.checksum) }));
  const byId = new Map(applied.map((a) => [a.id, a]));
  return {
    applied,
    pending: MIGRATIONS.filter((m) => !byId.has(m.id)).map((m) => m.id),
    checksumMismatch: MIGRATIONS.filter((m) => byId.has(m.id) && byId.get(m.id)!.checksum !== checksum(m)).map((m) => m.id),
    latest: MIGRATIONS[MIGRATIONS.length - 1].id,
  };
}

export interface MigrateResult {
  applied: string[];
  skipped: string[];
  drift: IndexDrift[];
}

/** Applies pending migrations in order, then validates indexes. Migration user only. */
export async function runMigrations(
  conn: Connection,
  models: EnvelopeModel[],
  opts: { log?: (line: string) => void; by?: string } = {}
): Promise<MigrateResult> {
  const log = opts.log ?? (() => undefined);
  const table = coll(conn, MIGRATIONS_COLLECTION);
  // Single runner: a second concurrent `migrate` fails on the lock's unique _id.
  try {
    await table.insertOne({ _id: LOCK_ID as never, lockedAt: new Date().toISOString(), by: opts.by ?? 'cli' });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new Error('Another migration run holds the lock (schemaMigrations.__migration_lock__).');
    throw err;
  }
  try {
    const status = await migrationStatus(conn);
    if (status.checksumMismatch.length) {
      throw new Error(`Applied migrations were edited (checksum mismatch): ${status.checksumMismatch.join(', ')}. Add a new migration instead.`);
    }
    const applied: string[] = [];
    const skipped: string[] = [];
    for (const m of MIGRATIONS) {
      if (!status.pending.includes(m.id)) {
        skipped.push(m.id);
        continue;
      }
      log(`applying ${m.id}: ${m.description}`);
      await m.up({ conn, models, log });
      await table.insertOne({ id: m.id, description: m.description, checksum: checksum(m), appliedAt: new Date().toISOString(), by: opts.by ?? 'cli' });
      applied.push(m.id);
    }
    return { applied, skipped, drift: await validateIndexes(models) };
  } finally {
    await table.deleteOne({ _id: LOCK_ID as never });
  }
}
