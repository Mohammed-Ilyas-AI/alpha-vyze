/**
 * Ordered, journaled, tenant-guarded in-memory collection.
 *
 * - Documents are deep-frozen when stored. Services must build a new object to change one;
 *   an accidental in-place mutation throws (ES modules are strict mode).
 * - Every write requires an active unit of work and records an undo step.
 * - Tenant guard on writes: a tenant document may be written only by a transaction that holds
 *   that tenant's lock (a user transaction holds only its own tenant; a system transaction holds
 *   all). Platform documents (no tenant) may be written only by system transactions.
 * - Read filtering by tenant is done by the repositories, which know the readable tenant set.
 */
import { DomainConflictError } from '../../../src/domain/stateMachines.ts';
import { activeTransaction, NoActiveTransactionError, type TxHandle } from './unitOfWork.ts';

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/** Deep, mutable copy of a stored document. */
export function cloneDoc<T>(doc: T): T {
  return structuredClone(doc);
}

export class TenantWriteForbiddenError extends DomainConflictError {
  constructor(collection: string, tenantId: string | null) {
    super(
      'TENANT_WRITE_FORBIDDEN',
      tenantId
        ? `Access denied (403): this operation may not modify ${tenantId} data (${collection}). Cross-tenant access is read-only.`
        : `Access denied (403): platform data (${collection}) can only be changed by a system operation.`,
      403
    );
    this.name = 'TenantWriteForbiddenError';
  }
}

export class MemoryCollection<T extends object> {
  private docs = new Map<string, T>();
  private order: string[] = [];
  private cache: T[] | null = null;

  constructor(
    readonly name: string,
    private readonly keyOf: (doc: T) => string,
    private readonly tenantOf: (doc: T) => string | null
  ) {}

  // ---- reads (unfiltered; repositories apply the readable-tenant filter) ----
  get(key: string): T | undefined {
    return this.docs.get(key);
  }
  has(key: string): boolean {
    return this.docs.has(key);
  }
  get size(): number {
    return this.order.length;
  }
  values(): readonly T[] {
    if (!this.cache) this.cache = this.order.map((k) => this.docs.get(k) as T);
    return this.cache;
  }
  first(): T | undefined {
    const k = this.order[0];
    return k === undefined ? undefined : this.docs.get(k);
  }

  // ---- writes (journaled, guarded) ----
  private tx(doc: T | null): TxHandle {
    const tx = activeTransaction();
    if (!tx) throw new NoActiveTransactionError(this.name);
    this.guard(tx, doc ? this.tenantOf(doc) : null);
    return tx;
  }

  private guard(tx: TxHandle, tenantId: string | null): void {
    if (tx.context.kind === 'system') return;
    if (tenantId === null || !tx.lockedTenants.has(tenantId)) {
      throw new TenantWriteForbiddenError(this.name, tenantId);
    }
  }

  /** Inserts a new document at the end (default) or the start. Fails if the key exists. */
  insert(doc: T, position: 'first' | 'last' = 'last'): T {
    const tx = this.tx(doc);
    const key = this.keyOf(doc);
    if (this.docs.has(key)) {
      throw new DomainConflictError('DUPLICATE_KEY', `${this.name}: ${key} already exists.`, 409);
    }
    deepFreeze(doc);
    this.docs.set(key, doc);
    if (position === 'first') this.order.unshift(key);
    else this.order.push(key);
    this.cache = null;
    tx.journal(() => {
      this.docs.delete(key);
      const idx = this.order.indexOf(key);
      if (idx >= 0) this.order.splice(idx, 1);
      this.cache = null;
    });
    return doc;
  }

  /** Replaces an existing document in place (keeps its position). */
  replace(doc: T): T {
    const key = this.keyOf(doc);
    const prev = this.docs.get(key);
    if (!prev) {
      throw new DomainConflictError('NOT_FOUND', `${this.name}: ${key} does not exist.`, 404);
    }
    const tx = this.tx(doc);
    this.guard(tx, this.tenantOf(prev));
    deepFreeze(doc);
    this.docs.set(key, doc);
    this.cache = null;
    tx.journal(() => {
      this.docs.set(key, prev);
      this.cache = null;
    });
    return doc;
  }

  upsert(doc: T, position: 'first' | 'last' = 'last'): T {
    return this.docs.has(this.keyOf(doc)) ? this.replace(doc) : this.insert(doc, position);
  }

  delete(key: string): void {
    const prev = this.docs.get(key);
    if (!prev) return;
    const tx = this.tx(prev);
    const idx = this.order.indexOf(key);
    this.docs.delete(key);
    this.order.splice(idx, 1);
    this.cache = null;
    tx.journal(() => {
      this.docs.set(key, prev);
      this.order.splice(idx, 0, key);
      this.cache = null;
    });
  }

  /** Replaces the whole collection (system transactions only: fixture loads, re-evaluation). */
  replaceAll(docs: T[]): void {
    const tx = activeTransaction();
    if (!tx) throw new NoActiveTransactionError(this.name);
    if (tx.context.kind !== 'system') throw new TenantWriteForbiddenError(this.name, null);
    const prevDocs = this.docs;
    const prevOrder = this.order;
    const nextDocs = new Map<string, T>();
    const nextOrder: string[] = [];
    for (const doc of docs) {
      const key = this.keyOf(doc);
      deepFreeze(doc);
      if (!nextDocs.has(key)) nextOrder.push(key);
      nextDocs.set(key, doc);
    }
    this.docs = nextDocs;
    this.order = nextOrder;
    this.cache = null;
    tx.journal(() => {
      this.docs = prevDocs;
      this.order = prevOrder;
      this.cache = null;
    });
  }
}
