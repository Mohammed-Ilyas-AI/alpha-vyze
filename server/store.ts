/**
 * ALPHA VYZE — compatibility facade over the Phase 3 service layer.
 *
 * Phase 1's synchronous AlphaVyzeStore held all state and orchestration. In Phase 3 that moved to
 * server/services/* (orchestration) over server/repositories (async interfaces) with an in-memory
 * adapter, a unit of work and a transactional outbox.
 *
 * This facade keeps the old method names (now async) for tests and scripts. Each call runs the
 * service inside a user context built from the given actor. The HTTP API does NOT use it: routes
 * get their context from the verified server session (server/identity).
 *
 * DEMO_ACTORS remain as narrative fixtures for tests. They are not an authorization mechanism.
 */
import type { Response } from 'express';

import type {
  ActionType,
  ActorContext,
  AnalyzedDocumentRecord,
  BankScope,
  CaseRecord,
  CustomerVerificationRecord,
  ExecutionReceipt,
  FinancialActionProposal,
  FundGraphSnapshot,
  StressRunCheckpoint,
  TenantId,
  TenantRiskPolicy,
  TransactionRecord,
  WorkspaceSnapshot,
} from '../src/domain/types.ts';
import { runWithContext, userContextFor, type TenantAccessGrant, type UserContext } from './context/requestContext.ts';
import { createServices, type CreateServicesOptions, type VyzeServices } from './services/index.ts';
import type { ComplianceExportBundle } from './services/readModelService.ts';

export { SYNTHETIC_BANK_HUBS } from './services/readModelService.ts';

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

/** Fixture context: lawful oversight fixtures carry a simulated, long-lived READ grant. */
export function fixtureContextFor(actor: ActorContext): UserContext {
  const grants: TenantAccessGrant[] =
    actor.role === 'LAWFUL_OVERSIGHT'
      ? [
          {
            grantId: 'GRANT-FIXTURE-LAWFUL',
            grantorTenantId: actor.tenantId,
            granteeTenantId: actor.tenantId,
            scope: 'READ',
            lawfulRequestId: actor.lawfulRequestId,
            expiresAt: '2099-12-31T00:00:00.000Z',
          },
        ]
      : [];
  return userContextFor(actor, { grants });
}

export class AlphaVyzeStore {
  readonly services: VyzeServices;
  readonly ready: Promise<void>;

  constructor(opts: CreateServicesOptions = {}) {
    this.services = createServices({ bootstrapActor: DEMO_ACTORS['actor-asha'], ...opts });
    this.ready = this.services.ready;
  }

  private as<T>(actor: ActorContext, fn: (s: VyzeServices) => Promise<T>): Promise<T> {
    return runWithContext(fixtureContextFor(actor), async () => {
      await this.ready;
      return fn(this.services);
    });
  }

  subscribeSse(actor: ActorContext, res: Response): string {
    return this.services.deps.hub.subscribe(actor, res);
  }
  unsubscribeSse(id: string): void {
    this.services.deps.hub.unsubscribe(id);
  }
  recordVoiceLatency(ms: number): void {
    const clocks = this.services.deps.telemetry.update({
      voiceTtfbMs: Math.max(1, Math.round(ms)),
      updatedAt: new Date().toISOString(),
    });
    this.services.deps.hub.publish('clocks:update', clocks);
  }

  getLiveVoiceSystemPrompt(actor: ActorContext = DEMO_ACTORS['actor-asha'], language: 'en' | 'ta' = 'en', focusCaseId?: string) {
    return this.as(actor, (s) => s.readModel.liveVoiceSystemPrompt(language, focusCaseId));
  }
  lookupTransactionForActor(actor: ActorContext, query?: string): Promise<TransactionRecord | null> {
    return this.as(actor, (s) => s.readModel.lookupTransaction(query));
  }
  getTenantPolicy(tenantId: TenantId, actor: ActorContext = DEMO_ACTORS['actor-asha']): Promise<TenantRiskPolicy> {
    return this.as(actor, (s) => s.policies.getTenantPolicy(tenantId));
  }
  resolveFocusCase(actor: ActorContext, focusCaseId?: string | null): Promise<CaseRecord | null> {
    return this.as(actor, (s) => s.readModel.resolveFocusCase(focusCaseId));
  }
  updateTenantPolicy(actor: ActorContext, patch: Partial<TenantRiskPolicy>): Promise<TenantRiskPolicy> {
    return this.as(actor, (s) => s.policies.updateOwnPolicy(patch));
  }
  async loadScenario(scenarioId: string, actor: ActorContext): Promise<WorkspaceSnapshot> {
    return this.as(actor, async (s) => {
      await s.scenarios.loadScenario(scenarioId);
      return s.readModel.getSnapshot();
    });
  }
  injectTypologyScenario(scenarioCode: string, actor: ActorContext) {
    return this.as(actor, (s) => s.scenarios.injectTypology(scenarioCode));
  }
  getPermittedBanksForActor(actor: ActorContext): Promise<TenantId[]> {
    return this.as(actor, async (s) => s.access.permittedTenants());
  }
  assertTenantAccess(actor: ActorContext, targetTenantId: TenantId): Promise<void> {
    return this.as(actor, (s) => s.access.assertTenantAccess(targetTenantId));
  }
  getCaseOrThrow(caseId: string, actor: ActorContext): Promise<CaseRecord> {
    return this.as(actor, (s) => s.cases.getCaseOrThrow(caseId));
  }
  getFundGraph(caseId: string, actor: ActorContext): Promise<FundGraphSnapshot> {
    return this.as(actor, (s) => s.cases.getFundGraph(caseId));
  }
  runFullInvestigation(caseId: string, actor: ActorContext): Promise<CaseRecord> {
    return this.as(actor, (s) => s.cases.runFullInvestigation(caseId));
  }
  transitionCaseStatus(caseId: string, nextStatus: CaseRecord['status'], actor: ActorContext, reopenReason?: string): Promise<CaseRecord> {
    return this.as(actor, (s) => s.cases.transitionCaseStatus(caseId, nextStatus, reopenReason));
  }
  proposeAction(params: {
    caseId: string;
    actionType: ActionType;
    targetTransactionId?: string;
    rationale: string;
    actor: ActorContext;
  }): Promise<FinancialActionProposal> {
    const { actor, ...rest } = params;
    return this.as(actor, (s) => s.actions.propose(rest));
  }
  approveAction(actionId: string, expectedRevision: number, actor: ActorContext): Promise<FinancialActionProposal> {
    return this.as(actor, (s) => s.actions.approve(actionId, expectedRevision));
  }
  rejectAction(actionId: string, actor: ActorContext, reason?: string): Promise<FinancialActionProposal> {
    return this.as(actor, (s) => s.actions.reject(actionId, reason));
  }
  executeApprovedAction(
    actionId: string,
    actor: ActorContext
  ): Promise<{ proposal: FinancialActionProposal; receipt: ExecutionReceipt; idempotentReplay: boolean }> {
    return this.as(actor, (s) => s.actions.executeStatus(actionId));
  }
  sendCustomerContact(
    caseId: string,
    channel: 'SMS_SANDBOX' | 'WHATSAPP_SANDBOX' | 'EMAIL_SANDBOX',
    customText: string | undefined,
    actor: ActorContext
  ): Promise<CustomerVerificationRecord> {
    return this.as(actor, (s) => s.customers.sendContact(caseId, channel, customText));
  }
  recordCustomerReply(
    caseId: string,
    channel: 'SMS_SANDBOX' | 'WHATSAPP_SANDBOX' | 'TRUSTED_BANK_APP',
    replyText: string,
    verifiedDecision: 'CONFIRMED_FRAUD' | 'CONFIRMED_LEGIT' | undefined,
    actor: ActorContext
  ): Promise<CustomerVerificationRecord> {
    return this.as(actor, (s) => s.customers.recordReply(caseId, channel, replyText, verifiedDecision));
  }
  registerAnalyzedDocument(params: {
    caseId: string;
    fileName: string;
    mimeType: string;
    buffer: Buffer;
    actor: ActorContext;
  }): Promise<AnalyzedDocumentRecord> {
    const { actor, ...rest } = params;
    return this.as(actor, (s) => s.documents.register(rest));
  }
  askDocumentQuestion(docId: string, question: string, actor: ActorContext): Promise<AnalyzedDocumentRecord> {
    return this.as(actor, (s) => s.documents.ask(docId, question));
  }
  refreshShiftBrief(language: 'en' | 'ta', actor: ActorContext): Promise<WorkspaceSnapshot['shiftBrief']> {
    return this.as(actor, (s) => s.briefs.refresh(language));
  }
  startStressRun(actor: ActorContext, simulateCrashAtHalfway = true): Promise<StressRunCheckpoint> {
    return this.as(actor, (s) => s.stress.start(simulateCrashAtHalfway));
  }
  resumeStressRun(actor: ActorContext): Promise<StressRunCheckpoint> {
    return this.as(actor, (s) => s.stress.resume());
  }
  buildComplianceExport(actor: ActorContext): Promise<ComplianceExportBundle> {
    return this.as(actor, (s) => s.readModel.buildComplianceExport());
  }
  buildMarkdownExecutiveReport(actor: ActorContext): Promise<string> {
    return this.as(actor, (s) => s.readModel.buildMarkdownExecutiveReport());
  }
  getSnapshot(actor: ActorContext, requestedBankScope: BankScope = 'ALL_AUTHORIZED'): Promise<WorkspaceSnapshot> {
    return this.as(actor, (s) => s.readModel.getSnapshot(requestedBankScope));
  }
  shutdown(): Promise<void> {
    return this.services.shutdown();
  }
}
