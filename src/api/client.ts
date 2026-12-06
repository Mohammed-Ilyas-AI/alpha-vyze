/**
 * ALPHA VYZE — Typed Client API Layer.
 *
 * Identity is held ONLY in the server-issued HttpOnly session cookie, created by exchanging a
 * fresh Firebase ID token (POST /api/auth/session). The `actorId` arguments below say which
 * signed-in persona the screen expects; the server never trusts an actor id sent with API
 * requests. In local emulator mode, switching persona signs in as that demo account through the
 * Firebase Auth emulator. Unsafe requests carry the session's CSRF token (double submit).
 */

import { describeFirebaseError, firebaseIdTokenForPassword, type FirebaseWebConfig } from '../auth/firebaseClient';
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

export interface AuthConfig {
  mode: 'emulator' | 'firebase';
  firebase: FirebaseWebConfig;
  emulatorHost: string | null;
  demoAccounts: Array<{ actorId: string; email: string; password: string }>;
}

export interface SessionSummary {
  ok: boolean;
  sessionId: string;
  user: { userId: string; email: string; displayName: string };
  actor: ActorContext;
  activeMembershipId: string;
  memberships: Array<{ membershipId: string; tenantId: string; bankName: string; role: ActorContext['role']; active: boolean }>;
  expiresAt: string;
}

const CSRF_COOKIE = 'vyze_csrf';
const CSRF_HEADER = 'x-vyze-csrf';
const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function readCookie(name: string): string | null {
  for (const part of document.cookie.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}

/** fetch with same-origin credentials and, on unsafe methods, the CSRF header. */
async function authedFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const method = (init.method ?? 'GET').toUpperCase();
  if (UNSAFE.has(method)) {
    const csrf = readCookie(CSRF_COOKIE);
    if (csrf) headers.set(CSRF_HEADER, csrf);
  }
  return fetch(url, { ...init, headers, credentials: 'same-origin' });
}

async function readJson<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; message?: string };
  if (!res.ok) {
    throw new ApiError(res.status, data.error || 'REQUEST_FAILED', data.message || `Request failed with status ${res.status}`);
  }
  return data;
}

let authConfigPromise: Promise<AuthConfig> | null = null;
/** Public Firebase config; also sets the pre-session CSRF cookie. */
export function getAuthConfig(): Promise<AuthConfig> {
  if (!authConfigPromise) {
    authConfigPromise = authedFetch('/api/auth/config')
      .then((res) => readJson<AuthConfig>(res))
      .catch((err) => {
        authConfigPromise = null;
        throw err;
      });
  }
  return authConfigPromise;
}

let sessionActorId: string | null = null;
let sessionPromise: Promise<string> | null = null;
let sessionPromiseActorId: string | null = null;
/** After an explicit sign-out the emulator persona is not signed in again automatically. */
let autoSignIn = true;
const signInRequiredListeners = new Set<() => void>();

export function onSignInRequired(listener: () => void): () => void {
  signInRequiredListeners.add(listener);
  return () => signInRequiredListeners.delete(listener);
}

function signInRequired(): never {
  for (const l of signInRequiredListeners) l();
  throw new ApiError(401, 'SIGN_IN_REQUIRED', 'Sign in to continue.');
}

async function exchangeIdToken(idToken: string): Promise<SessionSummary> {
  await getAuthConfig(); // ensures the pre-session CSRF cookie exists
  const res = await authedFetch('/api/auth/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken }),
  });
  const summary = await readJson<SessionSummary>(res);
  sessionActorId = summary.actor.actorId;
  autoSignIn = true;
  return summary;
}

/** Email/password sign-in (Firebase), then the one-time server session exchange. */
export async function signInWithPassword(email: string, password: string): Promise<SessionSummary> {
  const config = await getAuthConfig();
  let idToken: string;
  try {
    idToken = await firebaseIdTokenForPassword(config.firebase, config.emulatorHost, email, password);
  } catch (err) {
    throw new ApiError(401, 'SIGN_IN_FAILED', describeFirebaseError(err));
  }
  return exchangeIdToken(idToken);
}

async function currentSession(): Promise<SessionSummary | null> {
  const res = await authedFetch('/api/auth/session');
  if (res.status === 401) return null;
  return readJson<SessionSummary>(res);
}

/**
 * Ensures the browser holds a server session for `actorId` ('' = whoever is signed in).
 * Resolves to the signed-in actor id.
 */
export function ensureSession(actorId: string): Promise<string> {
  if (sessionActorId && (actorId === '' || sessionActorId === actorId)) return Promise.resolve(sessionActorId);
  if (sessionPromise && sessionPromiseActorId === actorId) return sessionPromise;
  sessionPromiseActorId = actorId;
  sessionPromise = (async () => {
    const existing = await currentSession();
    if (existing && (actorId === '' || existing.actor.actorId === actorId)) {
      sessionActorId = existing.actor.actorId;
      return sessionActorId;
    }
    const config = await getAuthConfig();
    if (config.demoAccounts.length > 0 && (autoSignIn || actorId !== '')) {
      const persona = config.demoAccounts.find((a) => a.actorId === (actorId || config.demoAccounts[0]?.actorId));
      if (persona) {
        if (existing) await signOut({ keepAutoSignIn: true });
        const summary = await signInWithPassword(persona.email, persona.password);
        return summary.actor.actorId;
      }
    }
    return signInRequired();
  })().finally(() => {
    if (sessionPromiseActorId === actorId) {
      sessionPromise = null;
      sessionPromiseActorId = null;
    }
  });
  return sessionPromise;
}

/** Forgets the cached sign-in so the next call re-checks the server session. */
export function invalidateSession(): void {
  sessionActorId = null;
}

/** Ends the server session (and its live streams). */
export async function signOut(opts: { keepAutoSignIn?: boolean } = {}): Promise<void> {
  await getAuthConfig();
  await authedFetch('/api/auth/logout', { method: 'POST' }).catch(() => undefined);
  sessionActorId = null;
  if (!opts.keepAutoSignIn) autoSignIn = false;
}

export async function getSessionSummary(): Promise<SessionSummary> {
  await ensureSession('');
  return readJson<SessionSummary>(await authedFetch('/api/auth/session'));
}

/**
 * Requests a switch to another of the user's own memberships and/or roles. The server validates
 * that the membership is the user's own and that it grants the role.
 */
export async function selectMembership(membershipId: string, role?: ActorContext['role']): Promise<SessionSummary> {
  const res = await authedFetch('/api/auth/active-membership', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(role ? { membershipId, role } : { membershipId }),
  });
  const summary = await readJson<SessionSummary>(res);
  sessionActorId = summary.actor.actorId;
  return summary;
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

  const res = await authedFetch(url, { ...options, headers });
  if (res.status === 401 && retryOnUnauthenticated && !(options.body instanceof FormData)) {
    // Session expired, revoked or the server restarted: re-check the session once.
    sessionActorId = null;
    return requestJson<T>(url, actorId, options, false);
  }
  return readJson<T>(res);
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
  getAuthConfig,
  getSessionSummary,
  selectMembership,
  signInWithPassword,
  signOut,
  onSignInRequired,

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
