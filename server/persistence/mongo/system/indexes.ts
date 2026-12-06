/**
 * Reviewed system infrastructure: collection + index creation (DDL). See README.md.
 */
import type { Connection } from 'mongoose';

import type { EnvelopeModel } from '../schemas.ts';

export interface IndexReport {
  collection: string;
  indexes: string[];
}

/** Creates every collection and synchronises its indexes with the schema. Idempotent. */
export async function ensureCollectionsAndIndexes(conn: Connection, models: EnvelopeModel[]): Promise<IndexReport[]> {
  const existing = new Set((await conn.db!.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const report: IndexReport[] = [];
  for (const model of models) {
    const name = model.collection.collectionName;
    if (!existing.has(name)) await conn.db!.createCollection(name);
    await model.syncIndexes();
    const indexes = await model.collection.listIndexes().toArray();
    report.push({ collection: name, indexes: indexes.map((i) => String(i.name)).sort() });
  }
  return report;
}

/** Full index specs (for the delivery report and schema tests). */
export async function describeIndexes(models: EnvelopeModel[]) {
  const out: Record<string, Array<{ name: string; key: unknown; unique?: boolean; partial?: unknown; ttl?: number }>> = {};
  for (const model of models) {
    const list = await model.collection.listIndexes().toArray();
    out[model.collection.collectionName] = list.map((i) => ({
      name: String(i.name),
      key: i.key,
      unique: i.unique as boolean | undefined,
      partial: i.partialFilterExpression,
      ttl: i.expireAfterSeconds as number | undefined,
    }));
  }
  return out;
}

export interface IndexDrift {
  collection: string;
  missingCollection?: boolean;
  toCreate: string[];
  toDrop: string[];
}

/**
 * Read-only index validation (Phase 5): compares every collection's live indexes with the schema
 * without changing anything, so the application user (no DDL rights) can verify the database the
 * migration user prepared. An empty result means the schema and the database agree.
 */
export async function validateIndexes(models: EnvelopeModel[]): Promise<IndexDrift[]> {
  const drift: IndexDrift[] = [];
  for (const model of models) {
    const collection = model.collection.collectionName;
    try {
      const diff = await model.diffIndexes();
      const toCreate = diff.toCreate.map((spec) => JSON.stringify(spec));
      const toDrop = diff.toDrop.map(String);
      if (toCreate.length || toDrop.length) drift.push({ collection, toCreate, toDrop });
    } catch (err) {
      const code = (err as { code?: number; codeName?: string }).codeName ?? (err as { code?: number }).code;
      if (code === 'NamespaceNotFound' || code === 26) drift.push({ collection, missingCollection: true, toCreate: [], toDrop: [] });
      else throw err;
    }
  }
  return drift;
}
