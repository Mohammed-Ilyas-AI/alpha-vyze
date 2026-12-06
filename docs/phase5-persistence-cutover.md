# Phase 4.1 review and Phase 5 persistence cut-over: delivery report

Date: 2026-12-06. Branch: `phase-2-3/identity-and-repository-seam`.
Scope: development only. **Nothing was deployed. No cloud resource was created. Production
rollout needs a separate review.**

## 0. Summary

| Item | Result |
|---|---|
| Part A: membership `(tenantId, userId)` with `roles[]` | Done, tested, migration `0002` written |
| Part A: grants keep their history (TTL removed) | Done, tested, migration `0003` drops the TTL index |
| Part A: denied self-approval is audited | Done: `SELF_APPROVAL_PROHIBITED`; golden file changed by exactly one entry |
| Part A: two-process concurrency | Done: two real Node processes on one replica set; chains verify |
| Migrations, seed commands, two DB users | Done (see [db/README.md](db/README.md)) |
| Database-enforced audit immutability | Verified on an auth-enabled `mongod`: 21 operations refused |
| Tenant guard through real HTTP routes on Mongo | 4/4 tests pass |
| Lifecycle (start, outage, reconnect, shutdown) | 3/3 tests pass |
| ESLint persistence boundary | Done; `npm run lint` is clean |
| Browser verification with `PERSISTENCE=mongo` | Done against a **local** replica set; all checks passed |
| **Atlas integration** | **Not run.** No development Atlas cluster is provisioned. The runner is ready and skips. |
| **Flip the dev default to Mongo** | **Not done.** The Atlas gate is a stated precondition, so the default stays `memory`. |
| Production-ready identity | **Not claimed.** Sign-in is verified only against the Firebase Auth emulator. |

`src/domain/*` was not modified. API response shapes are unchanged, with one exception: the
membership summary now has one entry per (membership, role), and `/api/auth/active-membership`
accepts an optional `role`. No Firestore code was added. No audit record is deleted by any code
path or migration.

## 1. Part A corrections

### A1: Membership follows ADR 0002

- **Indexes and schema.** A unique index on `memberships {tenantId, userId}`. Roles are stored
  in `roles[]` (an enum array, non-empty, no duplicates). The `actingRole` field is removed. Both
  the memory and Mongo identity stores reject a second membership for the same tenant and user.
- **The session holds the active role.** It is stored as `activeRole` and **re-validated against
  the membership's current roles on every request**. If the role has been revoked the request
  fails closed with 403 `ROLE_NOT_IN_MEMBERSHIP`, and the user must sign in again.
- **Role switch.** `POST /api/auth/active-membership` takes `{membershipId, role?}` and uses a
  strict schema. The switcher shows one button per role. Example: Ravi has one membership with
  ANALYST and APPROVER.
- **Identity in records.** Approvals and audit store the canonical `userId` (`usr_*`), never
  the Firebase uid.
- **Four-eyes.** A user who proposed an action cannot approve it after switching role, and
  cannot approve it from a second session. Both cases are tested in
  `tests/phase4-1-membership-grants.test.ts`.

### A2: Grants are not deleted by TTL

The TTL index on `tenantAccessGrants` was removed. Expired and revoked grants stay readable and
audit entries can still reference them. They are no longer honoured for access, and this is
tested. Retention policy is deferred, as instructed.

### A3: Refused self-approval is audited

The refusal still returns 403 `FOUR_EYES_VIOLATION` and the action is unchanged. In addition,
`SELF_APPROVAL_PROHIBITED` is appended to **the action's own tenant chain**. The entry is
written after the refused transaction rolls back, so the rollback does not remove it. It
records:
- the canonical actor and proposer user IDs;
- the role, action type and action id;
- the tenant;
- the request reference (`actionExecutionKey`) and the revision.

The golden comparison is in §8.

### A4: Two-process concurrency

`tests/phase4-1-multiprocess.test.ts` starts **two separate Node processes** on one replica set.
Both run the same races. The test passed in its normal run and in 3 extra runs.

| Race | Result |
|---|---|
| Both processes approve the same action | One succeeds; the other gets `ACTION_NOT_AWAITING_APPROVAL` |
| Both processes move the same case (ESCALATED vs RESOLVED) | Both succeed in some order; the final status matches the last audit entry |
| 48 concurrent denial audits | All written; sequences unique and contiguous per tenant |
| Hash chains | Verify for every tenant |

Fixes made along the way:
- A raw MongoDB `WriteConflict` (code 112) reached callers under contention. Transient
  transaction errors are now retried with jittered exponential backoff within a 10 s budget.
  When the budget runs out the caller gets 409 `WRITE_CONFLICT`.
- Audit listing order now follows the transactional AUD counter (`_ord = n`), so it is the same
  across processes.

Remaining single-instance limitations are listed in §10.

## 2. Migration and seed documentation

See **[docs/db/README.md](db/README.md)**. It covers:
- the two users;
- the environment variables;
- Atlas setup steps;
- the three migrations and their rules (idempotent, append-only with checksums, a single-runner
  lock, never touching audit, index drift reported rather than repaired);
- the startup gate (no DDL, no seeding, refusal while migrations are pending);
- every seed command.

Commands that actually ran on the local database `alpha_vyze_local`:
- `seed` refused before `migrate`;
- `migrate` applied 0001 to 0003;
- a second `migrate` applied nothing;
- `seed workspace` and `seed demo` ran;
- `validate` exited 0.

## 3. Atlas integration test results

**Not run against Atlas.** `MONGODB_URI_DEV_INTEGRATION` is not configured because no
development Atlas cluster exists, and creating one needs your approval. In the full suite the
13 Atlas cases are reported as **skipped**, not passed.

What exists (`tests/atlas-integration.test.ts`, `tests/helpers/atlas.ts`):
- topology checks: replica set, transaction commit and abort;
- migrations, then the application-mode readiness gate;
- the full persistence contract;
- the golden oracle (`ATLAS_ORACLE=1`).

Isolation:
- all of it runs in one `vyze_devint_*` database, emptied for each case and dropped at the end;
- the drop helper refuses any other database name;
- the URI is never printed.

A **dry run** of the same runner against a **local** replica set passed 13/13, including the
oracle. That shows the runner works. It is **not** an Atlas result.

To complete the gate:
1. provision the development cluster and users as described in db/README §1b;
2. put `MONGODB_URI_DEV_INTEGRATION` in `.env.local`;
3. run `node --test tests/atlas-integration.test.ts`, and optionally with `ATLAS_ORACLE=1`.

## 4. Collection and index verification

The local replica set has 28 collections, and `validateIndexes` reports drift `[]`. Notation:
U = unique; P(_live) = partial, live documents only; TTL = expiring.

| Collection | Indexes |
|---|---|
| institutions | {key} U P · {tenantId,_ord} P · {tenantId} U P |
| riskPolicies | {key} U P · {tenantId,_ord} P · {tenantId,version} U · {tenantId} U P |
| transactions | {key} U P · {tenantId,_ord} P · {tenantId,opaqueAccountToken,occurredAt} · {tenantId,key} U P |
| auxiliaryEvents | {key} U P · {tenantId,_ord} P · {tenantId,accountId,occurredAt} |
| alerts | {key} U P · {tenantId,_ord} P · {tenantId,dedupeKey} U P |
| cases | {key} U P · {tenantId,_ord} P · {tenantId,displayCode} U P · {tenantId,status,updatedAt:-1} |
| investigationRuns | {key} U P · {tenantId,_ord} P · {tenantId,caseId,startedAt} |
| agentFindings | {key} U P · {tenantId,_ord} P · {tenantId,runId,agentId} U |
| actionProposals | {key} U P · {tenantId,_ord} P · {tenantId,caseId,status} · {tenantId,actionExecutionKey} U P |
| approvals | {key} U P · {tenantId,_ord} P · {tenantId,scenarioRunId,actionId} U |
| executionRequests | {key} U P · {tenantId,_ord} P · {tenantId,key} U P · {tenantId,status} |
| outbox | {key} U P · {tenantId,_ord} P · {tenantId,idempotencyKey} U P · {status,availableAt} · {status,leaseUntil} |
| executionReceipts | {key} U P · {tenantId,_ord} P · {tenantId,actionExecutionKey} U P |
| customerVerifications | {key} U P · {tenantId,_ord} P · {tenantId,key} U P |
| documents | {key} U P · {tenantId,_ord} P · {tenantId,caseId} |
| shiftBriefs | {key} U P · {tenantId,_ord} P · {tenantId} U P |
| **auditEvents** | {key} U P · {tenantId,_ord} P · **{tenantId,seq} U** · {tenantId,eventType} |
| scenarioRuns | {key} U P · {tenantId,_ord} P · {tenantId,loadedAt} |
| replayCheckpoints | {key} U P · {tenantId,_ord} P · {tenantId,runId,chunk} U P |
| workspace | {key} U P · {_ord} |
| stressState | {key} U P · {_ord} |
| counters | {key} U |
| quotas | {tenantId,quota,windowStart} U · {expiresAt} TTL 0 s |
| organizations | {organizationId} U · {tenantIds} |
| users | {userId} U · {firebaseUid} U · {emailLower} U |
| **memberships** | {membershipId} U · **{tenantId,userId} U** · {userId} |
| **tenantAccessGrants** | {grantId} U · {granteeTenantId,expiresAt} · {membershipId}. **No TTL.** |
| sessions | {sessionIdHash} U · {sessionId} U · {userId} · {expiresAtDate} TTL 86400 s |

Two more collections, `schemaMigrations` and `membershipsArchive`, are managed by the migration
runner. `tests/phase5-migrations.test.ts` checks that a hand-added index is reported as drift,
and that `migrate` then exits 1 instead of silently repairing it.

## 5. Tenant isolation report

**Through the real HTTP routes on MongoDB** (`tests/phase5-http-tenant-mongo.test.ts`, 4/4
pass):
- **Reads.** A Northstar analyst (Priya) requests a Velora case by id, adding tenant-naming
  query parameters and headers:
  - the case and its graph return 403 `TENANT_ISOLATION_VIOLATION`;
  - the denial is audited as `TENANT_ACCESS_DENIED` on Priya's own tenant chain;
  - `/api/snapshot` still returns only Northstar data, with the actor and role unchanged.
- **Writes.** Six cross-tenant attempts are all refused: case status, investigate, propose,
  approve, reject and customer contact, each sent with `tenantId` in the body and in headers.
  - A policy patch naming Velora can change only Priya's own tenant.
  - Read directly from MongoDB afterwards, the Velora case, proposal and policy history are
    unchanged, and no execution request exists.
  - No existing Velora audit entry is rewritten, no new one is attributed to Priya, and every
    chain verifies.
- **Identity.**
  - Without a session the API returns 401, whatever identity the headers or body claim.
  - Switching to another user's membership is refused with 403.
- **Control.** The victim tenant's own user works normally over the same stack.

The guard also runs underneath these routes:
- The Mongoose tenant guard rejects any query that has no tenant context
  (`tests/phase4-mongo-guard.test.ts`).
- The persistence contract repeats the isolation cases on every adapter.
- Raw driver access outside `server/persistence/mongo/system/` is blocked twice: by ESLint
  (`npm run lint`, proven by `tests/phase5-eslint.test.ts`) and by the architecture test, which
  now also scans `scripts/`.

## 6. Audit permission report

These tests ran against a real `mongod` started with `--auth` as a replica set
(`tests/phase5-db-permissions.test.ts`, 3/3 pass):
- provision both users;
- run `migrate` as the migration user;
- start the full application stack as the application user, and verify it works normally;
- attempt forbidden operations directly with the application user's credentials.

Every one of these attempts was refused with `Unauthorized`:

| Group | Refused operations |
|---|---|
| Audit records | update, replace, delete, deleteMany and findOneAndDelete on `auditEvents`; update and delete on `approvals`; update on `agentFindings`; update on `scenarioRuns` |
| Domain and identity records | delete on `cases`, `executionReceipts`, `memberships` and `tenantAccessGrants` |
| Schema | drop `auditEvents`; drop `cases`; dropDatabase; createCollection; createIndex; dropIndexes; collMod |
| Migrations | write to `schemaMigrations` |

That is 21 refused operations. The application user **can** insert into `auditEvents`, which it
needs in order to append. A forged insert would be detected by chain verification but is not
prevented (see §10).

## 7. Restart persistence report

The browser test used Playwright with Chromium at 1440×900. The setup was:
- the server on port 3107 with `PERSISTENCE=mongo`;
- the Firebase Auth **emulator** on port 9099;
- the local replica set.

| Step | Observed |
|---|---|
| Sign-in (Asha) | Signed in. `canvas` ×2 and `webgl-3d-stage` present. The 3D map looks the same as the Phase 2/3 screenshot. |
| Five metrics, P0 | DOM 200 / 1 / 1 / 0 / 1, equal to the snapshot-derived values |
| Workspace selection (P1) | DOM 10,000 / 3 / 3 / 0 / 3, equal to the snapshot |
| Bank scope | Options: ALL plus the three tenants. Velora: 6,200 / 1 / 1 / 0 / 1, equal. Back to ALL: equal. |
| Persistent change | Case moved to ESCALATED (HTTP 200). A direct database read showed 3 cases and 3 alerts, matching the UI. |
| Stop the server | A separate process committed propose and approve with dispatch off, so the outbox entry was **PENDING** |
| Restart the server | Same `sessionId`. Tier P1, scope and ESCALATED persisted. **ACT-0001 ACKNOWLEDGED with RCPT-0001, and audit seq 6 is `ACTION_EXECUTED`**, so the pending outbox entry resumed. Metrics equal. No API errors or page errors. |
| Ravi (two roles) | Both role buttons shown. Switching to APPROVER makes the label read "4-EYES APPROVER". |

The browser run exposed a pre-existing race in `src/App.tsx`: the session summary was fetched
before the persona sign-in finished, so a persona switch showed the previous user's summary.
It was fixed in commit `8c6b552`, then re-verified.

The same behaviour is covered by tests:
- restart persistence: the persistence contract;
- outbox recovery, T1/T2: the persistence contract;
- outage and reconnection: `tests/phase5-mongo-lifecycle.test.ts`. An outage gives 503, writes
  fail without hanging, reconnection is automatic, nothing is lost, and no partial audit entry
  is written.

## 8. Golden fixture comparison

`tests/golden/fixture-oracle.json` was regenerated deliberately for A3. Diffing the before and
after copies shows **one change**:
- `actions.snapshot.auditLogs` grows from 10 to 11 entries, gaining the new
  `SELF_APPROVAL_PROHIBITED` entry from the four-eyes refusal step;
- the entries after it move up one `seq`, and their hashes change with them.

Nothing else changed:
- every other scenario;
- metrics, cases, alerts and actions;
- receipts and amounts in integer paise;
- state machines and provenance.

The financial lifecycle outputs are identical. The oracle comparison passes on the memory
adapter and on Mongo (local replica set).

## 9. Commits and changed files

| Commit | Content |
|---|---|
| `6589816` | A1 + A2: one membership per tenant and user with `roles[]`; grants kept |
| `9f35b1e` | A3: `SELF_APPROVAL_PROHIBITED` audit; golden file updated |
| `2f06da1` | A4: two-process test; consistent audit order across instances; retry budget |
| `26381a6` | Versioned migrations, seed commands, DB roles, no DDL at application start |
| `1be9603` | Permission test on an auth-enabled replica set |
| `487c4ba` | Tenant guard through real HTTP routes on MongoDB |
| `302f2f5` | Lifecycle tests; public readiness hides schema detail |
| `b0fa942` | Atlas integration runner (skips until configured) |
| `1ecfcc2` | ESLint persistence-boundary rules |
| `8c6b552` | Fix the stale session summary after a persona switch |
| *(this commit)* | Documentation: this report, `docs/db/README.md`, ADR 0001/0002 status, `.env.example` |

Changed files (`git diff --stat 6589816~1`):

- **Server:**
  - `server.ts`, `server/app.ts`;
  - `server/identity/{devIdentitySeed,identityStore,sessionService}.ts`;
  - `server/persistence/database.ts`;
  - `server/persistence/mongo/{identityStore,provisioning,repositories,schemas,unitOfWork}.ts`;
  - `server/persistence/mongo/system/{README.md,indexes.ts,migrations.ts,roles.ts}`;
  - `server/services/{actionService,index}.ts`.
- **Frontend:** `src/App.tsx`, `src/api/client.ts`.
- **Tooling:** `scripts/db.ts`, `eslint.config.js`, `package.json`, `bun.lock`.
- **Test helpers and golden file:**
  - `tests/helpers/{atlas,concurrencyWorker,persistenceContract,stack}.ts`;
  - `tests/golden/fixture-oracle.json`.
- **New tests:**
  - `tests/phase4-1-membership-grants.test.ts`, `tests/phase4-1-multiprocess.test.ts`;
  - `tests/phase5-migrations.test.ts`, `tests/phase5-db-permissions.test.ts`,
    `tests/phase5-http-tenant-mongo.test.ts`, `tests/phase5-mongo-lifecycle.test.ts`,
    `tests/phase5-eslint.test.ts`;
  - `tests/atlas-integration.test.ts`.
- **Updated tests:**
  - `tests/phase2-3-identity-and-seam.test.ts`, `tests/phase3-1-persona.test.ts`;
  - `tests/phase4-mongo-architecture.test.ts`, `tests/phase4-mongo-guard.test.ts`.
- **Documentation:**
  - `docs/db/README.md`, `docs/phase5-persistence-cutover.md`;
  - `docs/adr/0001-*.md`, `docs/adr/0002-*.md`;
  - `.env.example`.

`src/domain/*` was not changed.

Tooling note: the project uses **bun**. ESLint's TypeScript parser does not support the
TypeScript 7 API yet, so:
- `typescript` is an alias for `@typescript/typescript6`, which provides the API that ESLint
  needs;
- the compiler (`tsc` 7.0.2) comes from `@typescript/native`.

`npm run lint` runs `tsc --noEmit && eslint .`.

Final checks:
- **Full suite:** 139 tests: 126 pass, 0 fail, 13 skipped. The skipped tests are all Atlas
  cases.
- **Build and lint:** `npm run build` passes and `npm run lint` is clean.

## 10. Outstanding infrastructure and security limitations

**Gates still open:**
1. **The Atlas integration gate has not run.** No development cluster exists, and provisioning
   one needs your approval; no cost has been incurred.
2. **The development default is still `memory`.** Once the Atlas gate passes, change the
   default `PERSISTENCE` value in `.env.example` and `server.ts`, then re-run the suite.
3. **Identity is not production-ready.** It is verified only against the Firebase Auth
   emulator, and real Firebase project verification has not been done. Custom claims are not
   used for authority. Paid Identity Platform features are not enabled.

**Running more than one instance:**

4. `KeyedMutex` works within one process only. Across processes, correctness comes from
   database transactions and unique indexes, as the A4 test shows.
5. Non-audit `_ord` values come from a per-process counter. With several instances, display
   order between them can interleave. Audit order is correct across instances.
6. One global AUD counter serialises every audit append across all tenants. This limits audit
   throughput; per-tenant counters are a later change.
7. A refused-request audit (for example a self-approval) is written after its transaction rolls
   back. If that write exhausts the 10 s retry budget it is logged and dropped. It is not queued.

**Database permissions:**

8. The application user can insert into `auditEvents`. A forged entry would break chain
   verification, but the database does not prevent the insert. A signed or append-only service
   is later work.
9. The migration user (`dbAdmin` + `readWrite`) can modify audit records. It is a trusted
   operator credential and must not be used by the application.

**Provisioning:**

10. The set of tenants served is fixed to the three demo tenants (`DEMO_TENANTS`). Institutions
    seeded beyond them are stored but not served, and tenant onboarding is later work.
11. `seed demo` refreshes demo personas' `createdAt`, so it is for development only. It is
    refused unless the database name looks like a development name.
12. There is no retention policy yet for expired grants, archived memberships or sessions beyond
    the TTL.
13. Backups, point-in-time recovery, network peering, private endpoints and secret management
    for Atlas are **not configured**. They belong to the production review.

**Stopping point:** this is the end of the development persistence cut-over. Production rollout
needs a separate review.
