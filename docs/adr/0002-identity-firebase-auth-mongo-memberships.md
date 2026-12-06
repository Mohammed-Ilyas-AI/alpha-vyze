# ADR 0002 — Identity: Firebase Authentication + MongoDB-authorized memberships

- **Status:** Accepted — implemented in Phase 2 (2026-12-06) with an in-memory identity store and
  the Firebase Auth emulator. See `docs/phase2-3-identity-and-repository-seam.md`. Open: the real
  Firebase project (§5), user provisioning, and oversight read auditing (§6 item 4).
  Phase 4.1 (2026-12-06): memberships are unique per `(tenantId, userId)` with `roles[]`; the
  session carries `activeRole`, validated against the membership on every request;
  `POST /api/auth/active-membership { membershipId, role? }`. Phase 5: memberships, users and
  organizations are provisioned only by explicit `npm run db -- seed ...` commands when
  `PERSISTENCE=mongo` (`docs/db/README.md`).
- **Date:** 2026-12-06
- **Depends on:** ADR 0001 (MongoDB Atlas). **Blocks:** the Mongo persistence cut-over (ADR 0001 §7).
- **Replaces:** the Phase 1 interim demo sign-in (`server/auth/demoSession.ts`).

## 1. Context

Before Phase 1, identity was an unauthenticated `x-vyze-actor-id` header or `?actorId=` query,
defaulting to Analyst Asha. Anyone could act as Lawful Oversight (gap assessment D1).

Phase 1 contained this. Identity now comes **only** from an HMAC-signed, HttpOnly,
SameSite=Strict session cookie issued by the server. Headers and query strings are ignored.

The only way to get that cookie is a **demo sign-in**, which is a deliberate, bounded exception:

- it is unavailable whenever `NODE_ENV=production`, with no override;
- in development it can be turned off with `VYZE_DEMO_AUTH=disabled`;
- in production the API is therefore locked (every route except health and the scenario catalog
  returns 401) until this ADR is implemented.

Product direction (2026-12-06):

- **Firebase Authentication** is the initial identity provider.
- Organizations, memberships, tenant assignments and roles are **stored and authorized in
  MongoDB**.

## 2. Decision

### 2.1 Who does what

| Concern | Owner |
|---|---|
| Proving who the human is (credentials, MFA, password reset, federation) | Firebase Authentication |
| Which organizations and tenants the person belongs to, and with which roles | MongoDB `memberships` |
| Cross-tenant visibility (P1 federation, lawful oversight) | MongoDB `tenantAccessGrants` (explicit, expiring, audited) |
| Enforcing all of the above on every request, stream and socket | Express API + AsyncLocalStorage tenant context |

Firebase custom claims are **not** used as an authorization source. A claim can go stale for up to
an ID-token lifetime and cannot be revoked per tenant. If claims are ever set, they are a UI hint
only.

### 2.2 Sign-in and session flow

1. The browser signs in with the Firebase Web SDK, which returns a short-lived **ID token**.
2. The browser calls `POST /api/auth/session` with the ID token in the body. The endpoint is
   CSRF-protected by a double-submit token plus a same-origin `Origin` check.
3. The server:
   - verifies the token with `firebase-admin` `verifyIdToken(idToken, true)`, which checks
     signature, audience, issuer, expiry and revocation;
   - requires `auth_time` within the last 5 minutes (recent sign-in);
   - resolves `users` by `firebaseUid`. Unknown users get **no implicit access**: they need an
     invitation or a provisioning rule;
   - lists the user's **active** memberships;
   - creates a server session record in a `sessions` collection: `userId`, `firebaseUid`,
     `activeMembershipId`, `createdAt`, `expiresAt`, `revokedAt`, user agent, IP hash;
   - sets an HttpOnly, Secure, SameSite=Strict cookie holding an **opaque random session id**
     (not a JWT).
4. On each request, middleware loads the session, checks it is not expired or revoked, loads the
   active membership, and checks it is still active.
5. **Sensitive operations re-check revocation** with Firebase, cached for 60 seconds: financial
   action approval and execution, policy changes, and grant management.
6. `POST /api/auth/logout` revokes the server session. An admin "sign out everywhere" calls
   `revokeRefreshTokens` and revokes every server session for the user.

Why a server session rather than Firebase session cookies: revocation and the active membership
are then fully under our control in MongoDB. Firebase session cookies are an acceptable fallback
if we want fewer moving parts.

### 2.3 Tenant selection is not tenant authority

A user with several memberships may *choose* which tenant is active. That choice is **only a
request**.

- `POST /api/auth/active-membership { membershipId }` succeeds only if the membership belongs to
  the session's user and is active.
- The server stores the result on the session record.
- No request header, query parameter or body field ever sets `tenantId` for authorization.

This satisfies the protection rule: frontend selection never establishes authority.

### 2.4 Verified tenant context (AsyncLocalStorage)

After authentication, middleware runs the rest of the request inside:

```ts
interface RequestContext {
  requestId: string;
  userId: string;
  sessionId: string;
  membershipId: string;
  tenantId: TenantId;          // from the membership, never from input
  organizationId: string;
  roles: Role[];               // from the membership
  grants: TenantAccessGrant[]; // active, unexpired grants where this tenant is the grantee
}
```

Repositories (Phase 3) and the Mongoose tenant guard (ADR 0001) read **only** this context. There
is no context outside a request except `withSystemContext(reason, fn)`, which is reserved for seed
and migration scripts and audited.

### 2.5 Roles and grants

- **Membership roles:** `ANALYST`, `APPROVER`, `AUDITOR` (read-only), `TENANT_ADMIN` (policy,
  memberships, invitations).
- **Platform role:** `PLATFORM_ADMIN`, for org and tenant provisioning only. It confers **no
  tenant data access**.
- **`LAWFUL_OVERSIGHT` stops being a role.** It becomes a `tenantAccessGrant`:
  - scope `READ`;
  - a reference to the lawful request (e.g. the `LAWFUL_REQUEST_SIMULATED-…` id);
  - a grantor tenant admin and an expiry;
  - every read under it is audited in the grantor tenant.
- **P1 federation** (Velora viewing partner corridors) also becomes a grant: Northstar → Velora,
  scope `FEDERATED_READ`, field-limited.
- 4-eyes is unchanged: the approver must be a different **user** from the proposer, compared by
  `userId`, not display name.
- Recommended: the `APPROVER` role requires MFA (see §5 on cost).

### 2.6 Voice sessions

- `POST /api/voice/session` requires a session and issues a **one-time** ticket bound to
  `sessionId`, `userId` and `membershipId`. TTL drops from 5 minutes to **60 seconds**.
- The `/ws/live` upgrade must present both the ticket and the same session cookie. Phase 1 already
  enforces the principal binding, via the `authenticateUpgrade` hook.
- The upgrade also checks `Origin` against an allow-list, to stop cross-site WebSocket hijacking.
- The tenant, kill switch and quotas come from the membership's tenant (as in Phase 1).
- On session revocation the server closes the user's open Live sockets.

### 2.7 Replacing DEMO_ACTORS

- The six demo actors become **seeded `users` + `memberships` + grants**, created by an explicit
  seed script against the Firebase **Auth Emulator** (development and tests) or a dedicated demo
  Firebase project.
- `DEMO_ACTORS` stops being an authorization mechanism. It may remain as fixture data for
  narrative text only.
- The demo role switcher signs in as the corresponding seeded emulator account.
- `server/auth/demoSession.ts` and `/api/auth/demo-session` are deleted.

## 3. Options considered

| Option | Verdict |
|---|---|
| **Firebase Auth + Mongo authorization** | **Chosen** per product direction. Managed credentials and MFA, a good local emulator, and authorization stays in our database. |
| Firebase custom claims for roles | Rejected as an authority. Stale up to the token lifetime and not tenant-revocable. |
| Auth0 / Clerk / self-hosted OIDC | Viable later. The design in §2.2–2.4 is IdP-agnostic: only the token-verification step changes. |
| Keep the Phase 1 demo sign-in | Never acceptable in production; dev-only until Phase 2 lands. |

## 4. Consequences

- **New dependency:** `firebase-admin` on the server and `firebase` (Web SDK) on the client. The
  client change is limited to a sign-in screen and the session exchange, with **no redesign of the
  Command Center**.
- **New collections:** `users`, `memberships`, `tenantAccessGrants`, `sessions`, `invitations`.
- Testing needs the **Firebase Auth Emulator** (`firebase-tools`). It is a local npm install and
  free, but it is a download that needs your go-ahead.
- Configuration:
  - `FIREBASE_PROJECT_ID`;
  - service-account credentials through a secret manager or application default credentials,
    **never committed**;
  - `SESSION_SECRET` (already required in production by Phase 1).

## 5. Costs and approvals needed (nothing created yet)

- A Firebase project on the free Spark plan covers email/password, Google sign-in and the
  emulator.
- **MFA, SAML or enterprise OIDC, and blocking functions need Google Cloud Identity Platform,**
  which is billed per monthly active user above the free tier. This needs your explicit approval
  before enabling.
- Bank customers will expect SSO (SAML or OIDC) eventually. Plan that per organization.

## 6. Test plan (Phase 2 acceptance)

1. Every API route, SSE stream and WebSocket rejects a missing, expired, revoked or forged
   session. There is a route-table test that fails when a new route is added without an auth
   decision.
2. A valid Firebase token for a user with no membership gets 403 on every tenant route.
3. Switching active membership to one the user does not hold gets 403, and the session is
   unchanged.
4. Lawful-oversight reads succeed only under an unexpired grant and are audited in the grantor
   tenant. After expiry they get 403.
5. 4-eyes compares `userId`. The same human under two memberships cannot self-approve.
6. Voice tickets: 60-second TTL, single use, bound to the session, `Origin` enforced, sockets
   closed on revocation.
7. All Phase 1 regression tests (`tests/phase1-security.test.ts`) still pass after the auth swap.
