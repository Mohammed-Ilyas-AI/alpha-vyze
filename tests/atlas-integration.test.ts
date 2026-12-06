/**
 * Phase 5 — MongoDB Atlas DEVELOPMENT cluster integration (never production).
 *
 * Skips unless MONGODB_URI_DEV_INTEGRATION is set (environment or git-ignored .env.local).
 * Runs in one distinct integration database (vyze_devint_*, emptied per case, dropped at the
 * end) with synthetic fixture data only:
 *   1. topology: replica set, server version, multi-document transaction commit + abort;
 *   2. versioned migrations + index validation, then the application-mode readiness gate;
 *   3. the full persistence contract (tenant isolation, self-approval audit, policy history,
 *      immutable records, replay without audit truncation, concurrent 4-eyes, outbox T1/T2,
 *      ambiguous-outcome reconciliation, restart persistence);
 *   4. optional (ATLAS_ORACLE=1): the golden fixture oracle. It needs ~18 fresh databases at
 *      once, so it requires an integration user allowed to create vyze_devint_* databases.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import test, { after, mock } from 'node:test';

import { withSystemContext } from '../server/context/requestContext.ts';
import { createMongoDatabase } from '../server/persistence/mongo/repositories.ts';
import { dropTestDatabase } from '../server/persistence/mongo/system/maintenance.ts';
import { runMigrations } from '../server/persistence/mongo/system/migrations.ts';
import { ATLAS_DB, ATLAS_SKIP_REASON, ATLAS_URI, atlasConfigured, atlasHarness, closeAtlas, openAtlas } from './helpers/atlas.ts';
import { captureOracle, FROZEN_NOW, GOLDEN_PATH } from './helpers/oracle.ts';
import { runPersistenceContract } from './helpers/persistenceContract.ts';

const skip = atlasConfigured ? false : ATLAS_SKIP_REASON;

after(async () => {
  if (atlasConfigured) await closeAtlas(true);
});

test('[atlas] topology: replica set and multi-document transactions', { skip, timeout: 120_000 }, async (t) => {
  const db = await openAtlas({ fresh: true });
  const h = await db.health();
  assert.equal(h.ping, true);
  assert.equal(h.replicaSet, true, 'Atlas clusters are replica sets');
  t.diagnostic(`ping ${h.pingMs} ms; database ${ATLAS_DB}`);
  // Commit and abort through the unit of work.
  await withSystemContext('atlas-tx', () =>
    db.uow.run(async () => {
      await db.repos.institutions.upsert({
        id: 'tenant-velora-demo',
        tenantId: 'tenant-velora-demo',
        legalName: 'Velora Demo Bank',
        shortName: 'Velora',
        kind: 'BANK',
        country: 'IN',
        status: 'ACTIVE',
        createdAt: new Date().toISOString(),
      });
    })
  );
  await assert.rejects(
    withSystemContext('atlas-tx', () =>
      db.uow.run(async () => {
        await db.repos.institutions.upsert({
          id: 'tenant-orbis-demo',
          tenantId: 'tenant-orbis-demo',
          legalName: 'Orbis Demo Bank',
          shortName: 'Orbis',
          kind: 'BANK',
          country: 'IN',
          status: 'ACTIVE',
          createdAt: new Date().toISOString(),
        });
        throw new Error('abort on purpose');
      })
    ),
    /abort on purpose/
  );
  const all = await withSystemContext('atlas-tx', () => db.repos.institutions.listAll());
  assert.deepEqual(all.map((i) => i.tenantId), ['tenant-velora-demo'], 'the aborted write is not visible');
  await db.close();
});

test('[atlas] migrations, index validation and the application-mode readiness gate', { skip, timeout: 180_000 }, async () => {
  const migrator = await openAtlas({ fresh: true });
  const app = await createMongoDatabase({ uri: ATLAS_URI, dbName: ATLAS_DB, ensureIndexes: false, requireMigrations: true, serverSelectionTimeoutMS: 20_000 });
  try {
    assert.equal((await app.readiness()).ready, false, 'not ready before migrate');
    const r1 = await runMigrations(migrator.conn, migrator.models.all);
    assert.deepEqual(r1.drift, []);
    const r2 = await runMigrations(migrator.conn, migrator.models.all);
    assert.deepEqual(r2.applied, [], 'idempotent');
    const ready = await app.readiness();
    assert.equal(ready.ready, true, JSON.stringify(ready));
  } finally {
    await app.close();
    await migrator.close();
  }
});

runPersistenceContract(atlasHarness, { skip, timeoutMs: 180_000 });

const oracleSkip = skip || (process.env.ATLAS_ORACLE === '1' ? false : 'set ATLAS_ORACLE=1 (needs an integration user that may create vyze_devint_* databases)');

test('[atlas] golden fixture oracle', { skip: oracleSkip, timeout: 1_800_000 }, async () => {
  process.env.GEMINI_API_KEY = '';
  const run = randomBytes(3).toString('hex');
  const names: string[] = [];
  // Connect once before Date is frozen (driver timers).
  const probe = await createMongoDatabase({ uri: ATLAS_URI, dbName: `vyze_devint_${run}_probe`, ensureIndexes: false });
  await probe.close();
  mock.timers.enable({ apis: ['Date'], now: FROZEN_NOW });
  const dbs: Array<Awaited<ReturnType<typeof createMongoDatabase>>> = [];
  try {
    const oracle = await captureOracle(async () => {
      const name = `vyze_devint_${run}_${names.length}`;
      names.push(name);
      const db = await createMongoDatabase({ uri: ATLAS_URI, dbName: name, serverSelectionTimeoutMS: 20_000 });
      dbs.push(db);
      return { database: db };
    });
    const golden = JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8'));
    assert.deepStrictEqual(JSON.parse(JSON.stringify(oracle)), golden);
  } finally {
    mock.timers.reset();
    for (const db of dbs) {
      await dropTestDatabase(db.conn).catch(() => undefined);
      await db.close().catch(() => undefined);
    }
  }
});
