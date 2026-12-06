/**
 * MongoDB unit of work (ADR 0001 §3a transaction boundaries).
 *
 * - Serialisation: the same per-tenant KeyedMutex as the memory adapter (user tx: own tenant;
 *   system tx: all tenants, sorted), so in-process behaviour is identical. Across processes the
 *   database enforces correctness: unique indexes (approvals, receipts, audit seq, outbox keys)
 *   and write conflicts abort the loser.
 * - Atomicity: a multi-document transaction (readConcern snapshot, writeConcern majority).
 *   Every repository call inside run() passes the transaction's session.
 * - TransientTransactionError (write conflict, failover) re-runs the callback with jittered
 *   exponential backoff within a 10 s budget; exhaustion is a 409 WRITE_CONFLICT.
 *   UnknownTransactionCommitResult retries the commit only. Callbacks are database-only by
 *   design: bank calls happen outside any transaction (outbox dispatcher).
 * - afterCommit effects and deferUntilSettled writes behave exactly as in the memory adapter.
 */
import type { ClientSession, Connection } from 'mongoose';

import { DomainConflictError } from '../../../src/domain/stateMachines.ts';
import type { TenantId } from '../../../src/domain/types.ts';
import type { ExecutionContext } from '../../context/requestContext.ts';
import {
  KeyedMutex,
  lockKeysFor,
  nextTxId,
  runEffects,
  transactionContext,
  txStorage,
  type TxHandle,
  type UnitOfWork,
} from '../transaction.ts';

/**
 * Transient-error retry budget. Phase 4.1 (two-process test): five quick attempts were not
 * enough when several instances contend on the same document (the AUD counter serialises every
 * audit append), so retries use exponential backoff with jitter within a time budget, like the
 * driver's withTransaction. Exhaustion surfaces as a retryable 409 WRITE_CONFLICT.
 */
const RETRY_BUDGET_MS = 10_000;
const MAX_BACKOFF_MS = 200;
const MAX_COMMIT_ATTEMPTS = 4;

const backoff = (attempt: number) => {
  const cap = Math.min(MAX_BACKOFF_MS, 5 * 2 ** Math.min(attempt, 6));
  return cap / 2 + Math.random() * (cap / 2);
};

export class MongoTx implements TxHandle {
  readonly id = nextTxId();
  private effects: Array<() => void> = [];
  readonly deferred: Array<() => void | Promise<void>> = [];
  /** Tx-local values published to process caches only after commit. */
  readonly locals = new Map<string, unknown>();

  constructor(
    readonly context: ExecutionContext,
    readonly lockedTenants: ReadonlySet<string>,
    readonly session: ClientSession
  ) {}

  journal(): void {
    // The server rolls back; nothing to undo in process.
  }
  afterCommit(effect: () => void): void {
    this.effects.push(effect);
  }
  deferUntilSettled(write: () => void | Promise<void>): void {
    this.deferred.push(write);
  }
  takeEffects(): Array<() => void> {
    const e = this.effects;
    this.effects = [];
    return e;
  }
}

function hasLabel(err: unknown, label: string): boolean {
  const e = err as { hasErrorLabel?: (l: string) => boolean; errorLabels?: string[] } | null;
  if (!e) return false;
  if (typeof e.hasErrorLabel === 'function') return e.hasErrorLabel(label);
  return Array.isArray(e.errorLabels) && e.errorLabels.includes(label);
}

export interface MongoUowStats {
  committed: number;
  aborted: number;
  transientRetries: number;
  commitRetries: number;
}

export class MongoUnitOfWork implements UnitOfWork {
  private mutex = new KeyedMutex();
  readonly stats: MongoUowStats = { committed: 0, aborted: 0, transientRetries: 0, commitRetries: 0 };

  constructor(
    private readonly conn: Connection,
    private readonly knownTenants: () => TenantId[]
  ) {}

  async run<T>(fn: (tx: TxHandle) => Promise<T>): Promise<T> {
    const outer = txStorage.getStore();
    if (outer) return fn(outer);

    const ctx = transactionContext();
    const lockKeys = lockKeysFor(ctx, this.knownTenants);
    const release = await this.mutex.acquire(lockKeys);
    const locked = new Set(lockKeys);
    let effects: Array<() => void> = [];
    try {
      const { result, tx } = await this.transact(ctx, locked, fn).catch(async (err: unknown) => {
        const failed = (err as { __vyzeTx?: MongoTx }).__vyzeTx;
        if (failed) effects = await this.applyDeferred(failed);
        throw err;
      });
      effects = tx.takeEffects();
      effects.push(...(await this.applyDeferred(tx)));
      return result;
    } finally {
      release();
      runEffects(effects);
    }
  }

  /** Runs fn in a fresh transaction, retrying transient failures. */
  private async transact<T>(
    ctx: ExecutionContext,
    locked: ReadonlySet<string>,
    fn: (tx: TxHandle) => Promise<T>
  ): Promise<{ result: T; tx: MongoTx }> {
    const started = Date.now();
    for (let attempt = 1; ; attempt += 1) {
      const session = await this.conn.startSession();
      const tx = new MongoTx(ctx, locked, session);
      try {
        session.startTransaction({ readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
        const result = await txStorage.run(tx, () => fn(tx));
        await this.commit(session);
        this.stats.committed += 1;
        return { result, tx };
      } catch (err) {
        if (session.inTransaction()) await session.abortTransaction().catch(() => undefined);
        this.stats.aborted += 1;
        if (hasLabel(err, 'TransientTransactionError')) {
          if (Date.now() - started < RETRY_BUDGET_MS) {
            this.stats.transientRetries += 1;
            await new Promise((r) => setTimeout(r, backoff(attempt)));
            continue;
          }
          err = new DomainConflictError(
            'WRITE_CONFLICT',
            'The database is busy with a concurrent change to the same records. Retry the request.',
            409
          );
        }
        if (err && typeof err === 'object') Object.defineProperty(err, '__vyzeTx', { value: tx, enumerable: false, configurable: true });
        throw err;
      } finally {
        await session.endSession().catch(() => undefined);
      }
    }
  }

  private async commit(session: ClientSession): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await session.commitTransaction();
        return;
      } catch (err) {
        if (hasLabel(err, 'UnknownTransactionCommitResult') && attempt < MAX_COMMIT_ATTEMPTS) {
          this.stats.commitRetries += 1;
          continue;
        }
        throw err;
      }
    }
  }

  /** Deferred writes (denial audits) commit in their own transaction while locks are held. */
  private async applyDeferred(tx: MongoTx): Promise<Array<() => void>> {
    if (tx.deferred.length === 0) return [];
    try {
      const { tx: follow } = await this.transact(tx.context, tx.lockedTenants, async () => {
        for (const write of tx.deferred) await write();
      });
      return follow.takeEffects();
    } catch (err) {
      console.error('[uow:mongo] deferred write failed:', err);
      return [];
    }
  }
}
