/**
 * Phase 4 persistence contract on the memory adapter (PERSISTENCE=memory, the unit-test adapter).
 * The identical suite runs on MongoDB in tests/phase4-mongo.test.ts.
 */
import { createMemoryDatabase } from '../server/persistence/memory/memoryRepositories.ts';
import { runPersistenceContract } from './helpers/persistenceContract.ts';

runPersistenceContract({
  name: 'memory',
  async open() {
    return createMemoryDatabase();
  },
  async reopen(db) {
    return db; // the in-process store outlives the services that used it
  },
});
