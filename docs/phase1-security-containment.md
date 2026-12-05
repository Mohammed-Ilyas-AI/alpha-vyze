# Phase 1 — Security containment: delivery report

- **Date:** 2026-12-06
- **Scope:** the items listed under PHASE 1 in the SaaS foundation execution directive.
- **Result:**
  - 29/29 tests pass: the 18 existing tests unchanged, plus 11 new tests in
    `tests/phase1-security.test.ts`;
  - `tsc --noEmit` is clean;
  - `vite build` succeeds (the existing >500 kB chunk warning is unchanged);
  - production start was verified end to end.

## 1. What changed

| Directive item | Change | Verified by |
|---|---|---|
| Remove unauthenticated header/query identity | `x-vyze-actor-id` and `?actorId=` are no longer read anywhere. Identity comes only from an HMAC-signed, HttpOnly, SameSite=Strict session cookie (`server/auth/demoSession.ts`). The silent default-to-Asha fallback (`resolveActor`) is deleted. Unauthenticated calls get 401. | Unit tests: spoof, tamper, forgery, expiry, unknown principal. Live server: a header or query claiming `actor-lawful` gets 401; with an Asha cookie plus a lawful header the actor is still `ANALYST`. |
| Fix cross-tenant policy writes | One policy **per tenant**. `updateTenantPolicy` targets only `actor.tenantId`; a smuggled `tenantId` is ignored; Auditor and Lawful Oversight are read-only. The risk engine evaluates each transaction with its own tenant's policy (default values are unchanged, so outcomes are unchanged). | Test D2. Live server: a Northstar `PATCH` changes only Northstar; Velora's kill switch stays `false`. |
| Make scenario reload tenant-scoped | Scenario load, inject and stress start/resume require ANALYST or APPROVER **of the owning tenant** (Velora for every current fixture). Partner, auditor and oversight operators get 403 `SCENARIO_CONTROL_FORBIDDEN`, and the denial is audited in their own tenant. | Test D3. Live server: a Northstar reset gets 403. |
| Preserve audit history across scenario runs | The audit log is never cleared. Each load appends `SCENARIO_LOADED` tagged `[RUN-nnnn]`. Hash chains are now **per tenant** (seq and prevHash per tenant, ids unique globally). | Test D3 (pre-reload entry survives three reloads; every tenant chain re-verifies). Live: Velora audit count 1 → 3 after two reloads. |
| Fix Express 5 production route | `app.get('*')` → `app.get('/{*splat}')`. | Test D4. Live production server starts and serves `/investigate/case/1` → 200 HTML. |
| Remove false Gemini READY timer | The 1.5-second fake READY is deleted. READY is sent only on Gemini's genuine `setupComplete`; otherwise, after `VYZE_LIVE_SETUP_TIMEOUT_MS` (default 10 s), the client gets `DEGRADED_TEXT_ONLY` / `SETUP_TIMEOUT` and the socket closes. SDK 3.6.1 was confirmed to deliver `setupComplete` to `onmessage`. | Code + SDK inspection. **Not tested against real Gemini** (no key). |
| Repair manual interruption / stale audio | Server: after a manual interrupt it stops forwarding the rest of that model turn's audio and transcripts until `turnComplete`, a Gemini-side `interrupted`, or new user input. Client: drops audio frames after a manual interrupt until the same boundaries. Interrupt messages now carry `source: manual` or `source: model`. | Typecheck only. **Needs the live acceptance test.** |
| Fix voice tool active-case selection | `resolveFocusCase` picks the explicit case, else the analyst's focused case, else the first visible case, always within readable tenants. The dock sends the focused case on arm and on change (`{type:'focus'}`). The Live tools, `/api/voice/command` and the Live system prompt all use it. | Test V3 (cross-tenant focus cannot resolve a foreign case). |
| Tenant-scoped voice policy and TTS quotas | Voice status, session and kill switch come from the actor's own tenant policy. TTS: 20 per tenant per minute (`VYZE_TTS_PER_TENANT_PER_MIN`). Live session tickets: 10 per tenant per minute (`VYZE_LIVE_SESSIONS_PER_TENANT_PER_MIN`). Both return 429. `/api/voice/tts` and `/api/voice/status` now require a session. | Test D6. Live: Northstar kill switch → `AI_KILL_SWITCH` for Northstar only; Velora stays `NOT_CONFIGURED`. |
| *(extra)* Tenant-scoped shift briefs | A refreshed brief is stored per tenant; the "executed holds" count uses only the actor's visible receipts. | Test D5. |
| *(extra)* Voice ticket binding | `/ws/live` requires the ticket **and** the same signed-in principal's cookie; a stolen ticket gets close code 4401. | WS test. |

## 2. Files modified

**Server**
- `server.ts`
  - session-only identity;
  - `/api/auth/demo-session`, `/api/auth/session`, `/api/auth/logout`;
  - authenticated voice routes, tenant policy, quotas and focus case;
  - Express 5 route;
  - configurable `PORT` (default 3000).
- `server/store.ts`
  - per-tenant policies;
  - per-tenant append-only audit chains;
  - scenario-control gate;
  - `resolveFocusCase`;
  - tenant-scoped briefs;
  - `resolveActor` removed.
- `server/geminiService.ts`
  - ticket carries `focusCaseId`;
  - `authenticateUpgrade` binding;
  - setup timeout replaces the fake READY;
  - manual-interrupt drop;
  - focus messages.
- **New** `server/auth/demoSession.ts`: signed session cookies and the demo sign-in gate.
- **New** `server/quota.ts`: sliding-window tenant quotas.

**Client** (no visual or design changes)
- `src/api/client.ts`: session sign-in replaces the actor header; one automatic re-sign-in on 401.
- `src/App.tsx`: SSE uses the cookie, with re-auth and reconnect; passes `activeCaseId` to the
  voice dock.
- `src/components/VoiceCommandDock.tsx`: focus messages; stale-audio drop after a manual
  interrupt.
- `src/components/AdminSurface.tsx`: export links no longer carry `?actorId=`.

**Tests and docs**
- **New** `tests/phase1-security.test.ts` (11 tests).
- `docs/adr/0001-…` (rev. 2: outbox and tenant guard).
- **New** `docs/adr/0002-…`.
- **New** `docs/repository-seam-design.md`.
- This report.

Untouched: `src/domain/*` (risk engine, state machines, fund graph, evidence guard, scenario kit,
types), all fixtures, and the 3D Command Center.

## 3. Browser verification

A headless Chromium run against a fresh dev instance:

- The page signs in through `/api/auth/demo-session` and receives an HttpOnly cookie.
- Snapshot, graph and stream requests all return 200, and **no request carries an actor id**.
- The dashboard renders as before.
- Switching to the Northstar operator through the profile menu re-signs in and shows an isolated
  Northstar workspace.
- The only page error was the Vite HMR socket, caused by the test instance sharing the dev
  server's HMR port.

## 4. Remaining risks (honest list)

1. **The demo sign-in is still "frontend selection establishes identity".**
   - It is disabled in production with no override, and can be disabled in development with
     `VYZE_DEMO_AUTH=disabled`.
   - It is an explicit, bounded exception to the protection rule until Phase 2 (Firebase).
   - Production is locked (401) until then.
2. **The P1 scenario rewrites the synthetic partner fixtures** of Northstar and Orbis when a
   Velora operator loads it. Scenario loads also still replace workspace state (cases, actions,
   receipts). Only the audit log is preserved. Real per-tenant scenario runs are Phase 4.
3. **These remain process-global:** `activeScenarioId`, the stress run, and the latency clocks.
4. **Everything is still in memory.** A restart loses audit history, and the development session
   secret rotates (the client re-signs in automatically).
5. **Quotas are in-process.** Gemini *text* calls have no tenant quota:
   - `/api/voice/command` intent parsing;
   - document analysis and Q&A;
   - briefs.

   Investigations do keep their existing per-case budget.
6. **CSRF relies on `SameSite=Strict`.** There is no `Origin` check or CSRF token yet (planned in
   ADR 0002).
7. **There is no HTTP-level automated route test.** `server.ts` starts listening on import, so
   the route checks above were manual `curl` and browser probes. Phase 3 should export
   `createApp()` and add a route-table auth test.
8. **After a manual interrupt, Gemini may keep generating upstream.** We stop forwarding it, but
   the cost is still incurred and the model's context includes the unheard text.

## 5. Gemini Live voice status: NOT working, NOT tested end to end

- The server still reports `NOT_CONFIGURED`: there is no `GEMINI_API_KEY` in `.env.local`.
- Microphone capture, a real Gemini response, playback and interruption have **not** been
  exercised against Gemini.
- The eight-step acceptance test in `docs/saas-foundation-gap-assessment.md` §5 remains the gate.

## 6. Operational notes

- Your running dev server (port 3000) still runs the **old** code. Restart it to pick up
  Phase 1.
- After restarting, the browser signs in automatically as the selected demo operator.
- Production now requires `SESSION_SECRET` (at least 32 characters). Demo sign-in is off there,
  so the API stays at 401 until Phase 2.
- Pre-change copies of all modified sources are in the session scratchpad. The project still has
  **no git repository**; initialising one before Phase 2 is strongly recommended.
