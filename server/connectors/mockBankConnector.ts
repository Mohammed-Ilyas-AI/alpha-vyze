/**
 * Mock bank connector (ADR 0001 §3a). Only the OutboxDispatcher calls it; no route, service or AI
 * agent can reach it directly.
 *
 * It simulates the bank side of a protective action:
 * - Idempotency: the bank remembers every execution key. Re-submitting a key returns the original
 *   outcome and never applies the action twice.
 * - Finality: a SETTLED payment cannot be held (409 SETTLED_PAYMENT_CANNOT_BE_HELD).
 * - lookup(key) lets the dispatcher reconcile an EXECUTION_UNKNOWN outcome.
 * - Fault injection for tests: a submission can time out before or after the bank applied it.
 *
 * The bank's view of payment state is read through `ledger`, which the dispatcher supplies from the
 * transaction repository (our mirror of the bank ledger). The dispatcher then records the outcome
 * in our database (T2).
 */
import { assertPaymentTransition, DomainConflictError } from '../../src/domain/stateMachines.ts';
import type { ActionType, PaymentStatus, TenantId } from '../../src/domain/types.ts';

export interface BankInstruction {
  key: string;
  tenantId: TenantId;
  actionType: ActionType;
  targetTransactionId?: string;
  targetAccountMasked: string;
}

export type BankOutcome =
  | {
      outcome: 'ACKNOWLEDGED';
      bankRef: string;
      previousPaymentStatus?: PaymentStatus;
      resultingPaymentStatus?: PaymentStatus;
      latencyMs: number;
    }
  | { outcome: 'REJECTED'; code: string; message: string; statusCode: number; latencyMs: number };

export class BankTimeoutError extends Error {
  readonly code = 'BANK_CONNECTOR_TIMEOUT';
  constructor(key: string) {
    super(`Bank connector did not answer for ${key}; outcome unknown.`);
    this.name = 'BankTimeoutError';
  }
}

export interface BankLedgerView {
  paymentStatus(transactionId: string): Promise<PaymentStatus | null>;
}

export interface BankConnector {
  submit(instruction: BankInstruction, ledger: BankLedgerView): Promise<BankOutcome>;
  lookup(key: string): Promise<BankOutcome | null>;
}

export type FaultMode = 'TIMEOUT_BEFORE_APPLY' | 'TIMEOUT_AFTER_APPLY';

export class MockBankConnector implements BankConnector {
  private applied = new Map<string, BankOutcome>();
  private faults: FaultMode[] = [];
  /** Instructions that actually reached the bank (tests assert no duplicate application). */
  readonly applications: string[] = [];
  readonly submissions: string[] = [];

  injectFault(mode: FaultMode): void {
    this.faults.push(mode);
  }

  /** The mock bank's ledger is the scenario fixture: reloading a scenario resets it. */
  resetSandbox(): void {
    this.applied.clear();
    this.faults = [];
    this.applications.length = 0;
    this.submissions.length = 0;
  }

  async lookup(key: string): Promise<BankOutcome | null> {
    return this.applied.get(key) ?? null;
  }

  async submit(instruction: BankInstruction, ledger: BankLedgerView): Promise<BankOutcome> {
    const started = performance.now();
    this.submissions.push(instruction.key);
    const fault = this.faults.shift();
    if (fault === 'TIMEOUT_BEFORE_APPLY') throw new BankTimeoutError(instruction.key);

    const prior = this.applied.get(instruction.key);
    if (prior) return prior; // idempotent: same key, same outcome, nothing applied twice

    let outcome: BankOutcome;
    if (instruction.actionType === 'HOLD_PAYMENT' && instruction.targetTransactionId) {
      const status = await ledger.paymentStatus(instruction.targetTransactionId);
      if (!status) {
        outcome = {
          outcome: 'REJECTED',
          code: 'TRANSACTION_NOT_FOUND',
          message: 'Target transaction missing in mock bank ledger.',
          statusCode: 404,
          latencyMs: 0,
        };
      } else {
        try {
          assertPaymentTransition(status, 'HELD');
          outcome = {
            outcome: 'ACKNOWLEDGED',
            bankRef: `VLR-SIM-${Date.now().toString(36).toUpperCase()}`,
            previousPaymentStatus: status,
            resultingPaymentStatus: 'HELD',
            latencyMs: 0,
          };
        } catch (err) {
          outcome = {
            outcome: 'REJECTED',
            code: err instanceof DomainConflictError ? err.code : 'BANK_REJECTED',
            message: err instanceof Error ? err.message : 'Payment finality conflict',
            statusCode: err instanceof DomainConflictError ? err.statusCode : 409,
            latencyMs: 0,
          };
        }
      }
    } else {
      outcome = {
        outcome: 'ACKNOWLEDGED',
        bankRef: `VLR-SIM-${Date.now().toString(36).toUpperCase()}`,
        latencyMs: 0,
      };
    }
    outcome.latencyMs = Math.max(4, Math.round(performance.now() - started + 11));
    this.applied.set(instruction.key, outcome);
    if (outcome.outcome === 'ACKNOWLEDGED') this.applications.push(instruction.key);

    if (fault === 'TIMEOUT_AFTER_APPLY') throw new BankTimeoutError(instruction.key);
    return outcome;
  }
}
