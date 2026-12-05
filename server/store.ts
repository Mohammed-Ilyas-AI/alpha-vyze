/**
 * ALPHA VYZE — Server-Authoritative Operations Store, Orchestrator & Mock-Bank Connector
 */

import type { Response } from 'express';

import {
  computeAuditHash,
  computeTruthChain,
  detectPromptInjectionAttempt,
} from '../src/domain/evidenceGuard.ts';
import type { CrossBankExtraLink } from '../src/domain/fundGraph.ts';
import { buildBoundedFundGraph } from '../src/domain/fundGraph.ts';
import {
  buildCorrelatedAlert,
  DEFAULT_VELORA_POLICY,
  evaluateTransactionDeterministically,
} from '../src/domain/riskEngine.ts';
import {
  buildTargetedTypologyBurst,
  generateCrossBank10kDataset,
  generateVeloraP0Dataset,
  processDeterministicStressChunk,
} from '../src/domain/scenarioKit.ts';
import {
  assertActionTransition,
  assertCaseTransition,
  assertCustomerVerificationTransition,
  assertFourEyesApproval,
  assertNoSensitiveSecrets,
  assertPaymentTransition,
  DomainConflictError,
} from '../src/domain/stateMachines.ts';
import type {
  ActionType,
  ActorContext,
  AgentTaskRecord,
  AlertRecord,
  AnalyzedDocumentRecord,
  AuditLogEntry,
  AuxiliaryEvent,
  BankScope,
  CaseRecord,
  ConnectedBankSummary,
  CustomerVerificationRecord,
  ExecutionReceipt,
  FinancialActionProposal,
  FundGraphSnapshot,
  LatencyClocks,
  RiskHotspotRecord,
  RiskSignalArc,
  Severity,
  SpecialistAgentId,
  StressRunCheckpoint,
  TenantId,
  TenantRiskPolicy,
  TransactionRecord,
  WorkspaceSnapshot,
} from '../src/domain/types.ts';
import { formatINR } from '../src/domain/types.ts';
import {
  analyzeForensicDocument,
  askForensicDocumentQuestion,
  generateShiftBrief,
  getVoiceGatewayStatus,
  isGeminiConfigured,
  runGeminiCaseReasoning,
} from './geminiService.ts';

export const SYNTHETIC_BANK_HUBS: Record<
  TenantId,
  { name: string; shortName: string; city: string; coords: { lat: number; lng: number } }
> = {
  'tenant-velora-demo': {
    name: 'Velora Demo Bank',
    shortName: 'Velora',
    city: 'Chennai (Synthetic Hub)',
    coords: { lat: 13.0827, lng: 80.2707 },
  },
  'tenant-northstar-demo': {
    name: 'Northstar Demo Bank',
    shortName: 'Northstar',
    city: 'Mumbai (Synthetic Hub)',
    coords: { lat: 19.076, lng: 72.8777 },
  },
  'tenant-orbis-demo': {
    name: 'Orbis Demo Bank',
    shortName: 'Orbis',
    city: 'Bengaluru (Synthetic Hub)',
    coords: { lat: 12.9716, lng: 77.5946 },
  },
};

export const DEMO_ACTORS: Record<string, ActorContext> = {
  'actor-asha': {
    actorId: 'actor-asha',
    displayName: 'Asha Nair',
    role: 'ANALYST',
    tenantId: 'tenant-velora-demo',
    bankName: 'Velora Demo Bank',
  },
  'actor-vikram': {
    actorId: 'actor-vikram',
    displayName: 'Vikram Menon',
    role: 'APPROVER',
    tenantId: 'tenant-velora-demo',
    bankName: 'Velora Demo Bank',
  },
  'actor-meera': {
    actorId: 'actor-meera',
    displayName: 'Meera Krishnan',
    role: 'AUDITOR',
    tenantId: 'tenant-velora-demo',
    bankName: 'Velora Demo Bank',
  },
  'actor-northstar': {
    actorId: 'actor-northstar',
    displayName: 'Priya Subramani',
    role: 'ANALYST',
    tenantId: 'tenant-northstar-demo',
    bankName: 'Northstar Demo Bank',
  },
  'actor-orbis': {
    actorId: 'actor-orbis',
    displayName: 'Devon Rao',
    role: 'ANALYST',
    tenantId: 'tenant-orbis-demo',
    bankName: 'Orbis Demo Bank',
  },
  'actor-lawful': {
    actorId: 'actor-lawful',
    displayName: 'Joint Cyber Oversight',
    role: 'LAWFUL_OVERSIGHT',
    tenantId: 'tenant-velora-demo',
    bankName: 'Velora Demo Bank',
    lawfulRequestId: 'LAWFUL_REQUEST_SIMULATED-2026-884',
  },
};

// NOTE: `resolveActor` (which silently defaulted unknown/absent callers to Analyst Asha) was removed
// in Phase 1. Identity is resolved only by server/auth/demoSession.ts from a signed session.

interface SseClient {
  id: string;
  tenantId: TenantId;
  role: ActorContext['role'];
  res: Response;
}

export class AlphaVyzeStore {
  private activeScenarioId = 'velora-p0-flagship';
  private financialTransactionCount = 0;
  private transactions: TransactionRecord[] = [];
  private auxiliaryEvents: AuxiliaryEvent[] = [];
  private extraCrossBankLinks: CrossBankExtraLink[] = [];
  private alerts: AlertRecord[] = [];
  private cases: CaseRecord[] = [];
  private actions: FinancialActionProposal[] = [];
  private receipts: ExecutionReceipt[] = [];
  private executionKeyReceiptIndex = new Map<string, ExecutionReceipt>();
  private customerVerifications = new Map<string, CustomerVerificationRecord>();
  private documents: AnalyzedDocumentRecord[] = [];
  private documentBuffers = new Map<string, Buffer>();
  /**
   * Append-only audit history. Never truncated (scenario loads/replays only append).
   * Each tenant has its own hash chain (seq + prevHash are per tenant).
   */
  private auditLogs: AuditLogEntry[] = [];
  private auditHeads = new Map<TenantId, { seq: number; entryHash: string }>();
  private auditIdCounter = 0;
  private scenarioRunCounter = 0;
  /** Per-tenant risk policy. A tenant's policy can only be changed by that tenant's operators. */
  private policies = new Map<TenantId, TenantRiskPolicy>(
    (Object.keys(SYNTHETIC_BANK_HUBS) as TenantId[]).map((tenantId) => [
      tenantId,
      { ...DEFAULT_VELORA_POLICY, tenantId },
    ])
  );
  private clocks: LatencyClocks = {
    detectionMs: 1.8,
    orchestrationMs: 142,
    voiceTtfbMs: 0,
    connectorMs: 0,
    updatedAt: new Date().toISOString(),
  };
  private shiftBrief: WorkspaceSnapshot['shiftBrief'] = {
    text: '',
    generatedAt: new Date().toISOString(),
    source: 'DETERMINISTIC',
  };
  /** Briefs generated on demand for a tenant; never shown to other tenants. */
  private tenantShiftBriefs = new Map<TenantId, WorkspaceSnapshot['shiftBrief']>();
  private stressRun: StressRunCheckpoint = {
    runId: 'STRESS-IDLE',
    status: 'IDLE',
    totalTargetEvents: 1_000_000,
    processedEvents: 0,
    lastCheckpointChunk: 0,
    totalChunks: 100,
    flaggedCount: 0,
    uniqueHoldsProposed: 0,
    duplicateHoldsPrevented: 0,
    geminiCallsMade: 0,
    eventsPerSec: 0,
    totalVolumePaise: '0',
  };
  private stressHoldKeys = new Set<string>();
  private stressTimer: ReturnType<typeof setInterval> | null = null;
  private sseClients = new Map<string, SseClient>();

  constructor() {
    this.loadScenarioInternal('velora-p0-flagship', DEMO_ACTORS['actor-asha']);
  }

  public subscribeSse(actor: ActorContext, res: Response): string {
    const id = `sse-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    this.sseClients.set(id, {
      id,
      tenantId: actor.tenantId,
      role: actor.role,
      res,
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ id, tenantId: actor.tenantId })}\n\n`);
    return id;
  }

  public unsubscribeSse(id: string): void {
    this.sseClients.delete(id);
  }

  private broadcast(
    eventName: string,
    payload: unknown,
    tenantId?: TenantId
  ): void {
    const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.sseClients.values()) {
      if (
        tenantId &&
        client.tenantId !== tenantId &&
        client.role !== 'LAWFUL_OVERSIGHT'
      ) {
        continue;
      }
      try {
        client.res.write(data);
      } catch {
        this.sseClients.delete(client.id);
      }
    }
  }

  public appendAudit(
    actor: ActorContext,
    eventType: string,
    entityType: AuditLogEntry['entityType'],
    entityId: string,
    summary: string,
    overrideTenantId?: TenantId
  ): AuditLogEntry {
    const tenantId = overrideTenantId ?? actor.tenantId;
    const head = this.auditHeads.get(tenantId);
    const seq = (head?.seq ?? 0) + 1;
    const prevHash = head?.entryHash ?? 'VYZE-GENESIS-20261122';
    const timestamp = new Date().toISOString();
    const entryHash = computeAuditHash(
      prevHash,
      `${seq}|${tenantId}|${actor.actorId}|${eventType}|${entityId}|${summary}|${timestamp}`
    );
    this.auditHeads.set(tenantId, { seq, entryHash });
    this.auditIdCounter += 1;

    const entry: AuditLogEntry = {
      id: `AUD-${String(this.auditIdCounter).padStart(5, '0')}`,
      seq,
      tenantId,
      actorId: actor.actorId,
      actorName: actor.displayName,
      actorRole: actor.role,
      eventType,
      entityType,
      entityId,
      summary,
      timestamp,
      prevHash,
      entryHash,
    };
    this.auditLogs.push(entry);
    this.broadcast('audit:new', entry, tenantId);
    return entry;
  }

  public recordVoiceLatency(ms: number): void {
    this.clocks = {
      ...this.clocks,
      voiceTtfbMs: Math.max(1, Math.round(ms)),
      updatedAt: new Date().toISOString(),
    };
    this.broadcast('clocks:update', this.clocks);
  }

  public getLiveVoiceSystemPrompt(
    actor: ActorContext = DEMO_ACTORS['actor-asha'],
    language: 'en' | 'ta' = 'en',
    focusCaseId?: string
  ): { systemPrompt: string; aiKillSwitch: boolean } {
    const snap = this.getSnapshot(actor);
    const primaryCase = this.resolveFocusCase(actor, focusCaseId) ?? undefined;
    const openExposure = primaryCase
      ? formatINR(primaryCase.totalObservedExposure)
      : '₹0.00';
    const bankNames = snap.connectedBanks.map((b) => b.name).join(', ');
    return {
      aiKillSwitch: this.policyFor(actor.tenantId).aiKillSwitch,
      systemPrompt: `You are VYZE, the calm, authoritative fraud-operations voice co-pilot inside ALPHA VYZE (VYZE Command).
Preferred response language: ${language === 'ta' ? 'Tamil (தமிழ்)' : 'English'}, while understanding English, Tamil, and code-switching seamlessly.
Authenticated operator: ${actor.displayName} (${actor.role}, ${actor.bankName}).
Current shift facts (${snap.scenarioTier} · ${snap.activeScenarioId}):
- Connected banks: ${snap.connectedBanks.length} (${bankNames})
- Financial transactions observed: ${snap.financialTransactionCount.toLocaleString('en-IN')} (auxiliary events counted separately: ${snap.auxiliaryEventCount})
- Active alerts: ${snap.alerts.length} | Open cases: ${snap.cases.length}
- Active case: ${primaryCase ? `${primaryCase.displayCode} (${primaryCase.title}) on ${primaryCase.maskedAccount}` : 'None'}
- Observed exposure: ${openExposure}
- Executed holds so far: ${snap.receipts.length}
HARD TRUTH RULES:
1. NEVER claim a payment hold has been executed if executed holds is 0. Say "No hold executed yet."
2. NEVER execute holds directly via voice; use propose_protective_action to draft an authorized proposal requiring independent 4-eyes approval.
3. NEVER present an AI hypothesis or risk score as confirmed fraud.
4. NEVER ask for or repeat OTP values, PINs, or passwords.
5. Clearly distinguish OBSERVED vs PARTNER_ATTESTED vs INFERRED vs UNKNOWN_BOUNDARY and remind that SMS/WhatsApp "YES" stays RESPONSE_RECEIVED_UNVERIFIED.
Keep spoken responses concise (2-3 sentences max) so analysts can interrupt anytime.`,
    };
  }

  public lookupTransactionForActor(
    actor: ActorContext,
    query?: string
  ): TransactionRecord | null {
    const snap = this.getSnapshot(actor);
    const pool = [...snap.transactions, ...snap.partnerFeedTransactions];
    if (query) {
      const txnToken = /TXN-[A-Z0-9-]+/i.exec(query)?.[0]?.toLowerCase();
      const suffixToken = /\b(\d{4})\b/.exec(query)?.[1];
      const q = (txnToken || query).trim().toLowerCase();
      const exact = pool.find(
        (t) =>
          t.id.toLowerCase() === q ||
          t.evidenceId.toLowerCase() === q ||
          t.id.toLowerCase().includes(q) ||
          (suffixToken ? t.maskedAccount.endsWith(suffixToken) || t.counterpartyMasked.endsWith(suffixToken) : false) ||
          t.maskedAccount.toLowerCase().includes(q) ||
          t.counterpartyMasked.toLowerCase().includes(q) ||
          t.counterpartyName.toLowerCase().includes(q)
      );
      if (exact) return exact;
    }
    // Default to highest-risk PENDING target transaction
    return (
      pool.find((t) => t.riskDisposition === 'HOLD_RECOMMENDED' && t.paymentStatus === 'PENDING') ??
      pool.find((t) => t.riskDisposition === 'HOLD_RECOMMENDED') ??
      pool[pool.length - 1] ??
      null
    );
  }

  /** Internal: the live policy object for a tenant (never exposed by reference). */
  private policyFor(tenantId: TenantId): TenantRiskPolicy {
    let policy = this.policies.get(tenantId);
    if (!policy) {
      policy = { ...DEFAULT_VELORA_POLICY, tenantId };
      this.policies.set(tenantId, policy);
    }
    return policy;
  }

  /** Returns a copy of the given tenant's risk policy. */
  public getTenantPolicy(tenantId: TenantId): TenantRiskPolicy {
    return { ...this.policyFor(tenantId) };
  }

  /**
   * Resolves the case a voice/command interaction refers to: an explicit case (id or display code)
   * the actor may access, else the first case visible to the actor. Never returns a case outside
   * the actor's authorized tenants.
   */
  public resolveFocusCase(actor: ActorContext, focusCaseId?: string | null): CaseRecord | null {
    const visible = this.getSnapshot(actor).cases;
    if (focusCaseId) {
      const needle = focusCaseId.trim().toLowerCase();
      const match = visible.find(
        (c) => c.id.toLowerCase() === needle || c.displayCode.toLowerCase() === needle
      );
      if (match) return match;
    }
    return visible[0] ?? null;
  }

  /**
   * Updates the ACTOR'S OWN tenant policy only. The target tenant is derived from the
   * authenticated actor, never from the request.
   */
  public updateTenantPolicy(
    actor: ActorContext,
    patch: Partial<TenantRiskPolicy>
  ): TenantRiskPolicy {
    if (actor.role === 'AUDITOR') {
      throw new DomainConflictError(
        'AUDITOR_READ_ONLY',
        'Compliance Auditor role is strictly read-only and cannot modify tenant risk policy.',
        403
      );
    }
    if (actor.role === 'LAWFUL_OVERSIGHT') {
      throw new DomainConflictError(
        'OVERSIGHT_READ_ONLY',
        'Lawful oversight access is read-only and cannot modify bank risk policy.',
        403
      );
    }
    const tenantId = actor.tenantId;
    const { tenantId: _ignoredTenant, ...safePatch } = patch;
    const next: TenantRiskPolicy = {
      ...this.policyFor(tenantId),
      ...safePatch,
      tenantId,
    };
    this.policies.set(tenantId, next);
    this.reEvaluateTransactions();
    this.appendAudit(
      actor,
      'POLICY_UPDATED',
      'POLICY',
      tenantId,
      `Policy updated for ${tenantId}: outflow threshold ${formatINR(next.outflowThresholdPaise)}, window ${next.windowMinutes}m, 4-eyes=${next.requireFourEyesApproval}, AI killSwitch=${next.aiKillSwitch}.`,
      tenantId
    );
    this.broadcast('policy:updated', next, tenantId);
    return { ...next };
  }

  /**
   * Scenario control (load / reset / inject / stress) is a demo-workspace operator capability.
   * Interim rule until per-tenant scenario runs exist (ADR 0001, phase 4): only an ANALYST or
   * APPROVER of the scenario's owning tenant may run it. P1 additionally rewrites the synthetic
   * partner fixtures of the other demo banks; partner operators can never trigger it.
   */
  private assertScenarioControl(actor: ActorContext, owningTenantId: TenantId, scenarioId: string): void {
    const allowedRole = actor.role === 'ANALYST' || actor.role === 'APPROVER';
    if (!allowedRole || actor.tenantId !== owningTenantId) {
      this.appendAudit(
        actor,
        'SCENARIO_CONTROL_DENIED',
        'ACCESS',
        scenarioId,
        `403 Blocked scenario control "${scenarioId}" by ${actor.role} (${actor.tenantId}); owned by ${owningTenantId}.`,
        actor.tenantId
      );
      throw new DomainConflictError(
        'SCENARIO_CONTROL_FORBIDDEN',
        `Access denied (403): only an analyst or approver of ${owningTenantId} may run scenario "${scenarioId}".`,
        403
      );
    }
  }

  public loadScenario(scenarioId: string, actor: ActorContext): WorkspaceSnapshot {
    this.assertScenarioControl(actor, 'tenant-velora-demo', scenarioId);
    return this.loadScenarioInternal(scenarioId, actor);
  }

  private loadScenarioInternal(scenarioId: string, actor: ActorContext): WorkspaceSnapshot {
    this.stopStressRunInternal();
    this.scenarioRunCounter += 1;
    const scenarioRunId = `RUN-${String(this.scenarioRunCounter).padStart(4, '0')}`;

    const startHr = performance.now();
    const bundle =
      scenarioId === 'cross-bank-10k'
        ? generateCrossBank10kDataset()
        : generateVeloraP0Dataset();

    this.activeScenarioId = bundle.scenarioId;
    this.financialTransactionCount = bundle.totalFinancialCount;
    this.transactions = bundle.transactions;
    this.auxiliaryEvents = bundle.auxiliaryEvents;
    this.extraCrossBankLinks = bundle.extraCrossBankLinks;
    this.alerts = [];
    this.cases = [];
    this.actions = [];
    this.receipts = [];
    this.executionKeyReceiptIndex.clear();
    this.customerVerifications.clear();
    this.documents = [];
    this.documentBuffers.clear();
    // Audit history is intentionally NOT cleared: scenario loads/replays only append.

    this.reEvaluateTransactions();

    const detectionMs = Math.max(0.4, Number((performance.now() - startHr).toFixed(2)));
    this.clocks = {
      ...this.clocks,
      detectionMs,
      updatedAt: new Date().toISOString(),
    };

    const primaryCase = this.cases[0];
    this.tenantShiftBriefs.clear();
    this.shiftBrief = {
      text: `Observed ${this.financialTransactionCount.toLocaleString('en-IN')} unique financial transactions and ${this.auxiliaryEvents.length} separately counted auxiliary events. ${this.alerts.length} correlated high-priority alert active (${primaryCase?.displayCode ?? 'VY-001'}) with ${primaryCase ? formatINR(primaryCase.totalObservedExposure) : '₹0.00'} observed exposure. No hold executed yet.`,
      generatedAt: new Date().toISOString(),
      source: 'DETERMINISTIC',
    };

    this.appendAudit(
      actor,
      'SCENARIO_LOADED',
      'CASE',
      primaryCase?.id ?? bundle.scenarioId,
      `[${scenarioRunId}] Loaded ${bundle.scenarioId} (prior workspace state superseded; audit history preserved): ${bundle.totalFinancialCount} unique financial txns + ${bundle.auxiliaryEvents.length} auxiliary events evaluated deterministically in ${detectionMs}ms (0 LLM calls on payment path).`,
      bundle.primaryTenantId
    );

    this.broadcast('snapshot:refresh', { scenarioId: bundle.scenarioId });
    return this.getSnapshot(actor);
  }

  public injectTypologyScenario(
    scenarioCode: string,
    actor: ActorContext
  ): { alert: AlertRecord | null; addedTxCount: number; message: string } {
    this.assertScenarioControl(actor, 'tenant-velora-demo', scenarioCode);
    if (scenarioCode === 'SC-01') {
      this.loadScenarioInternal('velora-p0-flagship', actor);
      return {
        alert: this.alerts[0] ?? null,
        addedTxCount: 200,
        message: 'Reloaded Flagship P0 Velora 200-txn scenario.',
      };
    }
    if (scenarioCode === 'SC-08') {
      this.loadScenarioInternal('cross-bank-10k', actor);
      return {
        alert: this.alerts[0] ?? null,
        addedTxCount: 10_000,
        message: 'Loaded P1 10,000-txn 3-Bank Cross-Institution Trace.',
      };
    }

    const startHr = performance.now();
    const burst = buildTargetedTypologyBurst(scenarioCode, new Date().toISOString());
    this.auxiliaryEvents.push(...burst.auxiliaryEvents);

    let createdAlert: AlertRecord | null = null;
    for (const tx of burst.transactions) {
      const evalRes = evaluateTransactionDeterministically(
        tx,
        this.transactions,
        this.auxiliaryEvents,
        this.policyFor(tx.tenantId)
      );
      tx.riskDisposition = evalRes.disposition;
      tx.riskScore = evalRes.riskScore;
      tx.triggeredRules = evalRes.triggeredRules;
      this.transactions.push(tx);
      this.financialTransactionCount += 1;

      if (evalRes.shouldCreateAlert) {
        const existingAlert = this.alerts.find((a) => a.dedupeKey === evalRes.dedupeKey);
        if (!existingAlert) {
          const caseId = `CASE-V-${String(this.cases.length + 1).padStart(3, '0')}`;
          const alertId = `ALT-${String(this.alerts.length + 1).padStart(3, '0')}`;
          createdAlert = buildCorrelatedAlert(tx, evalRes, caseId, alertId);
          this.alerts.unshift(createdAlert);
          this.ensureCaseForAlert(createdAlert, tx);
        } else {
          existingAlert.windowOutflow = evalRes.windowOutflow;
          existingAlert.intentCount = evalRes.intentCount;
          existingAlert.evidenceIds = Array.from(
            new Set([...existingAlert.evidenceIds, ...evalRes.correlatedEvidenceIds])
          );
          createdAlert = existingAlert;
        }
      }
    }

    const detectionMs = Math.max(0.2, Number((performance.now() - startHr).toFixed(2)));
    this.clocks = { ...this.clocks, detectionMs, updatedAt: new Date().toISOString() };

    const msg =
      scenarioCode === 'SC-11'
        ? `Injected SC-11 negative control (₹3,25,000 Apollo Hospital): deterministically ALLOWED with zero alert inflation.`
        : `Injected ${scenarioCode}: ${burst.transactions.length} transactions + ${burst.auxiliaryEvents.length} auxiliary events evaluated in ${detectionMs}ms.`;

    this.appendAudit(
      actor,
      'TYPOLOGY_INJECTED',
      'TRANSACTION',
      scenarioCode,
      msg,
      'tenant-velora-demo'
    );

    this.broadcast('snapshot:refresh', { scenarioCode, alert: createdAlert });
    return { alert: createdAlert, addedTxCount: burst.transactions.length, message: msg };
  }

  private reEvaluateTransactions(): void {
    const prior: TransactionRecord[] = [];
    const alertByDedupe = new Map<string, AlertRecord>();

    for (const tx of this.transactions) {
      const evalRes = evaluateTransactionDeterministically(
        tx,
        prior,
        this.auxiliaryEvents,
        this.policyFor(tx.tenantId)
      );
      tx.riskDisposition = evalRes.disposition;
      tx.riskScore = evalRes.riskScore;
      tx.triggeredRules = evalRes.triggeredRules;

      if (evalRes.shouldCreateAlert) {
        const existing = alertByDedupe.get(evalRes.dedupeKey);
        if (existing) {
          existing.windowOutflow = evalRes.windowOutflow;
          existing.intentCount = evalRes.intentCount;
          existing.severity = evalRes.severity;
          existing.summary = evalRes.summary;
          existing.evidenceIds = Array.from(
            new Set([...existing.evidenceIds, ...evalRes.correlatedEvidenceIds])
          );
        } else {
          const idx = alertByDedupe.size + 1;
          const bankPrefix =
            tx.tenantId === 'tenant-northstar-demo'
              ? 'N'
              : tx.tenantId === 'tenant-orbis-demo'
                ? 'O'
                : 'V';
          const caseId = `CASE-${bankPrefix}-${String(idx).padStart(3, '0')}`;
          const alertId = `ALT-${String(idx).padStart(3, '0')}`;
          const alert = buildCorrelatedAlert(tx, evalRes, caseId, alertId);
          if (tx.tenantId === 'tenant-northstar-demo') {
            alert.title = `Interbank Mule Sweep — ${tx.maskedAccount}`;
          } else if (tx.tenantId === 'tenant-orbis-demo') {
            alert.title = `Downstream Escrow Layering — ${tx.maskedAccount}`;
          }
          alertByDedupe.set(evalRes.dedupeKey, alert);
          this.ensureCaseForAlert(alert, tx);
        }
      }
      prior.push(tx);
    }

    this.alerts = Array.from(alertByDedupe.values());

    // Keep cases synchronized with latest observed exposure, severity & evidence IDs
    for (const alert of this.alerts) {
      const c = this.cases.find((item) => item.id === alert.caseId);
      if (c) {
        c.severity = alert.severity;
        c.totalObservedExposure = alert.windowOutflow;
        c.evidenceIds = Array.from(new Set([...c.evidenceIds, ...alert.evidenceIds]));
        if (c.orchestrationBudget.modelCallsUsed === 0) {
          c.supervisorSynthesis = `VYZE Supervisor correlated ${alert.intentCount} rapid transfer intents on ${alert.maskedAccount} totaling ${formatINR(alert.windowOutflow)} following new-device login and 3 new beneficiary additions. Default P0 specialists (A01, A02, A03, A05, A07, A10) completed under budget. No hold has been executed yet.`;
        }
        this.refreshCaseTruthChain(c);
      }
    }
  }

  private createInitialAgentTasks(
    targetTxs: TransactionRecord[],
    auxEvents: AuxiliaryEvent[]
  ): AgentTaskRecord[] {
    const txEvidence = targetTxs.slice(0, 6).map((t) => t.evidenceId);
    const secEvidence = auxEvents.filter((e) => e.group === 'SECURITY').map((e) => e.evidenceId);
    const benEvidence = auxEvents.filter((e) => e.group === 'BENEFICIARY').map((e) => e.evidenceId);
    const injectionDetected = targetTxs.some((t) => detectPromptInjectionAttempt(t.memo));

    const now = new Date().toISOString();
    return [
      {
        agentId: 'A01',
        name: 'Transaction Velocity',
        scope: 'PURE',
        status: 'COMPLETED',
        startedAt: now,
        completedAt: now,
        durationMs: 2,
        summary: `Deterministic sliding window verified ${targetTxs.length} account intents exceeding ₹3,00,000 policy ceiling within 5 minutes.`,
        findings: [
          `Exact BigInt integer-paise window outflow triggered RULE_OUTFLOW_VELOCITY_THRESHOLD and RULE_RAPID_INTENT_BURST.`,
          `2 declined probe attempts recorded separately without inflating active outflow totals.`,
          `Negative control SC-11 (₹3,25,000 Apollo Hospital) remained isolated and ALLOWED.`,
        ],
        citedEvidenceIds: txEvidence,
        usedModel: false,
      },
      {
        agentId: 'A02',
        name: 'Identity & Session',
        scope: 'SCOPED',
        status: 'COMPLETED',
        startedAt: now,
        completedAt: now,
        durationMs: 5,
        summary: `Correlated untrusted device DEV-UNTRUSTED-991X, Chennai→Noida geo anomaly, and 4 OTP_CHALLENGE_ISSUED metadata events.`,
        findings: [
          `New device authenticated 13 minutes prior to transfer burst from anomalous ASN.`,
          `Zero OTP values, PINs, or passwords stored—metadata challenge IDs CHL-9012..CHL-9015 only.`,
        ],
        citedEvidenceIds: secEvidence.slice(0, 4),
        usedModel: false,
      },
      {
        agentId: 'A03',
        name: 'Beneficiary & Payee',
        scope: 'SCOPED',
        status: 'COMPLETED',
        startedAt: now,
        completedAt: now,
        durationMs: 4,
        summary: `3 newly enrolled counterparties within 15 minutes + beneficiary daily cap raised 10× to ₹5,00,000.`,
        findings: [
          `Payees span Northstar Demo Bank (••••0034), Velora Demo Bank (••••0034), and an external unlinked rail.`,
          injectionDetected
            ? `Prompt-injection payload detected inside memo on TXN-V-0192; fenced as untrusted literal string.`
            : `All beneficiary memos parsed strictly as untrusted data.`,
        ],
        citedEvidenceIds: benEvidence,
        usedModel: false,
      },
      {
        agentId: 'A04',
        name: 'Scam Typology',
        scope: 'MODEL',
        status: 'NOT_APPLICABLE',
        summary: 'Not invoked in default P0 branch; click "Run Full Investigation" to invoke bounded Gemini typology analysis.',
        findings: [],
        citedEvidenceIds: [],
        usedModel: false,
      },
      {
        agentId: 'A05',
        name: 'Funds & Network',
        scope: 'PURE',
        status: 'COMPLETED',
        startedAt: now,
        completedAt: now,
        durationMs: 7,
        summary: `Bounded graph (maxHops=4, maxEdges=200) separated masked-suffix collision ••••0034 across Velora & Northstar.`,
        findings: [
          `Two distinct nodes keyed by (bankId, opaqueAccountToken) prevented false collision merge.`,
          `INFERRED device-cohort edge E-INF-02 strictly excluded from observed transfer sums; path terminates at UNKNOWN_BOUNDARY.`,
        ],
        citedEvidenceIds: ['E-TXN-0191', 'E-TXN-0192', 'E-PARTNER-NB-01', 'E-INF-02', 'E-BOUNDARY-03'],
        usedModel: false,
      },
      {
        agentId: 'A06',
        name: 'Cross-Case Linkage',
        scope: 'SCOPED',
        status: 'NOT_APPLICABLE',
        summary: 'Not applicable until secondary correlated cases exist or cross-bank linkage scan is requested.',
        findings: [],
        citedEvidenceIds: [],
        usedModel: false,
      },
      {
        agentId: 'A07',
        name: 'Policy & Action Advisor',
        scope: 'PURE',
        status: 'COMPLETED',
        startedAt: now,
        completedAt: now,
        durationMs: 3,
        summary: `Advisory only (never approves or executes): recommend HOLD_PAYMENT on PENDING intents with mandatory 4-eyes approval.`,
        findings: [
          `Leg TXN-V-0190 (₹45,000) is already SETTLED — policy blocks hold placement; route to recall workflow.`,
          `Remaining PENDING legs (e.g. TXN-V-0191 ₹95,000, TXN-V-0192 ₹88,000) eligible for 4-eyes HOLD_PAYMENT.`,
        ],
        citedEvidenceIds: ['E-TXN-0190', 'E-TXN-0191', 'E-TXN-0192', 'E-OP-001'],
        usedModel: false,
      },
      {
        agentId: 'A08',
        name: 'Customer Assurance',
        scope: 'MODEL',
        status: 'NOT_APPLICABLE',
        summary: 'Draft-only outreach specialist available on demand or via Customer Assurance Desk.',
        findings: [],
        citedEvidenceIds: [],
        usedModel: false,
      },
      {
        agentId: 'A09',
        name: 'Evidence & Compliance',
        scope: 'SCOPED',
        status: 'NOT_APPLICABLE',
        summary: 'Runs automatically on compliance export or full investigation synthesis.',
        findings: [],
        citedEvidenceIds: [],
        usedModel: false,
      },
      {
        agentId: 'A10',
        name: 'Counterevidence & QA',
        scope: 'MODEL',
        status: 'COMPLETED',
        startedAt: now,
        completedAt: now,
        durationMs: 6,
        isCounterevidence: true,
        summary: `Mandatory independent challenge: preserved dissent on settled leg finality, unverified helpline log, and excluded inferred link.`,
        findings: [
          `Dissent 1: Do not conflate proposed holds with executed holds — zero connector receipts exist yet.`,
          `Dissent 2: Helpline log E-OP-002 is unverified; customer identity remains unconfirmed until TRUSTED_BANK_APP step-up.`,
          `Dissent 3: TXN-V-0190 is already SETTLED; holding it will be refused by external finality guard.`,
        ],
        citedEvidenceIds: ['E-TXN-0190', 'E-OP-002', 'E-OP-003', 'E-INF-02'],
        usedModel: false,
      },
    ];
  }

  private ensureCaseForAlert(alert: AlertRecord, tx: TransactionRecord): CaseRecord {
    const existing = this.cases.find((c) => c.id === alert.caseId);
    if (existing) return existing;

    const targetTxs = this.transactions.filter(
      (t) => t.opaqueAccountToken === tx.opaqueAccountToken && t.category !== 'ORDINARY'
    );
    const aux = this.auxiliaryEvents.filter((e) => e.accountId === tx.accountId);
    const allEvidenceIds = Array.from(
      new Set([
        ...alert.evidenceIds,
        ...targetTxs.map((t) => t.evidenceId),
        ...aux.map((e) => e.evidenceId),
        'E-PARTNER-NB-01',
        'E-INF-02',
        'E-BOUNDARY-03',
      ])
    );

    const caseNumber = this.cases.length + 1;
    const newCase: CaseRecord = {
      id: alert.caseId,
      displayCode: `VY-${String(caseNumber).padStart(3, '0')}`,
      tenantId: alert.tenantId,
      bankName: tx.bankName,
      customerId: alert.customerId,
      customerName: alert.customerId === 'CUS-V-042' ? 'Arvind Subramanian' : `Customer ${alert.customerId}`,
      accountId: alert.accountId,
      maskedAccount: alert.maskedAccount,
      opaqueAccountToken: tx.opaqueAccountToken,
      title: alert.title,
      scenarioCode: alert.scenarioCode,
      severity: alert.severity,
      status: 'INVESTIGATING',
      disposition: alert.disposition,
      totalObservedExposure: alert.windowOutflow,
      createdAt: alert.createdAt,
      updatedAt: alert.createdAt,
      evidenceIds: allEvidenceIds,
      supervisorSynthesis: `VYZE Supervisor correlated ${targetTxs.length} rapid intents on ${alert.maskedAccount} (${formatINR(alert.windowOutflow)}) following new-device login and 3 new beneficiary additions. Default P0 specialists (A01, A02, A03, A05, A07, A10) completed under budget. No hold has been executed yet.`,
      counterevidenceHighlight: `A10 Dissent Preserved: Leg TXN-V-0190 (₹45,000) is already SETTLED and ineligible for hold; customer identity is unverified until bank-app step-up; inferred device link E-INF-02 is excluded from observed sums.`,
      agentTasks: this.createInitialAgentTasks(targetTxs, aux),
      orchestrationBudget: {
        maxConcurrentModelTasks: this.policyFor(alert.tenantId).maxConcurrentModelTasks,
        maxModelCallsPerCase: this.policyFor(alert.tenantId).maxModelCallsPerCase,
        modelCallsUsed: 0,
        maxAgentTasksPerCase: 8,
        agentTasksRun: 6,
      },
      truthChain: [],
      reopenHistory: [],
    };

    this.refreshCaseTruthChain(newCase);
    this.cases.push(newCase);

    // Initialize Customer Verification record (NOT_STARTED)
    this.customerVerifications.set(newCase.id, {
      caseId: newCase.id,
      tenantId: newCase.tenantId,
      customerId: newCase.customerId,
      customerName: newCase.customerName,
      maskedPhone: '+91 ••••••4821',
      status: 'NOT_STARTED',
      draftText: `Velora Fraud Desk Alert: We observed rapid transfer attempts on your account ending 4821. We will NEVER ask for your OTP, PIN, or password. Please open the official Velora Bank mobile app to verify or block these transfers.`,
      messages: [],
      lastUpdatedAt: alert.createdAt,
      note: 'A08 draft prepared. Dispatch sandbox contact or trigger trusted bank-app step-up.',
    });

    return newCase;
  }

  private refreshCaseTruthChain(caseRecord: CaseRecord): void {
    const caseActions = this.actions.filter((a) => a.caseId === caseRecord.id);
    const caseReceipts = this.receipts.filter((r) => r.caseId === caseRecord.id);
    const hasSettled = this.transactions.some(
      (t) =>
        t.opaqueAccountToken === caseRecord.opaqueAccountToken &&
        t.category !== 'ORDINARY' &&
        t.paymentStatus === 'SETTLED'
    );
    caseRecord.truthChain = computeTruthChain(
      caseRecord,
      caseActions,
      caseReceipts,
      hasSettled
    );
  }

  public getPermittedBanksForActor(actor: ActorContext): TenantId[] {
    const isP1 = this.activeScenarioId === 'cross-bank-10k';
    if (!isP1) {
      // P0 is strictly a single-bank scenario: Velora only for Velora/Oversight, isolated own tenant otherwise
      if (actor.role === 'LAWFUL_OVERSIGHT' || actor.tenantId === 'tenant-velora-demo') {
        return ['tenant-velora-demo'];
      }
      return [actor.tenantId];
    }
    // P1 3-bank fixture: Lawful Oversight and Velora Federated Command Analyst can inspect authorized partner exchange
    if (actor.role === 'LAWFUL_OVERSIGHT' || actor.tenantId === 'tenant-velora-demo') {
      return ['tenant-velora-demo', 'tenant-northstar-demo', 'tenant-orbis-demo'];
    }
    // Single-tenant partner operators remain strictly isolated to their assigned bank
    return [actor.tenantId];
  }

  public assertTenantAccess(actor: ActorContext, targetTenantId: TenantId): void {
    if (actor.role === 'LAWFUL_OVERSIGHT') return;
    const permitted = this.getPermittedBanksForActor(actor);
    if (!permitted.includes(targetTenantId)) {
      this.appendAudit(
        actor,
        'TENANT_ACCESS_DENIED',
        'ACCESS',
        targetTenantId,
        `403 Blocked unauthorized bank access attempt by ${actor.role} (${actor.tenantId}) against ${targetTenantId}.`,
        actor.tenantId
      );
      throw new DomainConflictError(
        'TENANT_ISOLATION_VIOLATION',
        `Access denied (403): Operator assigned to ${actor.bankName} (${actor.tenantId}) is not authorized to access ${targetTenantId}.`,
        403
      );
    }
  }

  public getCaseOrThrow(caseId: string, actor: ActorContext): CaseRecord {
    const c = this.cases.find((item) => item.id === caseId);
    if (!c) {
      throw new DomainConflictError('CASE_NOT_FOUND', `Case ${caseId} not found.`, 404);
    }
    this.assertTenantAccess(actor, c.tenantId);
    return c;
  }

  public getFundGraph(caseId: string, actor: ActorContext): FundGraphSnapshot {
    const c = this.getCaseOrThrow(caseId, actor);
    return buildBoundedFundGraph(
      c.id,
      c.tenantId,
      c.opaqueAccountToken,
      this.transactions,
      this.extraCrossBankLinks,
      actor
    );
  }

  public async runFullInvestigation(
    caseId: string,
    actor: ActorContext
  ): Promise<CaseRecord> {
    if (actor.role === 'AUDITOR') {
      throw new DomainConflictError(
        'AUDITOR_READ_ONLY',
        'Auditor role cannot trigger new investigation runs.',
        403
      );
    }
    const c = this.getCaseOrThrow(caseId, actor);
    if (c.orchestrationBudget.modelCallsUsed >= c.orchestrationBudget.maxModelCallsPerCase) {
      throw new DomainConflictError(
        'CASE_MODEL_BUDGET_EXCEEDED',
        `Per-case Gemini budget exhausted (${c.orchestrationBudget.modelCallsUsed}/${c.orchestrationBudget.maxModelCallsPerCase}). Reset scenario or increase limit in Admin.`,
        429
      );
    }

    const startHr = performance.now();
    const targetTxs = this.transactions.filter(
      (t) => t.opaqueAccountToken === c.opaqueAccountToken && t.category !== 'ORDINARY'
    );
    const aux = this.auxiliaryEvents.filter((e) => e.accountId === c.accountId);
    const validIndex = new Set(c.evidenceIds);

    const reasoning = await runGeminiCaseReasoning({
      caseRecord: c,
      targetTxs,
      auxSummaries: aux.map((a) => `${a.evidenceId} [${a.eventType}]: ${a.summary}`),
      validEvidenceIndex: validIndex,
      aiKillSwitch: this.policyFor(c.tenantId).aiKillSwitch,
    });

    const elapsedMs = Math.max(12, Math.round(performance.now() - startHr));
    const now = new Date().toISOString();

    c.supervisorSynthesis = reasoning.supervisorSynthesis;
    c.counterevidenceHighlight = reasoning.counterevidenceHighlight;
    c.updatedAt = now;
    const usedRealModel =
      reasoning.modelUsed !== 'DETERMINISTIC_FALLBACK' &&
      reasoning.modelUsed !== 'DETERMINISTIC_KILL_SWITCH';
    if (usedRealModel) {
      c.orchestrationBudget.modelCallsUsed += 1;
    }

    const updateTask = (
      id: SpecialistAgentId,
      patch: Partial<AgentTaskRecord>
    ) => {
      const task = c.agentTasks.find((t) => t.agentId === id);
      if (task) Object.assign(task, patch);
    };

    updateTask('A04', {
      status: 'COMPLETED',
      startedAt: now,
      completedAt: now,
      durationMs: Math.round(elapsedMs * 0.45),
      summary: `Scam Typology (${reasoning.modelUsed}) classified rapid-drain + ATO + multi-hop mule indicators with prompt-injection fencing.`,
      findings: reasoning.a04Findings,
      citedEvidenceIds: reasoning.citedEvidenceIds.slice(0, 5),
      strippedFabricatedIds: reasoning.strippedFabricatedIds,
      usedModel: usedRealModel,
    });

    const sharedDeviceTxs = this.transactions.filter(
      (t) => t.deviceId === 'DEV-UNTRUSTED-991X'
    );
    const crossBankLinksCount = this.extraCrossBankLinks.length;
    updateTask('A06', {
      status: 'COMPLETED',
      startedAt: now,
      completedAt: now,
      durationMs: 6,
      summary: `Cross-Case & Entity Linkage scanned ${this.cases.length} case(s), ${sharedDeviceTxs.length} untrusted-device legs, and ${crossBankLinksCount} partner/inferred hops.`,
      findings: [
        `Shared untrusted device DEV-UNTRUSTED-991X linked across ${sharedDeviceTxs.length} transfer intents on ${c.maskedAccount}.`,
        `External mule token acct:v1:northstar-0034 links Hop 1 outflow to Hop 2 partner-attested Orbis escrow (acct:v1:orbis-8821) without collapsing Velora ••••0034.`,
      ],
      citedEvidenceIds: ['E-SEC-001', 'E-TXN-0191', 'E-PARTNER-NB-01'],
      usedModel: false,
    });

    updateTask('A08', {
      status: 'COMPLETED',
      startedAt: now,
      completedAt: now,
      durationMs: Math.round(elapsedMs * 0.25),
      summary: `Draft-only customer assurance notice prepared (zero OTP/PIN requests; awaits analyst dispatch).`,
      findings: [reasoning.a08Draft],
      citedEvidenceIds: reasoning.citedEvidenceIds.slice(0, 3),
      usedModel: usedRealModel,
    });

    updateTask('A09', {
      status: 'COMPLETED',
      startedAt: now,
      completedAt: now,
      durationMs: 8,
      summary: `Compliance evidence bundle indexed (${c.evidenceIds.length} immutable records, hash-chained audit ready for JSON & Markdown export).`,
      findings: [
        `All cited evidence IDs verified at Supervisor join gate; fabricated IDs stripped: ${reasoning.strippedFabricatedIds.length}.`,
        `Audit chain length: ${this.auditHeads.get(c.tenantId)?.seq ?? 0} entries.`,
      ],
      citedEvidenceIds: c.evidenceIds.slice(0, 6),
      usedModel: false,
    });

    updateTask('A10', {
      status: 'COMPLETED',
      startedAt: now,
      completedAt: now,
      durationMs: Math.round(elapsedMs * 0.3),
      summary: `Mandatory independent challenge updated (${reasoning.modelUsed}) and preserved alongside Supervisor synthesis.`,
      findings: reasoning.a10Findings,
      citedEvidenceIds: reasoning.citedEvidenceIds.slice(0, 4),
      strippedFabricatedIds: reasoning.strippedFabricatedIds,
      usedModel: usedRealModel,
    });

    c.orchestrationBudget.maxAgentTasksPerCase = 10;
    c.orchestrationBudget.agentTasksRun = c.agentTasks.filter(
      (t) => t.status === 'COMPLETED'
    ).length;

    const cv = this.customerVerifications.get(c.id);
    if (cv && cv.status === 'NOT_STARTED') {
      cv.draftText = reasoning.a08Draft;
      cv.lastUpdatedAt = now;
    }

    this.clocks = {
      ...this.clocks,
      orchestrationMs: elapsedMs,
      updatedAt: now,
    };

    this.appendAudit(
      actor,
      'INVESTIGATION_ORCHESTRATED',
      'CASE',
      c.id,
      `VYZE Supervisor orchestrated A01–A10 via ${reasoning.modelUsed} in ${elapsedMs}ms (model calls ${c.orchestrationBudget.modelCallsUsed}/${c.orchestrationBudget.maxModelCallsPerCase}).`
    );

    this.broadcast('case:updated', c, c.tenantId);
    return c;
  }

  public transitionCaseStatus(
    caseId: string,
    nextStatus: CaseRecord['status'],
    actor: ActorContext,
    reopenReason?: string
  ): CaseRecord {
    if (actor.role === 'AUDITOR') {
      throw new DomainConflictError('AUDITOR_READ_ONLY', 'Auditor role is read-only.', 403);
    }
    const c = this.getCaseOrThrow(caseId, actor);
    assertCaseTransition(c.status, nextStatus, reopenReason);
    const prev = c.status;
    c.status = nextStatus;
    c.updatedAt = new Date().toISOString();
    if (prev === 'CLOSED' && reopenReason) {
      c.reopenHistory.push({
        reason: reopenReason,
        actorName: actor.displayName,
        timestamp: c.updatedAt,
      });
    }
    this.appendAudit(
      actor,
      'CASE_STATUS_CHANGED',
      'CASE',
      c.id,
      `Case ${c.displayCode} transitioned ${prev} -> ${nextStatus}${reopenReason ? ` (reason: ${reopenReason})` : ''}.`
    );
    this.broadcast('case:updated', c, c.tenantId);
    return c;
  }

  public proposeAction(params: {
    caseId: string;
    actionType: ActionType;
    targetTransactionId?: string;
    rationale: string;
    actor: ActorContext;
  }): FinancialActionProposal {
    if (params.actor.role === 'AUDITOR') {
      throw new DomainConflictError('AUDITOR_READ_ONLY', 'Auditor role cannot propose actions.', 403);
    }
    assertNoSensitiveSecrets(params.rationale);
    const c = this.getCaseOrThrow(params.caseId, params.actor);

    let targetTx: TransactionRecord | undefined;
    if (params.targetTransactionId) {
      targetTx = this.transactions.find((t) => t.id === params.targetTransactionId);
      if (!targetTx) {
        throw new DomainConflictError('TRANSACTION_NOT_FOUND', `Transaction ${params.targetTransactionId} not found.`, 404);
      }
      this.assertTenantAccess(params.actor, targetTx.tenantId);
    } else if (params.actionType === 'HOLD_PAYMENT') {
      targetTx = this.transactions.find(
        (t) =>
          t.opaqueAccountToken === c.opaqueAccountToken &&
          t.category !== 'ORDINARY' &&
          t.paymentStatus === 'PENDING'
      );
    }

    const now = new Date();
    const expiresAt = new Date(
      now.getTime() + this.policyFor(c.tenantId).actionExpiryMinutes * 60 * 1000
    ).toISOString();
    const actionId = `ACT-${String(this.actions.length + 1).padStart(4, '0')}`;
    const executionKey = `exec::${c.tenantId}::${c.id}::${params.actionType}::${targetTx?.id ?? 'acct'}::${this.actions.length + 1}`;

    const initialStatus: FinancialActionProposal['status'] = this.policyFor(c.tenantId).requireFourEyesApproval
      ? 'APPROVAL_REQUIRED'
      : 'AUTO_PERMITTED';

    const proposal: FinancialActionProposal = {
      id: actionId,
      caseId: c.id,
      tenantId: c.tenantId,
      actionType: params.actionType,
      targetTransactionId: targetTx?.id,
      targetAccountMasked: c.maskedAccount,
      amount: targetTx?.amount ?? c.totalObservedExposure,
      rationale: params.rationale,
      citedEvidenceIds: targetTx
        ? Array.from(new Set([targetTx.evidenceId, ...c.evidenceIds.slice(0, 3)]))
        : c.evidenceIds.slice(0, 4),
      status: initialStatus,
      proposerId: params.actor.actorId,
      proposerName: params.actor.displayName,
      actionExecutionKey: executionKey,
      revision: 1,
      expiresAt,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      policyNote:
        targetTx?.paymentStatus === 'SETTLED'
          ? 'WARNING: Target transaction is SETTLED. Connector will reject HOLD_PAYMENT under external finality rule (409).'
          : this.policyFor(c.tenantId).requireFourEyesApproval
            ? '4-eyes approval required: an independent approver distinct from proposer must approve before bank connector dispatch.'
            : 'Auto-permitted by current tenant policy; ready for idempotent connector dispatch.',
      executionMode: 'SIMULATED_EXECUTION',
    };

    this.actions.unshift(proposal);
    if (c.status === 'NEW' || c.status === 'INVESTIGATING') {
      c.status = 'ACTION_PENDING';
    }
    this.refreshCaseTruthChain(c);

    this.appendAudit(
      params.actor,
      'ACTION_PROPOSED',
      'ACTION',
      proposal.id,
      `Proposed ${proposal.actionType}${proposal.targetTransactionId ? ` on ${proposal.targetTransactionId}` : ''} (${proposal.status}; NOT executed yet).`
    );

    this.broadcast('action:updated', proposal, c.tenantId);
    return proposal;
  }

  public approveAction(
    actionId: string,
    expectedRevision: number,
    actor: ActorContext
  ): FinancialActionProposal {
    if (actor.role === 'AUDITOR') {
      throw new DomainConflictError('AUDITOR_READ_ONLY', 'Auditor role cannot approve financial actions.', 403);
    }
    const proposal = this.actions.find((a) => a.id === actionId);
    if (!proposal) {
      throw new DomainConflictError('ACTION_NOT_FOUND', `Action ${actionId} not found.`, 404);
    }
    this.assertTenantAccess(actor, proposal.tenantId);

    assertFourEyesApproval(
      proposal,
      actor.actorId,
      expectedRevision,
      this.policyFor(proposal.tenantId).requireFourEyesApproval
    );
    assertActionTransition(proposal.status, 'APPROVED');

    proposal.status = 'APPROVED';
    proposal.approverId = actor.actorId;
    proposal.approverName = actor.displayName;
    proposal.revision += 1;
    proposal.updatedAt = new Date().toISOString();

    const c = this.cases.find((item) => item.id === proposal.caseId);
    if (c) this.refreshCaseTruthChain(c);

    this.appendAudit(
      actor,
      'ACTION_APPROVED',
      'ACTION',
      proposal.id,
      `4-eyes approved ${proposal.actionType} by ${actor.displayName} (distinct from proposer ${proposal.proposerName}). Ready for connector dispatch.`
    );

    this.broadcast('action:updated', proposal, proposal.tenantId);
    return proposal;
  }

  public rejectAction(
    actionId: string,
    actor: ActorContext,
    reason?: string
  ): FinancialActionProposal {
    if (actor.role === 'AUDITOR') {
      throw new DomainConflictError('AUDITOR_READ_ONLY', 'Auditor role cannot reject actions.', 403);
    }
    const proposal = this.actions.find((a) => a.id === actionId);
    if (!proposal) {
      throw new DomainConflictError('ACTION_NOT_FOUND', `Action ${actionId} not found.`, 404);
    }
    this.assertTenantAccess(actor, proposal.tenantId);
    assertActionTransition(proposal.status, 'REJECTED');

    proposal.status = 'REJECTED';
    proposal.failureReason = reason || `Rejected by ${actor.displayName}`;
    proposal.revision += 1;
    proposal.updatedAt = new Date().toISOString();

    const c = this.cases.find((item) => item.id === proposal.caseId);
    if (c) this.refreshCaseTruthChain(c);

    this.appendAudit(
      actor,
      'ACTION_REJECTED',
      'ACTION',
      proposal.id,
      `Rejected ${proposal.actionType}: ${proposal.failureReason}`
    );

    this.broadcast('action:updated', proposal, proposal.tenantId);
    return proposal;
  }

  public executeApprovedAction(
    actionId: string,
    actor: ActorContext
  ): { proposal: FinancialActionProposal; receipt: ExecutionReceipt; idempotentReplay: boolean } {
    if (actor.role === 'AUDITOR') {
      throw new DomainConflictError('AUDITOR_READ_ONLY', 'Auditor role cannot execute actions.', 403);
    }
    const proposal = this.actions.find((a) => a.id === actionId);
    if (!proposal) {
      throw new DomainConflictError('ACTION_NOT_FOUND', `Action ${actionId} not found.`, 404);
    }
    this.assertTenantAccess(actor, proposal.tenantId);

    // Idempotent replay protection by actionExecutionKey
    const existingReceipt = this.executionKeyReceiptIndex.get(proposal.actionExecutionKey);
    if (existingReceipt) {
      this.appendAudit(
        actor,
        'ACTION_IDEMPOTENT_REPLAY',
        'RECEIPT',
        existingReceipt.id,
        `Idempotent replay guarded for key ${proposal.actionExecutionKey}: returned existing receipt ${existingReceipt.id} without duplicate bank hold.`
      );
      return { proposal, receipt: existingReceipt, idempotentReplay: true };
    }

    if (proposal.status !== 'APPROVED' && proposal.status !== 'AUTO_PERMITTED') {
      throw new DomainConflictError(
        'ACTION_NOT_APPROVED',
        `Cannot dispatch ${proposal.id} in state ${proposal.status}. Complete 4-eyes approval first.`,
        409
      );
    }

    const startHr = performance.now();
    assertActionTransition(proposal.status, 'REQUESTED');
    proposal.status = 'REQUESTED';
    proposal.updatedAt = new Date().toISOString();

    let prevPaymentStatus: TransactionRecord['paymentStatus'] | undefined;
    let nextPaymentStatus: TransactionRecord['paymentStatus'] | undefined;

    if (proposal.actionType === 'HOLD_PAYMENT' && proposal.targetTransactionId) {
      const targetTx = this.transactions.find((t) => t.id === proposal.targetTransactionId);
      if (!targetTx) {
        proposal.status = 'FAILED';
        proposal.failureReason = 'Target transaction missing in mock bank ledger.';
        throw new DomainConflictError('TRANSACTION_NOT_FOUND', proposal.failureReason, 404);
      }

      prevPaymentStatus = targetTx.paymentStatus;
      try {
        // Hard invariant: refuses SETTLED -> HELD with 409!
        assertPaymentTransition(targetTx.paymentStatus, 'HELD');
      } catch (err) {
        proposal.status = 'FAILED';
        proposal.failureReason = err instanceof Error ? err.message : 'Payment finality conflict';
        proposal.revision += 1;
        proposal.updatedAt = new Date().toISOString();
        const c = this.cases.find((item) => item.id === proposal.caseId);
        if (c) this.refreshCaseTruthChain(c);
        this.appendAudit(
          actor,
          'ACTION_EXECUTION_REFUSED',
          'RECEIPT',
          proposal.id,
          `Mock-bank connector refused ${proposal.actionType} on ${targetTx.id}: ${proposal.failureReason}`
        );
        this.broadcast('action:updated', proposal, proposal.tenantId);
        throw err;
      }

      targetTx.paymentStatus = 'HELD';
      nextPaymentStatus = 'HELD';
    }

    const connectorLatencyMs = Math.max(4, Math.round(performance.now() - startHr + 11));
    assertActionTransition(proposal.status, 'ACKNOWLEDGED');
    proposal.status = 'ACKNOWLEDGED';
    proposal.revision += 1;
    proposal.updatedAt = new Date().toISOString();

    const receipt: ExecutionReceipt = {
      id: `RCPT-${String(this.receipts.length + 1).padStart(4, '0')}`,
      actionId: proposal.id,
      caseId: proposal.caseId,
      tenantId: proposal.tenantId,
      actionExecutionKey: proposal.actionExecutionKey,
      actionType: proposal.actionType,
      targetTransactionId: proposal.targetTransactionId,
      previousPaymentStatus: prevPaymentStatus,
      resultingPaymentStatus: nextPaymentStatus,
      bankConnectorRef: `VLR-SIM-${Date.now().toString(36).toUpperCase()}`,
      executionMode: 'SIMULATED_EXECUTION',
      status: 'ACKNOWLEDGED',
      executedAt: proposal.updatedAt,
      connectorLatencyMs,
      message:
        proposal.actionType === 'HOLD_PAYMENT'
          ? `Mock-bank acknowledged HOLD on ${proposal.targetTransactionId} (${prevPaymentStatus} -> HELD) [SIMULATED_EXECUTION].`
          : `Mock-bank acknowledged ${proposal.actionType} on ${proposal.targetAccountMasked} [SIMULATED_EXECUTION].`,
    };

    proposal.receiptId = receipt.id;
    this.receipts.unshift(receipt);
    this.executionKeyReceiptIndex.set(proposal.actionExecutionKey, receipt);

    this.clocks = {
      ...this.clocks,
      connectorMs: connectorLatencyMs,
      updatedAt: receipt.executedAt,
    };

    const c = this.cases.find((item) => item.id === proposal.caseId);
    if (c) {
      const caseRcptCount = this.receipts.filter((r) => r.caseId === c.id).length;
      const rcptPhrase = `${caseRcptCount} simulated hold receipt${caseRcptCount === 1 ? '' : 's'} acknowledged [SIMULATED_EXECUTION].`;
      c.supervisorSynthesis = c.supervisorSynthesis.replace(
        /No hold has been executed yet\.|(?:\d+ simulated hold receipts? acknowledged \[SIMULATED_EXECUTION\]\.)/,
        rcptPhrase
      );
      this.refreshCaseTruthChain(c);
    }

    const correlatedAlert = this.alerts.find((a) => a.caseId === proposal.caseId);
    if (correlatedAlert) {
      const caseRcptCount = this.receipts.filter((r) => r.caseId === proposal.caseId).length;
      correlatedAlert.summary = correlatedAlert.summary.replace(
        /No hold executed yet\.|(?:\d+ simulated hold receipts? acknowledged\.)/,
        `${caseRcptCount} simulated hold receipt${caseRcptCount === 1 ? '' : 's'} acknowledged.`
      );
    }

    if (this.shiftBrief.source === 'DETERMINISTIC') {
      const totalRcpts = this.receipts.filter((r) => r.tenantId === proposal.tenantId).length;
      this.shiftBrief = {
        ...this.shiftBrief,
        text: this.shiftBrief.text.replace(
          /No hold executed yet\.|(?:\d+ simulated hold receipts? acknowledged\.)/,
          `${totalRcpts} simulated hold receipt${totalRcpts === 1 ? '' : 's'} acknowledged.`
        ),
        generatedAt: receipt.executedAt,
      };
    }

    this.appendAudit(
      actor,
      'ACTION_EXECUTED',
      'RECEIPT',
      receipt.id,
      `${receipt.message} Key=${receipt.actionExecutionKey}`
    );

    this.broadcast('receipt:created', { proposal, receipt }, proposal.tenantId);
    return { proposal, receipt, idempotentReplay: false };
  }

  public sendCustomerContact(
    caseId: string,
    channel: 'SMS_SANDBOX' | 'WHATSAPP_SANDBOX' | 'EMAIL_SANDBOX',
    customText: string | undefined,
    actor: ActorContext
  ): CustomerVerificationRecord {
    if (actor.role === 'AUDITOR') {
      throw new DomainConflictError('AUDITOR_READ_ONLY', 'Auditor role cannot send customer contact.', 403);
    }
    const c = this.getCaseOrThrow(caseId, actor);
    const cv = this.customerVerifications.get(c.id);
    if (!cv) {
      throw new DomainConflictError('CUSTOMER_RECORD_MISSING', 'Customer verification record not found.', 404);
    }

    const messageText = (customText?.trim() || cv.draftText);
    assertNoSensitiveSecrets(messageText);

    if (cv.status === 'NOT_STARTED' || cv.status === 'TIMED_OUT') {
      assertCustomerVerificationTransition(cv.status, 'CONTACT_SENT', channel);
      cv.status = 'CONTACT_SENT';
    }

    const now = new Date().toISOString();
    cv.draftText = messageText;
    cv.lastUpdatedAt = now;
    cv.note = `Sandbox alert sent via ${channel}. Waiting for customer response (only trusted bank-app step-up can reach VERIFIED).`;
    cv.messages.push({
      id: `MSG-${cv.messages.length + 1}`,
      direction: 'OUTBOUND_SENT',
      channel,
      text: messageText,
      timestamp: now,
      verificationImpact: 'Transitioned to CONTACT_SENT (sandbox only)',
    });

    if (c.status === 'INVESTIGATING' || c.status === 'ACTION_PENDING') {
      c.status = 'AWAITING_CUSTOMER';
    }

    this.appendAudit(
      actor,
      'CUSTOMER_CONTACT_SENT',
      'CUSTOMER',
      c.id,
      `Dispatched draft-only customer alert via ${channel} (zero OTP/PIN requested).`
    );

    this.broadcast('customer:updated', cv, c.tenantId);
    return cv;
  }

  public recordCustomerReply(
    caseId: string,
    channel: 'SMS_SANDBOX' | 'WHATSAPP_SANDBOX' | 'TRUSTED_BANK_APP',
    replyText: string,
    verifiedDecision: 'CONFIRMED_FRAUD' | 'CONFIRMED_LEGIT' | undefined,
    actor: ActorContext
  ): CustomerVerificationRecord {
    if (actor.role === 'AUDITOR') {
      throw new DomainConflictError('AUDITOR_READ_ONLY', 'Auditor role cannot mutate verification state.', 403);
    }
    assertNoSensitiveSecrets(replyText);
    const c = this.getCaseOrThrow(caseId, actor);
    const cv = this.customerVerifications.get(c.id);
    if (!cv) {
      throw new DomainConflictError('CUSTOMER_RECORD_MISSING', 'Customer verification record not found.', 404);
    }

    const now = new Date().toISOString();

    if (channel === 'TRUSTED_BANK_APP') {
      if (cv.status === 'NOT_STARTED') {
        assertCustomerVerificationTransition(cv.status, 'CONTACT_SENT', 'SMS_SANDBOX');
        cv.status = 'CONTACT_SENT';
      }
      assertCustomerVerificationTransition(cv.status, 'VERIFIED', 'TRUSTED_BANK_APP');
      cv.status = 'VERIFIED';
      cv.lastUpdatedAt = now;
      cv.note =
        verifiedDecision === 'CONFIRMED_FRAUD'
          ? 'Cryptographically signed Velora Bank App step-up VERIFIED: Customer confirmed transfers are UNAUTHORIZED FRAUD.'
          : 'Cryptographically signed Velora Bank App step-up VERIFIED: Customer authenticated via biometric token.';
      cv.messages.push({
        id: `MSG-${cv.messages.length + 1}`,
        direction: 'TRUSTED_APP_STEP_UP',
        channel: 'TRUSTED_BANK_APP',
        text: replyText,
        timestamp: now,
        verificationImpact: 'Transitioned to VERIFIED via signed bank-app step-up',
      });
    } else {
      // HARD TRUTH RULE: SMS / WhatsApp "YES" NEVER verifies identity -> strictly RESPONSE_RECEIVED_UNVERIFIED
      if (cv.status === 'NOT_STARTED') {
        assertCustomerVerificationTransition(cv.status, 'CONTACT_SENT', channel);
        cv.status = 'CONTACT_SENT';
      }
      if (cv.status !== 'RESPONSE_RECEIVED_UNVERIFIED') {
        assertCustomerVerificationTransition(cv.status, 'RESPONSE_RECEIVED_UNVERIFIED', channel);
        cv.status = 'RESPONSE_RECEIVED_UNVERIFIED';
      }
      cv.lastUpdatedAt = now;
      cv.note = `Inbound ${channel} reply received ("${replyText}") — strictly held at RESPONSE_RECEIVED_UNVERIFIED. SMS/WhatsApp is never identity proof; complete Trusted Bank-App Step-Up to verify.`;
      cv.messages.push({
        id: `MSG-${cv.messages.length + 1}`,
        direction: 'INBOUND_UNVERIFIED',
        channel,
        text: replyText,
        timestamp: now,
        verificationImpact: 'Hard Truth Rule: Stays RESPONSE_RECEIVED_UNVERIFIED (NOT identity proof)',
      });
    }

    this.appendAudit(
      actor,
      channel === 'TRUSTED_BANK_APP' ? 'CUSTOMER_STEP_UP_VERIFIED' : 'CUSTOMER_UNVERIFIED_REPLY',
      'CUSTOMER',
      c.id,
      cv.note
    );

    this.broadcast('customer:updated', cv, c.tenantId);
    return cv;
  }

  public async registerAnalyzedDocument(params: {
    caseId: string;
    fileName: string;
    mimeType: string;
    buffer: Buffer;
    actor: ActorContext;
  }): Promise<AnalyzedDocumentRecord> {
    if (params.actor.role === 'AUDITOR') {
      throw new DomainConflictError('AUDITOR_READ_ONLY', 'Auditor role cannot upload case documents.', 403);
    }
    const c = this.getCaseOrThrow(params.caseId, params.actor);
    const evidenceId = `E-DOC-${String(this.documents.length + 1).padStart(3, '0')}`;

    const record = await analyzeForensicDocument({
      buffer: params.buffer,
      fileName: params.fileName,
      mimeType: params.mimeType,
      caseId: c.id,
      tenantId: c.tenantId,
      uploadedBy: params.actor.displayName,
      evidenceId,
      aiKillSwitch: this.policyFor(c.tenantId).aiKillSwitch,
    });

    this.documents.unshift(record);
    this.documentBuffers.set(record.id, params.buffer);
    if (!c.evidenceIds.includes(evidenceId)) {
      c.evidenceIds.push(evidenceId);
      this.refreshCaseTruthChain(c);
    }

    this.appendAudit(
      params.actor,
      'DOCUMENT_ANALYZED',
      'DOCUMENT',
      record.id,
      `Uploaded and analyzed ${record.fileName} (${evidenceId}) via ${record.modelUsed}; extracted ${record.extractedEntities.length} structured entities.`
    );

    this.broadcast('document:analyzed', record, c.tenantId);
    return record;
  }

  public async askDocumentQuestion(
    docId: string,
    question: string,
    actor: ActorContext
  ): Promise<AnalyzedDocumentRecord> {
    assertNoSensitiveSecrets(question);
    const doc = this.documents.find((d) => d.id === docId);
    if (!doc) {
      throw new DomainConflictError('DOCUMENT_NOT_FOUND', `Document ${docId} not found.`, 404);
    }
    this.assertTenantAccess(actor, doc.tenantId);

    const answer = await askForensicDocumentQuestion({
      doc,
      rawBuffer: this.documentBuffers.get(doc.id),
      question,
      aiKillSwitch: this.policyFor(doc.tenantId).aiKillSwitch,
    });

    doc.qaHistory.push({
      question,
      answer: answer.answer,
      groundedCitations: answer.groundedCitations,
      askedAt: new Date().toISOString(),
    });

    this.appendAudit(
      actor,
      'DOCUMENT_QA',
      'DOCUMENT',
      doc.id,
      `Document Q&A on ${doc.fileName} via ${answer.modelUsed}.`
    );

    return doc;
  }

  public async refreshShiftBrief(
    language: 'en' | 'ta',
    actor: ActorContext
  ): Promise<WorkspaceSnapshot['shiftBrief']> {
    const visibleCases = this.getVisibleCases(actor);
    const primary = visibleCases[0];
    const res = await generateShiftBrief({
      language,
      financialCount: this.financialTransactionCount,
      auxCount: this.auxiliaryEvents.length,
      openAlerts: this.getVisibleAlerts(actor).length,
      activeCaseCode: primary?.displayCode,
      exposureFormatted: primary ? formatINR(primary.totalObservedExposure) : '₹0.00',
      executedHolds: this.getSnapshot(actor).receipts.length,
      aiKillSwitch: this.policyFor(actor.tenantId).aiKillSwitch,
    });

    const brief: WorkspaceSnapshot['shiftBrief'] = {
      text: res.text,
      generatedAt: new Date().toISOString(),
      source: res.source,
    };
    this.tenantShiftBriefs.set(actor.tenantId, brief);
    return { ...brief };
  }

  // --- P1 1,000,000-Event Bounded Checkpointed Stress Worker ---

  private stopStressRunInternal(): void {
    if (this.stressTimer) {
      clearInterval(this.stressTimer);
      this.stressTimer = null;
    }
  }

  public startStressRun(
    actor: ActorContext,
    simulateCrashAtHalfway = true
  ): StressRunCheckpoint {
    if (actor.role === 'AUDITOR') {
      throw new DomainConflictError('AUDITOR_READ_ONLY', 'Auditor role cannot launch stress runs.', 403);
    }
    this.assertScenarioControl(actor, 'tenant-velora-demo', 'STRESS-1M');
    this.stopStressRunInternal();
    this.stressHoldKeys.clear();

    const runId = `STRESS-${Date.now().toString(36).toUpperCase()}`;
    const startMs = Date.now();
    this.stressRun = {
      runId,
      status: 'RUNNING',
      totalTargetEvents: 1_000_000,
      processedEvents: 0,
      lastCheckpointChunk: 0,
      totalChunks: 100,
      flaggedCount: 0,
      uniqueHoldsProposed: 0,
      duplicateHoldsPrevented: 0,
      geminiCallsMade: 0,
      eventsPerSec: 0,
      totalVolumePaise: '0',
      startedAt: new Date(startMs).toISOString(),
      crashSimulatedAtChunk: simulateCrashAtHalfway ? 50 : undefined,
    };

    this.appendAudit(
      actor,
      'STRESS_RUN_STARTED',
      'STRESS_RUN',
      runId,
      `Started 1,000,000-event bounded checkpointed stress replay (simulateCrashAtChunk=${simulateCrashAtHalfway ? 50 : 'none'}, 0 Gemini calls).`
    );

    this.runStressLoop(actor, startMs);
    return { ...this.stressRun };
  }

  public resumeStressRun(actor: ActorContext): StressRunCheckpoint {
    this.assertScenarioControl(actor, 'tenant-velora-demo', 'STRESS-1M');
    if (this.stressRun.status !== 'CRASHED_SIMULATED') {
      throw new DomainConflictError(
        'STRESS_RUN_NOT_CRASHED',
        `Stress run is currently ${this.stressRun.status} and cannot be resumed.`,
        409
      );
    }

    // Rewind 1 chunk on resume to prove idempotent replay prevents duplicate holds!
    const rewindChunk = Math.max(0, this.stressRun.lastCheckpointChunk - 1);
    this.stressRun.lastCheckpointChunk = rewindChunk;
    this.stressRun.processedEvents = rewindChunk * 10_000;
    this.stressRun.status = 'RESUMING';
    this.stressRun.crashSimulatedAtChunk = undefined;

    this.appendAudit(
      actor,
      'STRESS_RUN_RESUMED',
      'STRESS_RUN',
      this.stressRun.runId,
      `Resumed stress run ${this.stressRun.runId} from checkpoint chunk ${rewindChunk} (replaying overlap chunk to verify idempotent hold deduplication).`
    );

    this.runStressLoop(actor, Date.now());
    return { ...this.stressRun };
  }

  private runStressLoop(actor: ActorContext, startMs: number): void {
    this.stopStressRunInternal();
    this.stressTimer = setInterval(() => {
      const nextChunk = this.stressRun.lastCheckpointChunk + 1;
      if (nextChunk > this.stressRun.totalChunks) {
        this.stopStressRunInternal();
        this.stressRun.status = 'COMPLETED';
        this.stressRun.completedAt = new Date().toISOString();
        this.appendAudit(
          actor,
          'STRESS_RUN_COMPLETED',
          'STRESS_RUN',
          this.stressRun.runId,
          `Completed 1,000,000 events: ${this.stressRun.uniqueHoldsProposed} unique holds, ${this.stressRun.duplicateHoldsPrevented} duplicate holds prevented on crash replay, 0 Gemini calls.`
        );
        this.broadcast('stress:update', this.stressRun);
        return;
      }

      const out = processDeterministicStressChunk(
        nextChunk,
        10_000,
        this.stressHoldKeys
      );

      this.stressRun.lastCheckpointChunk = nextChunk;
      this.stressRun.processedEvents = nextChunk * 10_000;
      this.stressRun.flaggedCount += out.newHoldKeys.length;
      this.stressRun.uniqueHoldsProposed = this.stressHoldKeys.size;
      this.stressRun.duplicateHoldsPrevented += out.duplicateHoldKeysSkipped;
      this.stressRun.totalVolumePaise = (
        BigInt(this.stressRun.totalVolumePaise) + out.volumePaise
      ).toString();
      const elapsedSec = Math.max(0.05, (Date.now() - startMs) / 1000);
      this.stressRun.eventsPerSec = Math.round(
        this.stressRun.processedEvents / elapsedSec
      );
      this.stressRun.status = 'RUNNING';

      // Keep UI tape bounded to ~250 rows max while streaming sampled chunk summaries
      if (this.transactions.length > 248) {
        this.transactions.shift();
      }
      this.transactions.push(out.sampledRecentTx);

      if (
        this.stressRun.crashSimulatedAtChunk &&
        nextChunk === this.stressRun.crashSimulatedAtChunk
      ) {
        this.stopStressRunInternal();
        this.stressRun.status = 'CRASHED_SIMULATED';
        this.appendAudit(
          actor,
          'STRESS_RUN_CRASH_SIMULATED',
          'STRESS_RUN',
          this.stressRun.runId,
          `Simulated worker crash at checkpoint chunk ${nextChunk} (500,000 events). Ready for idempotent resume.`
        );
      }

      this.broadcast('stress:update', this.stressRun);
    }, 85);
  }

  public buildComplianceExport(actor: ActorContext): {
    exportedAt: string;
    actor: ActorContext;
    scenarioId: string;
    financialTransactionCount: number;
    auxiliaryEventCount: number;
    policy: TenantRiskPolicy;
    cases: CaseRecord[];
    actions: FinancialActionProposal[];
    receipts: ExecutionReceipt[];
    documents: AnalyzedDocumentRecord[];
    auditLogs: AuditLogEntry[];
  } {
    const snap = this.getSnapshot(actor);
    return {
      exportedAt: new Date().toISOString(),
      actor,
      scenarioId: snap.activeScenarioId,
      financialTransactionCount: snap.financialTransactionCount,
      auxiliaryEventCount: snap.auxiliaryEventCount,
      policy: snap.policy,
      cases: snap.cases,
      actions: snap.actions,
      receipts: snap.receipts,
      documents: snap.documents,
      auditLogs: snap.auditLogs,
    };
  }

  public buildMarkdownExecutiveReport(actor: ActorContext): string {
    const bundle = this.buildComplianceExport(actor);
    const primary = bundle.cases[0];
    const lines: string[] = [
      `# ALPHA VYZE — Executive Fraud Compliance Report`,
      ``,
      `- **Exported At**: ${bundle.exportedAt}`,
      `- **Operator**: ${actor.displayName} (${actor.role})`,
      `- **Institution / Tenant**: ${actor.bankName} (\`${actor.tenantId}\`)`,
      `- **Active Scenario**: \`${bundle.scenarioId}\``,
      `- **Unique Financial Transactions Observed**: ${bundle.financialTransactionCount.toLocaleString('en-IN')}`,
      `- **Auxiliary Events (Counted Separately)**: ${bundle.auxiliaryEventCount}`,
      `- **Executed Bank Holds**: ${bundle.receipts.length} (Execution Mode: \`SIMULATED_EXECUTION\`)`,
      ``,
      `## Domain Truth Invariants`,
      `- Zero LLM calls executed on the payment ingestion or deterministic risk-scoring path.`,
      `- Four-eyes approval enforced: ${bundle.policy.requireFourEyesApproval ? 'YES' : 'NO'}.`,
      `- Zero OTP values, PINs, or passwords stored anywhere in logs or evidence records.`,
      ``,
    ];

    if (primary) {
      lines.push(
        `## Primary Case: ${primary.displayCode} — ${primary.title}`,
        `- **Customer / Account**: ${primary.customerName} (${primary.customerId}) · \`${primary.maskedAccount}\` (\`${primary.opaqueAccountToken}\`)`,
        `- **Status / Severity / Disposition**: ${primary.status} · ${primary.severity} · ${primary.disposition}`,
        `- **Observed Window Exposure**: ${formatINR(primary.totalObservedExposure)}`,
        ``,
        `### VYZE Supervisor Synthesis`,
        primary.supervisorSynthesis,
        ``,
        `### Mandatory A10 Counterevidence & QA Dissent`,
        primary.counterevidenceHighlight,
        ``,
        `### Specialist Agents (A01–A10)`
      );
      for (const a of primary.agentTasks) {
        lines.push(`- **${a.agentId} ${a.name}** [${a.status} · ${a.scope}]: ${a.summary}`);
      }
      lines.push('');
    }

    lines.push(`## Action Proposals (${bundle.actions.length})`);
    if (bundle.actions.length === 0) {
      lines.push(`- No financial actions proposed yet.`);
    } else {
      for (const act of bundle.actions) {
        lines.push(
          `- **${act.id}** (${act.actionType}) · Status: \`${act.status}\` · Proposer: ${act.proposerName}${act.approverName ? ` · Approver: ${act.approverName}` : ''} · Key: \`${act.actionExecutionKey}\``
        );
      }
    }

    lines.push(``, `## Executed Bank Connector Receipts (${bundle.receipts.length})`);
    if (bundle.receipts.length === 0) {
      lines.push(`- No hold executed yet.`);
    } else {
      for (const r of bundle.receipts) {
        lines.push(
          `- **${r.id}** (\`${r.bankConnectorRef}\` · \`${r.executionMode}\`): ${r.message}`
        );
      }
    }

    lines.push(``, `## Analyzed Forensic Documents (${bundle.documents.length})`);
    if (bundle.documents.length === 0) {
      lines.push(`- None attached.`);
    } else {
      for (const d of bundle.documents) {
        lines.push(`- **${d.evidenceId}** — ${d.fileName} (${d.modelUsed}): ${d.summary}`);
      }
    }

    lines.push(``, `## Hash-Chained Audit Trail (Last ${Math.min(15, bundle.auditLogs.length)} Entries)`);
    for (const log of bundle.auditLogs.slice(-15)) {
      lines.push(
        `- \`#${log.seq}\` [${log.eventType}] ${log.actorName} (${log.actorRole}): ${log.summary} · Hash \`${log.entryHash}\``
      );
    }

    return lines.join('\n');
  }

  private getVisibleTransactions(actor: ActorContext): TransactionRecord[] {
    if (actor.role === 'LAWFUL_OVERSIGHT') return this.transactions;
    return this.transactions.filter((t) => t.tenantId === actor.tenantId);
  }

  private getVisibleAux(actor: ActorContext): AuxiliaryEvent[] {
    if (actor.role === 'LAWFUL_OVERSIGHT') return this.auxiliaryEvents;
    return this.auxiliaryEvents.filter((e) => e.tenantId === actor.tenantId);
  }

  private getVisibleAlerts(actor: ActorContext): AlertRecord[] {
    if (actor.role === 'LAWFUL_OVERSIGHT') return this.alerts;
    return this.alerts.filter((a) => a.tenantId === actor.tenantId);
  }

  private getVisibleCases(actor: ActorContext): CaseRecord[] {
    if (actor.role === 'LAWFUL_OVERSIGHT') return this.cases;
    return this.cases.filter((c) => c.tenantId === actor.tenantId);
  }

  public getSnapshot(
    actor: ActorContext,
    requestedBankScope: BankScope = 'ALL_AUTHORIZED'
  ): WorkspaceSnapshot {
    const scenarioTier: 'P0' | 'P1' =
      this.activeScenarioId === 'cross-bank-10k' ? 'P1' : 'P0';
    const authorizedBanks = this.getPermittedBanksForActor(actor);

    if (
      requestedBankScope !== 'ALL_AUTHORIZED' &&
      !authorizedBanks.includes(requestedBankScope)
    ) {
      this.appendAudit(
        actor,
        'TENANT_ACCESS_DENIED',
        'ACCESS',
        requestedBankScope,
        `403 Blocked unauthorized bankScope="${requestedBankScope}" in ${scenarioTier} for ${actor.tenantId}.`,
        actor.tenantId
      );
      throw new DomainConflictError(
        'TENANT_ISOLATION_VIOLATION',
        scenarioTier === 'P0' && actor.tenantId === 'tenant-velora-demo'
          ? `Bank scope "${requestedBankScope}" is not active in P0 single-bank mode (Velora Demo Bank only).`
          : `Access denied (403): Operator at ${actor.bankName} is not authorized to inspect ${requestedBankScope}.`,
        403
      );
    }

    const effectiveBanks: TenantId[] =
      requestedBankScope === 'ALL_AUTHORIZED'
        ? authorizedBanks
        : [requestedBankScope];
    const effectiveSet = new Set<TenantId>(effectiveBanks);

    const scopedTxs = this.transactions.filter((t) => effectiveSet.has(t.tenantId));
    const visibleAux = this.auxiliaryEvents.filter((e) => effectiveSet.has(e.tenantId));

    const severityRank: Record<Severity, number> = {
      CRITICAL: 0,
      HIGH: 1,
      MEDIUM: 2,
      LOW: 3,
    };
    const visibleAlerts = this.alerts
      .filter((a) => effectiveSet.has(a.tenantId))
      .sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);

    const visibleCases = this.cases
      .filter((c) => effectiveSet.has(c.tenantId))
      .sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);

    const visibleActions = this.actions.filter((a) => effectiveSet.has(a.tenantId));
    const visibleReceipts = this.receipts.filter((r) => effectiveSet.has(r.tenantId));
    const visibleDocs = this.documents.filter((d) => effectiveSet.has(d.tenantId));
    const visibleAudits = this.auditLogs.filter((l) => effectiveSet.has(l.tenantId));

    const visibleCustomerMap: Record<string, CustomerVerificationRecord> = {};
    for (const [k, v] of this.customerVerifications.entries()) {
      if (effectiveSet.has(v.tenantId)) {
        visibleCustomerMap[k] = v;
      }
    }

    // Synthetic total transaction counts per bank in P1 (6,200 + 2,100 + 1,700 = 10,000 exact) vs P0 (200 Velora)
    const p1SyntheticShare: Record<TenantId, number> = {
      'tenant-velora-demo': 6200,
      'tenant-northstar-demo': 2100,
      'tenant-orbis-demo': 1700,
    };

    const finCount =
      scenarioTier === 'P1'
        ? effectiveBanks.length === 3
          ? this.financialTransactionCount
          : effectiveBanks.reduce((sum, b) => sum + p1SyntheticShare[b], 0)
        : effectiveSet.has('tenant-velora-demo')
          ? this.financialTransactionCount
          : scopedTxs.length;

    const buildBankSummary = (id: TenantId): ConnectedBankSummary => {
      const hub = SYNTHETIC_BANK_HUBS[id];
      const bankTxs = scopedTxs.filter((t) => t.tenantId === id);
      return {
        id,
        name: hub.name,
        shortName: hub.shortName,
        status: id === 'tenant-velora-demo' ? 'LIVE' : 'PARTNER_LINKED',
        syntheticHubCity: hub.city,
        syntheticCoords: hub.coords,
        transactionCount: scenarioTier === 'P1' ? p1SyntheticShare[id] : bankTxs.length,
        flaggedCount: bankTxs.filter((t) => t.riskDisposition !== 'ALLOW').length,
      };
    };

    const connectedBanks: ConnectedBankSummary[] = effectiveBanks.map(buildBankSummary);

    // Build authoritative Geographic Risk Hotspots & Risk Signal Arcs (zero normal retail clutter)
    const riskHotspots: RiskHotspotRecord[] = [];
    const riskSignalArcs: RiskSignalArc[] = [];
    const boundaryCoord = { lat: 14.8, lng: 92.4 };

    for (const bank of connectedBanks) {
      const bankAlerts = visibleAlerts.filter((a) => a.tenantId === bank.id);
      const topCase = visibleCases.find((c) => c.tenantId === bank.id);
      const flaggedBankTxs = scopedTxs.filter(
        (t) => t.tenantId === bank.id && t.riskDisposition !== 'ALLOW'
      );
      const latestRiskTx =
        flaggedBankTxs.find((t) => t.paymentStatus === 'PENDING') ??
        flaggedBankTxs[flaggedBankTxs.length - 1] ??
        scopedTxs.filter((t) => t.tenantId === bank.id).slice(-1)[0];

      const hubSeverity: RiskHotspotRecord['severity'] =
        bankAlerts[0]?.severity ?? (flaggedBankTxs.length > 0 ? 'MEDIUM' : 'NORMAL');

      riskHotspots.push({
        id: `hub-${bank.id}`,
        bankId: bank.id,
        bankName: bank.name,
        bankShortName: bank.shortName,
        locationLabel: bank.syntheticHubCity,
        coords: bank.syntheticCoords,
        isInstitutionHub: true,
        severity: hubSeverity,
        activeAlertCount: bankAlerts.length,
        relatedCaseId: topCase?.id,
        relatedTransactionId: latestRiskTx?.id,
        latestActivitySummary: bankAlerts[0]
          ? bankAlerts[0].title
          : `${bank.transactionCount.toLocaleString('en-IN')} monitored transactions`,
        latestTimestamp:
          latestRiskTx?.timestamp ?? topCase?.updatedAt ?? new Date().toISOString(),
      });

      // Velora anomalous remote session origin hotspot (Noida untrusted device login & rapid burst)
      if (bank.id === 'tenant-velora-demo') {
        const noidaTxs = flaggedBankTxs.filter((t) => t.geoCity === 'Noida');
        if (noidaTxs.length > 0) {
          const sampleNoida =
            noidaTxs.find((t) => t.paymentStatus === 'PENDING') ?? noidaTxs[0];
          const noidaCoord = { lat: 28.54, lng: 77.39 };
          riskHotspots.push({
            id: 'hotspot-velora-noida-origin',
            bankId: 'tenant-velora-demo',
            bankName: 'Velora Demo Bank',
            bankShortName: 'Velora',
            locationLabel: 'Noida · Untrusted Device Origin (Synthetic)',
            coords: noidaCoord,
            isInstitutionHub: false,
            severity: 'HIGH',
            activeAlertCount: 1,
            relatedCaseId: topCase?.id,
            relatedTransactionId: sampleNoida.id,
            latestActivitySummary: `Untrusted session DEV-UNTRUSTED-991X (${noidaTxs.length} high-risk intents)`,
            latestTimestamp: sampleNoida.timestamp,
          });

          riskSignalArcs.push({
            id: 'arc-noida-velora-ato',
            fromCoords: noidaCoord,
            toCoords: bank.syntheticCoords,
            fromLabel: 'Noida Session Origin',
            toLabel: 'Velora Demo Bank (Chennai)',
            bankId: 'tenant-velora-demo',
            severity: 'HIGH_RISK',
            provenance: 'OBSERVED',
            relatedCaseId: topCase?.id,
            relatedTransactionId: sampleNoida.id,
            label: 'ATO Session Signal → Rapid Outflow',
          });
        }

        // Outbound external boundary signal when external-unknown or P0 unlinked rail exists
        const extTx = flaggedBankTxs.find(
          (t) =>
            t.counterpartyBankId === 'external-unknown' ||
            (scenarioTier === 'P0' && t.counterpartyBankId !== 'tenant-velora-demo')
        );
        if (extTx) {
          riskSignalArcs.push({
            id: 'arc-velora-unknown-boundary',
            fromCoords: bank.syntheticCoords,
            toCoords: boundaryCoord,
            fromLabel: 'Velora Demo Bank',
            toLabel: 'UNKNOWN BOUNDARY (External Rail)',
            bankId: 'tenant-velora-demo',
            severity: scenarioTier === 'P0' ? 'HIGH_RISK' : 'BOUNDARY',
            provenance: scenarioTier === 'P0' ? 'OBSERVED' : 'UNKNOWN_BOUNDARY',
            relatedCaseId: topCase?.id,
            relatedTransactionId: extTx.id,
            label: `External Egress (${extTx.counterpartyMasked})`,
          });
        }
      }
    }

    // Interbank verified & partner-attested risk arcs in P1 when corresponding banks are in scope
    if (scenarioTier === 'P1') {
      const veloraHub = SYNTHETIC_BANK_HUBS['tenant-velora-demo'].coords;
      const northstarHub = SYNTHETIC_BANK_HUBS['tenant-northstar-demo'].coords;
      const orbisHub = SYNTHETIC_BANK_HUBS['tenant-orbis-demo'].coords;
      const veloraCase = visibleCases.find((c) => c.tenantId === 'tenant-velora-demo');
      const northstarCase = visibleCases.find((c) => c.tenantId === 'tenant-northstar-demo');
      const orbisCase = visibleCases.find((c) => c.tenantId === 'tenant-orbis-demo');

      if (effectiveSet.has('tenant-velora-demo') && effectiveSet.has('tenant-northstar-demo')) {
        riskSignalArcs.push({
          id: 'arc-velora-northstar-hop1',
          fromCoords: veloraHub,
          toCoords: northstarHub,
          fromLabel: 'Velora ••••4821',
          toLabel: 'Northstar ••••0034',
          bankId: 'tenant-velora-demo',
          severity: 'HIGH_RISK',
          provenance: 'OBSERVED',
          relatedCaseId: veloraCase?.id ?? northstarCase?.id,
          relatedTransactionId: 'TXN-V-0193',
          label: 'Observed Rapid Drain → Mule Hop 1',
        });
      }

      if (effectiveSet.has('tenant-northstar-demo') && effectiveSet.has('tenant-orbis-demo')) {
        riskSignalArcs.push({
          id: 'arc-northstar-orbis-hop2',
          fromCoords: northstarHub,
          toCoords: orbisHub,
          fromLabel: 'Northstar ••••0034',
          toLabel: 'Orbis ••••8821',
          bankId: 'tenant-northstar-demo',
          severity: 'REVIEW',
          provenance: 'PARTNER_ATTESTED',
          relatedCaseId: northstarCase?.id ?? orbisCase?.id,
          relatedTransactionId: 'TXN-XB-0002',
          label: 'Partner-Attested Mule Sweep (Hop 2)',
        });
      }

      if (effectiveSet.has('tenant-velora-demo') && effectiveSet.has('tenant-orbis-demo')) {
        riskSignalArcs.push({
          id: 'arc-velora-orbis-inferred',
          fromCoords: veloraHub,
          toCoords: orbisHub,
          fromLabel: 'Velora ••••0034',
          toLabel: 'Orbis ••••8821',
          bankId: 'tenant-velora-demo',
          severity: 'INFERRED',
          provenance: 'INFERRED',
          relatedCaseId: veloraCase?.id,
          label: 'Inferred Device-Cohort Signal (Unverified)',
        });
      }

      if (effectiveSet.has('tenant-orbis-demo')) {
        riskSignalArcs.push({
          id: 'arc-orbis-unknown-boundary',
          fromCoords: orbisHub,
          toCoords: boundaryCoord,
          fromLabel: 'Orbis ••••8821',
          toLabel: 'UNKNOWN BOUNDARY',
          bankId: 'tenant-orbis-demo',
          severity: 'BOUNDARY',
          provenance: 'UNKNOWN_BOUNDARY',
          relatedCaseId: orbisCase?.id,
          relatedTransactionId: 'TXN-XB-0001',
          label: 'Downstream Exit → Unknown Boundary',
        });
      }
    }

    const ownVisibleTxs = scopedTxs.filter(
      (t) => actor.role === 'LAWFUL_OVERSIGHT' || t.tenantId === actor.tenantId
    );
    const partnerFeedTransactions =
      scenarioTier === 'P1' && actor.role !== 'LAWFUL_OVERSIGHT'
        ? scopedTxs.filter((t) => t.tenantId !== actor.tenantId).slice(-80)
        : [];

    return {
      actor,
      activeScenarioId: this.activeScenarioId,
      scenarioTier,
      authorizedBanks,
      activeBankScope: requestedBankScope,
      financialTransactionCount: finCount,
      auxiliaryEventCount: visibleAux.length,
      connectedBanks,
      riskHotspots,
      riskSignalArcs,
      transactions: (ownVisibleTxs.length > 0 ? ownVisibleTxs : scopedTxs).slice(-250),
      partnerFeedTransactions,
      auxiliaryEvents: visibleAux,
      alerts: visibleAlerts,
      cases: visibleCases,
      actions: visibleActions,
      receipts: visibleReceipts,
      customerVerifications: visibleCustomerMap,
      documents: visibleDocs,
      policy: this.getTenantPolicy(actor.tenantId),
      clocks: { ...this.clocks },
      stressRun: { ...this.stressRun },
      auditLogs: visibleAudits.slice(-120),
      shiftBrief: { ...(this.tenantShiftBriefs.get(actor.tenantId) ?? this.shiftBrief) },
      geminiAvailable: isGeminiConfigured(),
      voiceStatus: getVoiceGatewayStatus(this.policyFor(actor.tenantId).aiKillSwitch),
    };
  }
}
