/**
 * Phase 3.1 — lawful-oversight access auditing over the real HTTP stack.
 *
 * Policy under test: per-case disclosures to an oversight session are audited once per
 * (session, grant, case) per dedupe window, into the GRANTOR tenant's hash chain, with grant,
 * tenants, canonical userId, case, purpose and request id. Document Q&A and exports are audited
 * on every call. Snapshot polling is not audited. Other roles produce no oversight events.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { runWithContext, userContextFor, withSystemContext } from '../server/context/requestContext.ts';
import { AUDIT_GENESIS_HASH } from '../server/persistence/memory/memoryRepositories.ts';
import { DEMO_TENANTS } from '../server/persistence/tenantGuard.ts';
import { DEMO_ACTORS } from '../server/store.ts';
import { computeAuditHash } from '../src/domain/evidenceGuard.ts';
import type { AuditLogEntry, CaseRecord, TenantId } from '../src/domain/types.ts';
import { createTestStack, type TestStack } from './helpers/stack.ts';

type Snap = { cases: CaseRecord[] };

async function allAudit(stack: TestStack): Promise<AuditLogEntry[]> {
  return withSystemContext('test', () => stack.services.deps.repos.audit.listReadable());
}
async function oversightEvents(stack: TestStack): Promise<AuditLogEntry[]> {
  return (await allAudit(stack)).filter((e) => e.eventType.startsWith('OVERSIGHT_'));
}

/** Recomputes every tenant chain from genesis; returns the first broken entry id, if any. */
function brokenChainEntry(entries: AuditLogEntry[]): string | null {
  const byTenant = new Map<string, AuditLogEntry[]>();
  for (const e of entries) byTenant.set(e.tenantId, [...(byTenant.get(e.tenantId) ?? []), e]);
  for (const list of byTenant.values()) {
    let prev = AUDIT_GENESIS_HASH;
    for (const e of [...list].sort((a, b) => a.seq - b.seq)) {
      const payload = `${e.seq}|${e.tenantId}|${e.actorId}|${e.eventType}|${e.entityId}|${e.summary}|${e.timestamp}`;
      if (e.prevHash !== prev || e.entryHash !== computeAuditHash(prev, payload)) return e.id;
      prev = e.entryHash;
    }
  }
  return null;
}

test('Oversight case access is audited once per session and case into the grantor chain', async () => {
  const stack = await createTestStack();
  try {
    const jco = await stack.signIn('usr_jco');
    const snap = await stack.json<Snap>('GET', '/api/snapshot', { jar: jco });
    const caseRecord = snap.body.cases[0];
    assert.ok(caseRecord, 'oversight sees a case');

    // Polling the snapshot is never a per-case disclosure.
    for (let i = 0; i < 3; i += 1) await stack.json('GET', '/api/snapshot', { jar: jco });
    assert.equal((await oversightEvents(stack)).length, 0, 'snapshot polling is not audited');

    for (let i = 0; i < 3; i += 1) {
      assert.equal((await stack.req('GET', `/api/cases/${caseRecord.id}`, { jar: jco })).status, 200);
      assert.equal((await stack.req('GET', `/api/cases/${caseRecord.id}/graph`, { jar: jco })).status, 200);
    }
    const events = await oversightEvents(stack);
    assert.equal(events.length, 1, 'repeated views of the same case in one session collapse to one entry');
    const [e] = events;
    assert.equal(e.eventType, 'OVERSIGHT_CASE_ACCESS');
    assert.equal(e.entityType, 'ACCESS');
    assert.equal(e.entityId, caseRecord.id);
    assert.equal(e.tenantId, 'tenant-velora-demo', 'written into the grantor tenant chain');
    assert.equal(e.actorId, 'usr_jco', 'attributed to the canonical userId');
    assert.equal(e.actorRole, 'LAWFUL_OVERSIGHT');
    assert.match(e.summary, /grant=grant_jco_velora_read /);
    assert.match(e.summary, /grantor=tenant-velora-demo grantee=tenant-velora-demo/);
    assert.match(e.summary, /user=usr_jco /);
    assert.match(e.summary, new RegExp(`case=${caseRecord.id} caseTenant=${caseRecord.tenantId}`));
    assert.match(e.summary, /purpose=LAWFUL_REQUEST_SIMULATED-2026-884/);
    assert.match(e.summary, /request=[0-9a-f-]{36}/);
    assert.ok(!Number.isNaN(Date.parse(e.timestamp)));

    // A second session of the same user is a separate access.
    const jco2 = await stack.signIn('usr_jco');
    await stack.req('GET', `/api/cases/${caseRecord.id}`, { jar: jco2 });
    assert.equal((await oversightEvents(stack)).length, 2);
    assert.equal(brokenChainEntry(await allAudit(stack)), null, 'every tenant chain still verifies');
  } finally {
    await stack.close();
  }
});

test('Oversight case access is recorded again after the dedupe window', async () => {
  const stack = await createTestStack({ services: { oversight: { dedupeMs: 40 } } });
  try {
    const jco = await stack.signIn('usr_jco');
    const caseId = (await stack.json<Snap>('GET', '/api/snapshot', { jar: jco })).body.cases[0].id;
    await stack.req('GET', `/api/cases/${caseId}`, { jar: jco });
    await stack.req('GET', `/api/cases/${caseId}`, { jar: jco });
    assert.equal((await oversightEvents(stack)).length, 1);
    await new Promise((r) => setTimeout(r, 60));
    await stack.req('GET', `/api/cases/${caseId}/graph`, { jar: jco });
    assert.equal((await oversightEvents(stack)).length, 2);
  } finally {
    await stack.close();
  }
});

test('Oversight document Q&A and every export are audited separately, on every call', async () => {
  const stack = await createTestStack();
  try {
    const asha = await stack.signIn('usr_asha');
    const caseId = (await stack.json<Snap>('GET', '/api/snapshot', { jar: asha })).body.cases[0].id;
    const created = await stack.json<{ document: { id: string } }>('POST', '/api/documents/analyze-sample', {
      jar: asha,
      body: { caseId },
    });
    assert.equal(created.status, 201);
    const docId = created.body.document.id;

    const jco = await stack.signIn('usr_jco');
    for (const question of ['Which bank attested the corridor?', 'What is the reference number?']) {
      const r = await stack.req('POST', `/api/documents/${docId}/ask`, { jar: jco, body: { question } });
      assert.equal(r.status, 200);
    }
    assert.equal((await stack.req('GET', '/api/export/bundle', { jar: jco })).status, 200);
    assert.equal((await stack.req('GET', '/api/export/bundle', { jar: jco })).status, 200);
    assert.equal((await stack.req('GET', '/api/export/report.md', { jar: jco })).status, 200);

    const events = await oversightEvents(stack);
    const count = (t: string) => events.filter((e) => e.eventType === t).length;
    assert.equal(count('OVERSIGHT_DOCUMENT_QA'), 2);
    assert.equal(count('OVERSIGHT_EXPORT_BUNDLE'), 2);
    assert.equal(count('OVERSIGHT_EXPORT_REPORT'), 1);
    const qa = events.find((e) => e.eventType === 'OVERSIGHT_DOCUMENT_QA');
    assert.equal(qa?.entityId, docId);
    assert.equal(qa?.entityType, 'DOCUMENT');
    assert.match(qa?.summary ?? '', new RegExp(`document=${docId} documentTenant=tenant-velora-demo case=${caseId}`));
    assert.ok(events.every((e) => e.tenantId === 'tenant-velora-demo' && e.actorId === 'usr_jco'));
    // The bank-side DOCUMENT_QA entry is still written as before.
    assert.ok((await allAudit(stack)).some((e) => e.eventType === 'DOCUMENT_QA' && e.actorId === 'usr_jco'));
  } finally {
    await stack.close();
  }
});

test('Bank operators and auditors produce no oversight access events', async () => {
  const stack = await createTestStack();
  try {
    for (const userId of ['usr_asha', 'usr_vikram', 'usr_meera']) {
      const jar = await stack.signIn(userId);
      const snap = await stack.json<Snap>('GET', '/api/snapshot', { jar });
      if (snap.body.cases[0]) await stack.req('GET', `/api/cases/${snap.body.cases[0].id}`, { jar });
      await stack.req('GET', '/api/export/bundle', { jar });
    }
    assert.equal((await oversightEvents(stack)).length, 0);
  } finally {
    await stack.close();
  }
});

test('A grant from another tenant is audited into that grantor tenant chain, not the oversight tenant', async () => {
  const stack = await createTestStack();
  try {
    const northstar = DEMO_TENANTS.find((t) => t !== 'tenant-velora-demo') as TenantId;
    const ctx = userContextFor(Object.values(DEMO_ACTORS).find((a) => a.role === 'LAWFUL_OVERSIGHT')!, {
      userId: 'usr_jco',
      sessionId: 'sess-test',
      grants: [
        {
          grantId: 'GRANT-NORTHSTAR-TEST',
          grantorTenantId: northstar,
          granteeTenantId: 'tenant-velora-demo',
          scope: 'READ',
          lawfulRequestId: 'LR-TEST-1',
          expiresAt: '2099-01-01T00:00:00.000Z',
        },
      ],
    });
    const entry = await runWithContext(ctx, () =>
      stack.services.oversight.recordCaseAccess({ id: 'CASE-NS-PROBE', tenantId: northstar }, 'CASE_VIEW')
    );
    assert.equal(entry?.tenantId, northstar);
    assert.equal(entry?.actorId, ctx.actor.actorId);
    assert.match(entry?.summary ?? '', new RegExp(`grant=GRANT-NORTHSTAR-TEST grantor=${northstar} grantee=tenant-velora-demo`));
    assert.match(entry?.summary ?? '', /purpose=LR-TEST-1/);
    assert.equal(brokenChainEntry(await allAudit(stack)), null);

    // No active grant: nothing is recorded (the read itself would already be denied).
    const expired = { ...ctx, grants: ctx.grants.map((g) => ({ ...g, expiresAt: '2000-01-01T00:00:00.000Z' })) };
    const none = await runWithContext(expired, () =>
      stack.services.oversight.recordCaseAccess({ id: 'CASE-NS-PROBE-2', tenantId: northstar }, 'CASE_VIEW')
    );
    assert.equal(none, null);
  } finally {
    await stack.close();
  }
});
