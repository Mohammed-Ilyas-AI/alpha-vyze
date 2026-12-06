# ALPHA VYZE database operations (MongoDB): migration, seeding, users

Status: Phase 5, development cut-over. Production rollout requires a separate review.

This page covers how a MongoDB database for ALPHA VYZE is created, migrated, seeded and
connected. It applies to `PERSISTENCE=mongo`. The in-memory adapter (`PERSISTENCE=memory`,
still the development default) needs none of it.

## 1. Two database users, never shared

| User | Role | Used by | May | May not |
|---|---|---|---|---|
| Migration user | `vyzeMigrator` = `readWrite` + `dbAdmin` on the one database | `npm run db -- migrate`, `seed ...`, `status`, `validate` | create collections and indexes, run data migrations, upsert seed records | run the application |
| Application user | `vyzeApp` (custom) | the Express server (`MONGODB_URI`) | `find`, `insert`, `listIndexes` everywhere; `update` except on audit collections; `remove` only on `counters`; `find` on `schemaMigrations`; `listCollections` | update or delete `auditEvents`, `approvals`, `agentFindings` or `scenarioRuns`; delete any domain or identity document; create, drop or alter collections and indexes; drop the database; write `schemaMigrations` |

The application user's privileges are generated from the schema by
`server/persistence/mongo/system/roles.ts` (`appRolePrivileges`). They are verified against a
real `mongod` with authentication by `tests/phase5-db-permissions.test.ts`, which lists 21
refused operations.

TTL deletion of expired `sessions` (one day after expiry) and `quotas` windows is done by the
server's TTL monitor, not by either user. **Grants have no TTL.** Expired and revoked
`tenantAccessGrants` are kept for audit references until an explicit retention policy is
approved.

### 1a. Self-managed or local replica set

Put these in `.env.local`, which is git-ignored. Passwords are never printed.

```
MONGODB_ADMIN_URI=...           # a user with userAdmin on the target database
MONGODB_DB=alpha_vyze_dev
VYZE_APP_DB_USER=vyze_app
VYZE_APP_DB_PASSWORD=...
VYZE_MIGRATION_DB_USER=vyze_migrator
VYZE_MIGRATION_DB_PASSWORD=...
```

Then run `npm run db -- provision-users`. It is idempotent: it creates or updates both roles
and both users, and refuses if the two user names are the same.

### 1b. MongoDB Atlas (development cluster)

Atlas manages users and roles itself, so `provision-users` does not apply. Follow these steps:

1. `npm run db -- atlas-role` prints the `vyzeApp` privileges as `ACTION@db.collection` lines.
   Create a custom role named `vyzeApp` with exactly those privileges in the Atlas UI
   (Database Access → Custom Roles) or with the Atlas CLI. Check the CLI flag syntax for your
   CLI version.
2. Create the application database user with only `vyzeApp`.
3. Create the migration database user with `readWrite@<db>` and `dbAdmin@<db>`.
4. Integration tests need a third user with `readWrite@vyze_devint_alpha` and
   `dbAdmin@vyze_devint_alpha`. The optional oracle run needs a user that can create
   `vyze_devint_*` databases (e.g. `readWriteAnyDatabase` + `dbAdminAnyDatabase` on the
   **development cluster only**).
5. Restrict the cluster's IP access list to the development machines.

The cluster must be a replica set, as every Atlas cluster is, because transactions are required.
Creating the cluster, users or roles in Atlas is done by the project owner. The code never creates
cloud resources.

## 2. Environment

| Variable | Purpose |
|---|---|
| `PERSISTENCE` | `memory` (default) or `mongo`. |
| `MONGODB_URI` | **Application** user URI (server). |
| `MONGODB_DB` | Database name, default `alpha_vyze_dev`. |
| `MONGODB_MIGRATION_URI` | **Migration** user URI for `npm run db`. Falls back to `MONGODB_URI` for a local, auth-less replica set. |
| `MONGODB_URI_DEV_INTEGRATION`, `MONGODB_DB_DEV_INTEGRATION` | Atlas integration tests. The database name must match `vyze_devint_*`. |

All URIs belong in `.env.local` only. Logs show URIs with credentials redacted (`//***@`).

## 3. Migrations

```
npm run db -- status     # applied / pending migrations and index drift (read-only)
npm run db -- migrate    # apply pending migrations in order, then validate indexes
npm run db -- validate   # read-only; exit code 1 on pending migrations or index drift
```

Migrations live in `server/persistence/mongo/system/migrations.ts` and are recorded in the
`schemaMigrations` collection with a checksum.

| Id | What it does |
|---|---|
| `0001-baseline-collections` | Creates every collection the schema declares. No indexes and no data. |
| `0002-memberships-one-per-tenant-user` | ADR 0002: merges Phase 4 per-role memberships into one per `(tenantId, userId)` with `roles[]`. The oldest row survives. Merged rows are **copied to `membershipsArchive`** before removal. Grants and live sessions are re-pointed to the survivor, and sessions keep the role they were acting in. The legacy `actingRole` field is removed. |
| `0003-indexes-phase-4-1` | Synchronises indexes with the schema: unique `memberships (tenantId, userId)`, removal of the Phase 4 TTL index on `tenantAccessGrants`, and the new `organizations` indexes. |

Rules:
- **Idempotent.** A second `migrate` applies nothing; this is tested.
- **Append-only.** An applied migration whose id or description changes is refused with a
  checksum mismatch. Add a new migration instead of editing an old one.
- **Single runner.** A lock document in `schemaMigrations` makes a concurrent second `migrate`
  fail.
- **Never touches audit history.** No migration reads or writes `auditEvents`, `approvals`,
  `agentFindings` or `scenarioRuns`. No migration drops a collection or reloads fixtures. The
  Phase 4 upgrade test checks that audit is byte-identical before and after.
- **Index drift is not silently repaired.** If the live indexes differ from the schema (for
  example a hand-made index), `migrate` reports the drift and exits 1. A schema index change
  ships as a new migration.

## 4. Startup gate

With `PERSISTENCE=mongo` the server connects as the application user and:
- performs **no DDL** (`ensureIndexes: false`);
- refuses to start unless the database is a reachable replica set, **every migration is
  applied** and **indexes match the schema** (`requireMigrations: true`);
- **seeds nothing.** No demo identities are created at boot, and an uninitialised workspace is
  refused with the message "run `npm run db -- seed workspace`". A persisted workspace is never
  reloaded.

`GET /api/health/ready` returns 503 whenever any of these stops being true, for example during a
database outage. The public response carries only `schema.current`; pending ids and drift
detail are logged server-side.

## 5. Seed commands (explicit, idempotent upserts)

Run these with the migration user. Each refuses to run before `migrate`. Records that already
exist keep their `createdAt`. The output says `created`, `updated` or `unchanged`.

```
npm run db -- seed organization --id org_acme --name "Acme Holdings"
npm run db -- seed institution  --tenant tenant-acme-bank --name "Acme Bank Ltd" --org org_acme [--short Acme]
npm run db -- seed user         --id usr_kiran --firebase-uid <uid> --email kiran@acme.example --name "Kiran"
npm run db -- seed membership   --id mem_kiran_acme --user usr_kiran --tenant tenant-acme-bank --org org_acme --roles ANALYST,APPROVER
npm run db -- seed workspace    # first-run initialisation only; "unchanged" if a workspace exists
npm run db -- seed demo         # development only (database name must look like *_dev, *_local, vyze_devint_*, vyze_test_*)
```

Referential checks:
- an institution needs an existing organization;
- a membership needs the user, the institution and the organization;
- a second membership for the same tenant and user is refused, so update its roles instead;
- unknown roles are refused;
- a Firebase uid already bound to another user is refused.

Tenant ids must match `tenant-<slug>`.

`seed demo` creates the synthetic demo organizations, personas, memberships (Ravi: one
membership, `ANALYST` and `APPROVER`) and the simulated lawful-oversight grant. These are the
accounts the Firebase Auth **emulator** signs in as. It is additive: it never reloads the
scenario or touches audit. Re-running it refreshes the demo personas' `createdAt` and extends
the demo grant's expiry.

Institutions outside the three demo tenants are stored but **not yet served**. The running
application's tenant set is still the fixed demo list (`DEMO_TENANTS`), and tenant onboarding
is later work. The command prints a warning when this applies.

## 6. A complete first-time setup (local replica set, no auth)

```
# .env.local
PERSISTENCE=mongo
MONGODB_URI=mongodb://127.0.0.1:<port>/?replicaSet=<set>
MONGODB_DB=alpha_vyze_local

npm run db -- migrate
npm run db -- seed workspace
npm run db -- seed demo
npm run db -- validate          # exit 0
npm run dev:auth                # Firebase Auth emulator (separate terminal)
npm run dev                     # server connects as the application user; no DDL, no seeding
```

## 7. Tests

| Test file | Covers |
|---|---|
| `tests/phase5-migrations.test.ts` | readiness gate before and after migrate; idempotency, lock and checksum; drift detection; Phase 4 upgrade (merge, archive, re-point, TTL drop, audit byte-identical); seed commands and referential checks; no fixture reload |
| `tests/phase5-db-permissions.test.ts` | auth-enabled `mongod`: provisioning, migrate as migration user, full stack as application user, 21 refused operations |
| `tests/phase5-mongo-lifecycle.test.ts` | fail-fast startup, outage (503, writes fail without hanging), automatic reconnection, no data loss, shutdown |
| `tests/atlas-integration.test.ts` | Atlas development cluster: topology and transactions, migrations and readiness gate, persistence contract, optional oracle. Skips without `MONGODB_URI_DEV_INTEGRATION`. |
