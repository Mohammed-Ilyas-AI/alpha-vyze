/**
 * Phase 3.1 — persona accountability.
 *
 * - The Command Center profile label for an analyst stays "FRAUD ANALYST" (UI unchanged).
 * - Approvals, execution requests and audit entries are attributed to the canonical userId
 *   from the verified session, never to a display name, persona label or membership id.
 * - 4-eyes is evaluated on the canonical userId, so it holds across one human's memberships
 *   and across separate sessions.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { withSystemContext } from '../server/context/requestContext.ts';
import type { AuditLogEntry, CaseRecord } from '../src/domain/types.ts';
import { createTestStack, type TestStack } from './helpers/stack.ts';

type Snap = { cases: CaseRecord[] };
type Proposal = { id: string; revision: number; proposerId: string; approverId?: string; actionExecutionKey: string };

const auditFor = (stack: TestStack, entityId: string): Promise<AuditLogEntry[]> =>
  withSystemContext('test', async () =>
    (await stack.services.deps.repos.audit.listReadable()).filter((e) => e.entityId === entityId)
  );

test('Command Center keeps the FRAUD ANALYST profile label for analysts', () => {
  const app = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
  assert.match(app, /if \(!role \|\| role === 'ANALYST'\) return 'FRAUD ANALYST';/);
  assert.match(app, /FRAUD ANALYST Profile/);
});

test('Approval, execution request and audit are attributed to canonical userIds', async () => {
  const stack = await createTestStack();
  try {
    const asha = await stack.signIn('usr_asha');
    const caseId = (await stack.json<Snap>('GET', '/api/snapshot', { jar: asha })).body.cases[0].id;
    const proposed = await stack.json<{ proposal: Proposal }>('POST', '/api/actions/propose', {
      jar: asha,
      body: { caseId, actionType: 'HOLD_PAYMENT', rationale: 'Accountability probe.' },
    });
    assert.equal(proposed.status, 201);
    const p = proposed.body.proposal;
    assert.equal(p.proposerId, 'usr_asha');

    // Ravi signs in acting as APPROVER; the approval names usr_ravi, not the membership or role.
    const ravi = await stack.signIn('usr_ravi', { role: 'APPROVER' });
    const approved = await stack.json<{ proposal: Proposal }>('POST', `/api/actions/${p.id}/approve`, {
      jar: ravi,
      body: { expectedRevision: p.revision },
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal(approved.body.proposal.approverId, 'usr_ravi');

    const request = await withSystemContext('test', () =>
      stack.services.deps.repos.executionRequests.get(approved.body.proposal.actionExecutionKey)
    );
    assert.equal(request?.requestedBy.actorId, 'usr_ravi');

    const entries = await auditFor(stack, p.id);
    const proposedEntry = entries.find((e) => e.eventType === 'ACTION_PROPOSED');
    const approvedEntry = entries.find((e) => e.eventType === 'ACTION_APPROVED');
    assert.equal(proposedEntry?.actorId, 'usr_asha');
    assert.equal(approvedEntry?.actorId, 'usr_ravi');
    assert.equal(approvedEntry?.actorRole, 'APPROVER');
    for (const e of entries) {
      assert.ok(e.actorId.startsWith('usr_'), `audit actor is a canonical userId (${e.eventType}: ${e.actorId})`);
      assert.ok(!e.actorId.startsWith('mem_'));
    }
  } finally {
    await stack.close();
  }
});

test('4-eyes holds across roles and sessions of one human, in both directions', async () => {
  const stack = await createTestStack();
  try {
    // Ravi proposes while acting as APPROVER...
    const raviApprover = await stack.signIn('usr_ravi', { role: 'APPROVER' });
    const caseId = (await stack.json<Snap>('GET', '/api/snapshot', { jar: raviApprover })).body.cases[0].id;
    const proposed = await stack.json<{ proposal: Proposal }>('POST', '/api/actions/propose', {
      jar: raviApprover,
      body: { caseId, actionType: 'HOLD_PAYMENT', rationale: 'Ravi proposes from the approver seat.' },
    });
    assert.equal(proposed.status, 201);
    assert.equal(proposed.body.proposal.proposerId, 'usr_ravi');

    // ...and cannot approve it from a second, independent session in the same role.
    const secondSession = await stack.signIn('usr_ravi', { role: 'APPROVER' });
    assert.notEqual(secondSession.sessionId, raviApprover.sessionId);
    const self = await stack.json<{ error: string }>('POST', `/api/actions/${proposed.body.proposal.id}/approve`, {
      jar: secondSession,
      body: { expectedRevision: proposed.body.proposal.revision },
    });
    assert.equal(self.status, 403);
    assert.equal(self.body.error, 'FOUR_EYES_VIOLATION');

    // The denied attempt changes no financial state: no approval entry, no execution request.
    // Phase 4.1: the refusal itself is audited on the proposal's tenant chain, naming the
    // canonical userIds, the action, the tenant and the request reference.
    const entries = await auditFor(stack, proposed.body.proposal.id);
    assert.ok(!entries.some((e) => e.eventType === 'ACTION_APPROVED'));
    const denied = entries.filter((e) => e.eventType === 'SELF_APPROVAL_PROHIBITED');
    assert.equal(denied.length, 1);
    assert.equal(denied[0].actorId, 'usr_ravi');
    assert.equal(denied[0].actorRole, 'APPROVER');
    assert.equal(denied[0].tenantId, 'tenant-velora-demo');
    assert.equal(denied[0].entityId, proposed.body.proposal.id);
    assert.match(denied[0].summary, /usr_ravi \(APPROVER\) attempted to approve HOLD_PAYMENT/);
    assert.match(denied[0].summary, /proposed by usr_ravi in tenant-velora-demo/);
    assert.ok(denied[0].summary.includes(proposed.body.proposal.actionExecutionKey), 'request reference recorded');
    const pending = await withSystemContext('test', () =>
      stack.services.deps.repos.executionRequests.get(proposed.body.proposal.actionExecutionKey)
    );
    assert.equal(pending, null);

    const vikram = await stack.signIn('usr_vikram');
    const ok = await stack.json<{ proposal: Proposal }>('POST', `/api/actions/${proposed.body.proposal.id}/approve`, {
      jar: vikram,
      body: { expectedRevision: proposed.body.proposal.revision },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.proposal.approverId, 'usr_vikram');
  } finally {
    await stack.close();
  }
});
