/**
 * Phase 5 — Atlas development-cluster harness (tests/atlas-integration.test.ts).
 *
 * Reads MONGODB_URI_DEV_INTEGRATION (and optional MONGODB_DB_DEV_INTEGRATION) from the
 * environment or .env.local, which is git-ignored. Without it the Atlas tests SKIP. The URI is
 * never printed (redactUri only).
 *
 * Isolation: everything runs in ONE distinct integration database whose name must match
 * vyze_devint_* (default vyze_devint_alpha). Each contract case starts from an empty database
 * (dropped through the reviewed maintenance helper, which refuses any other name) and the
 * database is dropped at the end. All data is the synthetic fixture data.
 */
import fs from 'node:fs';
import path from 'node:path';

import dotenv from 'dotenv';

import { createMongoDatabase, type MongoDatabase } from '../../server/persistence/mongo/repositories.ts';
import { dropTestDatabase } from '../../server/persistence/mongo/system/maintenance.ts';
import type { AdapterHarness } from './persistenceContract.ts';

const envFile = path.resolve(process.cwd(), '.env.local');
if (!process.env.MONGODB_URI_DEV_INTEGRATION && fs.existsSync(envFile)) {
  const parsed = dotenv.parse(fs.readFileSync(envFile, 'utf8'));
  for (const k of ['MONGODB_URI_DEV_INTEGRATION', 'MONGODB_DB_DEV_INTEGRATION', 'ATLAS_ORACLE']) {
    if (parsed[k] && !process.env[k]) process.env[k] = parsed[k];
  }
}

export const ATLAS_URI = process.env.MONGODB_URI_DEV_INTEGRATION ?? '';
export const ATLAS_DB = process.env.MONGODB_DB_DEV_INTEGRATION || 'vyze_devint_alpha';
export const atlasConfigured = ATLAS_URI.length > 0;
export const ATLAS_SKIP_REASON = 'MONGODB_URI_DEV_INTEGRATION is not set (provision the dev Atlas cluster; see docs/db/README.md)';

if (atlasConfigured && !/^vyze_devint_[a-z0-9_]+$/.test(ATLAS_DB)) {
  throw new Error(`MONGODB_DB_DEV_INTEGRATION must match vyze_devint_* (got "${ATLAS_DB}").`);
}

const open = new Set<MongoDatabase>();

export async function openAtlas(opts: { fresh: boolean; dbName?: string } = { fresh: true }): Promise<MongoDatabase> {
  const dbName = opts.dbName ?? ATLAS_DB;
  if (opts.fresh) {
    const wipe = await createMongoDatabase({ uri: ATLAS_URI, dbName, ensureIndexes: false, serverSelectionTimeoutMS: 20_000 });
    await dropTestDatabase(wipe.conn);
    await wipe.close();
  }
  const db = await createMongoDatabase({ uri: ATLAS_URI, dbName, serverSelectionTimeoutMS: 20_000 });
  open.add(db);
  const close = db.close.bind(db);
  db.close = async () => {
    open.delete(db);
    await close();
  };
  return db;
}

export async function closeAtlas(drop = true): Promise<void> {
  for (const db of [...open]) await db.close();
  if (!drop) return;
  const wipe = await createMongoDatabase({ uri: ATLAS_URI, dbName: ATLAS_DB, ensureIndexes: false, serverSelectionTimeoutMS: 20_000 });
  try {
    await dropTestDatabase(wipe.conn);
  } finally {
    await wipe.close();
  }
}

/** Sequential contract cases share the one integration database, emptied for each case. */
export const atlasHarness: AdapterHarness = {
  name: 'atlas',
  open: () => openAtlas({ fresh: true }),
  async reopen(db) {
    const name = (db as MongoDatabase).dbName;
    await db.close();
    return openAtlas({ fresh: false, dbName: name });
  },
};
