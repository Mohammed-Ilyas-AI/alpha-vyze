# Phase 3.1 hardening and Phase 4 MongoDB foundation

- **Date:** 2026-12-06
- **Branch:** `phase-2-3/identity-and-repository-seam`
- **Status:** Phase 4 foundation implemented and verified. Not the default persistence
  (`PERSISTENCE=memory` stays the default and the unit-test adapter). Phase 5 cut-over has not
  started and needs a separate review.
- **Related:** ADR 0001 rev. 2, ADR 0002, `docs/repository-seam-design.md`

## 1. Phase 3.1 hardening

### 1.1 Firebase Auth emulator lockdown

Code: `server/identity/identityMode.ts`, `server/app.ts`, `server.ts`.

**Emulator mode is refused at startup when:**
- `NODE_ENV=production`;
- a hosting marker is present (`K_SERVICE`, `GAE_SERVICE`, `FUNCTION_TARGET`,
  `KUBERNETES_SERVICE_HOST`, `VERCEL`, `RENDER`, `FLY_APP_NAME`, `RAILWAY_ENVIRONMENT`);
- the project id is not `demo-*`;
- the emulator host is not a loopback address.

**Firebase mode** refuses `FIREBASE_AUTH_EMULATOR_HOST` and `demo-*` project ids.

**In emulator mode:**
- the HTTP server binds to loopback only (`HOST` must be a loopback address; the default is
  `127.0.0.1`);
- every request whose socket address or `Host` header is not loopback gets 403
  `EMULATOR_LOCAL_ONLY` before any route runs;
- the Live WebSocket upgrade applies the same check.

The result is that the emulator's unsigned tokens can never be accepted over the network.

### 1.2 Outbox recovery

Code: `server/services/outboxDispatcher.ts`.

**Background sweep.** A sweep runs every 2 s by default, independently of new approvals. It picks
up `PENDING` records whose `availableAt` has passed, and `LEASED` records whose lease has expired.

**Expired lease.**
- The expiry is audited as `ACTION_DISPATCH_LEASE_EXPIRED`.
- The record is reconciled before anything is sent again: the dispatcher calls `lookup()` with the
  original `actionExecutionKey`.
- If the bank already has an outcome, T2 records it and nothing is re-sent.
- If the bank never received the key, it is re-sent with the same key.

**Bounded attempts.** Retries use exponential backoff. When the attempt budget is exhausted and the
bank has no outcome, the request goes to `MANUAL_REVIEW` and is not submitted again.

**Shutdown.** `stop()` stops the sweep and waits up to 5 s for in-flight calls. A stopped
dispatcher ignores kicks. `server.ts` shuts down gracefully on SIGINT/SIGTERM, then closes the
database.

**Restart.** Work left `LEASED` or `PENDING` is reconciled by the next process.

### 1.3 Lawful-oversight access audit

Code: `server/services/oversightAuditService.ts`.

| Event | When | Granularity |
|---|---|---|
| `OVERSIGHT_CASE_ACCESS` | GET `/api/cases/:id`, `/graph`, voice `case_summary` / `trace_funds`, `/api/voice/command` with a case | once per (session, grant, case) per 30 min |
| `OVERSIGHT_DOCUMENT_QA` | POST `/api/documents/:id/ask` | every call |
| `OVERSIGHT_EXPORT_BUNDLE` / `_REPORT` | GET `/api/export/bundle`, `/api/export/report.md` | every call |

**Where it is written.** Every entry goes into the **grantor tenant's** hash chain and is
attributed to the oversight user's canonical userId. The summary names:
- the grant;
- the grantor and grantee tenants;
- the user;
- the case or document and its tenant;
- the purpose (`lawfulRequestId`);
- the request id.

The entry's timestamp completes the record.

**What is not audited.** Snapshot and SSE polling are not audited. Other roles produce no
oversight events.

**Grants from another tenant.** A grant whose grantor is another tenant is written into that
tenant's chain through a named system operation on behalf of the oversight user.

### 1.4 Persona accountability

- The Command Center profile label for analysts is still `FRAUD ANALYST`.
- Approvals, execution requests and audit entries carry the canonical userId (`usr_*`), never a
  membership id or a display name.
- Four-eyes compares the canonical userId. It holds across Ravi's two memberships and across
  separate sessions.

**Open decision.** A refused self-approval is not written to the audit log. Adding it would change
the golden oracle, which captures that path, so it needs an explicit decision and a deliberate
golden update.

## 2. Phase 4 MongoDB foundation

### 2.1 Layout

| File | Role |
|---|---|
| `server/persistence/database.ts` | Adapter seam: `repos`, `uow`, `quotaStore`, `readiness()`, `close()` |
| `server/persistence/transaction.ts` | Shared transaction plumbing (ALS, tenant mutex, errors) |
| `server/persistence/mongo/connection.ts` | Connection lifecycle (dedicated connection, `ignoreUndefined`, explicit DDL, redacted URI) |
| `server/persistence/mongo/schemas.ts` | Collections, validators, indexes, guard registration |
| `server/persistence/mongo/codec.ts` | Index projections and payload validation |
| `server/persistence/mongo/tenantGuardPlugin.ts` | Tenant guard (ADR §3b) |
| `server/persistence/mongo/unitOfWork.ts` | `MongoUnitOfWork` |
| `server/persistence/mongo/repositories.ts` | `createMongoDatabase()` and every repository |
| `server/persistence/mongo/identityStore.ts` | Users, memberships, grants and persistent sessions |
| `server/persistence/mongo/system/*` | The only raw-driver code: DDL, health ping, tenant locate, counters, test teardown (see its README) |

**Payload storage.** Each repository-managed collection stores the domain record unchanged in a
`doc` field, beside validated projection fields used by indexes and filters.

**Nothing is hard-deleted.** A fixture replacement or a deletion sets `_supersededAt` and unsets
`_live`. Unique indexes are partial on `_live: true`, so history is kept and live data stays unique.

### 2.2 Collections and indexes

This list was read back from MongoDB with `listIndexes`; `_id_` is omitted. "live-only" means
partial on `{_live: true}`.

| Collection | Indexes |
|---|---|
| `institutions` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId) unique, live-only |
| `riskPolicies` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId, version) unique; (tenantId) unique where `active: true` (one active version) |
| `transactions` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId, opaqueAccountToken, occurredAt); (tenantId, key) unique, live-only |
| `auxiliaryEvents` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId, accountId, occurredAt) |
| `alerts` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId, dedupeKey) unique, live-only |
| `cases` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId, displayCode) unique, live-only; (tenantId, status, updatedAt:-1) |
| `investigationRuns` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId, caseId, startedAt) |
| `agentFindings` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId, runId, agentId) unique (immutable) |
| `actionProposals` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId, caseId, status); (tenantId, actionExecutionKey) unique, live-only |
| `approvals` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId, scenarioRunId, actionId) unique (immutable) |
| `executionRequests` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId, key) unique, live-only; (tenantId, status) |
| `outbox` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId, idempotencyKey) unique, live-only; (status, availableAt); (status, leaseUntil) (no hard delete) |
| `executionReceipts` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId, actionExecutionKey) unique, live-only (no hard delete) |
| `customerVerifications` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId, key=caseId) unique, live-only |
| `documents` (metadata only; bytes in object storage) | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId, caseId) |
| `shiftBriefs` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId) unique, live-only |
| `auditEvents` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId, seq) unique; (tenantId, eventType) (immutable, no hard delete) |
| `scenarioRuns` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId, loadedAt) (immutable) |
| `replayCheckpoints` | (key) unique, live-only; (tenantId, _ord) live-only; (tenantId, runId, chunk) unique, live-only |
| `workspace`, `stressState` (platform) | (key) unique, live-only; (_ord) |
| `counters` (platform) | (key) unique |
| `quotas` | (tenantId, quota, windowStart) unique; (expiresAt) TTL 0 s |
| `users` (platform) | (userId) unique; (firebaseUid) unique; (emailLower) unique |
| `memberships` (platform) | (membershipId) unique; (tenantId, userId, actingRole) unique; (userId) |
| `tenantAccessGrants` (platform) | (grantId) unique; (granteeTenantId, expiresAt); (membershipId); (expiresAtDate) TTL 90 days |
| `sessions` (platform) | (sessionIdHash) unique; (sessionId) unique; (userId); (expiresAtDate) TTL 1 day |

**Deviation from ADR 0001.** Memberships are unique on `(tenantId, userId, actingRole)`, not
`(tenantId, userId)`. The approved persona model gives one human (Ravi) both an analyst and an
approver membership in the same bank. Four-eyes still compares the canonical userId.

### 2.3 Validators

**Schemas** use `strict: 'throw'`, so unknown top-level fields are rejected. They also enforce:
- a tenant id pattern, and `tenantId` is `immutable`;
- ISO-8601 timestamps;
- status enums;
- integer and minimum constraints;
- the agent id pattern and the `RUN-xxxx` pattern;
- a sha256 fixture hash.

**Repository payload validation** (`codec.ts`, run before every write) checks that:
- the record's tenant matches the envelope's;
- money is integer paise as a string, in INR;
- there is no `bigint`, no non-finite number and no `$`-prefixed key.

### 2.4 Tenant guard coverage

| Path | Behaviour |
|---|---|
| `find`, `findOne`, `findById`, `exists`, `countDocuments`, `distinct`, `cursor`, `lean` | Filter limited to the readable tenants. A filter naming another tenant, or any non-`$eq`/`$in` tenant predicate, throws `TENANT_FILTER_CONFLICT`. |
| `updateOne`/`Many`, `findOneAndUpdate`, `replaceOne`, `findOneAndReplace`, `deleteOne`/`Many`, `findOneAndDelete` | Limited to the writable tenant. `$set`/`$unset`/`$rename`/pipeline changes to `tenantId` throw. Upserts get the caller's tenant. |
| `estimatedDocumentCount` | Forbidden for users on tenant collections |
| `save`, `create`, `insertMany`, `Document.updateOne`/`deleteOne` | `tenantId` is set from the context or checked against it |
| `bulkWrite` | Every op is scoped or refused |
| `aggregate` | A tenant `$match` is prepended. `$lookup`, `$unionWith`, `$graphLookup` and `$facet` are scoped. `$out`, `$merge`, `$documents`, `$search`, `$vectorSearch`, `$geoNear` and stats stages are refused. |
| `populate` | Runs through `find`; a reference planted to another tenant populates as `null` |
| `watch` | Prefixed with `fullDocument.tenantId`; `updateLookup` is enforced |
| Platform collections | Reads need a context; writes need a system context |
| Immutable collections | `auditEvents`, `approvals`, `agentFindings` and `scenarioRuns` cannot be updated, even by the system |
| Hard deletes | Refused on `auditEvents`, `executionReceipts` and `outbox` |

**Tenant authority.** The tenant always comes from the verified execution context; request bodies,
headers and query strings never establish it.

**No opt-out.** There is no query option that disables the guard; the only bypass is
`withSystemContext()`.

**Lazy queries fail closed.** A Mongoose query that is built inside a context but awaited outside
it is refused.

**Raw driver access** is confined to `server/persistence/mongo/system/`, and an architecture test
enforces this.

### 2.5 Transaction boundaries

**Unit of work.** `MongoUnitOfWork` takes the same per-tenant mutex as the memory adapter (own
tenant for a user; every tenant, in sorted order, for the system). It then runs a
snapshot/majority transaction:
- `TransientTransactionError` reruns the callback, up to 5 attempts;
- `UnknownTransactionCommitResult` retries only the commit.

**Effects and deferred writes.** `afterCommit` effects run only after commit. Denial audits survive
a rollback because they are written in their own transaction (`deferUntilSettled`).

**Financial execution:**
- **T1** (`actions.approve`, one transaction): approval state, immutable approval record, case
  truth chain, execution request, outbox record and audit entry.
- **Dispatch** (no transaction open): claim → bank `lookup` / `submit` with the same
  `actionExecutionKey`.
- **T2** (one transaction): receipt, payment state, request/outbox status and audit entry.
- **Ambiguous outcomes** are reconciled by `lookup` with the same key and never blindly re-sent.
- AI agents and voice tools can only propose.

**Counters.** The audit id counter is incremented inside the transaction and rolls back with it.
ACT/DOC sequences are incremented outside it and never roll back, matching memory.

### 2.6 New records written by services

None of these writes changes the oracle's canonical output.

- **Institutions:** seeded at first boot.
- **Scenario runs:** `RUN-xxxx` with a sha256 fixture hash, written at every scenario load.
- **Investigation runs and findings:** each run, plus one immutable finding per agent completed in
  that run.
- **Approvals:** immutable, written in T1.
- **Policy versions:** an append-only history with one active version.
- **Replay checkpoints:** one per stress chunk, upserted, with a `replayed` flag on the overlap
  chunk.
- **Quotas:** `services.quotas` over the database's `QuotaStore` (fixed window; Mongo uses a TTL
  collection).

### 2.7 Wiring

- `PERSISTENCE=mongo` (opt-in) with `MONGODB_URI` and `MONGODB_DB` (default `alpha_vyze_dev`)
  uses the Mongo database and the Mongo identity store. Startup refuses a database that is not a
  ready replica set.
- `GET /api/health/ready` (public) returns 200 or 503 with the persistence kind and the Mongo
  state, ping latency and replica-set flag. It never includes the URI.

## 3. Verification

These checks were run on 2026-12-06.

### 3.1 Test suite

`npx tsx --test tests/*.test.ts` gives **99 tests, 99 pass, 0 fail**:
- 44 pre-existing tests;
- 55 new tests:

| File | Tests |
|---|---|
| `phase3-1-hardening` (lockdown 3, outbox recovery 6) | 9 |
| `phase3-1-oversight` | 5 |
| `phase3-1-persona` | 3 |
| `phase4-persistence-memory` (contract) | 9 |
| `phase4-mongo` (same contract on MongoMemoryReplSet) | 9 |
| `phase4-mongo-guard` | 16 |
| `phase4-mongo-architecture` | 3 |
| `phase4-oracle-mongo` | 1 |

### 3.2 Persistence contract

The contract runs on both adapters and covers:
- tenant isolation and missing context;
- policy versions;
- records and immutability;
- scenario replay (same fixture hash, same workspace, audit kept);
- concurrent four-eyes approval (exactly one winner, one approval, one request, one bank
  application);
- outbox T1/T2;
- ambiguous-outcome reconciliation;
- restart persistence (workspace, audit chain continuation, pending outbox, quotas);
- stress crash, restart and resume (one checkpoint per chunk, chunk 50 the only replay, no
  duplicate holds).

### 3.3 Golden fixture oracle

The oracle covers P0, P1, SC-01..SC-14 and the lifecycle flows.
- **Memory:** equal to `tests/golden/fixture-oracle.json`.
- **MongoDB:** run on 18 or more fresh databases; also equal to the same golden file. Canonical
  outputs are identical.
- The golden file was not modified in this phase.

### 3.4 End-to-end smoke test

- The real `server.ts` was started with `PERSISTENCE=mongo` against a local single-node replica
  set on port 3107.
- `GET /api/health/ready` returned 200 with `ready: true` and `replicaSet: true`.
- The server was stopped and booted again: still 200.
- The database still held exactly one scenario run, so the restart did not reload the fixture.

### 3.5 Lint and secret scan

- `npm run lint`: clean.
- Secret scan of every commit: 0 hits. The one flagged string, `demo-emulator-api-key`, is the
  emulator's public placeholder.

### 3.6 mongod binary

The binary is mongod 8.0.12 (Atlas 8.0 line), installed in `D:\Programs\mongodb-binaries`. The
first download was about 749 MB (a Windows archive with symbols); the kept binary is 76 MB.

## 4. Status and remaining blockers

**Firebase.** No Firebase project has been created; the Auth emulator only. A real project, and
any paid Identity Platform feature, needs owner approval.

**MongoDB Atlas.** Not provisioned, and no paid resources were created.
- `MONGODB_URI_DEV_INTEGRATION` (ADR §3c) is not configured, so persistent integration tests
  against Atlas have not run.
- All Mongo verification ran on a local replica set.

**Phase 5 cut-over** needs a separate review. It covers:
- seed and migration scripts;
- an Atlas migration user without delete or drop privileges on `auditEvents` (ADR §3b, layer 3);
- ESLint `no-restricted-*` rules (layer 1; the grep architecture test is layer 2);
- flipping the development default.

**Single-instance assumptions** (documented in code):
- The per-tenant mutex and the `_ord` counters are per process.
- Across instances, correctness relies on transactions and unique indexes (approvals, receipts,
  audit `seq`, outbox keys), but insertion order is only approximate.

**Four-eyes denial audit:** see the open decision in §1.4.
