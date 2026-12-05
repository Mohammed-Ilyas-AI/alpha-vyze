# ALPHA VYZE — SaaS foundation gap assessment

> **Status update, 2026-12-06:** Phase 1 containment is done. D1–D6 and V1–V4 are fixed or
> mitigated; see `docs/phase1-security-containment.md`. Gemini Live voice is still **not
> configured and not tested end to end**. The findings below are kept as originally recorded.

- **Date:** 2026-12-06
- **Scope:** Does the existing application have a real, persistent MERN backend, and what is
  missing for a multi-tenant SaaS foundation? Includes the outstanding Gemini Live voice
  configuration.
- **Method:** source inspection, the existing test suite, read-only `GET`s against the dev server
  already running on :3000, and an in-process probe on a fresh `AlphaVyzeStore` (nothing in the
  running server was mutated).

## 1. Verdict

**No. ALPHA VYZE today is a well-built single-process demo, not a persistent SaaS backend.**

| Layer | Target | Actual (verified) |
|---|---|---|
| Runtime | Node.js 24 | ✅ `v24.18.0` |
| API | Express 5 | ✅ `express@5.3.0`, single `server.ts` with Zod-validated routes |
| Frontend | React 19 + Vite | ✅ React 19, Vite 8, Three.js dashboard |
| Language | TypeScript | ✅ `tsc --noEmit` clean (TypeScript 7) |
| **Database** | **MongoDB Atlas** | ❌ **None.** `mongoose@9.13.2` and `mongodb-memory-server@11.4.0` are installed but imported by **zero** source files. No connection code, no `MONGODB_URI`, no local `mongod`, no `.env.local`. |
| Persistence | Durable | ❌ All state is in arrays and maps on one `AlphaVyzeStore` instance. A restart loses everything. |
| Identity | Authenticated users | ❌ The actor is taken from an unauthenticated `x-vyze-actor-id` header or `?actorId=` query. It defaults to Analyst Asha. |
| AI | Gemini + ADK | ⚠️ `@google/genai` only. **No ADK dependency or code exists.** The specialist agents A01–A10 are hand-written orchestration in `store.ts`. |
| Voice | Gemini Live | ⚠️ Code present, **not configured**. Never exercised end-to-end (§5). |

Baseline health: **18/18 tests pass** (`npm test`) and the type-check is clean. The deterministic
domain layer (`src/domain/*`) is pure, well tested and database-agnostic. It is the part to protect.

## 2. Verified defects (reproduced, not inferred)

| # | Severity | Finding | Evidence |
|---|---|---|---|
| D1 | **Critical** | **Identity spoofing.** Any caller can claim any role, including `LAWFUL_OVERSIGHT`, by sending a header. | `GET /api/snapshot` with `x-vyze-actor-id: actor-lawful` returned `actor: LAWFUL_OVERSIGHT` on the running server. |
| D2 | **Critical** | **Cross-tenant write on risk policy.** `updateTenantPolicy` blocks only `AUDITOR`. There is one global policy (Velora's), so a **Northstar analyst** can change Velora's thresholds and the AI kill switch. | Probe: Northstar analyst `PATCH` → allowed; `policy.tenantId = tenant-velora-demo`; `aiKillSwitch false → true`. |
| D3 | **High** | **Any tenant can wipe every tenant's data, including the audit log.** `loadScenario` replaces all arrays and truncates `auditLogs`. That breaks the "immutable audit" claim. | Probe: Velora had 1 action and 2 audit entries; a Northstar analyst reloaded the scenario → 0 actions, 1 audit entry. |
| D4 | **High** | **Production start crashes.** `app.get('*', …)` is invalid in Express 5 (path-to-regexp v8), so `NODE_ENV=production` throws before `listen`. | `express@5.3.0`: `app.get('*')` → `Missing parameter name at index 1: *`. Fix: `app.get('/{*splat}', …)`. |
| D5 | Medium | One audit hash chain, one scenario, one stress run and one latency clock are shared **across all tenants**. | `server/store.ts` fields on the singleton. |
| D6 | Medium | `POST /api/voice/tts` and `GET /api/voice/status` need no actor at all, so anyone who can reach the server can spend Gemini TTS quota. | `server.ts` handlers. |
| D7 | Low | `@types/node@^22` against Node 24, and `npm start` runs `node server.ts` with native type stripping. Unverified for this codebase. | `package.json`. |

## 3. What already works and must be preserved

- Deterministic integer-paise risk engine; SC-11 negative control; masked-suffix collision
  separation in the fund graph.
- Six state machines (payment, case, action, customer verification, 4-eyes, reopen) with tests.
- Idempotent execution by `actionExecutionKey` (in memory) and 1M-event stress checkpoint/resume.
- Read-path tenant scoping: `getSnapshot`, `getCaseOrThrow`, action approve/reject/execute and
  document Q&A call `assertTenantAccess`. **Read isolation logic is sound. The problems are the
  spoofable identity feeding it (D1) and the global mutable state (D2, D3, D5).**
- Evidence guard: prompt-injection fencing, citation filter, audit hash function.
- Scenario fixtures (P0 Velora 200 txns, P1 3-bank 10k, SC-01..SC-14), the 3D Command Center and
  the Gemini fallbacks.

## 4. SaaS foundation gaps

Status is either **Missing** (nothing exists) or **Partial** (an in-memory shape exists that can be
ported). "Target" is the ADR 0001 design.

| Foundation | Status | Today | Target |
|---|---|---|---|
| Organization / tenant | Missing | `TenantId` is a hard-coded string union of 3 demo banks | `organizations`, `tenants` |
| Bank / institution | Partial | `SYNTHETIC_BANK_HUBS` constant | `institutions` per tenant (hub geo, connector config ref) |
| User / membership / role | Partial | `DEMO_ACTORS` map, one role per actor | `users` + `memberships(roles[])`; seed the demo actors |
| Cross-tenant access | Partial | Hard-coded `LAWFUL_OVERSIGHT` and Velora-federation bypass | Expiring, audited `tenantAccessGrants` |
| Authentication | Missing | None (D1) | IdP plus server-verified session (**ADR 0002, required**) |
| Transactions / alerts / cases | Partial | Tenant-tagged, in memory | Tenant-guarded collections, `unique(tenantId, dedupeKey)` etc. |
| Risk policies | Partial | **One global policy** (D2) | Versioned per-tenant `riskPolicies`, audited changes |
| Investigation runs + agent findings | Partial | Embedded `agentTasks` mutated in place on the case | `investigationRuns` + `agentFindings`, immutable per run |
| Action proposals / approvals / receipts | Partial | In memory; OCC via `revision` | Mongo transaction; `unique(tenantId, actionExecutionKey)` |
| Customer verification | Partial | Map keyed by caseId | `customerVerifications`, `unique(tenantId, caseId)` |
| Audit events | Partial | One global chain, truncated on reset (D3, D5) | Per-tenant append-only chain, no delete privilege |
| Scenario & replay metadata | Missing | Scenario state overwritten; stress checkpoint in memory | `scenarioRuns`, `replayCheckpoints` |
| Document storage | Partial | Buffers in a process `Map` | Object storage for bytes; metadata in Mongo |
| Realtime fan-out | Partial | In-process SSE | Change streams or pub/sub once there is more than one instance |
| Config / secrets | Partial | `.env.example` only; no `.env.local` | `MONGODB_URI`, `GEMINI_API_KEY`, session secret via secret manager |
| Rate limiting / quotas | Missing | None (D6) | Per-tenant AI budget persisted; route rate limits |
| Ops | Missing | No git repository, no CI, no migrations, no backup policy | Git + CI running tests and the type-check; index migrations; Atlas backups |

**Server-enforced tenant isolation design** (ADR 0001 §2):

- The tenant is resolved from the verified session's membership into `AsyncLocalStorage`.
- A Mongoose plugin injects `tenantId` into every query and **throws if it is absent**.
- Every index leads with `tenantId`.
- Integration tests assert that a query without context fails, and that an operator from tenant B
  gets a 403 or 404 on tenant A's IDs.
- Frontend filtering is never relied on.

## 5. Gemini Live voice: status

**Voice is NOT working and has not been tested end-to-end.** It is blocked at the first gate.

| Gate | Result | Notes |
|---|---|---|
| Server configuration | ❌ **Fails** | Running server: `availability: NOT_CONFIGURED`, `missingEnvVars: ["GEMINI_API_KEY"]`. There is no `.env.local`. |
| Model IDs | ⚠️ Unverified | `gemini-3.1-flash-live-preview`, `gemini-3.8-flash` and `gemini-3.1-flash-tts-preview` are code defaults. They differ from the original plan (`gemini-3.8-live`). Only a real `setupComplete` proves entitlement. |
| Microphone capture | ⚠️ Not tested | The code path exists: `getUserMedia`, AudioWorklet with a ScriptProcessor fallback, resampling to 16 kHz. The resampler is unit-tested. |
| Authenticated WebSocket | ⚠️ Partial | Single-use 5-minute ticket; `/ws/live` rejects missing or used tokens (tested). **But the ticket is issued to whoever the spoofable header claims (D1).** The token sits in the query string. |
| Real Gemini response | ❌ Not tested | Not possible without a key. |
| Playback | ⚠️ Not tested | Scheduled 24 kHz PCM playback exists. |
| Interruption | ⚠️ Likely defective | See V2. |

Code defects to fix **before** live testing:

- **V1: READY is faked.** A 1.5 s timer in `attachGeminiLiveProxy` sends `READY` even if Gemini
  never sent `setupComplete`. This contradicts the code's own comment ("never fakes READY"). It
  would show "armed" for a wrong model or entitlement. Remove it, or turn it into a timeout that
  reports `DEGRADED_TEXT_ONLY`.
- **V2: Manual interrupt does not stop the model.** On `{type:'interrupt'}` the server only echoes
  `interrupted` back; nothing goes to the Gemini session. The client stops the queued audio but
  then plays any later `audio` frames (`VoiceCommandDock.tsx`, the `msg.type === 'audio'` branch
  ignores `INTERRUPTED`). So the rest of the model's turn will probably resume playing. This is
  inferred from the code and needs a live test.
  - Fix: drop audio frames until the next turn starts.
  - Fix: on the server, end the upstream turn, or reconnect with session resumption.
  - Note: barge-in by speaking relies on Gemini's server-side voice activity detection, which does
    send `serverContent.interrupted`. That path may work.
- **V3:** Voice tools always act on `snap.cases[0]`, not the case the analyst has focused.
- **V4:** The kill switch is read from the global policy (D2), so another tenant can disable voice
  for Velora.

**Acceptance test before voice may be reported as working** (all on a real browser, with a real
key, and recorded):

1. `/api/voice/status` → `AVAILABLE`.
2. Arm Voice → the browser microphone prompt appears and the RMS meter moves.
3. The WebSocket upgrades with a ticket, and a reused ticket is rejected with close code 4401.
4. The server logs a genuine `setupComplete`, after V1 is fixed.
5. A spoken English question gets input and output transcripts and audible 24 kHz playback.
   Repeat in Tamil.
6. A tool call (`lookup_transaction`) returns grounded data.
7. Speaking over the model stops playback within about 300 ms, and no stale audio resumes.
   The Interrupt button does the same.
8. Disarm closes the upstream session, with no leaked sessions in the server log.

**Owner actions:**

- Put `GEMINI_API_KEY` in `.env.local`, server-side only, then restart the dev server.
- Confirm which Live model ID your key is entitled to.

## 6. Recommended next steps, in order

1. **Approve ADR 0001.** Decide whether the `mongod` test-binary download (about 100 MB+, by
   `mongodb-memory-server`) is OK, or whether tests should point at an Atlas dev cluster that you
   provision.
2. **Draft ADR 0002 (identity & session):** pick the IdP. This blocks real isolation.
3. **Quick fixes**, each small and independently testable:
   - D2: assert the actor's tenant on policy updates.
   - D3: make scenario loads tenant-scoped and audit append-only.
   - D4: Express 5 wildcard route.
   - V1: remove the fake READY.
   - V2: drop post-interrupt audio.
4. **Repository seam:** in-memory implementation first, all tests green.
5. **Mongo schemas, tenant-guard plugin and integration tests**, then the async ripple, then
   `PERSISTENCE=mongo`.
6. **Gemini Live acceptance test** (§5) once the key is present.
7. **Decide whether ADK is actually wanted.** If yes, it needs its own ADR. Today there is none.

No new dashboard page has been started, per instruction.
