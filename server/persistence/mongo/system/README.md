# server/persistence/mongo/system — reviewed raw-access infrastructure

This is the only place in the codebase allowed to touch the MongoDB driver below Mongoose's
tenant guard (`Model.collection`, `connection.db`, `getClient()`, `MongoClient`). The
architecture test `tests/phase4-mongo-architecture.test.ts` fails the build on any such access
elsewhere (ADR 0001 rev. 2 §3b).

Every function here is narrow and reviewed:

| File | Raw access | Why it cannot go through the guard |
|---|---|---|
| `indexes.ts` | `createCollection`, `syncIndexes`, `listIndexes` | DDL; runs once at open, before any request. Production uses a separate migration user. |
| `health.ts` | `db.admin().ping()` | Readiness probe; touches no documents. |
| `locate.ts` | `findOne({ key }, { projection: { tenantId: 1 } })` | Reveals only which tenant owns an id, so services answer 403 (and audit) instead of 404. The guard has no opt-out flag by design. |
| `counters.ts` | `findOneAndUpdate` on `counters` | Platform sequences (audit ids in-transaction; ACT/DOC ids outside it, never rolled back). Holds no tenant data. |
| `maintenance.ts` | `dropDatabase` | Test and dev-integration teardown only; refuses any database not named `vyze_test_*` / `vyze_devint_*`. |
