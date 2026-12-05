/**
 * ALPHA VYZE — Typed Client API Layer.
 *
 * Identity is held ONLY in the server-issued HttpOnly session cookie. The `actorId` arguments
 * below select which demo principal to sign in as (Phase 1 interim demo sign-in); the server
 * never trusts an actor id sent with ordinary API requests. Phase 2 replaces this with Firebase.
 */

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
  ScenarioDescriptor,
  StressRunCheckpoint,
  TenantRiskPolicy,
  VoiceGatewayStatus,
  WorkspaceSnapshot,
} from '../domain/types';

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

let sessionActorId: string | null = null;
let sessionPromise: Promise<void> | null = null;
let sessionPromiseActorId: string | null = null;

/** Ensures the browser holds a server-issued session for `actorId` (demo sign-in). */
export function ensureSession(actorId: string): Promise<void> {
  if (sessionActorId === actorId) return Promise.resolve();
  if (sessionPromise && sessionPromiseActorId === actorId) return sessionPromise;
  sessionPromiseActorId = actorId;
  sessionPromise = (async () => {
    const res = await fetch('/api/auth/demo-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ actorId }),
    });
    const data = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    if (!res.ok) {
      throw new ApiError(res.status, data.error || 'SIGN_IN_FAILED', data.message || 'Sign-in failed.');
    }
    sessionActorId = actorId;
  })().finally(() => {
    if (sessionPromiseActorId === actorId) {
      sessionPromise = null;
      sessionPromiseActorId = null;
    }
  });
  return sessionPromise;
}

/** Forgets the cached sign-in so the next call re-establishes the server session. */
export function invalidateSession(): void {
  sessionActorId = null;
}

async function requestJson<T>(
  url: string,
  actorId: string,
  options: RequestInit = {},
  retryOnUnauthenticated = true
): Promise<T> {
  await ensureSession(actorId);
  const headers = new Headers(options.headers);
  if (!(options.body instanceof FormData) && options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(url, { ...options, headers, credentials: 'same-origin' });
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    message?: string;
  };
  if (res.status === 401 && retryOnUnauthenticated && !(options.body instanceof FormData)) {
    // Session expired or server restarted (dev secret rotates): sign in again once.
    sessionActorId = null;
    return requestJson<T>(url, actorId, options, false);
  }
  if (!res.ok) {
    throw new ApiError(
      res.status,
      data.error || 'REQUEST_FAILED',
      data.message || `Request failed with status ${res.status}`
    );
  }
  return data as T;
}

export const vyzeApi = {
  getActorsAndScenarios(actorId: string) {
    return requestJson<{ actors: ActorContext[]; scenarios: ScenarioDescriptor[] }>(
      '/api/actors',
      actorId
    );
  },

  getSnapshot(actorId: string, bankScope: BankScope = 'ALL_AUTHORIZED') {
    const qs = bankScope ? `?bankScope=${encodeURIComponent(bankScope)}` : '';
    return requestJson<WorkspaceSnapshot>(`/api/snapshot${qs}`, actorId);
  },

  getCaseDetail(caseId: string, actorId: string) {
    return requestJson<{ caseRecord: CaseRecord; fundGraph: FundGraphSnapshot }>(
      `/api/cases/${encodeURIComponent(caseId)}`,
      actorId
    );
  },

  getFundGraph(caseId: string, actorId: string) {
    return requestJson<FundGraphSnapshot>(
      `/api/cases/${encodeURIComponent(caseId)}/graph`,
      actorId
    );
  },

  runScenario(scenarioId: string, actorId: string) {
    return requestJson<{
      ok: boolean;
      message?: string;
      snapshot: WorkspaceSnapshot;
      stressRun?: StressRunCheckpoint;
    }>('/api/scenarios/run', actorId, {
      method: 'POST',
      body: JSON.stringify({ scenarioId }),
    });
  },

  runFullInvestigation(caseId: string, actorId: string) {
    return requestJson<{
      ok: boolean;
      caseRecord: CaseRecord;
      snapshot: WorkspaceSnapshot;
    }>(`/api/cases/${encodeURIComponent(caseId)}/investigate`, actorId, {
      method: 'POST',
    });
  },

  transitionCaseStatus(
    caseId: string,
    status: CaseRecord['status'],
    actorId: string,
    reopenReason?: string
  ) {
    return requestJson<{
      ok: boolean;
      caseRecord: CaseRecord;
      snapshot: WorkspaceSnapshot;
    }>(`/api/cases/${encodeURIComponent(caseId)}/status`, actorId, {
      method: 'PATCH',
      body: JSON.stringify({ status, reopenReason }),
    });
  },

  proposeAction(
    payload: {
      caseId: string;
      actionType: ActionType;
      targetTransactionId?: string;
      rationale: string;
    },
    actorId: string
  ) {
    return requestJson<{
      ok: boolean;
      proposal: FinancialActionProposal;
      snapshot: WorkspaceSnapshot;
    }>('/api/actions/propose', actorId, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  approveAction(actionId: string, expectedRevision: number, actorId: string) {
    return requestJson<{
      ok: boolean;
      proposal: FinancialActionProposal;
      snapshot: WorkspaceSnapshot;
    }>(`/api/actions/${encodeURIComponent(actionId)}/approve`, actorId, {
      method: 'POST',
      body: JSON.stringify({ expectedRevision }),
    });
  },

  rejectAction(actionId: string, actorId: string, reason?: string) {
    return requestJson<{
      ok: boolean;
      proposal: FinancialActionProposal;
      snapshot: WorkspaceSnapshot;
    }>(`/api/actions/${encodeURIComponent(actionId)}/reject`, actorId, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
  },

  executeAction(actionId: string, actorId: string) {
    return requestJson<{
      ok: boolean;
      proposal: FinancialActionProposal;
      receipt: ExecutionReceipt;
      idempotentReplay: boolean;
      snapshot: WorkspaceSnapshot;
    }>(`/api/actions/${encodeURIComponent(actionId)}/execute`, actorId, {
      method: 'POST',
    });
  },

  sendCustomerContact(
    caseId: string,
    channel: 'SMS_SANDBOX' | 'WHATSAPP_SANDBOX' | 'EMAIL_SANDBOX',
    text: string,
    actorId: string
  ) {
    return requestJson<{
      ok: boolean;
      verification: CustomerVerificationRecord;
      snapshot: WorkspaceSnapshot;
    }>(`/api/customer/${encodeURIComponent(caseId)}/contact`, actorId, {
      method: 'POST',
      body: JSON.stringify({ channel, text }),
    });
  },

  recordCustomerReply(
    caseId: string,
    channel: 'SMS_SANDBOX' | 'WHATSAPP_SANDBOX' | 'TRUSTED_BANK_APP',
    replyText: string,
    actorId: string,
    verifiedDecision?: 'CONFIRMED_FRAUD' | 'CONFIRMED_LEGIT'
  ) {
    return requestJson<{
      ok: boolean;
      verification: CustomerVerificationRecord;
      snapshot: WorkspaceSnapshot;
    }>(`/api/customer/${encodeURIComponent(caseId)}/reply`, actorId, {
      method: 'POST',
      body: JSON.stringify({ channel, replyText, verifiedDecision }),
    });
  },

  uploadAndAnalyzeDocument(caseId: string, file: File, actorId: string) {
    const form = new FormData();
    form.append('caseId', caseId);
    form.append('file', file);
    return requestJson<{
      ok: boolean;
      document: AnalyzedDocumentRecord;
      snapshot: WorkspaceSnapshot;
    }>('/api/documents/analyze', actorId, {
      method: 'POST',
      body: form,
    });
  },

  analyzeSampleDocument(caseId: string, actorId: string) {
    return requestJson<{
      ok: boolean;
      document: AnalyzedDocumentRecord;
      snapshot: WorkspaceSnapshot;
    }>('/api/documents/analyze-sample', actorId, {
      method: 'POST',
      body: JSON.stringify({ caseId }),
    });
  },

  askDocumentQuestion(docId: string, question: string, actorId: string) {
    return requestJson<{ ok: boolean; document: AnalyzedDocumentRecord }>(
      `/api/documents/${encodeURIComponent(docId)}/ask`,
      actorId,
      {
        method: 'POST',
        body: JSON.stringify({ question }),
      }
    );
  },

  getVoiceStatus(actorId: string) {
    return requestJson<VoiceGatewayStatus>('/api/voice/status', actorId);
  },

  ensureSession,
  invalidateSession,

  createVoiceSession(language: 'en' | 'ta', actorId: string, caseId?: string) {
    return requestJson<{
      ok: boolean;
      token: string;
      expiresAt: string;
      wsPath: string;
      liveModel: string;
      actorId: string;
      tenantId: string;
      language: 'en' | 'ta';
      voiceStatus: VoiceGatewayStatus;
    }>('/api/voice/session', actorId, {
      method: 'POST',
      body: JSON.stringify({ language, caseId }),
    });
  },

  sendVoiceCommand(
    payload: {
      utterance: string;
      language: 'en' | 'ta';
      caseId?: string;
      transactionId?: string;
      speakReply?: boolean;
    },
    actorId: string
  ) {
    return requestJson<{
      ok: boolean;
      intent: string;
      spokenReply: string;
      targetSurface?: 'observe' | 'investigate' | 'respond' | 'admin';
      focusTransactionId?: string;
      focusCaseId?: string;
      proposalCreatedId?: string;
      usedModel: boolean;
      audioWavBase64?: string | null;
      snapshot: WorkspaceSnapshot;
    }>('/api/voice/command', actorId, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  refreshShiftBrief(language: 'en' | 'ta', actorId: string) {
    return requestJson<{ ok: boolean; shiftBrief: WorkspaceSnapshot['shiftBrief'] }>(
      '/api/brief',
      actorId,
      {
        method: 'POST',
        body: JSON.stringify({ language }),
      }
    );
  },

  updatePolicy(patch: Partial<TenantRiskPolicy>, actorId: string) {
    return requestJson<{
      ok: boolean;
      policy: TenantRiskPolicy;
      snapshot: WorkspaceSnapshot;
    }>('/api/admin/policy', actorId, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  startStressRun(simulateCrash: boolean, actorId: string) {
    return requestJson<{ ok: boolean; stressRun: StressRunCheckpoint }>(
      '/api/stress/start',
      actorId,
      {
        method: 'POST',
        body: JSON.stringify({ simulateCrash }),
      }
    );
  },

  resumeStressRun(actorId: string) {
    return requestJson<{ ok: boolean; stressRun: StressRunCheckpoint }>(
      '/api/stress/resume',
      actorId,
      {
        method: 'POST',
      }
    );
  },
};
