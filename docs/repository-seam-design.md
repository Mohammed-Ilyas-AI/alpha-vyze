# Repository seam design (Phase 3)

- **Status:** Implemented on in-memory adapters (2026-12-06). The golden oracle is unchanged. See
  `docs/phase2-3-identity-and-repository-seam.md`. The MongoDB adapter is Phase 4.
- **Date:** 2026-12-06
- **Related:** ADR 0001 rev. 2 (outbox, tenant guard), ADR 0002 (identity / AsyncLocalStorage
  context).

## 1. Goal

Separate **state** from **orchestration** in `server/store.ts` (`AlphaVyzeStore`, about 2,200
lines), so the same orchestration runs on an in-memory adapter today and a Mongo adapter in
Phase 4. Two constraints:

- `src/domain/*` stays pure and untouched.
- The Command Center's API responses stay byte-compatible.

## 2. Current shape (inspected 2026-12-06)

`AlphaVyzeStore` mixes four responsibilities:

1. **State:** arrays and maps for transactions, auxiliary events, alerts, cases, actions,
   receipts, the execution-key index, customer verifications, documents and buffers, the audit log,
   per-tenant policies, shift briefs, the stress run, and SSE clients.
2. **Orchestration:**
   - scenario load and re-evaluation;
   - case creation and the agent tasks A01–A10;
   - investigation;
   - action propose, approve, reject and execute;
   - customer contact;
   - documents;
   - briefs;
   - the stress loop.
3. **Read models:** `getSnapshot` (a large tenant-filtered projection) and exports.
4. **Fan-out:** SSE broadcast.

Every method is **synchronous** except the Gemini-calling ones. Callers are:

- `server.ts`: about 30 handlers.
- The Live tool executor in `server.ts`.
- The tests: `tests/voice-and-dashboard.test.ts` and `tests/phase1-security.test.ts` use the
  store directly.

## 3. Target layering

```
server.ts (routes, zod)  ─►  services/ (orchestration; was AlphaVyzeStore)  ─►  repositories/ (interfaces)
        │                           │                                              ├─ memory/  (Phase 3)
        │                           ├─► src/domain/* (pure, unchanged)             └─ mongo/   (Phase 4)
        ▼                           └─► connectors/ (mock bank, Gemini) ◄── outbox dispatcher only
  auth middleware ─► RequestContext (AsyncLocalStorage)  ◄── read by repositories, never by routes
```

## 4. Context and unit of work

```ts
// server/context/requestContext.ts
export interface RequestContext {
  requestId: string;
  principal: { userId: string; actorId: string; displayName: string };
  tenantId: TenantId;            // from verified membership (Phase 2); from signed session (Phase 1)
  roles: Role[];
  readableTenantIds: TenantId[]; // own tenant + active READ grants (replaces getPermittedBanksForActor)
}
export function currentContext(): RequestContext;                 // throws if absent
export function runWithContext<T>(ctx: RequestContext, fn: () => Promise<T>): Promise<T>;
export function withSystemContext<T>(reason: string, fn: () => Promise<T>): Promise<T>; // audited

// server/repositories/unitOfWork.ts
export interface UnitOfWork {
  /** Mongo: session.withTransaction. Memory: per-tenant async mutex plus rollback journal. */
  run<T>(fn: (tx: TxHandle) => Promise<T>): Promise<T>;
}
```

Two rules:

1. Repositories take **no `tenantId` parameter** for tenant-owned writes. They read
   `currentContext()`.
2. Cross-tenant reads (federation, oversight) go through explicit methods that take
   `readableTenantIds` from the context. A caller can never supply arbitrary tenant ids.

## 5. Repository interfaces (all async)

```ts
interface PolicyRepository {
  getActive(): Promise<TenantRiskPolicy>;                       // ctx tenant
  saveNewVersion(patch: PolicyPatch, tx?: TxHandle): Promise<TenantRiskPolicy>;
}
interface TransactionRepository {
  listForAccounts(tokens: string[]): Promise<TransactionRecord[]>;
  listReadable(opts: { limit?: number }): Promise<TransactionRecord[]>; // readableTenantIds
  appendMany(txs: TransactionRecord[], tx?: TxHandle): Promise<void>;
  replaceScenarioFixtures(runId: string, txs: TransactionRecord[], tx?: TxHandle): Promise<void>;
}
interface AuxiliaryEventRepository { /* same pattern */ }
interface AlertRepository {
  upsertByDedupeKey(alert: AlertRecord, tx?: TxHandle): Promise<AlertRecord>;
  listReadable(): Promise<AlertRecord[]>;
}
interface CaseRepository {
  get(caseId: string): Promise<CaseRecord>;                      // 404 if absent or not readable
  listReadable(): Promise<CaseRecord[]>;
  save(c: CaseRecord, expectedRevision: number, tx?: TxHandle): Promise<CaseRecord>; // OCC
}
interface InvestigationRepository {
  startRun(caseId: string, budget: OrchestrationBudget, tx?: TxHandle): Promise<InvestigationRun>;
  recordFinding(runId: string, f: AgentTaskRecord, tx?: TxHandle): Promise<void>;
  completeRun(runId: string, outcome: RunOutcome, tx?: TxHandle): Promise<void>;
  latestForCase(caseId: string): Promise<{ run: InvestigationRun; findings: AgentTaskRecord[] } | null>;
}
interface ActionRepository {
  create(p: FinancialActionProposal, tx?: TxHandle): Promise<FinancialActionProposal>;
  get(actionId: string): Promise<FinancialActionProposal>;
  transition(actionId: string, expectedRevision: number, from: ActionStatus[], patch: Partial<FinancialActionProposal>, tx?: TxHandle): Promise<FinancialActionProposal>;
  listReadable(): Promise<FinancialActionProposal[]>;
}
interface ExecutionRepository {                                   // ADR 0001 §3a
  requestExecution(req: ExecutionRequest, outbox: OutboxRecord, tx: TxHandle): Promise<void>; // T1 part
  claimNextOutbox(leaseOwner: string, leaseMs: number): Promise<OutboxRecord | null>;        // system ctx
  recordOutcome(key: string, outcome: ExecutionOutcome, receipt: ExecutionReceipt | null, tx: TxHandle): Promise<void>; // T2
  findReceipt(key: string): Promise<ExecutionReceipt | null>;
  listReceiptsReadable(): Promise<ExecutionReceipt[]>;
}
interface CustomerVerificationRepository {
  get(caseId: string): Promise<CustomerVerificationRecord>;
  save(r: CustomerVerificationRecord, tx?: TxHandle): Promise<void>;
}
interface DocumentRepository {
  saveMetadata(d: AnalyzedDocumentRecord, tx?: TxHandle): Promise<void>;
  putBlob(docId: string, bytes: Buffer): Promise<void>;           // memory Map → object storage later
  getBlob(docId: string): Promise<Buffer | null>;
  listReadable(): Promise<AnalyzedDocumentRecord[]>;
}
interface AuditRepository {
  /** Computes seq/prevHash/entryHash atomically per tenant; append-only; no update/delete API. */
  append(e: AuditDraft, tx?: TxHandle): Promise<AuditLogEntry>;
  listReadable(opts: { limit: number }): Promise<AuditLogEntry[]>;
  verifyChain(): Promise<{ ok: boolean; brokenAtSeq?: number }>;
}
interface ScenarioRunRepository {
  start(r: { scenarioId: string; fixtureHash: string; seed: string }, tx?: TxHandle): Promise<ScenarioRun>;
  complete(runId: string, counts: ScenarioCounts, tx?: TxHandle): Promise<void>;
  latest(): Promise<ScenarioRun | null>;
}
interface CheckpointRepository {                                  // stress / replay
  save(runId: string, chunk: number, state: StressRunCheckpoint, tx?: TxHandle): Promise<void>;
  latest(runId: string): Promise<StressRunCheckpoint | null>;
  holdKeysSeen(runId: string, keys: string[]): Promise<Set<string>>; // idempotent dedupe
}
```

`ReadModelService.getSnapshot()` is composed from the `listReadable()` calls. It replaces the
current in-place filtering and keeps the `WorkspaceSnapshot` shape unchanged.

## 6. Services (orchestration moved out of `AlphaVyzeStore`)

| Service | Store methods moved | Notes |
|---|---|---|
| `ScenarioService` | `loadScenario`, `injectTypologyScenario`, `reEvaluateTransactions`, `ensureCaseForAlert` | Keeps the Phase 1 `assertScenarioControl`. Writes `scenarioRuns`; appends audit, never truncates. |
| `InvestigationService` | `runFullInvestigation`, `createInitialAgentTasks`, `refreshCaseTruthChain` | Writes `investigationRuns` and `agentFindings`. The Gemini call happens **outside** any transaction. |
| `ActionService` | `proposeAction`, `approveAction`, `rejectAction`, `executeApprovedAction` | Approve becomes T1 (outbox). Execute moves to the `OutboxDispatcher` plus `MockBankConnector`. |
| `CustomerAssuranceService` | `sendCustomerContact`, `recordCustomerReply` | |
| `DocumentService` | `registerAnalyzedDocument`, `askDocumentQuestion` | |
| `PolicyService` | `getTenantPolicy`, `updateTenantPolicy` | Re-evaluation is triggered per tenant. |
| `BriefService`, `StressService`, `ExportService`, `ReadModelService` | the rest | |
| `RealtimeHub` | `subscribeSse`, `broadcast` | Unchanged semantics; Phase 4 can feed it from change streams. |

Each service is constructed with its repositories and connectors:

```ts
createServices({ repos, uow, connectors, clock })
```

`server.ts` builds one container for `PERSISTENCE=memory` and, in Phase 5, one for `mongo`.

## 7. Migration steps (each one small and independently green)

1. **Golden capture (no behaviour change).** Add `tests/fixture-oracle.test.ts`. It serialises
   canonical outputs of the current store for P0, P1 and SC-01..SC-14 into
   `tests/golden/*.json`:
   - counts;
   - dedupe keys;
   - case exposures in paise;
   - fund-graph totals;
   - action and receipt outcomes.
2. **Context module:** `runWithContext` and `currentContext`. Wire them into `server.ts` from the
   Phase 1 session. No behaviour change.
3. **Interfaces + memory adapters** wrapping today's arrays and maps. `AlphaVyzeStore` delegates
   to them internally while staying synchronous where callers need it. The oracle stays green.
4. **Async ripple:** service methods become `async`. `server.ts` handlers and the Live tool
   executor `await` them, and the tests become `async`. The oracle and all existing tests stay
   green.
5. **Outbox in memory:** approve runs T1, then the inline dispatcher, then T2. Keep a
   compatibility response for `/execute` so the current UI keeps working. Add the §3a invariant
   tests.
6. **Delete `AlphaVyzeStore`,** leaving a thin facade only if the tests still need it.

## 8. What does not change

- `src/domain/*`: risk engine, state machines, fund graph, evidence guard, scenario kit, types.
- The P0 (200), P1 (10,000) and SC-01..SC-14 fixtures, and integer-paise arithmetic.
- API response shapes consumed by the React Command Center, and the 3D dashboard.
- Phase 1 security behaviour, with `tests/phase1-security.test.ts` as the regression net.

## 9. Open questions for review

1. `/api/actions/:id/execute`: retire it, so approval implies dispatch, or keep an explicit
   "dispatch" step that is still outbox-based? Retiring it is simpler and matches 4-eyes semantics.
2. Should the in-memory adapter enforce the per-tenant mutex, which serialises writes, so race
   behaviour matches Mongo transactions? Recommended: yes.
3. Document bytes: local disk in development and GCS or S3 later? This needs a storage decision
   before Phase 4.
