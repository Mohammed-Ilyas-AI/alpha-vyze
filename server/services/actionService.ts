/**
 * ActionService: governed financial actions (propose -> 4-eyes approve -> outbox dispatch).
 *
 * ADR 0001 §3a transactional outbox:
 * - approve() is T1: the proposal becomes APPROVED and, in the same transaction, an execution
 *   request and an outbox record are written. Nothing talks to the bank here.
 * - The OutboxDispatcher (system context) is the ONLY caller of the bank connector. It claims the
 *   outbox record, calls the connector with the idempotency key, and records the outcome in T2.
 * - executeStatus() backs the legacy POST /api/actions/:id/execute route as a compatibility and
 *   status adapter (seam question 1). It never calls the connector: for AUTO_PERMITTED proposals
 *   it writes the T1 request, then waits for the dispatcher and reports the receipt. The response
 *   shape { proposal, receipt, idempotentReplay } is unchanged.
 * AI agents and voice tools can only propose; they have no path to approval or dispatch.
 */
import {
  assertActionTransition,
  assertFourEyesApproval,
  assertNoSensitiveSecrets,
  DomainConflictError,
} from '../../src/domain/stateMachines.ts';
import type {
  ActionType,
  ExecutionReceipt,
  FinancialActionProposal,
  TransactionRecord,
} from '../../src/domain/types.ts';
import { currentActor } from '../context/requestContext.ts';
import { scenarioRunIdFor, type ExecutionRequest, type OutboxRecord } from '../repositories/types.ts';
import type { AccessService } from './accessService.ts';
import type { CaseService } from './caseService.ts';
import type { OutboxDispatcher } from './outboxDispatcher.ts';
import { audit, auditDenial, emit, nowIso, type ServiceDeps } from './support.ts';

const PENDING_DISPATCH: ExecutionRequest['status'][] = ['PENDING', 'DISPATCHING', 'EXECUTION_UNKNOWN'];

export class ActionService {
  dispatcher!: OutboxDispatcher;

  constructor(
    private readonly deps: ServiceDeps,
    private readonly access: AccessService,
    private readonly cases: CaseService
  ) {}

  async getActionOrThrow(actionId: string): Promise<FinancialActionProposal> {
    return this.access.readOrThrow(
      this.deps.repos.actions,
      actionId,
      () => new DomainConflictError('ACTION_NOT_FOUND', `Action ${actionId} not found.`, 404)
    );
  }

  private async findTransactionOrThrow(transactionId: string): Promise<TransactionRecord> {
    return this.access.readOrThrow(
      this.deps.repos.transactions,
      transactionId,
      () => new DomainConflictError('TRANSACTION_NOT_FOUND', `Transaction ${transactionId} not found.`, 404)
    );
  }

  async propose(params: {
    caseId: string;
    actionType: ActionType;
    targetTransactionId?: string;
    rationale: string;
  }): Promise<FinancialActionProposal> {
    const { repos, uow } = this.deps;
    const actor = currentActor();
    this.access.assertCanOperate('Auditor role cannot propose actions.', actor);
    assertNoSensitiveSecrets(params.rationale);

    return uow.run(async () => {
      const c = await this.cases.getCaseOrThrow(params.caseId);
      let targetTx: TransactionRecord | undefined;
      if (params.targetTransactionId) {
        targetTx = await this.findTransactionOrThrow(params.targetTransactionId);
      } else if (params.actionType === 'HOLD_PAYMENT') {
        targetTx = (await repos.transactions.listReadable()).find(
          (t) => t.opaqueAccountToken === c.opaqueAccountToken && t.category !== 'ORDINARY' && t.paymentStatus === 'PENDING'
        );
      }

      const policy = await repos.policies.get(c.tenantId);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + policy.actionExpiryMinutes * 60 * 1000).toISOString();
      const n = await repos.sequences.next('ACT');
      const actionId = `ACT-${String(n).padStart(4, '0')}`;
      const executionKey = `exec::${c.tenantId}::${c.id}::${params.actionType}::${targetTx?.id ?? 'acct'}::${n}`;
      const initialStatus: FinancialActionProposal['status'] = policy.requireFourEyesApproval
        ? 'APPROVAL_REQUIRED'
        : 'AUTO_PERMITTED';

      const proposal: FinancialActionProposal = {
        id: actionId,
        caseId: c.id,
        tenantId: c.tenantId,
        actionType: params.actionType,
        targetTransactionId: targetTx?.id,
        targetAccountMasked: c.maskedAccount,
        amount: targetTx?.amount ?? c.totalObservedExposure,
        rationale: params.rationale,
        citedEvidenceIds: targetTx
          ? Array.from(new Set([targetTx.evidenceId, ...c.evidenceIds.slice(0, 3)]))
          : c.evidenceIds.slice(0, 4),
        status: initialStatus,
        proposerId: actor.actorId,
        proposerName: actor.displayName,
        actionExecutionKey: executionKey,
        revision: 1,
        expiresAt,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        policyNote:
          targetTx?.paymentStatus === 'SETTLED'
            ? 'WARNING: Target transaction is SETTLED. Connector will reject HOLD_PAYMENT under external finality rule (409).'
            : policy.requireFourEyesApproval
              ? '4-eyes approval required: an independent approver distinct from proposer must approve before bank connector dispatch.'
              : 'Auto-permitted by current tenant policy; ready for idempotent connector dispatch.',
        executionMode: 'SIMULATED_EXECUTION',
      };

      await repos.actions.insert(proposal, 'first');
      const nextCase = await this.cases.withFreshTruthChain({
        ...c,
        status: c.status === 'NEW' || c.status === 'INVESTIGATING' ? 'ACTION_PENDING' : c.status,
      });
      await repos.cases.save(nextCase);

      await audit(this.deps, {
        actor,
        eventType: 'ACTION_PROPOSED',
        entityType: 'ACTION',
        entityId: proposal.id,
        summary: `Proposed ${proposal.actionType}${proposal.targetTransactionId ? ` on ${proposal.targetTransactionId}` : ''} (${proposal.status}; NOT executed yet).`,
        tenantId: actor.tenantId,
      });
      emit(this.deps, 'action:updated', proposal, c.tenantId);
      return proposal;
    });
  }

  /** T1 records written together with the decision that authorizes dispatch. */
  private async writeExecutionRequest(proposal: FinancialActionProposal): Promise<void> {
    const { repos } = this.deps;
    const now = nowIso();
    const request: ExecutionRequest = {
      key: proposal.actionExecutionKey,
      tenantId: proposal.tenantId,
      actionId: proposal.id,
      caseId: proposal.caseId,
      actionType: proposal.actionType,
      targetTransactionId: proposal.targetTransactionId,
      targetAccountMasked: proposal.targetAccountMasked,
      status: 'PENDING',
      attempts: 0,
      requestedBy: currentActor(),
      requestedAt: now,
      updatedAt: now,
    };
    const outbox: OutboxRecord = {
      id: `OBX-${proposal.actionExecutionKey}`,
      tenantId: proposal.tenantId,
      type: 'EXECUTE_ACTION',
      key: proposal.actionExecutionKey,
      status: 'PENDING',
      attempts: 0,
      availableAt: now,
      createdAt: now,
    };
    await repos.executionRequests.insert(request);
    await repos.outbox.insert(outbox);
  }

  async approve(actionId: string, expectedRevision: number): Promise<FinancialActionProposal> {
    const { repos, uow } = this.deps;
    const actor = currentActor();
    if (actor.role === 'AUDITOR') {
      throw new DomainConflictError('AUDITOR_READ_ONLY', 'Auditor role cannot approve financial actions.', 403);
    }
    return uow.run(async (tx) => {
      const proposal = await this.getActionOrThrow(actionId);
      const policy = await repos.policies.get(proposal.tenantId);
      // 4-eyes compares canonical user ids: the same human in another role or session cannot approve.
      try {
        assertFourEyesApproval(proposal, actor.actorId, expectedRevision, policy.requireFourEyesApproval);
      } catch (err) {
        if (err instanceof DomainConflictError && err.code === 'FOUR_EYES_VIOLATION') {
          // Phase 4.1: the refused self-approval is itself an audit event on the proposal's tenant
          // chain. It is written after this transaction rolls back, so it survives the refusal.
          await auditDenial(this.deps, {
            actor,
            eventType: 'SELF_APPROVAL_PROHIBITED',
            entityType: 'ACTION',
            entityId: proposal.id,
            summary:
              `403 Self-approval prohibited: ${actor.actorId} (${actor.role}) attempted to approve ` +
              `${proposal.actionType} ${proposal.id} proposed by ${proposal.proposerId} in ${proposal.tenantId}; ` +
              `request ${proposal.actionExecutionKey} at revision ${expectedRevision}.`,
            tenantId: proposal.tenantId,
          });
        }
        throw err;
      }
      this.access.assertCanOperate('Auditor role cannot approve financial actions.', actor);
      this.access.assertApprover(actor);
      assertActionTransition(proposal.status, 'APPROVED');

      const next: FinancialActionProposal = {
        ...proposal,
        status: 'APPROVED',
        approverId: actor.actorId,
        approverName: actor.displayName,
        revision: proposal.revision + 1,
        updatedAt: nowIso(),
      };
      await repos.actions.save(next);
      // Immutable approval record; its unique id is the database-level guard against a second
      // approval of the same action in the same scenario run.
      const scenarioRunId = scenarioRunIdFor((await repos.workspace.get()).scenarioRunCounter);
      await repos.approvals.insert({
        id: `${scenarioRunId}:${next.id}`,
        tenantId: next.tenantId,
        scenarioRunId,
        actionId: next.id,
        caseId: next.caseId,
        actionType: next.actionType,
        proposerId: next.proposerId,
        approverId: actor.actorId,
        approverRole: actor.role,
        actionExecutionKey: next.actionExecutionKey,
        approvedRevision: next.revision,
        approvedAt: next.updatedAt,
      });
      const c = await repos.cases.get(next.caseId);
      if (c) await repos.cases.save(await this.cases.withFreshTruthChain(c));
      await this.writeExecutionRequest(next);

      await audit(this.deps, {
        actor,
        eventType: 'ACTION_APPROVED',
        entityType: 'ACTION',
        entityId: next.id,
        summary: `4-eyes approved ${next.actionType} by ${actor.displayName} (distinct from proposer ${next.proposerName}). Ready for connector dispatch.`,
        tenantId: actor.tenantId,
      });
      emit(this.deps, 'action:updated', next, next.tenantId);
      tx.afterCommit(() => this.dispatcher.kick());
      return next;
    });
  }

  async reject(actionId: string, reason?: string): Promise<FinancialActionProposal> {
    const { repos, uow } = this.deps;
    const actor = currentActor();
    this.access.assertCanOperate('Auditor role cannot reject actions.', actor);
    return uow.run(async () => {
      const proposal = await this.getActionOrThrow(actionId);
      if (actor.role !== 'APPROVER' && proposal.proposerId !== actor.actorId) {
        throw new DomainConflictError(
          'REJECT_NOT_PERMITTED',
          'Only an approver or the original proposer may reject a financial action.',
          403
        );
      }
      assertActionTransition(proposal.status, 'REJECTED');
      const next: FinancialActionProposal = {
        ...proposal,
        status: 'REJECTED',
        failureReason: reason || `Rejected by ${actor.displayName}`,
        revision: proposal.revision + 1,
        updatedAt: nowIso(),
      };
      await repos.actions.save(next);
      const c = await repos.cases.get(next.caseId);
      if (c) await repos.cases.save(await this.cases.withFreshTruthChain(c));
      await audit(this.deps, {
        actor,
        eventType: 'ACTION_REJECTED',
        entityType: 'ACTION',
        entityId: next.id,
        summary: `Rejected ${next.actionType}: ${next.failureReason}`,
        tenantId: actor.tenantId,
      });
      emit(this.deps, 'action:updated', next, next.tenantId);
      return next;
    });
  }

  private async markReported(key: string): Promise<void> {
    await this.deps.uow.run(async () => {
      const req = await this.deps.repos.executionRequests.get(key);
      if (req && !req.reportedAt) {
        await this.deps.repos.executionRequests.save({ ...req, reportedAt: nowIso() });
      }
    });
  }

  private failureError(req: ExecutionRequest): DomainConflictError {
    const f = req.failure ?? { code: 'BANK_REJECTED', message: 'Bank connector refused the action.', statusCode: 409 };
    return new DomainConflictError(f.code, f.message, f.statusCode);
  }

  /** Legacy /execute: compatibility + status adapter over the outbox (never calls the bank). */
  async executeStatus(
    actionId: string
  ): Promise<{ proposal: FinancialActionProposal; receipt: ExecutionReceipt; idempotentReplay: boolean }> {
    const { repos, uow } = this.deps;
    const actor = currentActor();
    this.access.assertCanOperate('Auditor role cannot execute actions.', actor);
    const proposal = await this.getActionOrThrow(actionId);
    const key = proposal.actionExecutionKey;

    const existingReceipt = await repos.receipts.findByExecutionKey(key);
    let request = await repos.executionRequests.get(key);
    if (existingReceipt) {
      if (request && !request.reportedAt) {
        await this.markReported(key);
        return { proposal: await this.getActionOrThrow(actionId), receipt: existingReceipt, idempotentReplay: false };
      }
      await uow.run(async () => {
        await audit(this.deps, {
          actor,
          eventType: 'ACTION_IDEMPOTENT_REPLAY',
          entityType: 'RECEIPT',
          entityId: existingReceipt.id,
          summary: `Idempotent replay guarded for key ${key}: returned existing receipt ${existingReceipt.id} without duplicate bank hold.`,
          tenantId: actor.tenantId,
        });
      });
      return { proposal, receipt: existingReceipt, idempotentReplay: true };
    }

    if (request?.status === 'FAILED' && !request.reportedAt) {
      await this.markReported(key);
      throw this.failureError(request);
    }

    const dispatchable =
      proposal.status === 'APPROVED' ||
      proposal.status === 'AUTO_PERMITTED' ||
      (request !== null && PENDING_DISPATCH.includes(request.status));
    if (!dispatchable) {
      throw new DomainConflictError(
        'ACTION_NOT_APPROVED',
        `Cannot dispatch ${proposal.id} in state ${proposal.status}. Complete 4-eyes approval first.`,
        409
      );
    }

    if (!request) {
      // AUTO_PERMITTED (no approval step): this call is the authorizing decision, so it writes T1.
      await uow.run(async (tx) => {
        const fresh = await this.getActionOrThrow(actionId);
        if (!(await repos.executionRequests.get(key))) await this.writeExecutionRequest(fresh);
        tx.afterCommit(() => this.dispatcher.kick());
      });
    }

    await this.dispatcher.dispatchKey(key);

    const receipt = await repos.receipts.findByExecutionKey(key);
    request = await repos.executionRequests.get(key);
    if (receipt) {
      await this.markReported(key);
      return { proposal: await this.getActionOrThrow(actionId), receipt, idempotentReplay: false };
    }
    if (request?.status === 'FAILED') {
      await this.markReported(key);
      throw this.failureError(request);
    }
    throw new DomainConflictError(
      'EXECUTION_PENDING_RECONCILIATION',
      `Bank outcome for ${proposal.id} is not confirmed yet (${request?.status ?? 'PENDING'}). Reconciliation with the same execution key is scheduled; no duplicate hold will be placed.`,
      409
    );
  }
}
