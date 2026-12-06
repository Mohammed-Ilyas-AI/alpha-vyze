/**
 * Phase 4 — the golden fixture oracle (P0, P1, SC-01..SC-14 and the action / customer /
 * document / policy / export flows) run against the MongoDB adapter on MongoMemoryReplSet.
 * Every fresh workspace gets its own database. The canonical output must equal
 * tests/golden/fixture-oracle.json — the same file the memory adapter is compared with.
 * This test never rewrites the golden file.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test, { mock } from 'node:test';

import { closeAll, openTestDatabase, replSetUri, stopReplSet } from './helpers/mongo.ts';
import { captureOracle, FROZEN_NOW, GOLDEN_PATH } from './helpers/oracle.ts';

test('golden fixture oracle on MongoDB: canonical outputs are identical to the memory adapter', { timeout: 600_000 }, async () => {
  process.env.GEMINI_API_KEY = '';
  await replSetUri(); // start mongod before Date is frozen
  let databases = 0;
  mock.timers.enable({ apis: ['Date'], now: FROZEN_NOW });
  try {
    const oracle = await captureOracle(async () => {
      databases += 1;
      return { database: await openTestDatabase() };
    });
    const golden = JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8'));
    assert.ok(databases >= 18, `ran on ${databases} fresh Mongo databases`);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(oracle)), golden);
  } finally {
    mock.timers.reset();
    await closeAll();
    await stopReplSet();
  }
});
