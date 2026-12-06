# ADR 0001 — MongoDB Atlas replaces Firestore as the primary persistent store

- **Status:** Accepted with correction (2026-12-06). Revision 2 replaces the "execute inside a
  Mongo transaction" design with a **transactional outbox** (§2.5, §3a). It also strengthens the
  tenant guard (§3b) and records the test-infrastructure decisions (§3c).
- **Date:** 2026-12-06 (rev. 2)
- **Supersedes:** the "Data" row of the original AI Studio architecture spec
  (`.aistudio/artifacts/brain/…/step_1_media_0.md`): *"Firestore for cases, projections, policies,
  checkpoint and audit metadata … No new always-on database"*, plus its "Firebase Auth for demo
  sign-in" identity row, which this ADR reopens (see §6).
- **Related:** `docs/saas-foundation-gap-assessment.md`

## 1. Context

ALPHA VYZE is moving from a single-process demo to a multi-tenant SaaS product on a MERN stack
(MongoDB Atlas, Express 5, React 19 + Vite, Node.js 24, TypeScript, Gemini).

What we found on 2026-12-06 (evidence in the gap assessment):

- **There is no database.** All state lives in one in-memory `AlphaVyzeStore` instance
  (`server/store.ts`). A restart loses every case, action, receipt, verification and audit entry.
- **Firestore was never implemented either.** There is no Firebase or Firestore code; the decision
  existed only on paper.
- `mongoose@9.13.2` and `mongodb-memory-server@11.4.0` are **installed but not referenced** by any
  source file. There is no connection module, no `MONGODB_URI`, no local `mongod`, and no `.env.local`.
- State is **process-global, not per tenant**: one `policy` object (Velora's), one scenario, one
  audit hash chain shared by all tenants.

So the choice is not a migration *from* Firestore. It is the first real persistence decision.

## 2. Decision

Use **MongoDB Atlas** as the single system of record, accessed from the Express API through
**Mongoose 9** (already installed), with these rules:

1. **Tenant-owned collections** carry a required, indexed `tenantId` field, and **every compound
   index leads with `tenantId`**.
2. **The tenant comes only from the authenticated server context.** The API resolves it from the
   verified session to a `Membership` and stores it in `AsyncLocalStorage`. Request bodies,
   query strings and headers never supply it.
3. A **Mongoose tenant-guard plugin** on every tenant-owned schema. It covers **every** Mongoose
   query, write, aggregation, population and bulk path, and **raw collection access is
   prohibited**. See §3b for the operation-by-operation contract. It **throws** if no tenant
   context is present, unless the call runs inside an explicit, audited `withSystemContext()`
   (seed and migration scripts only).
4. **Cross-tenant access is data, not a role shortcut.** P1 federated views and lawful oversight
   become explicit, expiring `TenantAccessGrant` documents that are checked server-side and
   audited. They replace today's hard-coded `role === 'LAWFUL_OVERSIGHT'` bypass.
5. **Financial invariants are enforced by the database as well as by code:**
   - `unique(tenantId, actionExecutionKey)` on `ExecutionReceipt` (idempotent execution);
   - optimistic concurrency: `revision` is matched in the update filter for 4-eyes approval;
   - **no external bank operation ever runs inside a MongoDB transaction.** Execution goes through
     a transactional outbox (§3a).
     - Transaction T1 commits approval, execution request, audit and outbox record together.
     - A dispatcher calls the (mock) bank asynchronously using the stable `actionExecutionKey`.
     - Transaction T2 records the receipt and its audit event.
     - Ambiguous outcomes are reconciled with the same key.
     - Financial execution is never reachable from an AI agent or voice tool.
6. **The audit log is append-only and hash-chained per tenant:** `unique(tenantId, seq)`, no update
   or delete paths in the repository, and no update/delete privileges for the application's Atlas
   database user on `auditEvents`. Loading or replaying a scenario **appends**; it never truncates.
7. **Money stays integer paise.** Store it as `Decimal128` or as a validated digit string, never as a
   JS `number`. This preserves the current BigInt-exact risk engine.
8. **The deterministic domain layer does not change.** `src/domain/*` (risk engine, state
   machines, fund graph, evidence guard, scenario kit) stays pure and database-agnostic. Only the
   orchestration in `server/store.ts` moves behind a repository interface.

## 3. Collections (initial)

| Collection | Scope | Key indexes / constraints |
|---|---|---|
| `organizations` | platform | `unique(slug)` |
| `tenants` (bank/institution workspace) | org | `unique(organizationId, slug)` |
| `institutions` (bank profile, IFSC prefix, hub geo, connector config ref) | tenant | `unique(tenantId)` |
| `users` | platform | `unique(emailLower)`; identity-provider subject |
| `memberships` (user ↔ tenant ↔ roles[]) | tenant | `unique(tenantId, userId)` |
| `tenantAccessGrants` (federation / lawful oversight) | grantor tenant | `(granteeTenantId, expiresAt)`; TTL index |
| `riskPolicies` (versioned) | tenant | `unique(tenantId, version)`; one `active` |
| `transactions` | tenant | `(tenantId, opaqueAccountToken, occurredAt)`, `unique(tenantId, txnId)` |
| `auxiliaryEvents` | tenant | `(tenantId, accountId, occurredAt)` |
| `alerts` | tenant | `unique(tenantId, dedupeKey)` |
| `cases` | tenant | `unique(tenantId, displayCode)`, `(tenantId, status, updatedAt)` |
| `investigationRuns` (one per orchestration, model used, budget, timings) | tenant | `(tenantId, caseId, startedAt)` |
| `agentFindings` (A01–A10 output, cited / stripped evidence IDs) | tenant | `(tenantId, runId, agentId)` |
| `actionProposals` | tenant | `(tenantId, caseId, status)`, `revision` for OCC |
| `executionRequests` (one per approved action) | tenant | `unique(tenantId, actionExecutionKey)`, `(tenantId, status)` |
| `outbox` (pending side effects) | tenant | `unique(tenantId, idempotencyKey)`, `(status, availableAt)`, `(status, leaseUntil)` |
| `executionReceipts` | tenant | `unique(tenantId, actionExecutionKey)` |
| `customerVerifications` | tenant | `unique(tenantId, caseId)` |
| `documents` (metadata; bytes in object storage, not Mongo) | tenant | `(tenantId, caseId)` |
| `auditEvents` | tenant | `unique(tenantId, seq)`; append-only |
| `scenarioRuns` (scenario id, fixture hash, seed, actor, counts) | tenant | `(tenantId, startedAt)` |
| `replayCheckpoints` (stress / replay resume points) | tenant | `unique(tenantId, runId, chunk)` |

Fixture *definitions* stay in code (`src/domain/scenarioKit.ts`). Mongo stores **runs and their
metadata**: fixture hash, seed and checkpoints. That keeps the scenarios reproducible and diff-able
in git.

## 3a. Financial action execution: transactional outbox (rev. 2 correction)

Rev. 1 proposed putting approve → execute → receipt → audit in one MongoDB transaction. **That is
withdrawn.** A bank call inside a database transaction:

- cannot be rolled back if the transaction later aborts;
- holds locks and transaction time across network I/O;
- turns a transaction retry into a duplicate bank instruction.

### State flow

```
APPROVAL_REQUIRED ──approve(T1)──► EXECUTION_REQUESTED ──dispatch──► (bank call, no DB txn)
                                          │                              │
                                          │        ┌─ success ─────────► T2: EXECUTED + receipt
                                          │        ├─ definitive reject ► T2: EXECUTION_FAILED (e.g. SETTLED 409)
                                          │        └─ ambiguous ───────► UNKNOWN ─► reconcile (same key)
                                          └─ (AUTO_PERMITTED policy enters here directly via T1)
```

**T1: one Mongo transaction, no external I/O**

- `actionProposals`: `updateOne({ tenantId, _id, revision: expected, status: 'APPROVAL_REQUIRED' })`
  sets `status = EXECUTION_REQUESTED`, the approver, and `revision + 1`. If 0 documents match,
  return a 409 (stale revision or wrong state). The 4-eyes check (approver ≠ proposer) runs in
  the domain layer first.
- Insert into `executionRequests`
  `{ tenantId, actionId, actionExecutionKey, connector, payloadHash, status: 'PENDING', attempts: 0 }`.
  The unique key on `actionExecutionKey` makes a double approval impossible.
- Insert into `outbox`
  `{ tenantId, type: 'BANK_ACTION_EXECUTE', idempotencyKey: actionExecutionKey, status: 'PENDING', availableAt: now, attempts: 0 }`.
- Append the audit events `ACTION_APPROVED` and `EXECUTION_REQUESTED` (per-tenant chain, same
  transaction).

**Dispatcher: a server worker, never an AI agent or voice tool**

- Claims work atomically:
  `findOneAndUpdate({ status: 'PENDING', availableAt ≤ now }, { status: 'IN_FLIGHT', leaseOwner, leaseUntil: now + 30s, $inc: { attempts: 1 } })`.
  This is a cross-tenant system worker running under `withSystemContext('outbox-dispatcher')`.
  Each item then executes inside that item's tenant context.
- Calls the bank connector with `Idempotency-Key: actionExecutionKey`. The key is **stable for the
  life of the action** and never regenerated.
- The mock-bank connector must keep its own idempotency store and expose
  `GET /actions/{actionExecutionKey}` for status lookup. Today's in-memory
  `executionKeyReceiptIndex` becomes that store.

**T2: one Mongo transaction, no external I/O**

| Outcome | Writes |
|---|---|
| Success | Insert `executionReceipts` (`unique(tenantId, actionExecutionKey)`; a duplicate-key error means already recorded, treated as success); `executionRequests.status = SUCCEEDED`; proposal `EXECUTED`; outbox `DONE`; audit `ACTION_EXECUTED`. |
| Definitive rejection (e.g. payment SETTLED, 409) | `executionRequests.status = FAILED` with reason; proposal `EXECUTION_FAILED`; outbox `DONE`; audit `ACTION_EXECUTION_REJECTED`. |
| Ambiguous (timeout, 5xx, connection reset, lease expired mid-flight) | `executionRequests.status = UNKNOWN`; outbox `RECONCILE` with backoff; audit `ACTION_OUTCOME_UNKNOWN`. |

**Reconciliation**

- Query the connector by `actionExecutionKey` and apply T2 with the outcome found.
- If the connector has no record **and** confirms it never received the key, re-dispatching with
  the **same** key is safe.
- After N attempts or T minutes, move to `MANUAL_REVIEW`, raise an alert, and **never** issue a
  new key.

**Crash recovery:** an `IN_FLIGHT` item past `leaseUntil` is treated as ambiguous (reconcile first,
never blind re-send).

**API contract change:**

- `POST /api/actions/:id/approve` commits T1 and returns `202 { status: 'EXECUTION_REQUESTED' }`.
- `POST /api/actions/:id/execute` is retired, or becomes a no-op that returns the request status.
- The UI learns the outcome via SSE (`receipt:created`, `action:updated`).
- For the demo, the in-memory adapter may run the dispatcher **inline right after T1**. It must
  still go through the same outbox records, so behaviour is identical with Mongo.

**Invariants (each gets a test):**

- no receipt without an execution request;
- at most one receipt per key;
- every terminal state has an audit event;
- no code path reaches the connector except the dispatcher;
- the AI and voice tool layers can only *propose*.

## 3b. Tenant guard: complete coverage and no raw access (rev. 2)

The guard is a Mongoose plugin plus repository discipline plus a static check. It covers
**every** path through which Mongoose can read or write tenant-owned data. Each row below gets a
positive test and a cross-tenant negative test against `MongoMemoryReplSet`.

| Path | Enforcement |
|---|---|
| `find`, `findOne`, `findById`, `exists`, `countDocuments`, `distinct`, `cursor()` / `eachAsync`, `lean()` | `pre` query middleware merges `{ tenantId: ctx.tenantId }` into the filter. If the filter already names a different `tenantId`, it throws (no silent override). |
| `updateOne`, `updateMany`, `replaceOne`, `findOneAndUpdate`, `findByIdAndUpdate`, `findOneAndReplace` | Filter scoped as above. The update document may not `$set` or `$unset` `tenantId`, and `tenantId` is `immutable: true` in the schema. Upserts get `tenantId` injected through `$setOnInsert` and are rejected if it conflicts. |
| `deleteOne`, `deleteMany`, `findOneAndDelete`, `findByIdAndDelete` | Filter scoped. Hard deletes are disabled outright on `auditEvents`, `executionReceipts` and `outbox` (`pre` hook throws). |
| `estimatedDocumentCount` | **Forbidden** on tenant schemas, because it cannot be filtered. Throws. |
| `save` / `create` / `insertMany` | `pre('validate')` and `pre('insertMany')`: `tenantId` is set from the context if missing; a mismatch throws. |
| `Document.deleteOne` / `updateOne` (document middleware) | `{ document: true, query: false }` hooks re-check `doc.tenantId === ctx.tenantId`. |
| `bulkWrite` | `pre('bulkWrite')` rewrites every op (`insertOne`, `updateOne`/`Many`, `replaceOne`, `deleteOne`/`Many`) with the scoped filter and injected `tenantId`. Ops it cannot scope throw. `Connection.bulkWrite` is prohibited. |
| `aggregate` | `pre('aggregate')` **prepends** `{ $match: { tenantId } }`. Stages are validated: `$out` and `$merge` are forbidden. `$lookup`, `$graphLookup` and `$unionWith` into tenant collections must use the pipeline form, and the guard injects `$match: { tenantId }` into the sub-pipeline. `$documents` is rejected. Use of `$search` / `$vectorSearch` needs a reviewed tenant filter. |
| `populate` | Populate runs `find` on the referenced model, so query middleware scopes it. An integration test proves that a reference planted to another tenant's document populates as `null`, never as the document. Populating into a non-tenant model must be listed in an explicit allow-list. |
| `watch` (change streams) | Pipeline is prefixed with `{ $match: { 'fullDocument.tenantId': ctx.tenantId } }` and requires `fullDocument: 'updateLookup'`. Cross-tenant fan-out (SSE) runs only in a system context that re-scopes per subscriber. |
| Transactions / sessions | The context travels with the call. `session` is passed explicitly by the unit of work. The guard is unaffected by sessions. |
| Opt-outs | No query option disables the guard. The only bypass is `withSystemContext(reason, fn)`. It is audited, not exported to request handlers, and lint-restricted to `server/persistence/system/**` and `scripts/**`. |

**Raw-access prohibition.** These are forbidden outside `server/persistence/system/**`:

- `Model.collection`
- `mongoose.connection.db` / `connection.getClient()`
- `connection.collection()`
- `mongodb`'s `MongoClient`
- `Model.db.db`
- `Model.hydrate` used on query results

Enforcement has three layers:

1. ESLint `no-restricted-properties` / `no-restricted-imports`.
2. A CI architecture test that greps the source tree and fails on any match.
3. In production, the application's Atlas DB user has `readWrite` but **no `dropCollection`,
   `createIndex` or delete privileges on `auditEvents`**. Index management runs as a separate
   migration user.

## 3c. Test infrastructure (rev. 2)

- **Automated integration tests** use `mongodb-memory-server` `MongoMemoryReplSet` (a single-node
  replica set, needed for transactions and change streams), started once per test file.
  - The first run downloads a `mongod` binary of about 100 MB into the user cache. This is
    approved per the execution directive. Pin the MongoDB version to match Atlas.
- **Persistent integration tests** run against a **separately configured Atlas development
  database**. The owner provisions it (free M0/flex or an existing project); no paid resources are
  created by tooling.
  - Selected with `MONGODB_URI_DEV_INTEGRATION`.
  - Each run uses a unique database name, dropped at the end.
  - It is never the same database as any demo or production data.
- A **fixture oracle** runs the P0 (200 txns), P1 (10,000 txns) and SC-01..SC-14 scenarios through
  both the in-memory and Mongo adapters and compares canonical outputs: counts, alert dedupe keys,
  case exposures in paise, fund-graph provenance totals, and state-machine outcomes.

## 4. Options considered

| Option | Verdict |
|---|---|
| **MongoDB Atlas + Mongoose** | **Chosen.** It matches the MERN target, and the driver and ODM are already installed. Document shape fits cases, agent findings and evidence arrays. Multi-document transactions and unique indexes cover idempotency and 4-eyes. A local in-memory replica set gives real integration tests. |
| Firestore (original plan) | Rejected. It is off-stack for MERN, never implemented, and weaker at ad-hoc aggregation and per-tenant unique constraints. Its security rules target client-side access, which we do not want for bank data. |
| PostgreSQL + row-level security | Strongest isolation model. Rejected only because the stated target is MERN. Revisit if a regulator or customer requires RLS-grade isolation proofs. |
| Keep in-memory | Not viable for SaaS. It stays as a test double only. |

## 5. Consequences

**Positive:** durable cases and audit; real tenant isolation in the data layer; DB-enforced
idempotency; restart safety; persistent scenario and replay history.

**Negative / costs:**
- `AlphaVyzeStore` methods are synchronous today; repository calls are async. Every route in
  `server.ts` and the Gemini Live tool executor must `await`. This is the largest ripple.
- A process-local SSE broadcast does not scale past one instance. Multi-instance needs MongoDB
  change streams (or a pub/sub) later.
- An Atlas cluster, network access list and credentials must be provisioned by the owner. **No paid
  resources are created as part of this ADR.**
- `mongodb-memory-server` downloads a `mongod` binary (~100 MB+) on first test run. This needs
  explicit go-ahead.

**Data residency (to decide before real bank data):** Indian bank data will likely need an
India-region Atlas deployment (e.g. Mumbai). Confirm against the applicable RBI and DPDP
obligations with compliance. Synthetic demo data has no such constraint.

## 6. Out of scope, but blocking real tenant isolation

Tenant isolation in the database is meaningless while identity can be spoofed.

- **Phase 1 (done 2026-12-06)** removed header and query identity. A signed server session is now
  the only identity source.
- **ADR 0002** chooses Firebase Authentication with MongoDB-authorized memberships. It must land
  **before** the Mongo cut-over.

## 7. Incremental rollout (no Command Center breakage)

This is aligned with the execution directive's phases.

1. **Phase 1: security containment.** ✅ Done 2026-12-06:
   - signed server session replaces header and query identity;
   - per-tenant policy;
   - scenario control gated;
   - append-only, per-tenant audit chains;
   - Express 5 route fix;
   - fake READY removed;
   - manual-interrupt stale-audio fix;
   - focused-case voice tools;
   - tenant voice quotas.

   See `docs/phase1-security-containment.md`.
2. **Phase 2: identity (ADR 0002).** Firebase Auth, server verification, Mongo-backed memberships,
   AsyncLocalStorage context, and `DEMO_ACTORS` retired as authorization.
3. **Phase 3: repository seam** (`docs/repository-seam-design.md`):
   - async interfaces with `InMemory*` adapters;
   - `server.ts` handlers and the Live tool executor converted to `await`;
   - outbox semantics implemented in memory first.
4. **Phase 4: Mongo foundation.** ✅ Implemented 2026-12-06, not the default (see
   `docs/phase3-1-and-4-mongo-foundation.md`). Deviations recorded there: the first `mongod`
   download was about 749 MB (Windows archive with symbols), not about 100 MB; and Phase 4
   made memberships unique on `(tenantId, userId, actingRole)`. **Phase 4.1 (2026-12-06)
   corrected the membership model to ADR 0002:** unique `(tenantId, userId)` with `roles[]`, the
   session's active role validated on every request (migration 0002 merges old rows).
   - connection lifecycle and health;
   - schemas and validation;
   - tenant guard (§3b);
   - compound indexes;
   - `MongoMemoryReplSet` tests;
   - per-tenant policies;
   - append-only audit;
   - scenario runs and checkpoints;
   - outbox and receipts.
5. **Phase 5: cut-over.** Implemented for development 2026-12-06 except the default flip
   (`docs/phase5-persistence-cutover.md`, `docs/db/README.md`): versioned migrations, explicit
   seed commands, separate migration and application database users, read-only index
   validation and readiness, no DDL or seeding at application start, ESLint and test
   enforcement of the raw-access boundary. **The development default is still `memory`:** the
   Atlas integration gate has not run (no development cluster has been provisioned yet).
   Production rollout requires a separate review.
   - `PERSISTENCE=memory|mongo` (default `memory`);
   - explicit seed and migration scripts;
   - the fixture oracle must pass;
   - flip development to `mongo` only after all tests pass.

   `memory` stays for unit tests.
