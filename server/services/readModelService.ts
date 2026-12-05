/**
 * ReadModelService: the WorkspaceSnapshot projection, exports, Live voice prompt and transaction
 * lookup (was AlphaVyzeStore.getSnapshot / buildComplianceExport / buildMarkdownExecutiveReport /
 * getLiveVoiceSystemPrompt / lookupTransactionForActor / resolveFocusCase).
 * Composed only from listReadable() calls; the snapshot shape is unchanged.
 */
import { DomainConflictError } from '../../src/domain/stateMachines.ts';
import type {
  AnalyzedDocumentRecord,
  AuditLogEntry,
  BankScope,
  CaseRecord,
  ConnectedBankSummary,
  CustomerVerificationRecord,
  ExecutionReceipt,
  FinancialActionProposal,
  RiskHotspotRecord,
  RiskSignalArc,
  Severity,
  TenantId,
  TenantRiskPolicy,
  TransactionRecord,
  WorkspaceSnapshot,
  ActorContext,
} from '../../src/domain/types.ts';
import { formatINR } from '../../src/domain/types.ts';
import { currentActor } from '../context/requestContext.ts';
import { getVoiceGatewayStatus, isGeminiConfigured } from '../geminiService.ts';
import { auditDenial, type ServiceDeps } from './support.ts';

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

const severityRank: Record<Severity, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };

export interface ComplianceExportBundle {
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
}

export class ReadModelService {
  constructor(private readonly deps: ServiceDeps) {}

  /** Own-tenant cases (all readable for lawful oversight), unsorted. */
  async visibleCases(): Promise<CaseRecord[]> {
    const actor = currentActor();
    const all = await this.deps.repos.cases.listReadable();
    return actor.role === 'LAWFUL_OVERSIGHT' ? all : all.filter((c) => c.tenantId === actor.tenantId);
  }

  async visibleAlerts() {
    const actor = currentActor();
    const all = await this.deps.repos.alerts.listReadable();
    return actor.role === 'LAWFUL_OVERSIGHT' ? all : all.filter((a) => a.tenantId === actor.tenantId);
  }

  async getSnapshot(requestedBankScope: BankScope = 'ALL_AUTHORIZED'): Promise<WorkspaceSnapshot> {
    const { repos, telemetry } = this.deps;
    const actor = currentActor();
    const workspace = await repos.workspace.get();
    const scenarioTier: 'P0' | 'P1' = workspace.activeScenarioId === 'cross-bank-10k' ? 'P1' : 'P0';
    const authorizedBanks = this.deps.readableTenants();

    if (requestedBankScope !== 'ALL_AUTHORIZED' && !authorizedBanks.includes(requestedBankScope)) {
      await auditDenial(this.deps, {
        actor,
        eventType: 'TENANT_ACCESS_DENIED',
        entityType: 'ACCESS',
        entityId: requestedBankScope,
        summary: `403 Blocked unauthorized bankScope="${requestedBankScope}" in ${scenarioTier} for ${actor.tenantId}.`,
        tenantId: actor.tenantId,
      });
      throw new DomainConflictError(
        'TENANT_ISOLATION_VIOLATION',
        scenarioTier === 'P0' && actor.tenantId === 'tenant-velora-demo'
          ? `Bank scope "${requestedBankScope}" is not active in P0 single-bank mode (Velora Demo Bank only).`
          : `Access denied (403): Operator at ${actor.bankName} is not authorized to inspect ${requestedBankScope}.`,
        403
      );
    }

    const effectiveBanks: TenantId[] = requestedBankScope === 'ALL_AUTHORIZED' ? authorizedBanks : [requestedBankScope];
    const effectiveSet = new Set<TenantId>(effectiveBanks);
    const inScope = <T extends { tenantId: TenantId }>(items: T[]) => items.filter((i) => effectiveSet.has(i.tenantId));

    const scopedTxs = inScope(await repos.transactions.listReadable());
    const visibleAux = inScope(await repos.auxEvents.listReadable());
    const visibleAlerts = inScope(await repos.alerts.listReadable()).sort(
      (a, b) => severityRank[a.severity] - severityRank[b.severity]
    );
    const visibleCases = inScope(await repos.cases.listReadable()).sort(
      (a, b) => severityRank[a.severity] - severityRank[b.severity]
    );
    const visibleActions = inScope(await repos.actions.listReadable());
    const visibleReceipts = inScope(await repos.receipts.listReadable());
    const visibleDocs = inScope(await repos.documents.listReadable());
    const visibleAudits = inScope(await repos.audit.listReadable());

    const visibleCustomerMap: Record<string, CustomerVerificationRecord> = {};
    for (const v of inScope(await repos.customerVerifications.listReadable())) {
      visibleCustomerMap[v.caseId] = v;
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
          ? workspace.financialTransactionCount
          : effectiveBanks.reduce((sum, b) => sum + p1SyntheticShare[b], 0)
        : effectiveSet.has('tenant-velora-demo')
          ? workspace.financialTransactionCount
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

    const riskHotspots: RiskHotspotRecord[] = [];
    const riskSignalArcs: RiskSignalArc[] = [];
    const boundaryCoord = { lat: 14.8, lng: 92.4 };

    for (const bank of connectedBanks) {
      const bankAlerts = visibleAlerts.filter((a) => a.tenantId === bank.id);
      const topCase = visibleCases.find((c) => c.tenantId === bank.id);
      const flaggedBankTxs = scopedTxs.filter((t) => t.tenantId === bank.id && t.riskDisposition !== 'ALLOW');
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
        latestTimestamp: latestRiskTx?.timestamp ?? topCase?.updatedAt ?? new Date().toISOString(),
      });

      if (bank.id === 'tenant-velora-demo') {
        const noidaTxs = flaggedBankTxs.filter((t) => t.geoCity === 'Noida');
        if (noidaTxs.length > 0) {
          const sampleNoida = noidaTxs.find((t) => t.paymentStatus === 'PENDING') ?? noidaTxs[0];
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

    const ownVisibleTxs = scopedTxs.filter((t) => actor.role === 'LAWFUL_OVERSIGHT' || t.tenantId === actor.tenantId);
    const partnerFeedTransactions =
      scenarioTier === 'P1' && actor.role !== 'LAWFUL_OVERSIGHT'
        ? scopedTxs.filter((t) => t.tenantId !== actor.tenantId).slice(-80)
        : [];

    const policy = await repos.policies.get(actor.tenantId);
    const brief = await repos.briefs.get(actor.tenantId);

    return {
      actor,
      activeScenarioId: workspace.activeScenarioId,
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
      policy: { ...policy },
      clocks: telemetry.get(),
      stressRun: { ...(await repos.stress.get()).checkpoint },
      auditLogs: visibleAudits.slice(-120),
      shiftBrief: brief
        ? { ...brief.brief }
        : { text: '', generatedAt: new Date().toISOString(), source: 'DETERMINISTIC' },
      geminiAvailable: isGeminiConfigured(),
      voiceStatus: getVoiceGatewayStatus(policy.aiKillSwitch),
    };
  }

  /** Explicit case (id or display code) the actor may read, else the first visible case. */
  async resolveFocusCase(focusCaseId?: string | null): Promise<CaseRecord | null> {
    const visible = (await this.getSnapshot()).cases;
    if (focusCaseId) {
      const needle = focusCaseId.trim().toLowerCase();
      const match = visible.find((c) => c.id.toLowerCase() === needle || c.displayCode.toLowerCase() === needle);
      if (match) return match;
    }
    return visible[0] ?? null;
  }

  async lookupTransaction(query?: string): Promise<TransactionRecord | null> {
    const snap = await this.getSnapshot();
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
    return (
      pool.find((t) => t.riskDisposition === 'HOLD_RECOMMENDED' && t.paymentStatus === 'PENDING') ??
      pool.find((t) => t.riskDisposition === 'HOLD_RECOMMENDED') ??
      pool[pool.length - 1] ??
      null
    );
  }

  async liveVoiceSystemPrompt(language: 'en' | 'ta' = 'en', focusCaseId?: string): Promise<{ systemPrompt: string; aiKillSwitch: boolean }> {
    const actor = currentActor();
    const snap = await this.getSnapshot();
    const primaryCase = (await this.resolveFocusCase(focusCaseId)) ?? undefined;
    const openExposure = primaryCase ? formatINR(primaryCase.totalObservedExposure) : '₹0.00';
    const bankNames = snap.connectedBanks.map((b) => b.name).join(', ');
    return {
      aiKillSwitch: snap.policy.aiKillSwitch,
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

  async buildComplianceExport(): Promise<ComplianceExportBundle> {
    const actor = currentActor();
    const snap = await this.getSnapshot();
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

  async buildMarkdownExecutiveReport(): Promise<string> {
    const actor = currentActor();
    const bundle = await this.buildComplianceExport();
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
        lines.push(`- **${r.id}** (\`${r.bankConnectorRef}\` · \`${r.executionMode}\`): ${r.message}`);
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
}
