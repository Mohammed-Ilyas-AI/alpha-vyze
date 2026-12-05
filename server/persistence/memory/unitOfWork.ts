/**
 * In-memory unit of work (repository seam design §4, seam question 2).
 *
 * Mirrors what a MongoDB transaction gives the Phase 4 adapter:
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
 * Nested run() calls join the outer transaction. A user transaction may not escalate into a
 * system context (withSystemContext throws inside one).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import {
  currentContext,
  installEscalationGuard,
  type ExecutionContext,
} from '../../context/requestContext.ts';
import type { TenantId } from '../../../src/domain/types.ts';

export interface TxHandle {
  readonly id: number;
  readonly context: ExecutionContext;
  readonly lockedTenants: ReadonlySet<string>;
  journal(undo: () => void): void;
  afterCommit(effect: () => void): void;
  deferUntilSettled(write: () => void): void;
}

export interface UnitOfWork {
  run<T>(fn: (tx: TxHandle) => Promise<T>): Promise<T>;
}

export class NoActiveTransactionError extends Error {
  readonly code = 'NO_ACTIVE_TRANSACTION';
  readonly statusCode = 500;
  constructor(collection: string) {
    super(`Write to "${collection}" attempted outside a unit of work.`);
    this.name = 'NoActiveTransactionError';
  }
}

export class ContextEscalationError extends Error {
  readonly code = 'CONTEXT_ESCALATION_FORBIDDEN';
  readonly statusCode = 500;
  constructor() {
    super('A tenant-scoped transaction may not enter a system context. Commit first.');
    this.name = 'ContextEscalationError';
  }
}

class KeyedMutex {
  private tails = new Map<string, Promise<void>>();

  async acquire(keys: string[]): Promise<() => void> {
    const releases: Array<() => void> = [];
    for (const key of [...new Set(keys)].sort()) {
      const prev = this.tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = prev.then(() => gate);
      this.tails.set(key, tail);
      await prev;
      releases.push(() => {
        release();
        if (this.tails.get(key) === tail) this.tails.delete(key);
      });
    }
    return () => {
      for (const r of releases.reverse()) r();
    };
  }
}

const txStorage = new AsyncLocalStorage<MemoryTx>();

export function activeTransaction(): TxHandle | undefined {
  return txStorage.getStore();
}

let txCounter = 0;

class MemoryTx implements TxHandle {
  readonly id = ++txCounter;
  private undo: Array<() => void> = [];
  private effects: Array<() => void> = [];
  readonly deferred: Array<() => void> = [];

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
  deferUntilSettled(write: () => void): void {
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

function runEffects(effects: Array<() => void>): void {
  for (const effect of effects) {
    try {
      effect();
    } catch (err) {
      console.error('[uow] after-commit effect failed:', err);
    }
  }
}

export class MemoryUnitOfWork implements UnitOfWork {
  private mutex = new KeyedMutex();

  constructor(private readonly knownTenants: () => TenantId[]) {
    installEscalationGuard(() => {
      const tx = txStorage.getStore();
      if (tx && tx.context.kind === 'user') throw new ContextEscalationError();
    });
  }

  async run<T>(fn: (tx: TxHandle) => Promise<T>): Promise<T> {
    const outer = txStorage.getStore();
    if (outer) return fn(outer);

    const ctx = currentContext('unit of work');
    const lockKeys = ctx.kind === 'system' ? [...this.knownTenants()] : [ctx.actor.tenantId];
    const release = await this.mutex.acquire(lockKeys);
    const tx = new MemoryTx(ctx, new Set(lockKeys));
    let effects: Array<() => void> = [];
    try {
      const result = await txStorage.run(tx, () => fn(tx));
      effects = tx.takeEffects();
      effects.push(...this.applyDeferred(tx));
      return result;
    } catch (err) {
      tx.rollback();
      effects = this.applyDeferred(tx);
      throw err;
    } finally {
      release();
      runEffects(effects);
    }
  }

  /** Applies deferred writes in their own committed transaction while the locks are still held. */
  private applyDeferred(tx: MemoryTx): Array<() => void> {
    if (tx.deferred.length === 0) return [];
    const follow = new MemoryTx(tx.context, tx.lockedTenants);
    try {
      txStorage.run(follow, () => {
        for (const write of tx.deferred) write();
      });
      return follow.takeEffects();
    } catch (err) {
      follow.rollback();
      console.error('[uow] deferred write failed:', err);
      return [];
    }
  }
}
