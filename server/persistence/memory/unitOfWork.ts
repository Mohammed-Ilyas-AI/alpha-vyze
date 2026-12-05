/**
 * In-memory unit of work (repository seam design §4, seam question 2).
 *
 * Mirrors what a MongoDB transaction gives the Mongo adapter:
 * - Serialisation: a per-tenant async mutex. A user transaction locks its own tenant; a system
 *   transaction locks every known tenant, always in sorted order, so the two cannot deadlock.
 * - Atomicity: every collection write inside run() records an undo step in a journal. If the
 *   callback throws, the journal is replayed in reverse and nothing it wrote remains.
 * - Effects after commit: realtime broadcasts and dispatcher kicks are queued with afterCommit()
 *   and run only once the transaction has committed and released its locks.
 * - Deferred writes: denial audits must survive the rollback of the operation they deny. They are
 *   queued with deferUntilSettled() and applied in a fresh transaction after commit or rollback,
 *   while the locks are still held.
 *
 * Shared plumbing (AsyncLocalStorage, mutex, errors) lives in ../transaction.ts.
 */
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

export {
  activeTransaction,
  ContextEscalationError,
  NoActiveTransactionError,
  type TxHandle,
  type UnitOfWork,
} from '../transaction.ts';

class MemoryTx implements TxHandle {
  readonly id = nextTxId();
  private undo: Array<() => void> = [];
  private effects: Array<() => void> = [];
  readonly deferred: Array<() => void | Promise<void>> = [];

  constructor(
    readonly context: ExecutionContext,
    readonly lockedTenants: ReadonlySet<string>
  ) {}

  journal(undo: () => void): void {
    this.undo.push(undo);
  }
  afterCommit(effect: () => void): void {
    this.effects.push(effect);
  }
  deferUntilSettled(write: () => void | Promise<void>): void {
    this.deferred.push(write);
  }
  rollback(): void {
    for (let i = this.undo.length - 1; i >= 0; i -= 1) this.undo[i]();
    this.undo = [];
    this.effects = [];
  }
  takeEffects(): Array<() => void> {
    const e = this.effects;
    this.effects = [];
    return e;
  }
}

export class MemoryUnitOfWork implements UnitOfWork {
  private mutex = new KeyedMutex();

  constructor(private readonly knownTenants: () => TenantId[]) {}

  async run<T>(fn: (tx: TxHandle) => Promise<T>): Promise<T> {
    const outer = txStorage.getStore();
    if (outer) return fn(outer);

    const ctx = transactionContext();
    const lockKeys = lockKeysFor(ctx, this.knownTenants);
    const release = await this.mutex.acquire(lockKeys);
    const tx = new MemoryTx(ctx, new Set(lockKeys));
    let effects: Array<() => void> = [];
    try {
      const result = await txStorage.run(tx, () => fn(tx));
      effects = tx.takeEffects();
      effects.push(...(await this.applyDeferred(tx)));
      return result;
    } catch (err) {
      tx.rollback();
      effects = await this.applyDeferred(tx);
      throw err;
    } finally {
      release();
      runEffects(effects);
    }
  }

  /** Applies deferred writes in their own committed transaction while the locks are still held. */
  private async applyDeferred(tx: MemoryTx): Promise<Array<() => void>> {
    if (tx.deferred.length === 0) return [];
    const follow = new MemoryTx(tx.context, tx.lockedTenants);
    try {
      await txStorage.run(follow, async () => {
        for (const write of tx.deferred) await write();
      });
      return follow.takeEffects();
    } catch (err) {
      follow.rollback();
      console.error('[uow] deferred write failed:', err);
      return [];
    }
  }
}
