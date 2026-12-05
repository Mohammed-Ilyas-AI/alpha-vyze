/**
 * Phase 1 security containment — regression tests for the defects reproduced in
 * docs/saas-foundation-gap-assessment.md (D1–D6, V1–V4), updated for Phase 2/3:
 * identity is a Firebase-verified server session (no demo-session tokens), and the store is
 * an async facade over the service layer.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import { WebSocket } from 'ws';

import { issueVoiceSessionToken } from '../server/geminiService.ts';
import { clearedSessionCookie, csrfCookie, sessionCookie } from '../server/identity/httpSecurity.ts';
import { FirebaseAdminIdentityVerifier } from '../server/identity/identityVerifier.ts';
import { SlidingWindowQuota } from '../server/quota.ts';
import { AlphaVyzeStore, DEMO_ACTORS } from '../server/store.ts';
import { computeAuditHash } from '../src/domain/evidenceGuard.ts';
import { DomainConflictError } from '../src/domain/stateMachines.ts';
import type { AuditLogEntry } from '../src/domain/types.ts';
import { cookieFrom, createTestStack } from './helpers/stack.ts';

const asha = DEMO_ACTORS['actor-asha'];
const vikram = DEMO_ACTORS['actor-vikram'];
const meera = DEMO_ACTORS['actor-meera'];
const northstar = DEMO_ACTORS['actor-northstar'];
const orbis = DEMO_ACTORS['actor-orbis'];
const lawful = DEMO_ACTORS['actor-lawful'];

async function assertDomainError(fn: () => Promise<unknown>, code: string, status: number) {
  await assert.rejects(fn, (err: unknown) => {
    assert.ok(err instanceof DomainConflictError, `expected DomainConflictError, got ${String(err)}`);
    assert.equal(err.code, code);
    assert.equal(err.statusCode, status);
    return true;
  });
}

function verifyTenantChain(entries: AuditLogEntry[]): void {
  const sorted = [...entries].sort((a, b) => a.seq - b.seq);
  let prev = 'VYZE-GENESIS-20261122';
  sorted.forEach((e, idx) => {
    assert.equal(e.seq, idx + 1, `seq must be contiguous per tenant (${e.tenantId})`);
    assert.equal(e.prevHash, prev, `prevHash must link to previous entry (${e.id})`);
    const recomputed = computeAuditHash(
      e.prevHash,
      `${e.seq}|${e.tenantId}|${e.actorId}|${e.eventType}|${e.entityId}|${e.summary}|${e.timestamp}`
    );
    assert.equal(e.entryHash, recomputed, `entryHash must verify (${e.id})`);
    prev = e.entryHash;
  });
}

// ---------- D1: identity ----------

test('D1: request headers, query parameters and forged cookies cannot establish identity', async () => {
  const stack = await createTestStack();
  try {
    // The former spoof: a bare header claiming Lawful Oversight.
    const spoof = await stack.json('GET', '/api/snapshot', { headers: { 'x-vyze-actor-id': 'actor-lawful' } });
    assert.equal(spoof.status, 401);
    assert.equal(spoof.body.error, 'UNAUTHENTICATED');
    // Query string / actor id in the URL.
    assert.equal((await stack.req('GET', '/api/snapshot?actorId=usr_jco')).status, 401);
    // No session at all: no implicit default actor (previously defaulted to Analyst Asha).
    assert.equal((await stack.req('GET', '/api/auth/session')).status, 401);
    // A forged / guessed session value.
    const forged = await stack.req('GET', '/api/snapshot', { cookies: { vyze_session: 'A'.repeat(43) } });
    assert.equal(forged.status, 401);

    // A real sign-in resolves the principal from the membership store.
    const jar = await stack.signIn('usr_priya');
    const me = await stack.json<{ actor: { actorId: string; tenantId: string } }>('GET', '/api/auth/session', { jar });
    assert.equal(me.status, 200);
    assert.equal(me.body.actor.actorId, 'usr_priya');
    assert.equal(me.body.actor.tenantId, 'tenant-northstar-demo');

    // A header claiming another identity on top of a real session changes nothing.
    const snap = await stack.json<{ actor: { actorId: string } }>('GET', '/api/snapshot', {
      jar,
      headers: { 'x-vyze-actor-id': 'actor-lawful' },
    });
    assert.equal(snap.body.actor.actorId, 'usr_priya');
  } finally {
    await stack.close();
  }
});

test('D1: sessions store only a token hash and reject tampering, expiry, revocation and unknown users', async () => {
  const stack = await createTestStack({ sessions: { ttlMs: 60 * 60 * 1000 } });
  try {
    const jar = await stack.signIn('usr_asha');
    const record = await stack.identityStore.getSession(jar.sessionId);
    assert.ok(record);
    assert.notEqual(record.sessionIdHash, jar.session, 'raw cookie value is never stored');
    assert.equal(record.sessionIdHash.length, 64);

    // Tampering with one character invalidates the session.
    const flipped = jar.session.slice(0, -1) + (jar.session.endsWith('A') ? 'B' : 'A');
    assert.equal((await stack.req('GET', '/api/snapshot', { cookies: { vyze_session: flipped } })).status, 401);

    // Expiry: push the stored session past its absolute lifetime.
    await stack.identityStore.updateSession({ ...record, expiresAt: new Date(Date.now() - 1000).toISOString() });
    assert.equal((await stack.req('GET', '/api/snapshot', { jar })).status, 401);

    // Unknown Firebase user: verified token, but no membership -> no implicit access.
    stack.verifier.issue('fake-id-token-unknown-user-0001', { firebaseUid: 'fb-stranger', email: 'x@example.test' });
    const cfg = await stack.req('GET', '/api/auth/config');
    const pre = cookieFrom(cfg, 'vyze_csrf') as string;
    const stranger = await stack.json('POST', '/api/auth/session', {
      cookies: { vyze_csrf: pre },
      csrf: pre,
      body: { idToken: 'fake-id-token-unknown-user-0001' },
    });
    assert.equal(stranger.status, 403);
    assert.equal(stranger.body.error, 'NO_ACCESS');

    // Stale sign-in (auth_time older than 5 minutes) cannot mint a session.
    await assert.rejects(
      () => stack.signIn('usr_asha', { authTimeSec: Math.floor(Date.now() / 1000) - 600 }),
      /RECENT_SIGN_IN_REQUIRED/
    );

    // Unregistered / invalid ID token.
    const bad = await stack.json('POST', '/api/auth/session', {
      cookies: { vyze_csrf: pre },
      csrf: pre,
      body: { idToken: 'not-a-real-firebase-id-token-xxxxxxxx' },
    });
    assert.equal(bad.status, 401);
    assert.equal(bad.body.error, 'ID_TOKEN_REJECTED');
  } finally {
    await stack.close();
  }
});

test('D1: cookies are HttpOnly + Secure + SameSite=Strict and the Auth emulator is refused in production', () => {
  const cookie = sessionCookie('opaque', 60);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(clearedSessionCookie(), /Max-Age=0/);
  assert.match(csrfCookie('x'.repeat(32)), /SameSite=Strict/);
  assert.doesNotMatch(csrfCookie('x'.repeat(32)), /HttpOnly/, 'CSRF cookie must be readable for double-submit');

  const prevEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    assert.throws(
      () => new FirebaseAdminIdentityVerifier({ projectId: 'demo-alpha-vyze', emulatorHost: '127.0.0.1:9099' }),
      /emulator in production/
    );
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
  }
});

// ---------- D2: cross-tenant policy writes ----------

test('D2: an operator can only change their own tenant policy; oversight and auditors are read-only', async () => {
  const store = new AlphaVyzeStore();
  const veloraBefore = await store.getTenantPolicy('tenant-velora-demo');

  // The reproduced attack: Northstar analyst flips the AI kill switch.
  const updated = await store.updateTenantPolicy(northstar, { aiKillSwitch: true });
  assert.equal(updated.tenantId, 'tenant-northstar-demo');
  assert.equal((await store.getTenantPolicy('tenant-northstar-demo', northstar)).aiKillSwitch, true);
  // Reading another bank's policy is itself denied (tenant read scope).
  await assert.rejects(() => store.getTenantPolicy('tenant-northstar-demo', asha), /403/);
  assert.deepEqual(await store.getTenantPolicy('tenant-velora-demo'), veloraBefore, 'Velora policy must be untouched');

  // Smuggling a tenantId in the patch is ignored.
  const smuggled = await store.updateTenantPolicy(orbis, {
    tenantId: 'tenant-velora-demo',
    maxModelCallsPerCase: 2,
  } as Parameters<AlphaVyzeStore['updateTenantPolicy']>[1]);
  assert.equal(smuggled.tenantId, 'tenant-orbis-demo');
  assert.equal(
    (await store.getTenantPolicy('tenant-velora-demo')).maxModelCallsPerCase,
    veloraBefore.maxModelCallsPerCase
  );

  await assertDomainError(() => store.updateTenantPolicy(meera, { aiKillSwitch: true }), 'AUDITOR_READ_ONLY', 403);
  await assertDomainError(() => store.updateTenantPolicy(lawful, { aiKillSwitch: true }), 'OVERSIGHT_READ_ONLY', 403);

  // Each actor's snapshot (and voice status) reflects only its own tenant's policy.
  assert.equal((await store.getSnapshot(asha)).policy.tenantId, 'tenant-velora-demo');
  assert.equal((await store.getSnapshot(asha)).voiceStatus.availability === 'AI_KILL_SWITCH', false);
  assert.equal((await store.getSnapshot(northstar)).policy.aiKillSwitch, true);

  // Velora's own update still works and the deterministic P0 outcome is unchanged.
  const casesBefore = (await store.getSnapshot(asha)).cases.length;
  await store.updateTenantPolicy(asha, { windowMinutes: veloraBefore.windowMinutes });
  assert.equal((await store.getSnapshot(asha)).cases.length, casesBefore);
  store.shutdown();
});

// ---------- D3 / D5: scenario control & audit history ----------

test('D3: partner-bank, auditor and oversight operators cannot load, inject or stress-run scenarios', async () => {
  const store = new AlphaVyzeStore();
  const veloraActionsBefore = (await store.getSnapshot(asha)).actions.length;
  for (const actor of [northstar, orbis, meera, lawful]) {
    await assertDomainError(() => store.loadScenario('velora-p0-flagship', actor), 'SCENARIO_CONTROL_FORBIDDEN', 403);
    await assertDomainError(() => store.loadScenario('cross-bank-10k', actor), 'SCENARIO_CONTROL_FORBIDDEN', 403);
    await assertDomainError(() => store.injectTypologyScenario('SC-03', actor), 'SCENARIO_CONTROL_FORBIDDEN', 403);
    await assertDomainError(() => store.resumeStressRun(actor), 'SCENARIO_CONTROL_FORBIDDEN', 403);
  }
  await assertDomainError(() => store.startStressRun(northstar, false), 'SCENARIO_CONTROL_FORBIDDEN', 403);
  await assertDomainError(() => store.startStressRun(meera, false), 'AUDITOR_READ_ONLY', 403);
  assert.equal((await store.getSnapshot(asha)).actions.length, veloraActionsBefore);

  // Denials are themselves audited in the denied actor's own tenant (and survive the rollback).
  const nsAudit = (await store.getSnapshot(northstar)).auditLogs;
  assert.ok(nsAudit.some((e) => e.eventType === 'SCENARIO_CONTROL_DENIED' && e.tenantId === 'tenant-northstar-demo'));

  // Velora analyst and approver retain scenario control (existing demo flow).
  await store.loadScenario('velora-p0-flagship', vikram);
  await store.loadScenario('cross-bank-10k', asha);
  store.shutdown();
});

test('D3: scenario reload/replay never truncates audit history, and every tenant chain verifies', async () => {
  const store = new AlphaVyzeStore();
  const caseId = (await store.getSnapshot(asha)).cases[0].id;
  await store.proposeAction({ caseId, actionType: 'ESCALATE_TIER2', rationale: 'phase1 audit probe', actor: asha });
  const before = (await store.getSnapshot(asha)).auditLogs;
  const proposalEntry = before.find((e) => e.eventType === 'ACTION_PROPOSED');
  assert.ok(proposalEntry);

  await store.loadScenario('velora-p0-flagship', asha);
  await store.injectTypologyScenario('SC-01', asha);
  await store.loadScenario('cross-bank-10k', asha);

  const after = (await store.getSnapshot(lawful)).auditLogs; // oversight sees all permitted tenants
  const ashaAudit = (await store.getSnapshot(asha)).auditLogs;
  assert.ok(
    ashaAudit.some((e) => e.id === proposalEntry.id && e.entryHash === proposalEntry.entryHash),
    'pre-reload audit entry must survive reloads unchanged'
  );
  const loads = ashaAudit.filter((e) => e.eventType === 'SCENARIO_LOADED');
  assert.ok(loads.length >= 4, 'each load appends its own SCENARIO_LOADED entry');
  assert.ok(loads.every((e) => /\[RUN-\d{4}\]/.test(e.summary)), 'loads carry a scenario run id');

  const ids = new Set(after.map((e) => e.id));
  assert.equal(ids.size, after.length, 'audit ids are unique across tenants');

  // Per-tenant hash chains verify end to end.
  const byTenant = new Map<string, AuditLogEntry[]>();
  for (const e of ashaAudit) {
    byTenant.set(e.tenantId, [...(byTenant.get(e.tenantId) ?? []), e]);
  }
  for (const entries of byTenant.values()) verifyTenantChain(entries);
  store.shutdown();
});

test('D5: generated shift briefs are tenant-scoped', async () => {
  const store = new AlphaVyzeStore();
  const veloraBrief = (await store.getSnapshot(asha)).shiftBrief.text;
  const nsBrief = await store.refreshShiftBrief('en', northstar);
  assert.equal((await store.getSnapshot(northstar)).shiftBrief.text, nsBrief.text);
  assert.equal((await store.getSnapshot(asha)).shiftBrief.text, veloraBrief, "Northstar's brief must not replace Velora's");
  store.shutdown();
});

// ---------- V3: focused case resolution ----------

test('V3: voice/command case focus honours the analyst selection but never crosses tenants', async () => {
  const store = new AlphaVyzeStore();
  await store.loadScenario('cross-bank-10k', asha);
  const veloraCases = (await store.getSnapshot(asha)).cases;
  assert.ok(veloraCases.length >= 2, 'P1 exposes multiple cases to the federated Velora analyst');
  const second = veloraCases[1];

  assert.equal((await store.resolveFocusCase(asha, second.id))?.id, second.id);
  assert.equal((await store.resolveFocusCase(asha, second.displayCode))?.id, second.id, 'display code also resolves');
  assert.equal((await store.resolveFocusCase(asha, undefined))?.id, veloraCases[0].id);

  // Orbis analyst asking for a Velora case gets their own case, never the foreign one.
  const veloraOnly = veloraCases.find((c) => c.tenantId === 'tenant-velora-demo');
  assert.ok(veloraOnly);
  const orbisFocus = await store.resolveFocusCase(orbis, veloraOnly.id);
  assert.notEqual(orbisFocus?.tenantId, 'tenant-velora-demo');

  // The live voice system prompt names the focused case.
  const prompt = (await store.getLiveVoiceSystemPrompt(asha, 'en', second.id)).systemPrompt;
  assert.ok(prompt.includes(second.displayCode));
  store.shutdown();
});

// ---------- D6: quotas ----------

test('D6: tenant voice quotas reject excess use with 429 and isolate tenants', () => {
  const quota = new SlidingWindowQuota(3, 60_000, 'TTS_QUOTA_EXCEEDED', 'Tenant voice synthesis');
  const t0 = 1_000_000;
  quota.consume('tenant-velora-demo', t0);
  quota.consume('tenant-velora-demo', t0 + 1);
  quota.consume('tenant-velora-demo', t0 + 2);
  assert.throws(
    () => quota.consume('tenant-velora-demo', t0 + 3),
    (err: unknown) => err instanceof DomainConflictError && err.code === 'TTS_QUOTA_EXCEEDED' && err.statusCode === 429
  );
  assert.doesNotThrow(() => quota.consume('tenant-northstar-demo', t0 + 3), 'other tenants are unaffected');
  assert.doesNotThrow(() => quota.consume('tenant-velora-demo', t0 + 60_001), 'window slides');
});

// ---------- D4: Express 5 SPA fallback route ----------

test('D4: Express 5 named wildcard registers and serves nested SPA paths (bare "*" throws)', async () => {
  const app = express();
  assert.throws(() => app.get('*', (_req, res) => res.end()));
  const ok = express();
  ok.get('/{*splat}', (_req, res) => {
    res.send('spa');
  });
  const server = http.createServer(ok);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    for (const p of ['/', '/investigate', '/a/b/c']) {
      const res = await fetch(`http://127.0.0.1:${port}${p}`);
      assert.equal(res.status, 200, p);
      assert.equal(await res.text(), 'spa');
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ---------- WS ticket binding ----------

test('Voice WS: a ticket can only be redeemed by the same signed-in server session, from an allowed origin', async () => {
  const stack = await createTestStack();
  const wsUrl = (token: string) => `ws://127.0.0.1:${stack.port}/ws/live?token=${encodeURIComponent(token)}`;
  const firstMessage = (token: string, headers: Record<string, string>) =>
    new Promise<{ msg: Record<string, unknown>; code: number }>((resolve, reject) => {
      const ws = new WebSocket(wsUrl(token), { headers });
      let msg: Record<string, unknown> = {};
      ws.on('message', (data) => {
        msg = JSON.parse(data.toString());
      });
      ws.on('close', (code) => resolve({ msg, code }));
      ws.on('error', reject);
    });
  const cookieOf = (jar: { session: string }) => `vyze_session=${jar.session}`;

  const prevKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const ashaJar = await stack.signIn('usr_asha');
    const ashaSecondDevice = await stack.signIn('usr_asha');
    const priyaJar = await stack.signIn('usr_priya');
    const ashaCtx = (await stack.sessions.resolve(ashaJar.session)).context.actor;
    const bind = { sessionId: ashaJar.sessionId };

    // Ticket bound to Asha's session, redeemed from a Northstar session -> rejected.
    const t1 = issueVoiceSessionToken(ashaCtx, 'en', undefined, bind);
    const stolen = await firstMessage(t1.token, { cookie: cookieOf(priyaJar), origin: stack.base });
    assert.equal(stolen.msg.errorCode, 'UNAUTHORIZED_SESSION');
    assert.equal(stolen.code, 4401);

    // Same human, a different session -> rejected (tickets are session-bound, not user-bound).
    const t2 = issueVoiceSessionToken(ashaCtx, 'en', undefined, bind);
    const otherSession = await firstMessage(t2.token, { cookie: cookieOf(ashaSecondDevice), origin: stack.base });
    assert.equal(otherSession.msg.errorCode, 'UNAUTHORIZED_SESSION');

    // No session cookie at all -> rejected.
    const t3 = issueVoiceSessionToken(ashaCtx, 'en', undefined, bind);
    const anon = await firstMessage(t3.token, { origin: stack.base });
    assert.equal(anon.msg.errorCode, 'UNAUTHORIZED_SESSION');

    // Cross-site origin -> the upgrade itself is refused.
    const t4 = issueVoiceSessionToken(ashaCtx, 'en', undefined, bind);
    await assert.rejects(
      () => firstMessage(t4.token, { cookie: cookieOf(ashaJar), origin: 'https://evil.example' }),
      /403/
    );

    // Same session -> passes auth and reaches the (unconfigured) Gemini gate. Never READY.
    const t5 = issueVoiceSessionToken(ashaCtx, 'en', undefined, bind);
    const own = await firstMessage(t5.token, { cookie: cookieOf(ashaJar), origin: stack.base });
    assert.equal(own.msg.errorCode, 'NOT_CONFIGURED');
    assert.notEqual(own.msg.status, 'READY');
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    await stack.close();
  }
});
