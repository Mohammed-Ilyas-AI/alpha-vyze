/**
 * Phase 4 — the persistence contract on MongoDB (MongoMemoryReplSet, transactions enabled).
 * The identical suite runs on the memory adapter in tests/phase4-persistence-memory.test.ts.
 */
import { after } from 'node:test';

import { closeAll, mongoHarness, stopReplSet } from './helpers/mongo.ts';
import { runPersistenceContract } from './helpers/persistenceContract.ts';

runPersistenceContract(mongoHarness);

after(async () => {
  await closeAll();
  await stopReplSet();
});
