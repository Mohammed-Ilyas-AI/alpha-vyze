/**
 * MongoMemoryReplSet harness (ADR 0001 §3c): one single-node replica set per test file
 * (transactions and change streams need a replica set), a fresh `vyze_test_*` database per
 * open(), and reopen() = close the connection and reconnect to the same database (a restart).
 *
 * mongod version is pinned to the Atlas 8.0 line (MONGOMS_VERSION, default 8.0.12). Binaries are
 * cached in MONGOMS_DOWNLOAD_DIR; on this workstation D:/Programs/mongodb-binaries is used when
 * present so the binary lives with the other installed programs.
 */
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';

import type { MongoMemoryReplSet } from 'mongodb-memory-server';

import { createMongoDatabase, type MongoDatabase } from '../../server/persistence/mongo/repositories.ts';
import { dropTestDatabase } from '../../server/persistence/mongo/system/maintenance.ts';
import type { AdapterHarness } from './persistenceContract.ts';

process.env.MONGOMS_VERSION ??= '8.0.12';
if (!process.env.MONGOMS_DOWNLOAD_DIR && process.platform === 'win32' && fs.existsSync('D:/Programs/mongodb-binaries')) {
  process.env.MONGOMS_DOWNLOAD_DIR = 'D:/Programs/mongodb-binaries';
}

let replSet: MongoMemoryReplSet | null = null;
let starting: Promise<MongoMemoryReplSet> | null = null;

export async function replSetUri(): Promise<string> {
  if (!starting) {
    starting = (async () => {
      const { MongoMemoryReplSet } = await import('mongodb-memory-server');
      replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
      return replSet;
    })();
  }
  return (await starting).getUri();
}

export async function stopReplSet(): Promise<void> {
  if (replSet) await replSet.stop();
  replSet = null;
  starting = null;
}

const open = new Set<MongoDatabase>();

export async function openTestDatabase(dbName = `vyze_test_${randomBytes(5).toString('hex')}`): Promise<MongoDatabase> {
  const db = await createMongoDatabase({ uri: await replSetUri(), dbName, serverSelectionTimeoutMS: 15_000 });
  open.add(db);
  const close = db.close.bind(db);
  db.close = async () => {
    open.delete(db);
    await close();
  };
  return db;
}

export async function closeAll(drop = true): Promise<void> {
  for (const db of [...open]) {
    if (drop) await dropTestDatabase(db.conn).catch(() => undefined);
    await db.close();
  }
}

export const mongoHarness: AdapterHarness = {
  name: 'mongo',
  open: () => openTestDatabase(),
  async reopen(db) {
    const name = (db as MongoDatabase).dbName;
    await db.close();
    return openTestDatabase(name);
  },
};
