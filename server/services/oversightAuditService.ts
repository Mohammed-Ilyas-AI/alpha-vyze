/**
 * Lawful-oversight access auditing (Phase 3.1, approved per-case access audit policy).
 *
 * Every disclosure of bank data to a LAWFUL_OVERSIGHT session is recorded in the hash-chained
 * audit log of the tenant that GRANTED the access (grant.grantorTenantId), attributed to the
 * oversight user's canonical userId. Each entry names the grant, both tenants, the user, the
 * case or document, the stated purpose (lawfulRequestId), the request id and (via the entry)
 * the timestamp.
 *
 * Granularity:
 * - Case access (case view, fund graph, voice case tools) is recorded once per
 *   (session or user, grant, case) per dedupe window (default 30 minutes), so routine polling
 *   of an open case does not flood the chain. Snapshot polling (/api/snapshot, SSE) is not a
 *   per-case disclosure and is never audited here.
 * - Document Q&A and every export/download are recorded separately, on every call.
 *
 * Other roles are not affected: every method is a no-op unless the current context is a
 * LAWFUL_OVERSIGHT user context with an active grant.
 */
import type { AuditLogEntry, TenantId } from '../../src/domain/types.ts';
import {
  activeGrants,
  maybeCurrentContext,
  withSystemContext,
  type TenantAccessGrant,
  type UserContext,
} from '../context/requestContext.ts';
import { audit, type ServiceDeps } from './support.ts';

export type OversightCaseChannel = 'CASE_VIEW' | 'CASE_GRAPH' | 'VOICE';
export type OversightExportKind = 'BUNDLE' | 'REPORT';

export interface OversightAuditOptions {
  /** Case-access dedupe window. Default 30 minutes. */
  dedupeMs?: number;
  now?: () => number;
}

const DEFAULT_DEDUPE_MS = 30 * 60 * 1000;
const DEDUPE_PRUNE_AT = 2000;

export class OversightAuditService {
  private readonly dedupeMs: number;
  private readonly now: () => number;
  /** dedupe key -> time the access was recorded (or is being recorded). */
  private readonly recent = new Map<string, number>();

  constructor(
    private readonly deps: ServiceDeps,
    opts: OversightAuditOptions = {}
  ) {
    this.dedupeMs = opts.dedupeMs ?? DEFAULT_DEDUPE_MS;
    this.now = opts.now ?? Date.now;
  }

  /** Records a per-case disclosure, deduplicated per session/user, grant and case. */
  async recordCaseAccess(
    record: { id: string; tenantId: TenantId },
    channel: OversightCaseChannel
  ): Promise<AuditLogEntry | null> {
    const scope = this.oversightScope(record.tenantId);
    if (!scope) return null;
    const { ctx, grant } = scope;
    const key = `${ctx.sessionId ?? ctx.userId}|${grant.grantId}|${record.id}`;
    const t = this.now();
    const seen = this.recent.get(key);
    if (seen !== undefined && t - seen < this.dedupeMs) return null;
    this.recent.set(key, t);
    this.prune(t);
    try {
      return await this.write(ctx, grant, {
        eventType: 'OVERSIGHT_CASE_ACCESS',
        entityType: 'ACCESS',
        entityId: record.id,
        detail: `case=${record.id} caseTenant=${record.tenantId} via=${channel}`,
      });
    } catch (err) {
      this.recent.delete(key);
      throw err;
    }
  }

  /** Records one document question asked by oversight (never deduplicated). */
  async recordDocumentQa(doc: { id: string; tenantId: TenantId; caseId?: string }): Promise<AuditLogEntry | null> {
    const scope = this.oversightScope(doc.tenantId);
    if (!scope) return null;
    return this.write(scope.ctx, scope.grant, {
      eventType: 'OVERSIGHT_DOCUMENT_QA',
      entityType: 'DOCUMENT',
      entityId: doc.id,
      detail: `document=${doc.id} documentTenant=${doc.tenantId}${doc.caseId ? ` case=${doc.caseId}` : ''}`,
    });
  }

  /** Records one export or download by oversight (never deduplicated). */
  async recordExport(kind: OversightExportKind, tenantId?: TenantId): Promise<AuditLogEntry | null> {
    const scope = this.oversightScope(tenantId);
    if (!scope) return null;
    return this.write(scope.ctx, scope.grant, {
      eventType: kind === 'BUNDLE' ? 'OVERSIGHT_EXPORT_BUNDLE' : 'OVERSIGHT_EXPORT_REPORT',
      entityType: 'ACCESS',
      entityId: `export:${kind.toLowerCase()}`,
      detail: `export=${kind}`,
    });
  }

  /** Forgets dedupe state (tests, scenario reload). */
  resetDedupe(): void {
    this.recent.clear();
  }

  /**
   * The oversight user context and the grant that authorises reading resourceTenant: a grant
   * from that tenant if there is one, otherwise the first active grant (federated read).
   */
  private oversightScope(resourceTenant?: TenantId): { ctx: UserContext; grant: TenantAccessGrant } | null {
    const ctx = maybeCurrentContext();
    if (!ctx || ctx.kind !== 'user' || ctx.actor.role !== 'LAWFUL_OVERSIGHT') return null;
    const grants = activeGrants(ctx, this.now());
    const grant = grants.find((g) => g.grantorTenantId === resourceTenant) ?? grants[0];
    return grant ? { ctx, grant } : null;
  }

  private async write(
    ctx: UserContext,
    grant: TenantAccessGrant,
    e: { eventType: string; entityType: AuditLogEntry['entityType']; entityId: string; detail: string }
  ): Promise<AuditLogEntry> {
    const summary =
      `Lawful oversight ${e.eventType.replace('OVERSIGHT_', '').toLowerCase().replace(/_/g, ' ')}: ` +
      `grant=${grant.grantId} grantor=${grant.grantorTenantId} grantee=${grant.granteeTenantId} ` +
      `user=${ctx.userId} ${e.detail} purpose=${grant.lawfulRequestId ?? 'UNSPECIFIED'} request=${ctx.requestId}`;
    const draft = {
      actor: ctx.actor,
      eventType: e.eventType,
      entityType: e.entityType,
      entityId: e.entityId,
      summary,
      tenantId: grant.grantorTenantId,
    };
    const append = () => this.deps.uow.run(() => audit(this.deps, draft));
    // A user transaction may only write its own tenant. When the grantor is another tenant,
    // the entry is written by a system operation on behalf of the oversight user.
    return grant.grantorTenantId === ctx.actor.tenantId ? append() : withSystemContext('oversight-access-audit', append);
  }

  private prune(t: number): void {
    if (this.recent.size < DEDUPE_PRUNE_AT) return;
    for (const [k, at] of this.recent) if (t - at >= this.dedupeMs) this.recent.delete(k);
  }
}
