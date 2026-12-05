/**
 * RealtimeHub: tenant-filtered fan-out of workspace events to SSE clients (was
 * AlphaVyzeStore.subscribeSse / broadcast).
 *
 * Delivery rule (unchanged from Phase 1): an event for a tenant goes to that tenant's clients and
 * to lawful-oversight clients; events without a tenant go to everyone. Each client is bound to the
 * server session that opened it, so revoking the session closes its streams.
 * Phase 4 can feed publish() from MongoDB change streams instead of in-process calls.
 */
import type { Response } from 'express';

import type { ActorContext, TenantId } from '../../src/domain/types.ts';

interface SseClient {
  id: string;
  tenantId: TenantId;
  role: ActorContext['role'];
  sessionId?: string;
  /** Optional read-scope check (lawful oversight: only tenants its grant currently covers). */
  canReceive?: (tenantId: TenantId) => boolean;
  res: Response;
}

export class RealtimeHub {
  private clients = new Map<string, SseClient>();
  private counter = 0;

  subscribe(
    actor: ActorContext,
    res: Response,
    sessionId?: string,
    canReceive?: (tenantId: TenantId) => boolean
  ): string {
    this.counter += 1;
    const id = `sse-${Date.now()}-${this.counter}-${Math.random().toString(36).slice(2, 7)}`;
    this.clients.set(id, { id, tenantId: actor.tenantId, role: actor.role, sessionId, canReceive, res });
    res.write(`event: connected\ndata: ${JSON.stringify({ id, tenantId: actor.tenantId })}\n\n`);
    return id;
  }

  unsubscribe(id: string): void {
    this.clients.delete(id);
  }

  publish(eventName: string, payload: unknown, tenantId?: TenantId): void {
    const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.clients.values()) {
      if (tenantId && client.tenantId !== tenantId) {
        if (client.role !== 'LAWFUL_OVERSIGHT') continue;
        if (client.canReceive && !client.canReceive(tenantId)) continue;
      }
      try {
        client.res.write(data);
      } catch {
        this.clients.delete(client.id);
      }
    }
  }

  /** Ends every stream opened by a session (logout, revocation, expiry). */
  closeSession(sessionId: string): number {
    let closed = 0;
    for (const client of [...this.clients.values()]) {
      if (client.sessionId !== sessionId) continue;
      try {
        client.res.write(`event: session:ended\ndata: ${JSON.stringify({ reason: 'SESSION_ENDED' })}\n\n`);
        client.res.end();
      } catch {
        // already closed
      }
      this.clients.delete(client.id);
      closed += 1;
    }
    return closed;
  }

  get size(): number {
    return this.clients.size;
  }
}
