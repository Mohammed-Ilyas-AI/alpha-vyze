/**
 * Phase 1 security containment — regression tests for the defects reproduced in
 * docs/saas-foundation-gap-assessment.md (D1–D6, V1–V4).
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import { WebSocket } from 'ws';

import {
  buildSessionCookie,
  createSessionToken,
  getSessionActor,
  isDemoSignInEnabled,
  requireSessionActor,
  SESSION_COOKIE_NAME,
  verifySessionToken,
} from '../server/auth/demoSession.ts';
import { attachGeminiLiveProxy, issueVoiceSessionToken } from '../server/geminiService.ts';
import { SlidingWindowQuota } from '../server/quota.ts';
import { AlphaVyzeStore, DEMO_ACTORS } from '../server/store.ts';
import { computeAuditHash } from '../src/domain/evidenceGuard.ts';
import { DomainConflictError } from '../src/domain/stateMachines.ts';
import type { AuditLogEntry } from '../src/domain/types.ts';

const asha = DEMO_ACTORS['actor-asha'];
const vikram = DEMO_ACTORS['actor-vikram'];
const meera = DEMO_ACTORS['actor-meera'];
const northstar = DEMO_ACTORS['actor-northstar'];
const orbis = DEMO_ACTORS['actor-orbis'];
const lawful = DEMO_ACTORS['actor-lawful'];

function cookieHeaderFor(actorId: string): string {
  return `${SESSION_COOKIE_NAME}=${createSessionToken(actorId)}`;
}

function assertDomainError(fn: () => unknown, code: string, status: number) {
  assert.throws(fn, (err: unknown) => {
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

test('D1: request headers and query parameters can no longer establish identity', () => {
  // The former spoof: a bare header claiming Lawful Oversight.
  assertDomainError(
    () => requireSessionActor({ headers: { 'x-vyze-actor-id': 'actor-lawful' } as http.IncomingHttpHeaders }),
    'UNAUTHENTICATED',
    401
  );
  // No session at all → no implicit default actor (previously defaulted to Analyst Asha).
  assert.equal(getSessionActor({ headers: {} }), null);

  // A server-issued signed session resolves the principal.
  const actor = getSessionActor({ headers: { cookie: cookieHeaderFor('actor-northstar') } });
  assert.equal(actor?.actorId, 'actor-northstar');
  assert.equal(actor?.tenantId, 'tenant-northstar-demo');
});

test('D1: session tokens reject tampering, forgery, expiry and unknown principals', () => {
  const token = createSessionToken('actor-asha');
  assert.equal(verifySessionToken(token)?.actorId, 'actor-asha');

  // Tamper with the payload to escalate to lawful oversight, keeping the original signature.
  const [body, sig] = token.split('.');
  const decoded = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  decoded.sub = 'actor-lawful';
  const forgedBody = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url');
  assert.equal(verifySessionToken(`${forgedBody}.${sig}`), null, 'tampered payload must be rejected');
  assert.equal(verifySessionToken(`${body}.AAAA`), null, 'bad signature must be rejected');
  assert.equal(verifySessionToken('not-a-token'), null);
  assert.equal(verifySessionToken(''), null);

  const old = createSessionToken('actor-asha', Date.now() - 9 * 60 * 60 * 1000);
  assert.equal(verifySessionToken(old), null, 'expired session must be rejected');

  assert.equal(verifySessionToken(createSessionToken('actor-does-not-exist')), null);
});

test('D1: session cookie is HttpOnly + SameSite=Strict, and demo sign-in is never available in production', () => {
  const cookie = buildSessionCookie('x.y');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);

  const prevEnv = process.env.NODE_ENV;
  const prevDemo = process.env.VYZE_DEMO_AUTH;
  try {
    process.env.NODE_ENV = 'production';
    process.env.VYZE_DEMO_AUTH = 'enabled';
    assert.equal(isDemoSignInEnabled(), false, 'production must never allow demo sign-in');
    process.env.NODE_ENV = 'development';
    process.env.VYZE_DEMO_AUTH = 'disabled';
    assert.equal(isDemoSignInEnabled(), false);
    delete process.env.VYZE_DEMO_AUTH;
    assert.equal(isDemoSignInEnabled(), true);
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    if (prevDemo === undefined) delete process.env.VYZE_DEMO_AUTH;
    else process.env.VYZE_DEMO_AUTH = prevDemo;
  }
});

// ---------- D2: cross-tenant policy writes ----------

test('D2: an operator can only change their own tenant policy; oversight and auditors are read-only', () => {
  const store = new AlphaVyzeStore();
  const veloraBefore = store.getTenantPolicy('tenant-velora-demo');

  // The reproduced attack: Northstar analyst flips the AI kill switch.
  const updated = store.updateTenantPolicy(northstar, { aiKillSwitch: true });
  assert.equal(updated.tenantId, 'tenant-northstar-demo');
  assert.equal(store.getTenantPolicy('tenant-northstar-demo').aiKillSwitch, true);
  assert.deepEqual(store.getTenantPolicy('tenant-velora-demo'), veloraBefore, 'Velora policy must be untouched');

  // Smuggling a tenantId in the patch is ignored.
  const smuggled = store.updateTenantPolicy(orbis, {
    tenantId: 'tenant-velora-demo',
    maxModelCallsPerCase: 2,
  } as Parameters<AlphaVyzeStore['updateTenantPolicy']>[1]);
  assert.equal(smuggled.tenantId, 'tenant-orbis-demo');
  assert.equal(store.getTenantPolicy('tenant-velora-demo').maxModelCallsPerCase, veloraBefore.maxModelCallsPerCase);

  assertDomainError(() => store.updateTenantPolicy(meera, { aiKillSwitch: true }), 'AUDITOR_READ_ONLY', 403);
  assertDomainError(() => store.updateTenantPolicy(lawful, { aiKillSwitch: true }), 'OVERSIGHT_READ_ONLY', 403);

  // Each actor's snapshot (and voice status) reflects only its own tenant's policy.
  assert.equal(store.getSnapshot(asha).policy.tenantId, 'tenant-velora-demo');
  assert.equal(store.getSnapshot(asha).voiceStatus.availability === 'AI_KILL_SWITCH', false);
  assert.equal(store.getSnapshot(northstar).policy.aiKillSwitch, true);

  // Velora's own update still works and the deterministic P0 outcome is unchanged.
  const casesBefore = store.getSnapshot(asha).cases.length;
  store.updateTenantPolicy(asha, { windowMinutes: veloraBefore.windowMinutes });
  assert.equal(store.getSnapshot(asha).cases.length, casesBefore);
});

// ---------- D3 / D5: scenario control & audit history ----------

test('D3: partner-bank, auditor and oversight operators cannot load, inject or stress-run scenarios', () => {
  const store = new AlphaVyzeStore();
  const veloraActionsBefore = store.getSnapshot(asha).actions.length;
  for (const actor of [northstar, orbis, meera, lawful]) {
    assertDomainError(() => store.loadScenario('velora-p0-flagship', actor), 'SCENARIO_CONTROL_FORBIDDEN', 403);
    assertDomainError(() => store.loadScenario('cross-bank-10k', actor), 'SCENARIO_CONTROL_FORBIDDEN', 403);
    assertDomainError(() => store.injectTypologyScenario('SC-03', actor), 'SCENARIO_CONTROL_FORBIDDEN', 403);
    assertDomainError(() => store.resumeStressRun(actor), 'SCENARIO_CONTROL_FORBIDDEN', 403);
  }
  assertDomainError(() => store.startStressRun(northstar, false), 'SCENARIO_CONTROL_FORBIDDEN', 403);
  assertDomainError(() => store.startStressRun(meera, false), 'AUDITOR_READ_ONLY', 403);
  assert.equal(store.getSnapshot(asha).actions.length, veloraActionsBefore);

  // Denials are themselves audited in the denied actor's own tenant.
  const nsAudit = store.getSnapshot(northstar).auditLogs;
  assert.ok(nsAudit.some((e) => e.eventType === 'SCENARIO_CONTROL_DENIED' && e.tenantId === 'tenant-northstar-demo'));

  // Velora analyst and approver retain scenario control (existing demo flow).
  assert.doesNotThrow(() => store.loadScenario('velora-p0-flagship', vikram));
  assert.doesNotThrow(() => store.loadScenario('cross-bank-10k', asha));
});

test('D3: scenario reload/replay never truncates audit history, and every tenant chain verifies', () => {
  const store = new AlphaVyzeStore();
  const caseId = store.getSnapshot(asha).cases[0].id;
  store.proposeAction({ caseId, actionType: 'ESCALATE_TIER2', rationale: 'phase1 audit probe', actor: asha });
  const before = store.getSnapshot(asha).auditLogs;
  const proposalEntry = before.find((e) => e.eventType === 'ACTION_PROPOSED');
  assert.ok(proposalEntry);

  store.loadScenario('velora-p0-flagship', asha);
  store.injectTypologyScenario('SC-01', asha);
  store.loadScenario('cross-bank-10k', asha);

  const after = store.getSnapshot(lawful).auditLogs; // oversight sees all permitted tenants
  assert.ok(
    store.getSnapshot(asha).auditLogs.some((e) => e.id === proposalEntry.id && e.entryHash === proposalEntry.entryHash),
    'pre-reload audit entry must survive reloads unchanged'
  );
  const loads = store
    .getSnapshot(asha)
    .auditLogs.filter((e) => e.eventType === 'SCENARIO_LOADED');
  assert.ok(loads.length >= 4, 'each load appends its own SCENARIO_LOADED entry');
  assert.ok(loads.every((e) => /\[RUN-\d{4}\]/.test(e.summary)), 'loads carry a scenario run id');

  const ids = new Set(after.map((e) => e.id));
  assert.equal(ids.size, after.length, 'audit ids are unique across tenants');

  // Per-tenant hash chains verify end to end.
  const byTenant = new Map<string, AuditLogEntry[]>();
  for (const e of store.getSnapshot(asha).auditLogs) {
    byTenant.set(e.tenantId, [...(byTenant.get(e.tenantId) ?? []), e]);
  }
  for (const entries of byTenant.values()) verifyTenantChain(entries);
});

test('D5: generated shift briefs are tenant-scoped', async () => {
  const store = new AlphaVyzeStore();
  const veloraBrief = store.getSnapshot(asha).shiftBrief.text;
  const nsBrief = await store.refreshShiftBrief('en', northstar);
  assert.equal(store.getSnapshot(northstar).shiftBrief.text, nsBrief.text);
  assert.equal(store.getSnapshot(asha).shiftBrief.text, veloraBrief, "Northstar's brief must not replace Velora's");
});

// ---------- V3: focused case resolution ----------

test('V3: voice/command case focus honours the analyst selection but never crosses tenants', () => {
  const store = new AlphaVyzeStore();
  store.loadScenario('cross-bank-10k', asha);
  const veloraCases = store.getSnapshot(asha).cases;
  assert.ok(veloraCases.length >= 2, 'P1 exposes multiple cases to the federated Velora analyst');
  const second = veloraCases[1];

  assert.equal(store.resolveFocusCase(asha, second.id)?.id, second.id);
  assert.equal(store.resolveFocusCase(asha, second.displayCode)?.id, second.id, 'display code also resolves');
  assert.equal(store.resolveFocusCase(asha, undefined)?.id, veloraCases[0].id);

  // Orbis analyst asking for a Velora case gets their own case, never the foreign one.
  const veloraOnly = veloraCases.find((c) => c.tenantId === 'tenant-velora-demo');
  assert.ok(veloraOnly);
  const orbisFocus = store.resolveFocusCase(orbis, veloraOnly.id);
  assert.notEqual(orbisFocus?.tenantId, 'tenant-velora-demo');

  // The live voice system prompt names the focused case.
  const prompt = store.getLiveVoiceSystemPrompt(asha, 'en', second.id).systemPrompt;
  assert.ok(prompt.includes(second.displayCode));
});

// ---------- D6: quotas ----------

test('D6: tenant voice quotas reject excess use with 429 and isolate tenants', () => {
  const quota = new SlidingWindowQuota(3, 60_000, 'TTS_QUOTA_EXCEEDED', 'Tenant voice synthesis');
  const t0 = 1_000_000;
  quota.consume('tenant-velora-demo', t0);
  quota.consume('tenant-velora-demo', t0 + 1);
  quota.consume('tenant-velora-demo', t0 + 2);
  assertDomainError(() => quota.consume('tenant-velora-demo', t0 + 3), 'TTS_QUOTA_EXCEEDED', 429);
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

test('Voice WS: a ticket can only be redeemed by the same signed-in principal', async () => {
  const server = http.createServer();
  const wss = attachGeminiLiveProxy(
    server,
    () => ({ systemPrompt: 'test', aiKillSwitch: false }),
    () => {},
    async () => ({ summary: 'ok' }),
    (req) => getSessionActor(req)
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  const firstMessage = (token: string, cookie?: string) =>
    new Promise<{ msg: Record<string, unknown>; code: number }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/live?token=${encodeURIComponent(token)}`, {
        headers: cookie ? { cookie } : {},
      });
      let msg: Record<string, unknown> = {};
      ws.on('message', (data) => {
        msg = JSON.parse(data.toString());
      });
      ws.on('close', (code) => resolve({ msg, code }));
      ws.on('error', reject);
    });

  const prevKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    // Ticket issued to Asha, redeemed from a Northstar session → rejected.
    const t1 = issueVoiceSessionToken(asha, 'en');
    const stolen = await firstMessage(t1.token, cookieHeaderFor('actor-northstar'));
    assert.equal(stolen.msg.errorCode, 'UNAUTHORIZED_SESSION');
    assert.equal(stolen.code, 4401);

    // No session cookie at all → rejected.
    const t2 = issueVoiceSessionToken(asha, 'en');
    const anon = await firstMessage(t2.token);
    assert.equal(anon.msg.errorCode, 'UNAUTHORIZED_SESSION');

    // Same principal → passes auth and reaches the (unconfigured) Gemini gate. Never READY.
    const t3 = issueVoiceSessionToken(asha, 'en');
    const own = await firstMessage(t3.token, cookieHeaderFor('actor-asha'));
    assert.equal(own.msg.errorCode, 'NOT_CONFIGURED');
    assert.notEqual(own.msg.status, 'READY');
  } finally {
    if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevKey;
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
