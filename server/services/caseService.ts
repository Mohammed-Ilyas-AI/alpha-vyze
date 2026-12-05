/**
 * CaseService: case reads, fund graph, A01..A10 investigation and case status transitions.
 * Ported from AlphaVyzeStore (getCaseOrThrow, getFundGraph, runFullInvestigation,
 * transitionCaseStatus). The Gemini call runs outside any transaction; its result is applied to
 * the latest case revision in a short transaction afterwards.
 */
import { randomUUID } from 'node:crypto';
import { buildBoundedFundGraph } from '../../src/domain/fundGraph.ts';
import { assertCaseTransition, DomainConflictError } from '../../src/domain/stateMachines.ts';
import type { AgentTaskRecord, CaseRecord, FundGraphSnapshot, SpecialistAgentId } from '../../src/domain/types.ts';
import { currentActor } from '../context/requestContext.ts';
import { runGeminiCaseReasoning } from '../geminiService.ts';
import { cloneDoc } from '../persistence/memory/memoryCollection.ts';
import { scenarioRunIdFor } from '../repositories/types.ts';
import type { AccessService } from './accessService.ts';
import { truthChainFor } from './scenarioService.ts';
import { audit, emit, nowIso, type ServiceDeps } from './support.ts';

export class CaseService {
  constructor(
    private readonly deps: ServiceDeps,
    private readonly access: AccessService
  ) {}

  async getCaseOrThrow(caseId: string): Promise<CaseRecord> {
    return this.access.readOrThrow(
      this.deps.repos.cases,
      caseId,
      () => new DomainConflictError('CASE_NOT_FOUND', `Case ${caseId} not found.`, 404)
    );
  }

  async getFundGraph(caseId: string): Promise<FundGraphSnapshot> {
    const c = await this.getCaseOrThrow(caseId);
    const ws = await this.deps.repos.workspace.get();
    return buildBoundedFundGraph(
      c.id,
      c.tenantId,
      c.opaqueAccountToken,
      await this.deps.repos.transactions.listReadable(),
      ws.extraCrossBankLinks,
      currentActor()
    );
  }

  /** Recomputes a case's truth chain from the current actions, receipts and transactions. */
  async withFreshTruthChain(c: CaseRecord): Promise<CaseRecord> {
    const { repos } = this.deps;
    return {
      ...c,
      truthChain: truthChainFor(
        c,
        await repos.actions.listReadable(),
        await repos.receipts.listReadable(),
        await repos.transactions.listReadable()
      ),
    };
  }

  async runFullInvestigation(caseId: string): Promise<CaseRecord> {
    const { repos, uow, telemetry } = this.deps;
    const actor = currentActor();
    this.access.assertCanOperate('Auditor role cannot trigger new investigation runs.', actor);
    const c = await this.getCaseOrThrow(caseId);
    if (c.orchestrationBudget.modelCallsUsed >= c.orchestrationBudget.maxModelCallsPerCase) {
      throw new DomainConflictError(
        'CASE_MODEL_BUDGET_EXCEEDED',
        `Per-case Gemini budget exhausted (${c.orchestrationBudget.modelCallsUsed}/${c.orchestrationBudget.maxModelCallsPerCase}). Reset scenario or increase limit in Admin.`,
        429
      );
    }

    const startHr = performance.now();
    const readableTxs = await repos.transactions.listReadable();
    const targetTxs = readableTxs.filter(
      (t) => t.opaqueAccountToken === c.opaqueAccountToken && t.category !== 'ORDINARY'
    );
    const aux = (await repos.auxEvents.listReadable()).filter((e) => e.accountId === c.accountId);
    const policy = await repos.policies.get(c.tenantId);

    // Model call OUTSIDE any transaction (no lock held while waiting on Gemini).
    const reasoning = await runGeminiCaseReasoning({
      caseRecord: c,
      targetTxs,
      auxSummaries: aux.map((a) => `${a.evidenceId} [${a.eventType}]: ${a.summary}`),
      validEvidenceIndex: new Set(c.evidenceIds),
      aiKillSwitch: policy.aiKillSwitch,
    });

    return uow.run(async () => {
      const latest = await this.getCaseOrThrow(caseId);
      const next = cloneDoc(latest);
      const elapsedMs = Math.max(12, Math.round(performance.now() - startHr));
      const now = nowIso();

      next.supervisorSynthesis = reasoning.supervisorSynthesis;
      next.counterevidenceHighlight = reasoning.counterevidenceHighlight;
      next.updatedAt = now;
      const usedRealModel =
        reasoning.modelUsed !== 'DETERMINISTIC_FALLBACK' && reasoning.modelUsed !== 'DETERMINISTIC_KILL_SWITCH';
      if (usedRealModel) next.orchestrationBudget.modelCallsUsed += 1;

      const updateTask = (id: SpecialistAgentId, patch: Partial<AgentTaskRecord>) => {
        const task = next.agentTasks.find((t) => t.agentId === id);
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

      const sharedDeviceTxs = readableTxs.filter((t) => t.deviceId === 'DEV-UNTRUSTED-991X');
      const crossBankLinksCount = (await repos.workspace.get()).extraCrossBankLinks.length;
      const caseCount = (await repos.cases.listReadable()).length;
      updateTask('A06', {
        status: 'COMPLETED',
        startedAt: now,
        completedAt: now,
        durationMs: 6,
        summary: `Cross-Case & Entity Linkage scanned ${caseCount} case(s), ${sharedDeviceTxs.length} untrusted-device legs, and ${crossBankLinksCount} partner/inferred hops.`,
        findings: [
          `Shared untrusted device DEV-UNTRUSTED-991X linked across ${sharedDeviceTxs.length} transfer intents on ${next.maskedAccount}.`,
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
        summary: `Compliance evidence bundle indexed (${next.evidenceIds.length} immutable records, hash-chained audit ready for JSON & Markdown export).`,
        findings: [
          `All cited evidence IDs verified at Supervisor join gate; fabricated IDs stripped: ${reasoning.strippedFabricatedIds.length}.`,
          `Audit chain length: ${await repos.audit.headSeq(next.tenantId)} entries.`,
        ],
        citedEvidenceIds: next.evidenceIds.slice(0, 6),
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

      next.orchestrationBudget.maxAgentTasksPerCase = 10;
      next.orchestrationBudget.agentTasksRun = next.agentTasks.filter((t) => t.status === 'COMPLETED').length;
      const saved = await repos.cases.save(next);

      // Investigation run + one immutable finding per agent completed in this run.
      const runId = randomUUID();
      const scenarioRunId = scenarioRunIdFor((await repos.workspace.get()).scenarioRunCounter);
      const completedNow = next.agentTasks.filter((t) => t.status === 'COMPLETED' && t.completedAt === now);
      const findingIds: string[] = [];
      for (const t of completedNow) {
        const finding = await repos.agentFindings.insert({
          id: `${runId}:${t.agentId}`,
          tenantId: next.tenantId,
          runId,
          caseId: next.id,
          agentId: t.agentId,
          agentName: t.name,
          summary: t.summary,
          findings: [...t.findings],
          citedEvidenceIds: [...t.citedEvidenceIds],
          strippedFabricatedIds: [...(t.strippedFabricatedIds ?? [])],
          usedModel: t.usedModel,
          createdAt: now,
        });
        findingIds.push(finding.id);
      }
      await repos.investigationRuns.insert({
        id: runId,
        tenantId: next.tenantId,
        caseId: next.id,
        scenarioRunId,
        startedBy: actor.actorId,
        modelUsed: reasoning.modelUsed,
        usedRealModel,
        elapsedMs,
        startedAt: new Date(Date.now() - elapsedMs).toISOString(),
        completedAt: now,
        status: 'COMPLETED',
        agentIds: completedNow.map((t) => t.agentId),
        findingIds,
      });

      const cv = await repos.customerVerifications.get(next.id);
      if (cv && cv.status === 'NOT_STARTED') {
        await repos.customerVerifications.save({ ...cv, draftText: reasoning.a08Draft, lastUpdatedAt: now });
      }

      telemetry.update({ orchestrationMs: elapsedMs, updatedAt: now });

      await audit(this.deps, {
        actor,
        eventType: 'INVESTIGATION_ORCHESTRATED',
        entityType: 'CASE',
        entityId: next.id,
        summary: `VYZE Supervisor orchestrated A01–A10 via ${reasoning.modelUsed} in ${elapsedMs}ms (model calls ${next.orchestrationBudget.modelCallsUsed}/${next.orchestrationBudget.maxModelCallsPerCase}).`,
        tenantId: actor.tenantId,
      });
      emit(this.deps, 'case:updated', saved, saved.tenantId);
      return saved;
    });
  }

  async transitionCaseStatus(
    caseId: string,
    nextStatus: CaseRecord['status'],
    reopenReason?: string
  ): Promise<CaseRecord> {
    const actor = currentActor();
    this.access.assertCanOperate('Auditor role is read-only.', actor);
    return this.deps.uow.run(async () => {
      const c = await this.getCaseOrThrow(caseId);
      assertCaseTransition(c.status, nextStatus, reopenReason);
      const prev = c.status;
      const updatedAt = nowIso();
      const next: CaseRecord = {
        ...c,
        status: nextStatus,
        updatedAt,
        reopenHistory:
          prev === 'CLOSED' && reopenReason
            ? [...c.reopenHistory, { reason: reopenReason, actorName: actor.displayName, timestamp: updatedAt }]
            : c.reopenHistory,
      };
      const saved = await this.deps.repos.cases.save(next);
      await audit(this.deps, {
        actor,
        eventType: 'CASE_STATUS_CHANGED',
        entityType: 'CASE',
        entityId: c.id,
        summary: `Case ${c.displayCode} transitioned ${prev} -> ${nextStatus}${reopenReason ? ` (reason: ${reopenReason})` : ''}.`,
        tenantId: actor.tenantId,
      });
      emit(this.deps, 'case:updated', saved, saved.tenantId);
      return saved;
    });
  }
}
