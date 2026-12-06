/**
 * Phase 2 (identity) + Phase 3 (repository seam) acceptance tests.
 *
 * Identity: route auth table, CSRF + Origin, membership selection, cross-tenant denial over HTTP,
 *   canonical-userId 4-eyes, sensitive re-check, revocation (logout / sign-out-everywhere / SSE),
 *   oversight grant expiry, voice ticket TTL.
 * Seam: missing tenant context throws, unit-of-work rollback, denial audits survive rollback,
 *   transactional outbox invariants (atomic T1, fault injection, no duplicate application,
 *   MANUAL_REVIEW), legacy /execute is a status adapter.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { runWithContext, TenantContextMissingError, withSystemContext } from '../server/context/requestContext.ts';
import { issueVoiceSessionToken, validateVoiceSessionToken } from '../server/geminiService.ts';
import { DEMO_ACTORS, fixtureContextFor } from '../server/store.ts';
import { createServices } from '../server/services/index.ts';
import { SYSTEM_ACTOR } from '../server/context/requestContext.ts';
import type { ActorContext } from '../src/domain/types.ts';
import { cookieFrom, createTestStack, type Jar, type TestStack } from './helpers/stack.ts';

const asha = DEMO_ACTORS['actor-asha'];
const vikram = DEMO_ACTORS['actor-vikram'];

const EXPECTED_PUBLIC = new Set([
  'GET /api/health',
  'GET /api/health/ready',
  'GET /api/actors',
  'GET /api/auth/config',
  'POST /api/auth/session',
  'POST /api/auth/logout',
]);
const EXPECTED_FRESH = new Set([
  'POST /api/actions/:actionId/approve',
  'POST /api/actions/:actionId/execute',
  'PATCH /api/admin/policy',
]);

async function withStack(fn: (stack: TestStack) => Promise<void>, opts?: Parameters<typeof createTestStack>[0]) {
  const stack = await createTestStack(opts);
  try {
    await fn(stack);
  } finally {
    await stack.close();
  }
}

type Snap = {
  cases: Array<{ id: string; tenantId: string }>;
  actions: Array<{ id: string; status: string; revision: number }>;
  actor: { actorId: string; role: string; tenantId: string };
};

// ------------------------------------------------------------------ route table

test('Route table: every API route has an explicit auth decision and the Express router matches the table', async () => {
  await withStack(async (stack) => {
    const decided = new Set(stack.routeDecisions.map((r) => `${r.method} ${r.path}`));
    // Every route registered on the Express router under /api is in the decision table.
    const stackLayers = (stack.app as unknown as { router: { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> } }).router.stack;
    const registered: string[] = [];
    for (const layer of stackLayers) {
      if (!layer.route || !layer.route.path.startsWith('/api')) continue;
      for (const m of Object.keys(layer.route.methods)) registered.push(`${m.toUpperCase()} ${layer.route.path}`);
    }
    assert.ok(registered.length >= 30, `expected the full API surface, got ${registered.length}`);
    for (const r of registered) assert.ok(decided.has(r), `route ${r} has no auth decision`);

    for (const r of stack.routeDecisions) {
      const id = `${r.method} ${r.path}`;
      assert.ok(['public', 'session', 'session+fresh'].includes(r.auth), `${id}: unknown decision ${r.auth}`);
      assert.equal(r.auth === 'public', EXPECTED_PUBLIC.has(id), `${id}: public decision changed`);
      assert.equal(r.auth === 'session+fresh', EXPECTED_FRESH.has(id), `${id}: fresh-identity decision changed`);
    }

    // Every non-public route refuses an anonymous request with 401 (before any handler runs).
    for (const r of stack.routeDecisions.filter((d) => d.auth !== 'public')) {
      const path = r.path.replace(':caseId', 'CASE-V-001').replace(':actionId', 'ACT-1').replace(':docId', 'DOC-1');
      const res = await stack.req(r.method, path, { body: r.method === 'GET' ? undefined : {} });
      assert.equal(res.status, 401, `${r.method} ${path} must require a session`);
      await res.body?.cancel();
    }
    const unknown = await stack.json('GET', '/api/does-not-exist');
    assert.equal(unknown.status, 404);
  });
});

// ------------------------------------------------------------------ CSRF + Origin

test('CSRF and Origin: unsafe requests need an allowed Origin and the session-bound CSRF token', async () => {
  await withStack(async (stack) => {
    const jar = await stack.signIn('usr_asha');
    const snap = (await stack.json<Snap>('GET', '/api/snapshot', { jar })).body;
    const caseId = snap.cases[0].id;
    const body = { caseId, actionType: 'ESCALATE_TIER2', rationale: 'csrf probe rationale' };

    const noHeader = await stack.json('POST', '/api/actions/propose', { jar, body, csrf: null });
    assert.equal(noHeader.status, 403);
    assert.equal(noHeader.body.error, 'CSRF_REJECTED');

    // Attacker-planted cookie + matching header, but not the session's token.
    const planted = 'p'.repeat(32);
    const plantedRes = await stack.json('POST', '/api/actions/propose', {
      jar: { ...jar, csrf: planted },
      body,
    });
    assert.equal(plantedRes.status, 403);
    assert.equal(plantedRes.body.error, 'CSRF_REJECTED');

    const crossSite = await stack.json('POST', '/api/actions/propose', { jar, body, origin: 'https://evil.example' });
    assert.equal(crossSite.status, 403);
    assert.equal(crossSite.body.error, 'ORIGIN_FORBIDDEN');
    const noOrigin = await stack.json('POST', '/api/actions/propose', { jar, body, origin: null });
    assert.equal(noOrigin.status, 403);
    assert.equal(noOrigin.body.error, 'ORIGIN_FORBIDDEN');

    // Sign-in itself needs the pre-session double-submit pair.
    const signInNoCsrf = await stack.json('POST', '/api/auth/session', { body: { idToken: 'x'.repeat(40) } });
    assert.equal(signInNoCsrf.status, 403);

    const ok = await stack.json('POST', '/api/actions/propose', { jar, body });
    assert.equal(ok.status, 201);

    // Reads are not CSRF-gated (no side effects).
    assert.equal((await stack.req('GET', '/api/snapshot', { jar, csrf: null, origin: null })).status, 200);
  });
});

// ------------------------------------------------------------------ memberships

test('Membership selection: only your own active membership; switching rotates CSRF and re-scopes the actor', async () => {
  await withStack(async (stack) => {
    const priya = await stack.signIn('usr_priya');
    const steal = await stack.json('POST', '/api/auth/active-membership', {
      jar: priya,
      body: { membershipId: 'mem_vikram_velora' },
    });
    assert.equal(steal.status, 403);
    assert.equal(steal.body.error, 'MEMBERSHIP_FORBIDDEN');
    const bogus = await stack.json('POST', '/api/auth/active-membership', { jar: priya, body: { membershipId: 'mem_nope' } });
    assert.equal(bogus.status, 403);
    const me = await stack.json<Snap>('GET', '/api/snapshot', { jar: priya });
    assert.equal(me.body.actor.tenantId, 'tenant-northstar-demo', 'failed selection changes nothing');

    const ravi = await stack.signIn('usr_ravi');
    const summary = await stack.json<{
      memberships: Array<{ membershipId: string; role: string; active: boolean }>;
      actor: { role: string };
    }>('GET', '/api/auth/session', { jar: ravi });
    // ADR 0002: one membership per (tenant, user) holding both roles; the switcher lists each role.
    assert.deepEqual(
      summary.body.memberships.map((m) => `${m.membershipId}:${m.role}:${m.active}`),
      ['mem_ravi_velora:ANALYST:true', 'mem_ravi_velora:APPROVER:false']
    );
    assert.equal(summary.body.actor.role, 'ANALYST');

    // A role the membership does not grant is refused and changes nothing.
    const notGranted = await stack.json('POST', '/api/auth/active-membership', {
      jar: ravi,
      body: { membershipId: 'mem_ravi_velora', role: 'AUDITOR' },
    });
    assert.equal(notGranted.status, 403);
    assert.equal(notGranted.body.error, 'ROLE_NOT_IN_MEMBERSHIP');
    // Unknown fields (e.g. a smuggled tenantId) are rejected outright.
    const smuggled = await stack.json('POST', '/api/auth/active-membership', {
      jar: ravi,
      body: { membershipId: 'mem_ravi_velora', role: 'APPROVER', tenantId: 'tenant-orbis-demo' },
    });
    assert.equal(smuggled.status, 400);

    const sw = await stack.req('POST', '/api/auth/active-membership', {
      jar: ravi,
      body: { membershipId: 'mem_ravi_velora', role: 'APPROVER' },
    });
    assert.equal(sw.status, 200);
    const newCsrf = cookieFrom(sw, 'vyze_csrf') as string;
    assert.ok(newCsrf && newCsrf !== ravi.csrf, 'CSRF token rotates on membership change');
    const after = (await sw.json()) as { actor: { role: string; actorId: string; tenantId: string } };
    assert.equal(after.actor.role, 'APPROVER');
    assert.equal(after.actor.actorId, 'usr_ravi', 'the canonical userId is unchanged across roles');
    assert.equal(after.actor.tenantId, 'tenant-velora-demo');

    // The old CSRF token no longer works.
    const stale = await stack.json('POST', '/api/brief', { jar: ravi, body: {} });
    assert.equal(stale.status, 403);
    const fresh = await stack.json('POST', '/api/brief', { jar: { ...ravi, csrf: newCsrf }, body: {} });
    assert.equal(fresh.status, 200);
  });
});

// ------------------------------------------------------------------ cross-tenant

test('Cross-tenant access is denied over HTTP for reads, writes and bank scope', async () => {
  await withStack(async (stack) => {
    const asha = await stack.signIn('usr_asha');
    const veloraCase = (await stack.json<Snap>('GET', '/api/snapshot', { jar: asha })).body.cases[0].id;

    const priya = await stack.signIn('usr_priya');
    const read = await stack.json('GET', `/api/cases/${veloraCase}`, { jar: priya });
    assert.equal(read.status, 403);
    const scope = await stack.json('GET', '/api/snapshot?bankScope=tenant-velora-demo', { jar: priya });
    assert.equal(scope.status, 403);
    const write = await stack.json('POST', '/api/actions/propose', {
      jar: priya,
      body: { caseId: veloraCase, actionType: 'HOLD_PAYMENT', rationale: 'cross-tenant write attempt' },
    });
    assert.equal(write.status, 403);
    const status = await stack.json('PATCH', `/api/cases/${veloraCase}/status`, { jar: priya, body: { status: 'CLOSED' } });
    assert.equal(status.status, 403);

    // P1 federation: Velora can READ Northstar's case, but cross-tenant writes are read-only.
    const load = await stack.json('POST', '/api/scenarios/run', { jar: asha, body: { scenarioId: 'cross-bank-10k' } });
    assert.equal(load.status, 200);
    const cases = (await stack.json<Snap>('GET', '/api/snapshot', { jar: asha })).body.cases;
    const nsCase = cases.find((c) => c.tenantId === 'tenant-northstar-demo');
    assert.ok(nsCase, 'Velora sees the partner-attested Northstar case in P1');
    assert.equal((await stack.req('GET', `/api/cases/${nsCase.id}`, { jar: asha })).status, 200);
    const nsWrite = await stack.json('POST', '/api/actions/propose', {
      jar: asha,
      body: { caseId: nsCase.id, actionType: 'ESCALATE_TIER2', rationale: 'velora acting on northstar case' },
    });
    assert.equal(nsWrite.status, 403);
    assert.equal(nsWrite.body.error, 'TENANT_WRITE_FORBIDDEN');

    // Devon (Orbis) never sees Velora data, even in P1.
    const devon = await stack.signIn('usr_devon');
    const devonSnap = (await stack.json<Snap>('GET', '/api/snapshot', { jar: devon })).body;
    assert.ok(devonSnap.cases.every((c) => c.tenantId === 'tenant-orbis-demo'));
  });
});

// ------------------------------------------------------------------ 4-eyes

test('4-eyes compares the canonical userId: one human cannot approve their own proposal from another role', async () => {
  await withStack(async (stack) => {
    const raviAnalyst = await stack.signIn('usr_ravi');
    const caseId = (await stack.json<Snap>('GET', '/api/snapshot', { jar: raviAnalyst })).body.cases[0].id;
    const proposed = await stack.json<{ proposal: { id: string; revision: number; proposerId: string } }>(
      'POST',
      '/api/actions/propose',
      { jar: raviAnalyst, body: { caseId, actionType: 'HOLD_PAYMENT', rationale: 'Ravi proposes a protective hold.' } }
    );
    assert.equal(proposed.status, 201);
    assert.equal(proposed.body.proposal.proposerId, 'usr_ravi');

    const raviApprover = await stack.signIn('usr_ravi', { role: 'APPROVER' });
    const self = await stack.json('POST', `/api/actions/${proposed.body.proposal.id}/approve`, {
      jar: raviApprover,
      body: { expectedRevision: proposed.body.proposal.revision },
    });
    assert.equal(self.status, 403);
    assert.equal(self.body.error, 'FOUR_EYES_VIOLATION');

    // An analyst (not APPROVER) cannot approve someone else's proposal either.
    const asha = await stack.signIn('usr_asha');
    const notApprover = await stack.json('POST', `/api/actions/${proposed.body.proposal.id}/approve`, {
      jar: asha,
      body: { expectedRevision: proposed.body.proposal.revision },
    });
    assert.equal(notApprover.status, 403);

    // A distinct approver succeeds and the dispatcher executes through the outbox.
    const vikramJar = await stack.signIn('usr_vikram');
    const approved = await stack.json<{ proposal: { status: string } }>(
      'POST',
      `/api/actions/${proposed.body.proposal.id}/approve`,
      { jar: vikramJar, body: { expectedRevision: proposed.body.proposal.revision } }
    );
    assert.equal(approved.status, 200);
    await stack.services.dispatcher.drain();
    const exec = await stack.json<{ receipt: { actionId: string }; idempotentReplay: boolean }>(
      'POST',
      `/api/actions/${proposed.body.proposal.id}/execute`,
      { jar: vikramJar, body: {} }
    );
    assert.equal(exec.status, 200);
    assert.equal(exec.body.receipt.actionId, proposed.body.proposal.id);
    assert.equal(exec.body.idempotentReplay, false);
    assert.equal(stack.services.connector.applications.length, 1);
  });
});

// ------------------------------------------------------------------ revocation & re-checks

async function openStream(stack: TestStack, jar: Jar) {
  const controller = new AbortController();
  const res = await fetch(`${stack.base}/api/stream`, {
    headers: { cookie: `vyze_session=${jar.session}` },
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let text = '';
  const readUntil = async (needle: string, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (!text.includes(needle)) {
      if (Date.now() > deadline) throw new Error(`stream timeout waiting for ${needle}; got: ${text.slice(-200)}`);
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    return text;
  };
  return { readUntil, abort: () => controller.abort(), text: () => text };
}

test('Revocation: logout and sign-out-everywhere end the session and its SSE streams', async () => {
  await withStack(async (stack) => {
    const jar = await stack.signIn('usr_asha');
    const stream = await openStream(stack, jar);
    await stream.readUntil('event: connected');

    const out = await stack.req('POST', '/api/auth/logout', { jar });
    assert.equal(out.status, 200);
    assert.match(out.headers.getSetCookie().join('\n'), /vyze_session=;.*Max-Age=0/);
    await stream.readUntil('event: session:ended');
    assert.equal((await stack.req('GET', '/api/snapshot', { jar })).status, 401);

    const a = await stack.signIn('usr_vikram');
    const b = await stack.signIn('usr_vikram');
    const streamB = await openStream(stack, b);
    await streamB.readUntil('event: connected');
    const all = await stack.json<{ revokedSessions: number }>('POST', '/api/auth/revoke-all', { jar: a, body: {} });
    assert.equal(all.status, 200);
    assert.equal(all.body.revokedSessions, 2);
    await streamB.readUntil('event: session:ended');
    assert.equal((await stack.req('GET', '/api/snapshot', { jar: a })).status, 401);
    assert.equal((await stack.req('GET', '/api/snapshot', { jar: b })).status, 401);
    stream.abort();
    streamB.abort();
  });
});

test('Sensitive operations re-check the identity provider; a disabled user loses the session immediately', async () => {
  await withStack(async (stack) => {
    const ashaJar = await stack.signIn('usr_asha');
    const caseId = (await stack.json<Snap>('GET', '/api/snapshot', { jar: ashaJar })).body.cases[0].id;
    const proposed = await stack.json<{ proposal: { id: string; revision: number } }>('POST', '/api/actions/propose', {
      jar: ashaJar,
      body: { caseId, actionType: 'HOLD_PAYMENT', rationale: 'Proposal for the re-check test.' },
    });
    const vikramJar = await stack.signIn('usr_vikram');
    stack.verifier.disable('fb-demo-vikram');
    const approve = await stack.json('POST', `/api/actions/${proposed.body.proposal.id}/approve`, {
      jar: vikramJar,
      body: { expectedRevision: proposed.body.proposal.revision },
    });
    assert.equal(approve.status, 401);
    assert.equal((await stack.req('GET', '/api/snapshot', { jar: vikramJar })).status, 401, 'session was revoked');
  });
});

test('Lawful oversight requires an unexpired grant and is read-only', async () => {
  await withStack(async (stack) => {
    const jco = await stack.signIn('usr_jco');
    const snap = await stack.json<Snap>('GET', '/api/snapshot', { jar: jco });
    assert.equal(snap.status, 200);
    const write = await stack.json('POST', '/api/actions/propose', {
      jar: jco,
      body: { caseId: snap.body.cases[0].id, actionType: 'ESCALATE_TIER2', rationale: 'oversight write attempt' },
    });
    assert.equal(write.status, 403);
    assert.equal(write.body.error, 'OVERSIGHT_READ_ONLY');

    const [grant] = await stack.identityStore.listGrants('mem_jco_velora');
    await stack.identityStore.upsertGrant({ ...grant, expiresAt: new Date(Date.now() - 1000).toISOString() });
    const expired = await stack.json('GET', '/api/snapshot', { jar: jco });
    assert.equal(expired.status, 403);
    assert.equal(expired.body.error, 'OVERSIGHT_GRANT_EXPIRED');
  });
});

test('Voice tickets expire after their TTL and carry the session binding', async () => {
  await withStack(async (stack) => {
    const jar = await stack.signIn('usr_asha');
    const actor = (await stack.sessions.resolve(jar.session)).context.actor;
    const ticket = issueVoiceSessionToken(actor, 'en', undefined, { sessionId: jar.sessionId, membershipId: 'mem_asha_velora' });
    const ttl = new Date(ticket.expiresAt).getTime() - Date.now();
    assert.ok(ttl > 50_000 && ttl <= 60_000, `default TTL is 60 s (got ${ttl})`);
    const redeemed = validateVoiceSessionToken(ticket.token);
    assert.equal(redeemed?.sessionId, jar.sessionId);
    assert.equal(redeemed?.membershipId, 'mem_asha_velora');

    const prev = process.env.VYZE_VOICE_TICKET_TTL_MS;
    process.env.VYZE_VOICE_TICKET_TTL_MS = '1000';
    try {
      const short = issueVoiceSessionToken(actor, 'en', undefined, { sessionId: jar.sessionId });
      await new Promise((r) => setTimeout(r, 1100));
      assert.equal(validateVoiceSessionToken(short.token), null, 'expired ticket is refused');
    } finally {
      if (prev === undefined) delete process.env.VYZE_VOICE_TICKET_TTL_MS;
      else process.env.VYZE_VOICE_TICKET_TTL_MS = prev;
    }
  });
});

// ------------------------------------------------------------------ repository seam

test('Seam: services and repositories throw without a verified tenant context', async () => {
  const services = createServices({ bootstrapActor: SYSTEM_ACTOR });
  try {
    await services.ready;
    await assert.rejects(() => services.readModel.getSnapshot(), TenantContextMissingError);
    await assert.rejects(() => services.cases.getCaseOrThrow('CASE-V-001'), TenantContextMissingError);
    await assert.rejects(() => services.deps.repos.cases.listReadable(), TenantContextMissingError);
    // With a verified context, the same call works.
    const snap = await runWithContext(fixtureContextFor(asha), () => services.readModel.getSnapshot());
    assert.equal(snap.actor.actorId, asha.actorId);
  } finally {
    services.shutdown();
  }
});

test('Seam: a failed unit of work rolls back every write; the denial audit survives the rollback', async () => {
  const services = createServices({ bootstrapActor: SYSTEM_ACTOR });
  try {
    await services.ready;
    const as = <T,>(actor: ActorContext, fn: () => Promise<T>) => runWithContext(fixtureContextFor(actor), fn);
    const caseId = (await as(asha, () => services.readModel.getSnapshot())).cases[0].id;
    const before = await as(asha, () => services.deps.repos.cases.get(caseId));
    assert.ok(before);

    await assert.rejects(() =>
      as(asha, () =>
        services.deps.uow.run(async () => {
          await services.deps.repos.cases.save({ ...before, status: 'CLOSED' });
          throw new Error('boom after write');
        })
      )
    );
    const after = await as(asha, () => services.deps.repos.cases.get(caseId));
    assert.equal(after?.status, before.status, 'write was rolled back');

    // A user transaction cannot write another tenant's documents.
    const northstar = DEMO_ACTORS['actor-northstar'];
    await assert.rejects(
      () => as(northstar, () => services.deps.uow.run(() => services.deps.repos.cases.save({ ...before, status: 'CLOSED' }))),
      /403|TENANT_WRITE_FORBIDDEN|may not/
    );

    // A denied scenario load is audited in the denied actor's tenant even though the operation failed.
    await assert.rejects(() => as(northstar, () => services.scenarios.loadScenario('cross-bank-10k')), /SCENARIO_CONTROL_FORBIDDEN|scenario/i);
    const nsAudit = (await as(northstar, () => services.readModel.getSnapshot())).auditLogs;
    assert.ok(nsAudit.some((e) => e.eventType === 'SCENARIO_CONTROL_DENIED'));
  } finally {
    services.shutdown();
  }
});

async function approvedHold(services: ReturnType<typeof createServices>) {
  const as = <T,>(actor: ActorContext, fn: () => Promise<T>) => runWithContext(fixtureContextFor(actor), fn);
  const caseId = (await as(asha, () => services.readModel.getSnapshot())).cases[0].id;
  const proposal = await as(asha, () =>
    services.actions.propose({ caseId, actionType: 'HOLD_PAYMENT', rationale: 'Outbox invariant probe hold.' })
  );
  const approved = await as(vikram, () => services.actions.approve(proposal.id, proposal.revision));
  return { as, proposal: approved };
}

test('Outbox: approval writes proposal + execution request + outbox record atomically; a failed approval writes none', async () => {
  const services = createServices({ bootstrapActor: SYSTEM_ACTOR, dispatcher: { autoDispatch: false } });
  try {
    await services.ready;
    const as = <T,>(actor: ActorContext, fn: () => Promise<T>) => runWithContext(fixtureContextFor(actor), fn);
    const caseId = (await as(asha, () => services.readModel.getSnapshot())).cases[0].id;
    const p = await as(asha, () => services.actions.propose({ caseId, actionType: 'HOLD_PAYMENT', rationale: 'Atomic T1 probe.' }));

    await assert.rejects(() => as(vikram, () => services.actions.approve(p.id, p.revision + 5)));
    const none = await withSystemContext('test', () => services.deps.repos.executionRequests.get(p.actionExecutionKey));
    assert.equal(none, null, 'stale-revision approval leaves no execution request');
    assert.equal(await withSystemContext('test', () => services.deps.repos.outbox.nextDue(new Date().toISOString())), null);

    const approved = await as(vikram, () => services.actions.approve(p.id, p.revision));
    assert.equal(approved.status, 'APPROVED');
    const req = await withSystemContext('test', () => services.deps.repos.executionRequests.get(p.actionExecutionKey));
    assert.equal(req?.status, 'PENDING');
    assert.equal(req?.requestedBy.actorId, vikram.actorId);
    const due = await withSystemContext('test', () => services.deps.repos.outbox.nextDue(new Date().toISOString()));
    assert.equal(due?.key, p.actionExecutionKey);
    assert.equal(services.connector.submissions.length, 0, 'nothing reaches the bank inside the approval transaction');

    await services.dispatcher.drain();
    const done = await withSystemContext('test', () => services.deps.repos.executionRequests.get(p.actionExecutionKey));
    assert.equal(done?.status, 'ACKNOWLEDGED');
    assert.equal(services.connector.applications.length, 1);
  } finally {
    services.shutdown();
  }
});

test('Outbox: a timeout after the bank applied is reconciled by lookup with the same key, never applied twice', async () => {
  const services = createServices({ bootstrapActor: SYSTEM_ACTOR, dispatcher: { autoDispatch: false, backoffMs: () => 0 } });
  try {
    await services.ready;
    services.connector.injectFault('TIMEOUT_AFTER_APPLY');
    const { as, proposal } = await approvedHold(services);
    await services.dispatcher.drain();
    const req = await withSystemContext('test', () => services.deps.repos.executionRequests.get(proposal.actionExecutionKey));
    assert.equal(req?.status, 'ACKNOWLEDGED');
    assert.deepEqual(services.connector.applications, [proposal.actionExecutionKey], 'applied exactly once');
    const snap = await as(asha, () => services.readModel.getSnapshot());
    assert.equal(snap.receipts.filter((r) => r.actionId === proposal.id).length, 1, 'exactly one receipt');

    // Legacy /execute reports the outcome; a second report is an idempotent replay with the same receipt.
    const first = await as(vikram, () => services.actions.executeStatus(proposal.id));
    const second = await as(vikram, () => services.actions.executeStatus(proposal.id));
    assert.equal(first.idempotentReplay, false);
    assert.equal(second.idempotentReplay, true);
    assert.equal(first.receipt.id, second.receipt.id);
    assert.equal(services.connector.applications.length, 1, '/execute never re-submits to the bank');
  } finally {
    services.shutdown();
  }
});

test('Outbox: repeated timeouts before the bank applies end in MANUAL_REVIEW after maxAttempts', async () => {
  const services = createServices({
    bootstrapActor: SYSTEM_ACTOR,
    dispatcher: { autoDispatch: false, backoffMs: () => 0, maxAttempts: 3 },
  });
  try {
    await services.ready;
    for (let i = 0; i < 5; i += 1) services.connector.injectFault('TIMEOUT_BEFORE_APPLY');
    const { as, proposal } = await approvedHold(services);
    await services.dispatcher.drain();
    const req = await withSystemContext('test', () => services.deps.repos.executionRequests.get(proposal.actionExecutionKey));
    assert.equal(req?.status, 'MANUAL_REVIEW');
    assert.equal(services.connector.applications.length, 0, 'the bank never applied the instruction');
    assert.equal(services.connector.submissions.length, 3, 'exactly maxAttempts submissions, all with the same key');
    assert.ok(services.connector.submissions.every((k) => k === proposal.actionExecutionKey));
    const audit = (await as(asha, () => services.readModel.getSnapshot())).auditLogs;
    assert.ok(audit.some((e) => e.eventType === 'ACTION_EXECUTION_MANUAL_REVIEW'));
    const p = await as(asha, () => services.actions.getActionOrThrow(proposal.id));
    assert.equal(p.status, 'EXECUTION_UNKNOWN', 'no receipt and no HELD state is claimed without a bank acknowledgement');
  } finally {
    services.shutdown();
  }
});
