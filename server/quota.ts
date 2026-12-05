/**
 * ALPHA VYZE — In-process sliding-window quotas (Phase 1 containment).
 * Keys are tenant- or actor-scoped. Persistent, multi-instance quotas arrive with Mongo (phase 4).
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

/** Gemini TTS synthesis calls per tenant per minute. */
export const ttsQuota = new SlidingWindowQuota(
  envInt('VYZE_TTS_PER_TENANT_PER_MIN', 20),
  60_000,
  'TTS_QUOTA_EXCEEDED',
  'Tenant voice synthesis'
);

/** Gemini Live session tickets per tenant per minute. */
export const liveSessionQuota = new SlidingWindowQuota(
  envInt('VYZE_LIVE_SESSIONS_PER_TENANT_PER_MIN', 10),
  60_000,
  'LIVE_SESSION_QUOTA_EXCEEDED',
  'Tenant live voice session'
);
