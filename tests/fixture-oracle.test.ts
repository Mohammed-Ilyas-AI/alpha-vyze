/**
 * Golden fixture oracle (Phase 3, migration step 1).
 *
 * Captured on the Phase 1 code BEFORE the repository-seam refactor and re-run after it. It drives
 * the server-authoritative workspace through P0 (200 txns + 16 aux), P1 (10,000 txns), every
 * SC-01..SC-14 typology, and the action / customer / document / policy flows, then compares a
 * canonical projection with tests/golden/fixture-oracle.json.
 *
 * Recorded: event counts, alert dedupe keys, exposures in paise, fund-graph provenance totals,
 * payment / case / action / customer state transitions, action and receipt outcomes, and the
 * audit event sequence. Wall-clock time is frozen; latency figures (performance.now based) and
 * audit hashes (which cover those latency strings) are excluded. Audit chains are verified
 * separately.
 *
 * The test only uses the store facade and awaits every call, so the same file runs against the
 * synchronous Phase 1 store and the async Phase 3 facade.
 *
 * Regenerate deliberately with: UPDATE_GOLDEN=1 npx tsx --test tests/fixture-oracle.test.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { mock } from 'node:test';

import { captureOracle, FROZEN_NOW, GOLDEN_PATH } from './helpers/oracle.ts';

test('golden fixture oracle: P0, P1, SC-01..SC-14 and lifecycle outputs are unchanged', async () => {
  process.env.GEMINI_API_KEY = '';
  mock.timers.enable({ apis: ['Date'], now: FROZEN_NOW });
  try {
    const oracle = await captureOracle();
    const serialized = `${JSON.stringify(oracle, null, 1)}\n`;
    if (process.env.UPDATE_GOLDEN === '1' || !fs.existsSync(GOLDEN_PATH)) {
      fs.mkdirSync(path.dirname(GOLDEN_PATH), { recursive: true });
      fs.writeFileSync(GOLDEN_PATH, serialized);
      return;
    }
    const golden = JSON.parse(fs.readFileSync(GOLDEN_PATH, 'utf8'));
    assert.deepStrictEqual(JSON.parse(serialized), golden);
  } finally {
    mock.timers.reset();
  }
});
