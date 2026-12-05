/**
 * Transaction plumbing shared by every persistence adapter (memory and MongoDB).
 *
 * A unit of work runs its callback with an active TxHandle in AsyncLocalStorage:
 * - afterCommit(): realtime broadcasts and dispatcher kicks run only after commit.
 * - deferUntilSettled(): writes that must survive a rollback of the operation (denial audits)
 *   run in a fresh transaction once the outer one has committed or rolled back.
 * - lockedTenants: the tenants this transaction may write (own tenant for a user context,
 *   every tenant for a system context).
 * Nested run() calls join the outer transaction. A user transaction may not enter a system
 * context (withSystemContext throws inside one).
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import type { TenantId } from '../../src/domain/types.ts';
import { currentContext, installEscalationGuard, type ExecutionContext } from '../context/requestContext.ts';

export interface TxHandle {
  readonly id: number;
  readonly context: ExecutionContext;
  readonly lockedTenants: ReadonlySet<string>;
  /** Memory adapter: undo step replayed on rollback. Mongo: no-op (the server rolls back). */
  journal(undo: () => void): void;
  afterCommit(effect: () => void): void;
  deferUntilSettled(write: () => void | Promise<void>): void;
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

export const txStorage = new AsyncLocalStorage<TxHandle>();

export function activeTransaction<T extends TxHandle = TxHandle>(): T | undefined {
  return txStorage.getStore() as T | undefined;
}

installEscalationGuard(() => {
  const tx = txStorage.getStore();
  if (tx && tx.context.kind === 'user') throw new ContextEscalationError();
});

let txCounter = 0;
export function nextTxId(): number {
  txCounter += 1;
  return txCounter;
}

/** Tenants a new transaction locks: own tenant for a user, all known tenants for the system. */
export function lockKeysFor(ctx: ExecutionContext, knownTenants: () => TenantId[]): string[] {
  return ctx.kind === 'system' ? [...knownTenants()] : [ctx.actor.tenantId];
}

export function transactionContext(): ExecutionContext {
  return currentContext('unit of work');
}

/** Per-process async mutex over sorted keys (no deadlock between user and system transactions). */
export class KeyedMutex {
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

export function runEffects(effects: Array<() => void>): void {
  for (const effect of effects) {
    try {
      effect();
    } catch (err) {
      console.error('[uow] after-commit effect failed:', err);
    }
  }
}
