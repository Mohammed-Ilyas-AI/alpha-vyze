/**
 * ScenarioService: fixture loads, typology injection and deterministic (re-)evaluation.
 * Ported from AlphaVyzeStore.loadScenario / injectTypologyScenario / reEvaluateTransactions /
 * ensureCaseForAlert. Ids, ordering and text are kept byte-identical (golden fixture oracle).
 *
 * Scenario control is checked in the caller's USER context (owning tenant only, Phase 1 rule);
 * the fixture writes then run in a SYSTEM context because P1 rewrites the partner banks' synthetic
 * fixtures. Audit history is never truncated.
 */
import { createHash } from 'node:crypto';
import { computeTruthChain } from '../../src/domain/evidenceGuard.ts';
import {
  buildCorrelatedAlert,
  evaluateTransactionDeterministically,
} from '../../src/domain/riskEngine.ts';
import {
  buildTargetedTypologyBurst,
  generateCrossBank10kDataset,
  generateVaigaiP0Dataset,
} from '../../src/domain/scenarioKit.ts';
import type {
  ActorContext,
  AlertRecord,
  AuxiliaryEvent,
  CaseRecord,
  CustomerVerificationRecord,
  ExecutionReceipt,
  FinancialActionProposal,
  TenantId,
  TenantRiskPolicy,
  TransactionRecord,
} from '../../src/domain/types.ts';
import { formatINR, moneyFromRupees } from '../../src/domain/types.ts';
import { currentActor, withSystemContext } from '../context/requestContext.ts';
import { cloneDoc } from '../persistence/memory/memoryCollection.ts';
import { DEMO_TENANTS } from '../persistence/tenantGuard.ts';
import { tenantObjectPrefix } from '../storage/objectStorage.ts';
import type { AccessService } from './accessService.ts';
import { createInitialAgentTasks } from './agentTasks.ts';
import { audit, emit, nowIso, type ServiceDeps } from './support.ts';

export const SCENARIO_OWNER_TENANT: TenantId = 'tenant-velora-demo';

/** Truth chain for a case given the current actions, receipts and transactions. */
export function truthChainFor(
  c: CaseRecord,
  actions: readonly FinancialActionProposal[],
  receipts: readonly ExecutionReceipt[],
  transactions: readonly TransactionRecord[]
): CaseRecord['truthChain'] {
  const hasSettled = transactions.some(
    (t) => t.opaqueAccountToken === c.opaqueAccountToken && t.category !== 'ORDINARY' && t.paymentStatus === 'SETTLED'
  );
  return computeTruthChain(
    c,
    actions.filter((a) => a.caseId === c.id),
    receipts.filter((r) => r.caseId === c.id),
    hasSettled
  );
}

/** Mutable working set used while (re-)evaluating: cases and the verifications created for them. */
interface CaseWorkingSet {
  cases: CaseRecord[];
  newVerifications: CustomerVerificationRecord[];
  transactions: readonly TransactionRecord[];
  auxiliaryEvents: readonly AuxiliaryEvent[];
  actions: readonly FinancialActionProposal[];
  receipts: readonly ExecutionReceipt[];
  policyOf(tenantId: TenantId): TenantRiskPolicy;
}

function ensureCaseForAlert(ws: CaseWorkingSet, alert: AlertRecord, tx: TransactionRecord): CaseRecord {
  const existing = ws.cases.find((c) => c.id === alert.caseId);
  if (existing) return existing;

  const targetTxs = ws.transactions.filter(
    (t) => t.opaqueAccountToken === tx.opaqueAccountToken && t.category !== 'ORDINARY'
  );
  const aux = ws.auxiliaryEvents.filter((e) => e.accountId === tx.accountId);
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

  const caseNumber = ws.cases.length + 1;
  const policy = ws.policyOf(alert.tenantId);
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
    agentTasks: createInitialAgentTasks([...targetTxs], [...aux]),
    orchestrationBudget: {
      maxConcurrentModelTasks: policy.maxConcurrentModelTasks,
      maxModelCallsPerCase: policy.maxModelCallsPerCase,
      modelCallsUsed: 0,
      maxAgentTasksPerCase: 8,
      agentTasksRun: 6,
    },
    truthChain: [],
    reopenHistory: [],
  };
  newCase.truthChain = truthChainFor(newCase, ws.actions, ws.receipts, ws.transactions);
  ws.cases.push(newCase);

  ws.newVerifications.push({
    caseId: newCase.id,
    tenantId: newCase.tenantId,
    customerId: newCase.customerId,
    customerName: newCase.customerName,
    maskedPhone: '+91 ••••••4821',
    status: 'NOT_STARTED',
    draftText: `Vaigai Fraud Desk Alert: We observed rapid transfer attempts on your account ending 4821. We will NEVER ask for your OTP, PIN, or password. Please open the official Vaigai Bank mobile app to verify or block these transfers.`,
    messages: [],
    lastUpdatedAt: alert.createdAt,
    note: 'A08 draft prepared. Dispatch sandbox contact or trigger trusted bank-app step-up.',
  });
  return newCase;
}

/** sha256 over the canonical fixture, so a replay can be checked against the original load. */
export function fixtureHash(scenarioId: string, transactions: unknown[], auxiliaryEvents: unknown[]): string {
  const h = createHash('sha256');
  h.update(scenarioId);
  for (const t of transactions) h.update(JSON.stringify(t));
  h.update('|aux|');
  for (const e of auxiliaryEvents) h.update(JSON.stringify(e));
  return h.digest('hex');
}

export class ScenarioService {
  /** Set by the stress service so scenario loads can stop a running stress worker. */
  stopStressWorker: () => void = () => {};

  constructor(
    private readonly deps: ServiceDeps,
    private readonly access: AccessService
  ) {}

  private async loadPolicies(): Promise<Map<TenantId, TenantRiskPolicy>> {
    const map = new Map<TenantId, TenantRiskPolicy>();
    for (const t of DEMO_TENANTS) map.set(t, await this.deps.repos.policies.get(t));
    return map;
  }

  private async workingSet(transactions: readonly TransactionRecord[], aux: readonly AuxiliaryEvent[]): Promise<CaseWorkingSet> {
    const { repos } = this.deps;
    const policies = await this.loadPolicies();
    return {
      cases: (await repos.cases.listAll()).map((c) => cloneDoc(c)),
      newVerifications: [],
      transactions,
      auxiliaryEvents: aux,
      actions: await repos.actions.listAll(),
      receipts: await repos.receipts.listAll(),
      policyOf: (t) => policies.get(t) as TenantRiskPolicy,
    };
  }

  private async persistWorkingSet(ws: CaseWorkingSet): Promise<void> {
    await this.deps.repos.cases.replaceAll(ws.cases);
    for (const cv of ws.newVerifications) await this.deps.repos.customerVerifications.insert(cv);
  }

  /** Global deterministic re-evaluation. SYSTEM context, inside a unit of work. */
  async reEvaluateAll(): Promise<void> {
    const { repos } = this.deps;
    const txs = await repos.transactions.listAll();
    const aux = await repos.auxEvents.listAll();
    const ws = await this.workingSet(txs, aux);

    const prior: TransactionRecord[] = [];
    const alertByDedupe = new Map<string, AlertRecord>();
    for (const original of txs) {
      const evalRes = evaluateTransactionDeterministically(original, prior, aux as AuxiliaryEvent[], ws.policyOf(original.tenantId));
      const tx: TransactionRecord = {
        ...original,
        riskDisposition: evalRes.disposition,
        riskScore: evalRes.riskScore,
        triggeredRules: evalRes.triggeredRules,
      };

      if (evalRes.shouldCreateAlert) {
        const existing = alertByDedupe.get(evalRes.dedupeKey);
        if (existing) {
          existing.windowOutflow = evalRes.windowOutflow;
          existing.intentCount = evalRes.intentCount;
          existing.severity = evalRes.severity;
          existing.summary = evalRes.summary;
          existing.evidenceIds = Array.from(new Set([...existing.evidenceIds, ...evalRes.correlatedEvidenceIds]));
        } else {
          const idx = alertByDedupe.size + 1;
          const bankPrefix =
            tx.tenantId === 'tenant-northstar-demo' ? 'N' : tx.tenantId === 'tenant-orbis-demo' ? 'O' : 'V';
          const caseId = `CASE-${bankPrefix}-${String(idx).padStart(3, '0')}`;
          const alertId = `ALT-${String(idx).padStart(3, '0')}`;
          const alert = buildCorrelatedAlert(tx, evalRes, caseId, alertId);
          if (tx.tenantId === 'tenant-northstar-demo') {
            alert.title = `Interbank Mule Sweep — ${tx.maskedAccount}`;
          } else if (tx.tenantId === 'tenant-orbis-demo') {
            alert.title = `Downstream Escrow Layering — ${tx.maskedAccount}`;
          }
          alertByDedupe.set(evalRes.dedupeKey, alert);
          ensureCaseForAlert(ws, alert, tx);
        }
      }
      prior.push(tx);
    }

    const alerts = Array.from(alertByDedupe.values());
    for (const alert of alerts) {
      const c = ws.cases.find((item) => item.id === alert.caseId);
      if (c) {
        c.severity = alert.severity;
        c.totalObservedExposure = alert.windowOutflow;
        c.evidenceIds = Array.from(new Set([...c.evidenceIds, ...alert.evidenceIds]));
        if (c.orchestrationBudget.modelCallsUsed === 0) {
          c.supervisorSynthesis = `VYZE Supervisor correlated ${alert.intentCount} rapid transfer intents on ${alert.maskedAccount} totaling ${formatINR(alert.windowOutflow)} following new-device login and 3 new beneficiary additions. Default P0 specialists (A01, A02, A03, A05, A07, A10) completed under budget. No hold has been executed yet.`;
        }
        c.truthChain = truthChainFor(c, ws.actions, ws.receipts, prior);
      }
    }

    await repos.transactions.replaceAll(prior);
    await repos.alerts.replaceAll(alerts);
    await this.persistWorkingSet(ws);
  }

  /** User entry point: scenario control check, then the system-context load. Returns nothing; read the snapshot after. */
  async loadScenario(scenarioId: string): Promise<void> {
    await this.access.assertScenarioControl(SCENARIO_OWNER_TENANT, scenarioId);
    const actor = currentActor();
    await withSystemContext(`scenario-load:${scenarioId}`, () => this.loadAsSystem(scenarioId, actor));
  }

  /** SYSTEM context. Replaces workspace state (audit history is preserved). */
  async loadAsSystem(scenarioId: string, actor: ActorContext): Promise<void> {
    const { repos, uow, telemetry } = this.deps;
    this.stopStressWorker();
    await uow.run(async (tx) => {
      const prevWs = await repos.workspace.get();
      const scenarioRunCounter = prevWs.scenarioRunCounter + 1;
      const scenarioRunId = `RUN-${String(scenarioRunCounter).padStart(4, '0')}`;

      const startHr = performance.now();
      const bundle = scenarioId === 'cross-bank-10k' ? generateCrossBank10kDataset() : generateVaigaiP0Dataset();

      await repos.workspace.save({
        activeScenarioId: bundle.scenarioId,
        financialTransactionCount: bundle.totalFinancialCount,
        extraCrossBankLinks: bundle.extraCrossBankLinks,
        scenarioRunCounter,
      });
      await repos.transactions.replaceAll(bundle.transactions);
      await repos.auxEvents.replaceAll(bundle.auxiliaryEvents);
      await repos.alerts.replaceAll([]);
      await repos.cases.replaceAll([]);
      await repos.actions.replaceAll([]);
      await repos.receipts.replaceAll([]);
      await repos.executionRequests.replaceAll([]);
      await repos.outbox.replaceAll([]);
      await repos.customerVerifications.replaceAll([]);
      await repos.documents.replaceAll([]);
      await repos.sequences.reset(['ACT', 'DOC']);
      tx.afterCommit(() => {
        this.deps.connector.resetSandbox?.();
        for (const t of DEMO_TENANTS) {
          void this.deps.objects.deletePrefix(tenantObjectPrefix(t, 'documents')).catch(() => undefined);
        }
      });
      // Audit history is intentionally NOT cleared: scenario loads/replays only append.

      await this.reEvaluateAll();

      const detectionMs = Math.max(0.4, Number((performance.now() - startHr).toFixed(2)));
      telemetry.update({ detectionMs, updatedAt: nowIso() });

      const cases = await repos.cases.listAll();
      const alerts = await repos.alerts.listAll();
      const primaryCase = cases[0];
      const text = `Observed ${bundle.totalFinancialCount.toLocaleString('en-IN')} unique financial transactions and ${bundle.auxiliaryEvents.length} separately counted auxiliary events. ${alerts.length} correlated high-priority alert active (${primaryCase?.displayCode ?? 'VY-001'}) with ${primaryCase ? formatINR(primaryCase.totalObservedExposure) : '₹0.00'} observed exposure. No hold executed yet.`;
      const generatedAt = nowIso();
      await repos.briefs.replaceAll(
        DEMO_TENANTS.map((tenantId) => ({
          tenantId,
          kind: 'SCENARIO_DEFAULT' as const,
          brief: { text, generatedAt, source: 'DETERMINISTIC' as const },
        }))
      );

      await audit(this.deps, {
        actor,
        eventType: 'SCENARIO_LOADED',
        entityType: 'CASE',
        entityId: primaryCase?.id ?? bundle.scenarioId,
        summary: `[${scenarioRunId}] Loaded ${bundle.scenarioId} (prior workspace state superseded; audit history preserved): ${bundle.totalFinancialCount} unique financial txns + ${bundle.auxiliaryEvents.length} auxiliary events evaluated deterministically in ${detectionMs}ms (0 LLM calls on payment path).`,
        tenantId: bundle.primaryTenantId,
      });
      await repos.scenarioRuns.insert({
        id: scenarioRunId,
        tenantId: bundle.primaryTenantId,
        scenarioId: bundle.scenarioId,
        runNumber: scenarioRunCounter,
        startedBy: actor.actorId,
        fixtureHash: fixtureHash(bundle.scenarioId, bundle.transactions, bundle.auxiliaryEvents),
        financialTransactionCount: bundle.totalFinancialCount,
        auxiliaryEventCount: bundle.auxiliaryEvents.length,
        alertCount: alerts.length,
        caseCount: cases.length,
        loadedAt: generatedAt,
      });
      emit(this.deps, 'snapshot:refresh', { scenarioId: bundle.scenarioId });
    });
  }

  /**
   * Hosted-demo enrichment (synthetic, labelled): adds two cross-bank mule-hop bursts per bank and
   * re-runs the same deterministic risk engine, so every tenant has its own alerts and cases. Each
   * HOLD_RECOMMENDED case then gets a VYZE system HOLD_PAYMENT proposal that still needs
   * independent 4-eyes approval (nothing is executed). Never used by tests or the golden fixtures.
   */
  async seedDemoActivityAsSystem(): Promise<void> {
    const { repos, uow } = this.deps;
    await uow.run(async () => {
      const txs = await repos.transactions.listAll();
      if (txs.some((t) => t.id.startsWith('TXN-DM-'))) return;
      const lastMs = txs.reduce((m, t) => Math.max(m, Date.parse(t.timestamp)), 0) || Date.now();
      const banks: Array<{ id: TenantId; name: string; short: string; prefix: string; cp: TenantId; cpName: string }> = [
        { id: 'tenant-velora-demo', name: 'Vaigai Bank', short: 'Vaigai', prefix: 'VB', cp: 'tenant-northstar-demo', cpName: 'Konkan Bank' },
        { id: 'tenant-northstar-demo', name: 'Konkan Bank', short: 'Konkan', prefix: 'NB', cp: 'tenant-orbis-demo', cpName: 'Nandi Bank' },
        { id: 'tenant-orbis-demo', name: 'Nandi Bank', short: 'Nandi', prefix: 'OB', cp: 'tenant-velora-demo', cpName: 'Vaigai Bank' },
      ];
      const cities = ['Mumbai', 'Pune', 'Hyderabad', 'Bengaluru', 'Kolkata', 'Jaipur', 'Lucknow', 'Ahmedabad', 'Kochi', 'Bhubaneswar'];
      const extra: TransactionRecord[] = [];
      let n = 0;
      banks.forEach((b, bi) => {
        for (let g = 0; g < 2; g++) {
          const acct = `${5100 + bi * 10 + g}`;
          const groupStart = lastMs + 90_000 + (bi * 2 + g) * 31 * 60_000; // separate 30-min buckets
          for (let leg = 0; leg < 3; leg++) {
            n += 1;
            const id = String(n).padStart(4, '0');
            extra.push({
              id: `TXN-DM-${id}`,
              evidenceId: `E-DM-${id}`,
              tenantId: b.id,
              bankName: b.name,
              customerId: `CUS-${b.prefix}-${acct}`,
              accountId: `ACCT-${b.prefix}-${acct}`,
              maskedAccount: `${b.short} ••••${acct}`,
              opaqueAccountToken: `acct:v1:${b.prefix.toLowerCase()}-${acct}`,
              counterpartyName: g === 0 ? 'Meridian Shell Escrow' : 'Quickpay Wallet Collect',
              counterpartyBankId: b.cp,
              counterpartyBankName: b.cpName,
              counterpartyMasked: `${b.cpName.split(' ')[0]} ••••${7300 + bi * 7 + g}`,
              counterpartyOpaqueToken: `acct:v1:${b.cp.split('-')[1]}-${7300 + bi * 7 + g}`,
              channel: leg === 1 ? 'UPI' : 'IMPS',
              amount: moneyFromRupees(78_000 + bi * 9_500 + g * 14_000 + leg * 6_250),
              timestamp: new Date(groupStart + leg * 47_000).toISOString(),
              paymentStatus: leg === 2 ? 'PENDING' : 'SETTLED',
              riskDisposition: 'ALLOW',
              riskScore: 0,
              triggeredRules: [],
              category: 'CROSS_BANK_HOP',
              memo: `Synthetic demo: cross-bank mule hop leg ${leg + 1} (${b.short} ••••${acct})`,
              scenarioCode: 'SC-08',
              deviceId: `DEV-DM-${b.prefix}-${g}`,
              geoCity: cities[(bi * 3 + g * 2 + leg) % cities.length],
            } as TransactionRecord);
          }
        }
      });
      await repos.transactions.replaceAll([...txs, ...extra].sort((a, b) => a.timestamp.localeCompare(b.timestamp)));
      await this.reEvaluateAll();

      // System hold proposals for 4-eyes review (PROPOSED only; no execution).
      const cases = await repos.cases.listAll();
      const allTxs = await repos.transactions.listAll();
      const proposals: FinancialActionProposal[] = [];
      for (const [i, c] of cases.entries()) {
        if (i % 3 === 2) continue; // leave some cases still investigating
        const policy = await repos.policies.get(c.tenantId);
        const target = allTxs.find((t) => t.opaqueAccountToken === c.opaqueAccountToken && t.paymentStatus === 'PENDING');
        const seq = await repos.sequences.next('ACT');
        const now = new Date();
        const proposal: FinancialActionProposal = {
          id: `ACT-${String(seq).padStart(4, '0')}`,
          caseId: c.id,
          tenantId: c.tenantId,
          actionType: 'HOLD_PAYMENT',
          targetTransactionId: target?.id,
          targetAccountMasked: c.maskedAccount,
          amount: target?.amount ?? c.totalObservedExposure,
          rationale: `VYZE Supervisor proposes a protective hold on ${c.maskedAccount}: deterministic rules flagged a cross-bank mule-hop burst. Risk assessment only, not confirmed fraud.`,
          citedEvidenceIds: target ? Array.from(new Set([target.evidenceId, ...c.evidenceIds.slice(0, 3)])) : c.evidenceIds.slice(0, 4),
          status: policy.requireFourEyesApproval ? 'APPROVAL_REQUIRED' : 'AUTO_PERMITTED',
          proposerId: 'system-vyze-supervisor',
          proposerName: 'VYZE Supervisor (system)',
          actionExecutionKey: `exec::${c.tenantId}::${c.id}::HOLD_PAYMENT::${target?.id ?? 'acct'}::${seq}`,
          revision: 1,
          expiresAt: new Date(now.getTime() + policy.actionExpiryMinutes * 60_000).toISOString(),
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
          policyNote: '4-eyes approval required: an independent approver must approve before bank connector dispatch.',
          executionMode: 'SIMULATED_EXECUTION',
        };
        proposals.push(proposal);
        await repos.actions.insert(proposal, 'first');
        await repos.cases.save({
          ...c,
          status: c.status === 'NEW' || c.status === 'INVESTIGATING' ? 'ACTION_PENDING' : c.status,
          truthChain: truthChainFor(c, proposals.filter((p) => p.caseId === c.id), [], allTxs),
        });
      }
      emit(this.deps, 'snapshot:refresh', { scenarioId: 'demo-activity' });
    });
  }

  async injectTypology(scenarioCode: string): Promise<{ alert: AlertRecord | null; addedTxCount: number; message: string }> {
    await this.access.assertScenarioControl(SCENARIO_OWNER_TENANT, scenarioCode);
    const actor = currentActor();
    if (scenarioCode === 'SC-01' || scenarioCode === 'SC-08') {
      const reload = scenarioCode === 'SC-01' ? 'velora-p0-flagship' : 'cross-bank-10k';
      return withSystemContext(`scenario-inject:${scenarioCode}`, async () => {
        await this.loadAsSystem(reload, actor);
        const first = (await this.deps.repos.alerts.listAll())[0] ?? null;
        return scenarioCode === 'SC-01'
          ? { alert: first, addedTxCount: 200, message: 'Reloaded Flagship P0 Vaigai 200-txn scenario.' }
          : { alert: first, addedTxCount: 10_000, message: 'Loaded P1 10,000-txn 3-Bank Cross-Institution Trace.' };
      });
    }
    return withSystemContext(`scenario-inject:${scenarioCode}`, () => this.injectAsSystem(scenarioCode, actor));
  }

  private async injectAsSystem(
    scenarioCode: string,
    actor: ActorContext
  ): Promise<{ alert: AlertRecord | null; addedTxCount: number; message: string }> {
    const { repos, uow, telemetry } = this.deps;
    return uow.run(async () => {
      const startHr = performance.now();
      const burst = buildTargetedTypologyBurst(scenarioCode, nowIso());
      for (const e of burst.auxiliaryEvents) await repos.auxEvents.insert(e);
      const aux = await repos.auxEvents.listAll();
      const txs: TransactionRecord[] = [...(await repos.transactions.listAll())];
      const alerts = (await repos.alerts.listAll()).map((a) => cloneDoc(a));
      const ws = await this.workingSet(txs, aux);
      const workspace = await repos.workspace.get();
      let financialTransactionCount = workspace.financialTransactionCount;

      let createdAlert: AlertRecord | null = null;
      for (const original of burst.transactions) {
        const evalRes = evaluateTransactionDeterministically(original, txs, aux as AuxiliaryEvent[], ws.policyOf(original.tenantId));
        const tx: TransactionRecord = {
          ...original,
          riskDisposition: evalRes.disposition,
          riskScore: evalRes.riskScore,
          triggeredRules: evalRes.triggeredRules,
        };
        txs.push(tx);
        await repos.transactions.insert(tx);
        financialTransactionCount += 1;

        if (evalRes.shouldCreateAlert) {
          const existingAlert = alerts.find((a) => a.dedupeKey === evalRes.dedupeKey);
          if (!existingAlert) {
            const caseId = `CASE-V-${String(ws.cases.length + 1).padStart(3, '0')}`;
            const alertId = `ALT-${String(alerts.length + 1).padStart(3, '0')}`;
            createdAlert = buildCorrelatedAlert(tx, evalRes, caseId, alertId);
            alerts.unshift(createdAlert);
            ensureCaseForAlert(ws, createdAlert, tx);
          } else {
            existingAlert.windowOutflow = evalRes.windowOutflow;
            existingAlert.intentCount = evalRes.intentCount;
            existingAlert.evidenceIds = Array.from(new Set([...existingAlert.evidenceIds, ...evalRes.correlatedEvidenceIds]));
            createdAlert = existingAlert;
          }
        }
      }
      await repos.alerts.replaceAll(alerts);
      await this.persistWorkingSet(ws);
      await repos.workspace.save({ ...workspace, financialTransactionCount });

      const detectionMs = Math.max(0.2, Number((performance.now() - startHr).toFixed(2)));
      telemetry.update({ detectionMs, updatedAt: nowIso() });

      const msg =
        scenarioCode === 'SC-11'
          ? `Injected SC-11 negative control (₹3,25,000 Apollo Hospital): deterministically ALLOWED with zero alert inflation.`
          : `Injected ${scenarioCode}: ${burst.transactions.length} transactions + ${burst.auxiliaryEvents.length} auxiliary events evaluated in ${detectionMs}ms.`;

      await audit(this.deps, {
        actor,
        eventType: 'TYPOLOGY_INJECTED',
        entityType: 'TRANSACTION',
        entityId: scenarioCode,
        summary: msg,
        tenantId: SCENARIO_OWNER_TENANT,
      });
      emit(this.deps, 'snapshot:refresh', { scenarioCode, alert: createdAlert });
      return { alert: createdAlert, addedTxCount: burst.transactions.length, message: msg };
    });
  }
}
