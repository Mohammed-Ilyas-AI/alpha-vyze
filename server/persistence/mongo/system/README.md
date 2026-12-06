# server/persistence/mongo/system — reviewed raw-access infrastructure

This is the only place in the codebase allowed to touch the MongoDB driver below Mongoose's
tenant guard (`Model.collection`, `connection.db`, `getClient()`, `MongoClient`). The
architecture test `tests/phase4-mongo-architecture.test.ts` fails the build on any such access
elsewhere (ADR 0001 rev. 2 §3b).

Every function here is narrow and reviewed:

| File | Raw access | Why it cannot go through the guard |
|---|---|---|
| `indexes.ts` | `createCollection`, `syncIndexes`, `listIndexes`, `diffIndexes` | DDL for the migration user and throwaway test databases; `validateIndexes` is read-only and is what the application (no DDL rights) runs at startup and in readiness. |
| `health.ts` | `db.admin().ping()` | Readiness probe; touches no documents. |
| `locate.ts` | `findOne({ key }, { projection: { tenantId: 1 } })` | Reveals only which tenant owns an id, so services answer 403 (and audit) instead of 404. The guard has no opt-out flag by design. |
| `counters.ts` | `findOneAndUpdate` on `counters` | Platform sequences (audit ids in-transaction; ACT/DOC ids outside it, never rolled back). Holds no tenant data. |
| `migrations.ts` | `listCollections`, `createCollection`, `aggregate` / `updateMany` / `deleteOne` on `memberships`, `membershipsArchive`, `tenantAccessGrants`, `sessions`, `schemaMigrations` | Versioned schema migrations (Phase 5). Run only by the migration user via `npm run db -- migrate`. Never touches audit collections, never drops collections, never reloads fixtures. `migrationStatus` is read-only (the app user may run it). |
| `roles.ts` | `rolesInfo`, `createRole` / `updateRole`, `usersInfo`, `createUser` / `updateUser` | Database users and roles for self-managed deployments (`npm run db -- provision-users`, admin URI). Atlas roles are applied in Atlas from `atlas-role`. Passwords come from the environment and are never logged. |
| `maintenance.ts` | `dropDatabase` | Test and dev-integration teardown only; refuses any database not named `vyze_test_*` / `vyze_devint_*`. |
