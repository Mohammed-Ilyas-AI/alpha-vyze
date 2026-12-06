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
