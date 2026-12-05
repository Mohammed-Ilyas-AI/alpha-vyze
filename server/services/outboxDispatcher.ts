/**
 * OutboxDispatcher (ADR 0001 §3a). The only component that calls the bank connector.
 *
 * For each due outbox record, in a SYSTEM context:
 *   claim (tx)    lease the record; proposal APPROVED | AUTO_PERMITTED | FAILED -> REQUESTED
 *   call          connector.submit(key) — or, after an unknown outcome, connector.lookup(key)
 *                 first and resubmit with the SAME key only if the bank has no record of it
 *   record (T2)   ACKNOWLEDGED: payment HELD, receipt, case/alert/brief updates, audit
 *                 REJECTED:     proposal FAILED with the bank's reason, audit
 *                 UNKNOWN:      proposal EXECUTION_UNKNOWN, retry with back-off;
 *                               after maxAttempts the request goes to MANUAL_REVIEW
 * The bank never sees a key twice with different effects (connector idempotency), and our side
 * never records two receipts for one key (receipt lookup by key inside T2).
 *
 * Recovery (Phase 3.1):
 *   - start() runs a background sweep every `sweepIntervalMs`, so due records are processed even
 *     when no new approval kicks the dispatcher (restart, retries after back-off, other workers).
 *   - A LEASED record whose lease expired belongs to a dispatcher that crashed or hung mid-call.
 *     It is treated as AMBIGUOUS: the bank is asked about the same key first, and the instruction
 *     is re-sent with the same key only if the bank has no record of it.
 *   - Attempts are bounded: once `maxAttempts` claims are used, the dispatcher never re-sends;
 *     an outcome still unknown after a final lookup goes to MANUAL_REVIEW.
 *   - stop() ends the sweep and retry timers and waits (bounded) for in-flight calls; a new
 *     dispatcher on the same database resumes from the persisted outbox.
 */
import { assertActionTransition, assertPaymentTransition } from '../../src/domain/stateMachines.ts';
import type { ExecutionReceipt, FinancialActionProposal } from '../../src/domain/types.ts';
import { BankTimeoutError, type BankInstruction, type BankOutcome } from '../connectors/mockBankConnector.ts';
import { withSystemContext } from '../context/requestContext.ts';
import type { ExecutionRequest, OutboxRecord } from '../repositories/types.ts';
import type { CaseService } from './caseService.ts';
import { audit, emit, nowIso, type ServiceDeps } from './support.ts';

export interface DispatcherOptions {
  maxAttempts?: number;
  leaseMs?: number;
  /** Back-off before retrying an unknown outcome (ms) for the given attempt number. */
  backoffMs?: (attempt: number) => number;
  /** Disable the automatic drain after approval (tests drive dispatch explicitly). */
  autoDispatch?: boolean;
  /** Background sweep period; 0 disables it. Default 2000 ms (only when autoDispatch is on). */
  sweepIntervalMs?: number;
}

interface Claim {
  record: OutboxRecord;
  request: ExecutionRequest;
  proposal: FinancialActionProposal;
  reconcile: boolean;
}

const RECEIPT_SUFFIX = /No hold executed yet\.|(?:\d+ simulated hold receipts? acknowledged\.)/;

export class OutboxDispatcher {
  private inFlight = new Map<string, Promise<void>>();
  private drainScheduled = false;
  private retryTimers = new Set<ReturnType<typeof setTimeout>>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private readonly sweepIntervalMs: number;
  private readonly maxAttempts: number;
  private readonly leaseMs: number;
  private readonly backoffMs: (attempt: number) => number;
  private readonly autoDispatch: boolean;
  readonly owner = `dispatcher-${process.pid}`;

  constructor(
    private readonly deps: ServiceDeps,
    private readonly cases: CaseService,
    opts: DispatcherOptions = {}
  ) {
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.leaseMs = opts.leaseMs ?? 30_000;
    this.backoffMs = opts.backoffMs ?? ((attempt) => Math.min(30_000, 500 * 2 ** (attempt - 1)));
    this.autoDispatch = opts.autoDispatch ?? true;
    this.sweepIntervalMs = opts.sweepIntervalMs ?? 2000;
  }

  /** Starts the background sweep (idempotent). */
  start(): void {
    this.stopped = false;
    if (this.sweepTimer || this.sweepIntervalMs <= 0) return;
    this.sweepTimer = setInterval(() => {
      void this.drain().catch((err) => console.error('[outbox] sweep failed:', err));
    }, this.sweepIntervalMs);
    this.sweepTimer.unref?.();
  }

  get running(): boolean {
    return this.sweepTimer !== null && !this.stopped;
  }

  /** Schedules a drain of all due outbox records (after a T1 commit). */
  kick(): void {
    if (!this.autoDispatch || this.drainScheduled || this.stopped) return;
    this.drainScheduled = true;
    setImmediate(() => {
      this.drainScheduled = false;
      void this.drain().catch((err) => console.error('[outbox] drain failed:', err));
    });
  }

  /** Processes every due record now. */
  async drain(): Promise<number> {
    let processed = 0;
    for (;;) {
      if (this.stopped) return processed;
      const next = await withSystemContext('outbox-dispatcher', () =>
        this.deps.repos.outbox.nextDue(nowIso())
      );
      if (!next) return processed;
      await this.dispatchKey(next.key);
      processed += 1;
      if (processed > 10_000) return processed;
    }
  }

  /** Processes one key (or waits for the dispatch already in flight for it). */
  dispatchKey(key: string): Promise<void> {
    const running = this.inFlight.get(key);
    if (running) return running;
    const p = withSystemContext('outbox-dispatcher', () => this.process(key)).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, p);
    return p;
  }

  /**
   * Stops the sweep and retry timers and waits up to `waitMs` for in-flight dispatches. A call
   * that does not finish in time keeps its lease; once the lease expires another dispatcher
   * reconciles it by key (never a blind re-send).
   */
  async stop(waitMs = 5000): Promise<void> {
    this.stopped = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    for (const t of this.retryTimers) clearTimeout(t);
    this.retryTimers.clear();
    const pending = [...this.inFlight.values()];
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, waitMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  private async claim(key: string): Promise<Claim | null> {
    const { repos, uow } = this.deps;
    return uow.run(async () => {
      const now = nowIso();
      const record = await repos.outbox.nextDue(now, key);
      if (!record) return null;
      const request = await repos.executionRequests.get(key);
      const proposal = request ? await repos.actions.get(request.actionId) : null;
      if (!request || !proposal) {
        await repos.outbox.save({ ...record, status: 'DONE', lastError: 'Execution request or proposal missing.' });
        return null;
      }
      const leased: OutboxRecord = {
        ...record,
        status: 'LEASED',
        attempts: record.attempts + 1,
        leaseOwner: this.owner,
        leaseUntil: new Date(Date.now() + this.leaseMs).toISOString(),
      };
      await repos.outbox.save(leased);

      let current = proposal;
      // An expired lease (or a request left DISPATCHING) means a previous dispatcher may have
      // reached the bank: reconcile by key before any re-send.
      const leaseExpired = record.status === 'LEASED';
      const reconcile = proposal.status === 'EXECUTION_UNKNOWN' || leaseExpired || request.status === 'DISPATCHING';
      if (leaseExpired) {
        await audit(this.deps, {
          actor: request.requestedBy,
          eventType: 'ACTION_DISPATCH_LEASE_EXPIRED',
          entityType: 'ACTION',
          entityId: proposal.id,
          summary: `Dispatch lease held by ${record.leaseOwner ?? 'unknown worker'} expired for key ${request.key}; reconciling with the bank by the same key before any re-send.`,
          tenantId: request.tenantId,
        });
      }
      if (!reconcile && proposal.status !== 'REQUESTED') {
        assertActionTransition(proposal.status, 'REQUESTED');
        current = { ...proposal, status: 'REQUESTED', updatedAt: now };
        await repos.actions.save(current);
      }
      const req: ExecutionRequest = { ...request, status: 'DISPATCHING', attempts: request.attempts + 1, updatedAt: now };
      await repos.executionRequests.save(req);
      return { record: leased, request: req, proposal: current, reconcile };
    });
  }

  private async process(key: string): Promise<void> {
    const claim = await this.claim(key);
    if (!claim) return;

    const instruction: BankInstruction = {
      key,
      tenantId: claim.request.tenantId,
      actionType: claim.request.actionType,
      targetTransactionId: claim.request.targetTransactionId,
      targetAccountMasked: claim.request.targetAccountMasked,
    };
    const ledger = {
      paymentStatus: async (txId: string) => (await this.deps.repos.transactions.get(txId))?.paymentStatus ?? null,
    };

    let outcome: BankOutcome | null = null;
    let unknownReason = '';
    try {
      if (claim.reconcile) outcome = await this.deps.connector.lookup(key);
      if (!outcome) {
        if (claim.record.attempts > this.maxAttempts) {
          unknownReason = `attempts exhausted (${claim.record.attempts - 1}/${this.maxAttempts}); bank has no record of the key`;
        } else {
          outcome = await this.deps.connector.submit(instruction, ledger);
        }
      }
    } catch (err) {
      unknownReason = err instanceof BankTimeoutError ? err.message : `Connector error: ${String(err)}`;
    }

    if (outcome?.outcome === 'ACKNOWLEDGED') await this.recordAcknowledged(claim, outcome);
    else if (outcome?.outcome === 'REJECTED') await this.recordRejected(claim, outcome);
    else await this.recordUnknown(claim, unknownReason);
  }

  private async recordAcknowledged(claim: Claim, outcome: Extract<BankOutcome, { outcome: 'ACKNOWLEDGED' }>): Promise<void> {
    const { repos, uow, telemetry } = this.deps;
    await uow.run(async () => {
      const key = claim.request.key;
      const proposal = await repos.actions.get(claim.proposal.id);
      const duplicate = await repos.receipts.findByExecutionKey(key);
      if (!proposal || duplicate || (proposal.status !== 'REQUESTED' && proposal.status !== 'EXECUTION_UNKNOWN')) {
        await repos.outbox.save({ ...claim.record, status: 'DONE' });
        return;
      }

      let previousPaymentStatus: ExecutionReceipt['previousPaymentStatus'];
      let resultingPaymentStatus: ExecutionReceipt['resultingPaymentStatus'];
      if (proposal.actionType === 'HOLD_PAYMENT' && proposal.targetTransactionId) {
        const tx = await repos.transactions.get(proposal.targetTransactionId);
        if (tx) {
          assertPaymentTransition(tx.paymentStatus, 'HELD');
          previousPaymentStatus = tx.paymentStatus;
          resultingPaymentStatus = 'HELD';
          await repos.transactions.save({ ...tx, paymentStatus: 'HELD' });
        }
      }

      assertActionTransition(proposal.status, 'ACKNOWLEDGED');
      const updatedAt = nowIso();
      const allReceipts = await repos.receipts.listAll();
      const receipt: ExecutionReceipt = {
        id: `RCPT-${String(allReceipts.length + 1).padStart(4, '0')}`,
        actionId: proposal.id,
        caseId: proposal.caseId,
        tenantId: proposal.tenantId,
        actionExecutionKey: proposal.actionExecutionKey,
        actionType: proposal.actionType,
        targetTransactionId: proposal.targetTransactionId,
        previousPaymentStatus,
        resultingPaymentStatus,
        bankConnectorRef: outcome.bankRef,
        executionMode: 'SIMULATED_EXECUTION',
        status: 'ACKNOWLEDGED',
        executedAt: updatedAt,
        connectorLatencyMs: outcome.latencyMs,
        message:
          proposal.actionType === 'HOLD_PAYMENT'
            ? `Mock-bank acknowledged HOLD on ${proposal.targetTransactionId} (${previousPaymentStatus} -> HELD) [SIMULATED_EXECUTION].`
            : `Mock-bank acknowledged ${proposal.actionType} on ${proposal.targetAccountMasked} [SIMULATED_EXECUTION].`,
      };
      const acknowledged: FinancialActionProposal = {
        ...proposal,
        status: 'ACKNOWLEDGED',
        revision: proposal.revision + 1,
        updatedAt,
        receiptId: receipt.id,
      };
      await repos.actions.save(acknowledged);
      await repos.receipts.insert(receipt, 'first');
      telemetry.update({ connectorMs: outcome.latencyMs, updatedAt: receipt.executedAt });

      const receipts = [receipt, ...allReceipts];
      const caseRcptCount = receipts.filter((r) => r.caseId === proposal.caseId).length;
      const c = await repos.cases.get(proposal.caseId);
      if (c) {
        const rcptPhrase = `${caseRcptCount} simulated hold receipt${caseRcptCount === 1 ? '' : 's'} acknowledged [SIMULATED_EXECUTION].`;
        const withText = {
          ...c,
          supervisorSynthesis: c.supervisorSynthesis.replace(
            /No hold has been executed yet\.|(?:\d+ simulated hold receipts? acknowledged \[SIMULATED_EXECUTION\]\.)/,
            rcptPhrase
          ),
        };
        await repos.cases.save(await this.cases.withFreshTruthChain(withText));
      }

      const alert = (await repos.alerts.listAll()).find((a) => a.caseId === proposal.caseId);
      if (alert) {
        await repos.alerts.save({
          ...alert,
          summary: alert.summary.replace(
            RECEIPT_SUFFIX,
            `${caseRcptCount} simulated hold receipt${caseRcptCount === 1 ? '' : 's'} acknowledged.`
          ),
        });
      }

      const brief = await repos.briefs.get(proposal.tenantId);
      if (brief && brief.kind === 'SCENARIO_DEFAULT' && brief.brief.source === 'DETERMINISTIC') {
        const totalRcpts = receipts.filter((r) => r.tenantId === proposal.tenantId).length;
        await repos.briefs.save({
          ...brief,
          brief: {
            ...brief.brief,
            text: brief.brief.text.replace(
              RECEIPT_SUFFIX,
              `${totalRcpts} simulated hold receipt${totalRcpts === 1 ? '' : 's'} acknowledged.`
            ),
            generatedAt: receipt.executedAt,
          },
        });
      }

      await audit(this.deps, {
        actor: claim.request.requestedBy,
        eventType: 'ACTION_EXECUTED',
        entityType: 'RECEIPT',
        entityId: receipt.id,
        summary: `${receipt.message} Key=${receipt.actionExecutionKey}`,
        tenantId: proposal.tenantId,
      });
      await repos.outbox.save({ ...claim.record, status: 'DONE' });
      await repos.executionRequests.save({ ...claim.request, status: 'ACKNOWLEDGED', receiptId: receipt.id, updatedAt });
      emit(this.deps, 'receipt:created', { proposal: acknowledged, receipt }, proposal.tenantId);
    });
  }

  private async recordRejected(claim: Claim, outcome: Extract<BankOutcome, { outcome: 'REJECTED' }>): Promise<void> {
    const { repos, uow } = this.deps;
    await uow.run(async () => {
      const proposal = await repos.actions.get(claim.proposal.id);
      if (!proposal || (proposal.status !== 'REQUESTED' && proposal.status !== 'EXECUTION_UNKNOWN')) {
        await repos.outbox.save({ ...claim.record, status: 'DONE' });
        return;
      }
      assertActionTransition(proposal.status, 'FAILED');
      const updatedAt = nowIso();
      const failed: FinancialActionProposal = {
        ...proposal,
        status: 'FAILED',
        failureReason: outcome.message,
        revision: proposal.revision + 1,
        updatedAt,
      };
      await repos.actions.save(failed);
      const c = await repos.cases.get(proposal.caseId);
      if (c) await repos.cases.save(await this.cases.withFreshTruthChain(c));
      await audit(this.deps, {
        actor: claim.request.requestedBy,
        eventType: 'ACTION_EXECUTION_REFUSED',
        entityType: 'RECEIPT',
        entityId: proposal.id,
        summary: `Mock-bank connector refused ${proposal.actionType} on ${proposal.targetTransactionId ?? proposal.targetAccountMasked}: ${outcome.message}`,
        tenantId: proposal.tenantId,
      });
      await repos.outbox.save({ ...claim.record, status: 'DONE' });
      await repos.executionRequests.save({
        ...claim.request,
        status: 'FAILED',
        failure: { code: outcome.code, message: outcome.message, statusCode: outcome.statusCode },
        updatedAt,
      });
      emit(this.deps, 'action:updated', failed, failed.tenantId);
    });
  }

  private async recordUnknown(claim: Claim, reason: string): Promise<void> {
    const { repos, uow } = this.deps;
    let retryIn: number | null = null;
    await uow.run(async () => {
      const proposal = await repos.actions.get(claim.proposal.id);
      if (!proposal) {
        await repos.outbox.save({ ...claim.record, status: 'DONE' });
        return;
      }
      const updatedAt = nowIso();
      let current = proposal;
      const firstUnknown = proposal.status === 'REQUESTED';
      if (firstUnknown) {
        assertActionTransition(proposal.status, 'EXECUTION_UNKNOWN');
        current = { ...proposal, status: 'EXECUTION_UNKNOWN', revision: proposal.revision + 1, updatedAt };
        await repos.actions.save(current);
      }
      const exhausted = claim.record.attempts >= this.maxAttempts;
      if (exhausted) {
        await repos.outbox.save({ ...claim.record, status: 'DEAD', lastError: reason });
        await repos.executionRequests.save({ ...claim.request, status: 'MANUAL_REVIEW', updatedAt });
      } else {
        retryIn = this.backoffMs(claim.record.attempts);
        await repos.outbox.save({
          ...claim.record,
          status: 'PENDING',
          leaseOwner: undefined,
          leaseUntil: undefined,
          availableAt: new Date(Date.now() + retryIn).toISOString(),
          lastError: reason,
        });
        await repos.executionRequests.save({ ...claim.request, status: 'EXECUTION_UNKNOWN', updatedAt });
      }
      if (firstUnknown || exhausted) {
        await audit(this.deps, {
          actor: claim.request.requestedBy,
          eventType: exhausted ? 'ACTION_EXECUTION_MANUAL_REVIEW' : 'ACTION_EXECUTION_UNKNOWN',
          entityType: 'ACTION',
          entityId: proposal.id,
          summary: exhausted
            ? `Bank outcome for key ${proposal.actionExecutionKey} still unknown after ${claim.record.attempts} attempts; routed to manual review (no further automatic dispatch).`
            : `Bank outcome unknown for key ${proposal.actionExecutionKey} (${reason}); reconciliation by lookup with the same key scheduled.`,
          tenantId: proposal.tenantId,
        });
      }
      emit(this.deps, 'action:updated', current, current.tenantId);
    });
    if (retryIn !== null && this.autoDispatch && !this.stopped) {
      const t = setTimeout(() => {
        this.retryTimers.delete(t);
        this.kick();
      }, retryIn + 5);
      t.unref?.();
      this.retryTimers.add(t);
    }
  }
}
