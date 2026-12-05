/**
 * ALPHA VYZE — per-tenant quotas.
 *
 * - SlidingWindowQuota: the Phase 1 in-process limiter (kept for its unit test).
 * - TenantQuota over a QuotaStore (Phase 4): fixed-window counters keyed by quota, tenant and
 *   window start. MemoryQuotaStore serves the memory adapter; the MongoDB adapter persists the
 *   counters (`quotas` collection, TTL-expired), so limits hold across restarts and instances.
 */

import { DomainConflictError } from '../src/domain/stateMachines.ts';

export class SlidingWindowQuota {
  private hits = new Map<string, number[]>();

  constructor(
    public readonly limit: number,
    public readonly windowMs: number,
    private readonly code: string,
    private readonly label: string
  ) {}

  /** Records one use for `key`, throwing 429 if the window is already full. */
  consume(key: string, nowMs = Date.now()): { remaining: number } {
    const cutoff = nowMs - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      const retryAfterSec = Math.max(1, Math.ceil((recent[0] + this.windowMs - nowMs) / 1000));
      throw new DomainConflictError(
        this.code,
        `${this.label} quota exceeded (${this.limit} per ${Math.round(this.windowMs / 1000)}s). Retry in ${retryAfterSec}s.`,
        429
      );
    }
    recent.push(nowMs);
    this.hits.set(key, recent);
    return { remaining: this.limit - recent.length };
  }

  reset(): void {
    this.hits.clear();
  }
}

function envInt(name: string, fallback: number): number {
  const n = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// ------------------------------------------------------------------ Phase 4: persistent quotas

export interface QuotaStore {
  /** Atomically increments the counter for one window and returns the new count. */
  hit(quota: string, key: string, windowStartMs: number, windowMs: number): Promise<number>;
}

export class MemoryQuotaStore implements QuotaStore {
  private counts = new Map<string, { count: number; expiresAt: number }>();
  async hit(quota: string, key: string, windowStartMs: number, windowMs: number): Promise<number> {
    const now = Date.now();
    if (this.counts.size > 5000) {
      for (const [k, v] of this.counts) if (v.expiresAt <= now) this.counts.delete(k);
    }
    const id = `${quota}|${key}|${windowStartMs}`;
    const cur = this.counts.get(id) ?? { count: 0, expiresAt: windowStartMs + windowMs };
    cur.count += 1;
    this.counts.set(id, cur);
    return cur.count;
  }
}

export class TenantQuota {
  constructor(
    private readonly store: QuotaStore,
    readonly name: string,
    readonly limit: number,
    readonly windowMs: number,
    private readonly code: string,
    private readonly label: string
  ) {}

  /** Records one use for `key` (a tenant id), throwing 429 once the window is full. */
  async consume(key: string, nowMs = Date.now()): Promise<{ remaining: number }> {
    const windowStart = Math.floor(nowMs / this.windowMs) * this.windowMs;
    const count = await this.store.hit(this.name, key, windowStart, this.windowMs);
    if (count > this.limit) {
      const retryAfterSec = Math.max(1, Math.ceil((windowStart + this.windowMs - nowMs) / 1000));
      throw new DomainConflictError(
        this.code,
        `${this.label} quota exceeded (${this.limit} per ${Math.round(this.windowMs / 1000)}s). Retry in ${retryAfterSec}s.`,
        429
      );
    }
    return { remaining: this.limit - count };
  }
}

export interface TenantQuotas {
  tts: TenantQuota;
  liveSession: TenantQuota;
}

export function createTenantQuotas(store: QuotaStore): TenantQuotas {
  return {
    tts: new TenantQuota(
      store,
      'tts',
      envInt('VYZE_TTS_PER_TENANT_PER_MIN', 20),
      60_000,
      'TTS_QUOTA_EXCEEDED',
      'Tenant voice synthesis'
    ),
    liveSession: new TenantQuota(
      store,
      'live-session',
      envInt('VYZE_LIVE_SESSIONS_PER_TENANT_PER_MIN', 10),
      60_000,
      'LIVE_SESSION_QUOTA_EXCEEDED',
      'Tenant live voice session'
    ),
  };
}
