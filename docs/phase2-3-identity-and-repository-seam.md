# Phase 2 + Phase 3 — Identity and repository seam (implementation report)

- **Date:** 2026-12-06
- **Branch:** `phase-2-3/identity-and-repository-seam`
- **Implements:** ADR 0002 (identity) and `docs/repository-seam-design.md` (Phase 3), on
  in-memory adapters. MongoDB persistence has **not** started (Phase 4).

## 1. What changed

### Identity (Phase 2)

| Concern | Implementation |
|---|---|
| Who the human is | Firebase Web SDK signs in (email/password). The browser sends a fresh ID token once to `POST /api/auth/session`. `firebase-admin` verifies signature, audience, issuer, expiry and refresh-token revocation (`server/identity/identityVerifier.ts`). |
| Recent sign-in | A session is only created when `auth_time` is within 300 s. |
| What they may do | `users`, `memberships` and `tenantAccessGrants` in the identity store (`server/identity/identityStore.ts`, in-memory now). Firebase custom claims are never read. A verified user with no active membership gets `403 NO_ACCESS`. |
| Session | Opaque 256-bit random cookie `vyze_session`; only its SHA-256 is stored. `HttpOnly; Secure; SameSite=Strict; Path=/`. Lifetime 8 h, idle timeout 2 h (`server/identity/sessionService.ts`). |
| CSRF | Double submit: readable `vyze_csrf` cookie + `x-vyze-csrf` header. Once signed in, the value must also equal the session's own token. The token rotates on sign-in and on membership change. |
| Origin | Unsafe methods and the `/ws/live` upgrade need an `Origin` (or `Referer`) equal to the request host or listed in `VYZE_ALLOWED_ORIGINS`. |
| Request context | Every authenticated route runs inside `runWithContext(verifiedUserContext)` (AsyncLocalStorage). Repositories and services throw `TenantContextMissingError` without it. |
| Tenant selection | `POST /api/auth/active-membership` is a request; only the user's own ACTIVE membership is accepted (`403 MEMBERSHIP_FORBIDDEN`). Switching ends the session's SSE streams and Live sockets. |
| Roles | Server-enforced from the membership; 4-eyes compares the canonical `userId`. |
| Lawful oversight | Needs an unexpired grant on its membership (`403 OVERSIGHT_GRANT_EXPIRED`); read-only everywhere except document Q&A. |
| Sensitive operations | Approve, execute and policy change re-check the identity provider (disabled user / refresh tokens revoked), cached 60 s, fail closed: the session is revoked and the request gets `401`. |
| Revocation | `POST /api/auth/logout`, `POST /api/auth/revoke-all` (all sessions + Firebase refresh tokens). Revocation closes SSE streams and Live sockets bound to the session. |
| Voice | Tickets live 60 s (`VYZE_VOICE_TICKET_TTL_MS`), are single use and are bound to the session and membership. The upgrade must present the same session cookie and an allowed Origin. Every Live prompt and tool call re-resolves the session and runs inside its context. |
| Route table | `server/app.ts` declares every API route once with `public`, `session` or `session+fresh`. `tests/phase2-3-identity-and-seam.test.ts` fails if a registered route has no decision, or if the public or fresh sets change. |
| Removed | `server/auth/demoSession.ts` and `POST /api/auth/demo-session`. |

**Public routes (no session):** `GET /api/health`, `GET /api/actors`, `GET /api/auth/config`,
`POST /api/auth/session`, `POST /api/auth/logout`. The two POSTs still need an allowed Origin and
the pre-session CSRF pair.

### Development identities

`npm run dev:auth` starts the Firebase Auth **emulator** (`127.0.0.1:9099`, project
`demo-alpha-vyze`; no Java needed for Auth only). The server seeds seven demo accounts there and
in the membership store (`server/identity/devIdentitySeed.ts`):

| userId | Email | Memberships |
|---|---|---|
| usr_asha | asha.nair@velora.demo | Velora ANALYST |
| usr_vikram | vikram.menon@velora.demo | Velora APPROVER |
| usr_meera | meera.krishnan@velora.demo | Velora AUDITOR |
| usr_priya | priya.subramani@northstar.demo | Northstar ANALYST |
| usr_devon | devon.rao@orbis.demo | Orbis ANALYST |
| usr_jco | oversight@jco.demo | Velora LAWFUL_OVERSIGHT + 30-day READ grant |
| usr_ravi | ravi.iyer@velora.demo | Velora ANALYST **and** Velora APPROVER (4-eyes proof) |

The demo password works only against the emulator. Emulator mode is refused when
`NODE_ENV=production`, and it requires a `demo-*` project id. In emulator mode the app signs in
Asha automatically on first load (the previous demo behaviour). The persona switcher signs in as
another demo account; after an explicit **Sign out**, the sign-in panel is shown instead.

### Repository seam (Phase 3)

- `server/repositories/types.ts`: async repository interfaces.
- `server/persistence/memory/*`: in-memory adapters with deep-frozen documents, per-tenant hash-chained audit,
  `MemoryUnitOfWork` (per-tenant mutex, rollback journal, after-commit effects, deferred
  denial audits) and the write guard (a user transaction writes only its own tenant).
- `server/persistence/tenantGuard.ts`: read scope (P0 / P1 / grants).
- `server/services/*`: orchestration moved out of the 2,200-line store, split into access, scenario, case, action, outbox
  dispatcher, customer, document, policy, brief, stress and read-model services.
- `server/connectors/mockBankConnector.ts`: idempotent by execution key, with fault injection.
- `server/realtime/realtimeHub.ts`: tenant-filtered SSE fan-out, bound to sessions; oversight
  clients receive only tenants their grant currently covers.
- `server/storage/objectStorage.ts`: `LocalFsObjectStorage` (`.data/objects`, git-ignored, path
  traversal safe) and `MemoryObjectStorage`.
- `server/store.ts`: an async compatibility facade over the services (kept for tests and the
  golden oracle).
- Financial execution: approval (T1) writes proposal APPROVED + execution request + outbox
  record + audit atomically. Only the dispatcher calls the bank, in a system context. Timeouts
  are reconciled by lookup with the same key. After 3 unknown outcomes the request goes to
  `MANUAL_REVIEW`. Legacy `POST /api/actions/:id/execute` reports the dispatcher's outcome and
  never bypasses it.

## 2. Behaviour changes (intentional)

1. **Cross-tenant writes are read-only:** for example, Velora acting on a Northstar case in P1 now gets
   `403 TENANT_WRITE_FORBIDDEN` (it could before).
2. **Lawful oversight** can no longer read tenants outside its permitted scope. It is read-only
   except document Q&A.
3. **Northstar in P1:** investigation counts only transactions Northstar can read.
4. **Stress replay** moves a duplicated sampled transaction instead of duplicating it.
5. **Policy change** commits first; deterministic re-evaluation runs in a separate system
   transaction.
6. **Shift briefs** are per tenant. Execution updates only the proposal tenant's brief; this fixes a
   cross-tenant leak of the global brief.
7. **Reading another bank's policy** is denied by the read scope.
8. **Approve** requires the APPROVER role, checked after the 4-eyes assertion. **Reject** is allowed for an
   APPROVER or the proposer.
9. **Voice commands** from auditors or lawful oversight never start investigations or propose
   actions (previously only auditors were excluded).
10. **Unknown `/api/*` paths** return a 404 JSON response instead of the SPA shell.
11. **Errors with no domain meaning** return `INTERNAL_ERROR` with a generic message (no
    internal error text is leaked).

The golden fixture oracle (`tests/golden/fixture-oracle.json`) is **unchanged**. P0, P1,
SC-01..SC-14 and the lifecycle outputs are byte-identical after volatile fields are removed.

## 3. Verification (checks that ran)

| Check | Result |
|---|---|
| `npm run lint` (TypeScript) | clean |
| `npx tsx --test tests/*.test.ts` | **44 / 44 pass** (domain 10, golden oracle 1, Phase 1 security 11, Phase 2/3 14, voice and dashboard 8) |
| `npm run build` | passes; Firebase SDK is split into lazy chunks |
| Browser, emulator on 9099 + server on 3107 (Chromium, Playwright) | auto sign-in as Asha through the Auth emulator; cookies `vyze_session` HttpOnly+Secure+Strict, `vyze_csrf` Secure+Strict; header spoof ignored; POST without CSRF → 403; persona switch to Northstar; Ravi's membership switcher → APPROVER; sign out → 401 + sign-in panel; wrong password shows an error; email/password sign-in as Vikram. Command Center (3D map, KPIs, alerts) renders unchanged. |

Not tested: **Gemini Live** end to end. No `GEMINI_API_KEY` is configured; tests cover only the
NOT_CONFIGURED gate, ticket binding and Origin. The **real Firebase project** mode has not run
either: no project was created.

## 4. Configuration

| Variable | Meaning |
|---|---|
| `VYZE_IDENTITY_MODE` | `emulator` (default outside production) or `firebase` (default in production). |
| `FIREBASE_AUTH_EMULATOR_HOST` | Emulator host, default `127.0.0.1:9099`. Must be unset in `firebase` mode. |
| `FIREBASE_PROJECT_ID` | Emulator: a `demo-*` id (default `demo-alpha-vyze`). Firebase mode: the real project id. |
| `FIREBASE_WEB_API_KEY`, `FIREBASE_AUTH_DOMAIN` | Firebase mode: public Web SDK config. |
| `VYZE_ALLOWED_ORIGINS` | Extra allowed origins (comma separated) behind a proxy. |
| `VYZE_VOICE_TICKET_TTL_MS` | Voice ticket lifetime (default 60000, minimum 1000). |

Firebase mode also needs Application Default Credentials for `getUser` and
`revokeRefreshTokens` (a service account in Cloud Run). Never commit key files.

## 5. Remaining decisions

1. **Firebase project:** create one (Spark plan, email/password only; no paid Identity Platform
   features) and decide on providers. The approval from ADR 0002 §5 is still pending.
2. **User provisioning:** how real users and memberships get into the store (an invitation flow,
   or an admin seed). Today only emulator mode seeds identities; firebase mode starts with an empty store.
3. **Oversight read auditing:** ADR 0002 test-plan item 4 says oversight reads are audited in the
   grantor tenant. This is **not implemented**: reads are scope-checked but not audited. Decide the
   granularity (per session, per case, or per snapshot).
4. **Session store:** sessions are in memory, so a server restart signs everyone out, and the
   store does not support more than one instance. Phase 4 moves sessions to MongoDB with a TTL index.
5. **Persona labels:** the existing profile menu labels personas by role and bank, so Asha and
   Ravi both read "FRAUD ANALYST · Velora". Showing names would change the menu design, so it was
   left as is.

## 6. Risks

- **Emulator tokens are unsigned.** The safeguards are the production refusal, the `demo-*` project
  check and the `FIREBASE_AUTH_EMULATOR_HOST` refusal in firebase mode. A misconfigured
  non-production deployment that is reachable from the internet would still accept emulator
  sign-ins, so never expose a dev/emulator server publicly.
- **`Secure` cookies on plain HTTP** work on `localhost` in Chromium and Firefox. Other hosts need
  HTTPS.
- **Policy reads** in the policies repository are scope-checked, but the policy *service* takes a
  tenant id. Routes always pass the caller's own tenant; new callers must do the same.
- **The dispatcher is in-process.** A crash between T1 and dispatch leaves a PENDING outbox record
  that is only picked up by the next `kick()`/`drain()`, because there is no periodic sweep yet.
  Phase 4 adds the sweep with lease expiry.
- **Global module state.** Voice tickets and Live socket registries are process-local, as are the
  quotas. They need shared storage before running more than one instance.
