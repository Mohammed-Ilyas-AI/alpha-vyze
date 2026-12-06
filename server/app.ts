/**
 * HTTP application (Phase 2 + 3): every API route is declared in ONE table with an explicit
 * authentication decision, and runs inside the verified request context.
 *
 * Identity (ADR 0002):
 *   - `public`        no session; unsafe methods still need an allowed Origin + double-submit CSRF.
 *   - `session`       opaque session cookie -> SessionService.resolve -> verified UserContext
 *                     (AsyncLocalStorage). Unsafe methods need an allowed Origin and the session's
 *                     own CSRF token. Headers, query strings and bodies never establish identity
 *                     or tenant authority.
 *   - `session+fresh` as `session`, plus an identity-provider re-check (disabled user / revoked
 *                     refresh tokens) for sensitive operations: approve, execute, policy.
 * A route without a decision cannot be registered (and tests/http-routes.test.ts checks the
 * Express router against the table).
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server as HttpServer, IncomingMessage } from 'http';
import multer from 'multer';
import path from 'path';
import { z } from 'zod';

import { SCENARIO_CATALOG } from '../src/domain/scenarioKit.ts';
import { DomainConflictError } from '../src/domain/stateMachines.ts';
import { formatINR, type ActorContext, type TenantId } from '../src/domain/types.ts';
import { runWithContext, TenantContextMissingError, withSystemContext } from './context/requestContext.ts';
import {
  attachGeminiLiveProxy,
  closeLiveSocketsForSession,
  getVoiceGatewayStatus,
  issueVoiceSessionToken,
  parseCommandIntent,
  synthesizeAlertSpeechWav,
  type LiveToolHandlerResult,
} from './geminiService.ts';
import { DEMO_EMULATOR_PASSWORD, demoPersonaDirectory, DEMO_PERSONAS } from './identity/devIdentitySeed.ts';
import {
  assertAllowedOrigin,
  assertCsrf,
  clearedSessionCookie,
  CSRF_COOKIE,
  csrfCookie,
  isAllowedOrigin,
  newCsrfToken,
  parseCookies,
  SESSION_COOKIE,
  sessionCookie,
  UNSAFE_METHODS,
} from './identity/httpSecurity.ts';
import { assertLocalRequest, isLocalRequest, type IdentityPublicConfig } from './identity/identityMode.ts';
import type { ResolvedSession, SessionService } from './identity/sessionService.ts';
import { readableTenantsForContext } from './persistence/tenantGuard.ts';
import type { VyzeServices } from './services/index.ts';

export type AuthDecision = 'public' | 'session' | 'session+fresh';

export type { IdentityPublicConfig };

export interface AppDeps {
  services: VyzeServices;
  sessions: SessionService;
  identity: IdentityPublicConfig;
  /**
   * Hosted demo (VYZE_HOSTED_DEMO=true, firebase mode + in-memory persistence only): the shared
   * password of the seeded demo personas in the real Firebase project, published to the sign-in
   * panel so reviewers can switch personas. Absent in every other configuration.
   */
  hostedDemoPassword?: string;
}

type Handler = (req: Request, res: Response, session: ResolvedSession | null) => Promise<void> | void;

export interface RouteDef {
  method: 'get' | 'post' | 'patch';
  path: string;
  auth: AuthDecision;
  handler: Handler;
}

export interface RouteDecision {
  method: string;
  path: string;
  auth: AuthDecision;
}

const SESSION_MAX_AGE_SEC = 8 * 60 * 60;

// Allowed forensic document extensions (max 12 MB)
const ALLOWED_DOC_EXTS = new Set(['.pdf', '.docx', '.xlsx', '.pptx', '.txt', '.csv']);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_DOC_EXTS.has(ext)) {
      cb(
        new DomainConflictError(
          'UNSUPPORTED_FILE_TYPE',
          `Unsupported file type "${ext}". Upload .pdf, .docx, .xlsx, .pptx, .csv, or .txt.`,
          400
        )
      );
      return;
    }
    cb(null, true);
  },
});

const bankScopeSchema = z
  .enum(['ALL_AUTHORIZED', 'tenant-velora-demo', 'tenant-northstar-demo', 'tenant-orbis-demo'])
  .default('ALL_AUTHORIZED');
const signInSchema = z.object({ idToken: z.string().min(20).max(8192) });
const membershipSchema = z
  .object({
    membershipId: z.string().min(3).max(80),
    // Optional acting role; validated server-side against the membership's roles.
    role: z.enum(['ANALYST', 'APPROVER', 'AUDITOR', 'LAWFUL_OVERSIGHT']).optional(),
  })
  .strict();
const scenarioRunSchema = z.object({ scenarioId: z.string().min(2).max(40) });
const caseStatusSchema = z.object({
  status: z.enum(['NEW', 'INVESTIGATING', 'ACTION_PENDING', 'AWAITING_CUSTOMER', 'RESOLVED', 'ESCALATED', 'CLOSED']),
  reopenReason: z.string().max(400).optional(),
});
const proposeActionSchema = z.object({
  caseId: z.string().min(2),
  actionType: z.enum(['HOLD_PAYMENT', 'FREEZE_BENEFICIARY', 'STEP_UP_CHALLENGE', 'ESCALATE_TIER2']),
  targetTransactionId: z.string().optional(),
  rationale: z.string().min(5).max(500),
});
const approveActionSchema = z.object({ expectedRevision: z.number().int().positive() });
const customerContactSchema = z.object({
  channel: z.enum(['SMS_SANDBOX', 'WHATSAPP_SANDBOX', 'EMAIL_SANDBOX']),
  text: z.string().max(600).optional(),
});
const customerReplySchema = z.object({
  channel: z.enum(['SMS_SANDBOX', 'WHATSAPP_SANDBOX', 'TRUSTED_BANK_APP']),
  replyText: z.string().min(1).max(400),
  verifiedDecision: z.enum(['CONFIRMED_FRAUD', 'CONFIRMED_LEGIT']).optional(),
});
const docQuestionSchema = z.object({ question: z.string().min(2).max(500) });
const voiceSessionSchema = z.object({
  language: z.enum(['en', 'ta']).default('en'),
  caseId: z.string().max(64).optional(),
});
const commandSchema = z.object({
  utterance: z.string().min(1).max(400),
  language: z.enum(['en', 'ta']).default('en'),
  caseId: z.string().optional(),
  transactionId: z.string().optional(),
  speakReply: z.boolean().optional(),
});
const ttsSchema = z.object({ text: z.string().min(2).max(500) });
const policyPatchSchema = z.object({
  windowMinutes: z.number().int().min(1).max(60).optional(),
  outflowThresholdPaise: z.string().regex(/^\d+$/).optional(),
  minTransferIntents: z.number().int().min(1).max(20).optional(),
  requireFourEyesApproval: z.boolean().optional(),
  actionExpiryMinutes: z.number().int().min(1).max(120).optional(),
  aiKillSwitch: z.boolean().optional(),
  maxModelCallsPerCase: z.number().int().min(1).max(20).optional(),
});

const PARTNER_ATTESTATION_SAMPLE = `KONKAN DEMO BANK — PARTNER FRAUD ATTESTATION & LEDGER EXTRACT
Document Reference: NB-ATT-2026-1122-0034
Attestation Tier: PARTNER_ATTESTED (Interbank Fraud Exchange)
Timestamp: 2026-11-22T10:04:18Z

1. SUBJECT ACCOUNT DETAILS
- Institution: Konkan Bank (tenant-northstar-demo)
- Account Mask: Konkan ••••0034 (Opaque Token: acct:v1:northstar-0034)
- Registered Holder: Rohan Traders Mule-A (KYC Tier: Newly Onboarded — 9 Days Old)
- Note on Suffix Collision: This account is strictly distinct from Vaigai Bank account ••••0034 (acct:v1:velora-0034).

2. OBSERVED INWARD CREDITS FROM VAIGAI DEMO BANK (Vaigai ••••4821)
- 09:52:00Z | IMPS | ₹45,000.00 | Status: SETTLED (External finality reached; cannot be reversed via hold)
- 09:55:15Z | IMPS | ₹95,000.00 | Status: PENDING / FLAGGED
- 09:56:08Z | IMPS | ₹92,000.00 | Status: PENDING / FLAGGED
- 09:57:35Z | UPI  | ₹49,000.00 | Status: PENDING / FLAGGED

3. OBSERVED OUTWARD LAYERING (HOP 2)
- 09:59:40Z | IMPS | ₹1,80,000.00 -> Nandi Bank ••••8821 (Meridian Shell Escrow, acct:v1:orbis-8821)
- Device Fingerprint Cohort: Android-Redmi-K90 (DEV-UNTRUSTED-991X) observed initiating inward/outward sweep within 4 minutes.

4. COMPLIANCE & PRIVACY CONFIRMATION
- Zero customer OTP values, PINs, or credentials are transmitted in this attestation.
- Downstream movement past Nandi ••••8821 exits to an external non-participating rail (UNKNOWN_BOUNDARY).`;

/** Roles that may change bank workspace state (auditors and lawful oversight are read-only). */
function canOperate(actor: ActorContext): boolean {
  return actor.role !== 'AUDITOR' && actor.role !== 'LAWFUL_OVERSIGHT';
}

function requireSession(session: ResolvedSession | null): ResolvedSession {
  if (!session) throw new DomainConflictError('UNAUTHENTICATED', 'No active session. Sign in again.', 401);
  return session;
}

function setCookies(res: Response, cookies: string[]): void {
  res.setHeader('Set-Cookie', cookies);
}

function runMulter(req: Request, res: Response): Promise<void> {
  return new Promise((resolve, reject) => {
    upload.single('file')(req, res, (err: unknown) => (err ? reject(err) : resolve()));
  });
}

export function recordVoiceLatency(services: VyzeServices, ms: number): void {
  const clocks = services.deps.telemetry.update({
    voiceTtfbMs: Math.max(1, Math.round(ms)),
    updatedAt: new Date().toISOString(),
  });
  services.deps.hub.publish('clocks:update', clocks);
}

/** Session cookie value from an HTTP request or WebSocket upgrade. */
export function sessionTokenFrom(req: IncomingMessage): string | undefined {
  return parseCookies(req.headers.cookie)[SESSION_COOKIE];
}

export function buildRoutes(deps: AppDeps): RouteDef[] {
  const { services: s, sessions, identity } = deps;
  const demoPassword =
    identity.mode === 'emulator' ? DEMO_EMULATOR_PASSWORD : identity.mode === 'firebase' ? deps.hostedDemoPassword : undefined;
  const demoEnabled = Boolean(demoPassword);
  const snapshot = () => s.readModel.getSnapshot();

  const sessionPayload = async (resolved: ResolvedSession) => {
    const summary = await sessions.summary(resolved);
    return { ok: true, ...summary };
  };

  return [
    // ---------------------------------------------------------------- public
    {
      method: 'get',
      path: '/api/health',
      auth: 'public',
      handler: (_req, res) => {
        res.json({ status: 'ok', service: 'alpha-vyze-command', timestamp: new Date().toISOString() });
      },
    },
    {
      // Readiness: persistence reachable (Mongo: connected, ping, replica set for transactions).
      method: 'get',
      path: '/api/health/ready',
      auth: 'public',
      handler: async (_req, res) => {
        const r = await s.db.readiness();
        // Public endpoint: schema detail (migration ids, collection names) stays server-side.
        const { schema, ...rest } = r;
        if (schema && !schema.current) console.warn('[readiness] schema not current:', JSON.stringify(schema));
        res
          .status(r.ready ? 200 : 503)
          .json({ status: r.ready ? 'ready' : 'not_ready', ...rest, ...(schema ? { schema: { current: schema.current } } : {}) });
      },
    },
    {
      // Persona directory for the demo switcher: only in emulator mode (never with a real project).
      method: 'get',
      path: '/api/actors',
      auth: 'public',
      handler: (_req, res) => {
        res.json({ actors: demoEnabled ? demoPersonaDirectory() : [], scenarios: SCENARIO_CATALOG, demoSignInEnabled: demoEnabled });
      },
    },
    {
      // Firebase Web SDK configuration (public by design) + a pre-session CSRF cookie.
      method: 'get',
      path: '/api/auth/config',
      auth: 'public',
      handler: (req, res) => {
        const cookies = parseCookies(req.headers.cookie);
        const csrf = cookies[CSRF_COOKIE] && cookies[CSRF_COOKIE].length >= 16 ? cookies[CSRF_COOKIE] : newCsrfToken();
        setCookies(res, [csrfCookie(csrf)]);
        res.json({
          mode: identity.mode,
          firebase: identity.firebase,
          emulatorHost: identity.emulatorHost,
          // Emulator credentials, or the hosted-demo personas' shared password (opt-in, demo data only).
          demoAccounts: demoPassword
            ? DEMO_PERSONAS.map((p) => ({ actorId: p.userId, email: p.email, password: demoPassword }))
            : [],
        });
      },
    },
    {
      // Exchange a fresh Firebase ID token for a server session. Pre-session CSRF (double submit).
      method: 'post',
      path: '/api/auth/session',
      auth: 'public',
      handler: async (req, res) => {
        const { idToken } = signInSchema.parse(req.body);
        const { token } = await sessions.signIn(idToken, {
          userAgent: req.headers['user-agent'],
          ip: req.socket.remoteAddress,
        });
        const resolved = await sessions.resolve(token, { touch: false });
        setCookies(res, [sessionCookie(token, SESSION_MAX_AGE_SEC), csrfCookie(resolved.session.csrfToken)]);
        res.status(201).json(await sessionPayload(resolved));
      },
    },
    {
      // Logout works even with an expired session: clears cookies, revokes the session if valid.
      method: 'post',
      path: '/api/auth/logout',
      auth: 'public',
      handler: async (req, res) => {
        const token = sessionTokenFrom(req);
        if (token) {
          try {
            const resolved = await sessions.resolve(token, { touch: false });
            await sessions.revoke(resolved.session.sessionId, 'LOGOUT');
          } catch {
            // already invalid: nothing to revoke
          }
        }
        setCookies(res, [clearedSessionCookie(), csrfCookie(newCsrfToken())]);
        res.json({ ok: true });
      },
    },

    // ---------------------------------------------------------------- session
    {
      method: 'get',
      path: '/api/auth/session',
      auth: 'session',
      handler: async (_req, res, session) => {
        res.json(await sessionPayload(requireSession(session)));
      },
    },
    {
      // Tenant selection is a REQUEST: only the user's own active membership is accepted.
      method: 'post',
      path: '/api/auth/active-membership',
      auth: 'session',
      handler: async (req, res, session) => {
        const current = requireSession(session);
        const { membershipId, role } = membershipSchema.parse(req.body);
        const next = await sessions.selectMembership(current.session, membershipId, role);
        // Streams and sockets were authorized for the previous membership: end them.
        s.deps.hub.closeSession(next.sessionId);
        closeLiveSocketsForSession(next.sessionId, 'Membership changed');
        const resolved = await sessions.resolveById(next.sessionId, { touch: false });
        setCookies(res, [csrfCookie(next.csrfToken)]);
        res.json(await sessionPayload(resolved));
      },
    },
    {
      // "Sign out everywhere": every server session of this user + Firebase refresh tokens.
      method: 'post',
      path: '/api/auth/revoke-all',
      auth: 'session',
      handler: async (_req, res, session) => {
        const current = requireSession(session);
        const revoked = await sessions.revokeAllForUser(current.user.userId);
        setCookies(res, [clearedSessionCookie(), csrfCookie(newCsrfToken())]);
        res.json({ ok: true, revokedSessions: revoked });
      },
    },
    {
      method: 'get',
      path: '/api/snapshot',
      auth: 'session',
      handler: async (req, res) => {
        const bankScope = bankScopeSchema.parse(
          typeof req.query.bankScope === 'string' ? req.query.bankScope : 'ALL_AUTHORIZED'
        );
        res.json(await s.readModel.getSnapshot(bankScope));
      },
    },
    {
      // Tenant-scoped SSE stream, bound to the session (closed on logout / revocation / switch).
      method: 'get',
      path: '/api/stream',
      auth: 'session',
      handler: (req, res, session) => {
        const current = requireSession(session);
        const ctx = current.context;
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders?.();
        const canReceive = (tenantId: TenantId) =>
          readableTenantsForContext(ctx, s.db.activeScenarioId()).includes(tenantId);
        const clientId = s.deps.hub.subscribe(ctx.actor, res, current.session.sessionId, canReceive);
        const keepAlive = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(keepAlive);
          }
        }, 20_000);
        req.on('close', () => {
          clearInterval(keepAlive);
          s.deps.hub.unsubscribe(clientId);
        });
      },
    },
    {
      method: 'post',
      path: '/api/scenarios/run',
      auth: 'session',
      handler: async (req, res) => {
        const { scenarioId } = scenarioRunSchema.parse(req.body);
        if (scenarioId === 'velora-p0-flagship' || scenarioId === 'cross-bank-10k') {
          await s.scenarios.loadScenario(scenarioId);
          if (scenarioId === 'cross-bank-10k' && process.env.VYZE_HOSTED_DEMO === 'true' && process.env.VYZE_DEMO_ACTIVITY !== 'off') {
            await withSystemContext('demo-activity', () => s.scenarios.seedDemoActivityAsSystem());
          }
          res.json({ ok: true, snapshot: await snapshot() });
          return;
        }
        if (scenarioId === 'STRESS-1M') {
          const checkpoint = await s.stress.start(true);
          res.json({ ok: true, stressRun: checkpoint, snapshot: await snapshot() });
          return;
        }
        const result = await s.scenarios.injectTypology(scenarioId);
        res.json({ ok: true, ...result, snapshot: await snapshot() });
      },
    },
    {
      method: 'get',
      path: '/api/cases/:caseId',
      auth: 'session',
      handler: async (req, res) => {
        const c = await s.cases.getCaseOrThrow(String(req.params.caseId));
        const graph = await s.cases.getFundGraph(c.id);
        await s.oversight.recordCaseAccess(c, 'CASE_VIEW');
        res.json({ caseRecord: c, fundGraph: graph });
      },
    },
    {
      method: 'get',
      path: '/api/cases/:caseId/graph',
      auth: 'session',
      handler: async (req, res) => {
        const c = await s.cases.getCaseOrThrow(String(req.params.caseId));
        const graph = await s.cases.getFundGraph(c.id);
        await s.oversight.recordCaseAccess(c, 'CASE_GRAPH');
        res.json(graph);
      },
    },
    {
      method: 'post',
      path: '/api/cases/:caseId/investigate',
      auth: 'session',
      handler: async (req, res) => {
        const updated = await s.cases.runFullInvestigation(String(req.params.caseId));
        res.json({ ok: true, caseRecord: updated, snapshot: await snapshot() });
      },
    },
    {
      method: 'patch',
      path: '/api/cases/:caseId/status',
      auth: 'session',
      handler: async (req, res) => {
        const body = caseStatusSchema.parse(req.body);
        const updated = await s.cases.transitionCaseStatus(String(req.params.caseId), body.status, body.reopenReason);
        res.json({ ok: true, caseRecord: updated, snapshot: await snapshot() });
      },
    },
    {
      method: 'post',
      path: '/api/actions/propose',
      auth: 'session',
      handler: async (req, res) => {
        const body = proposeActionSchema.parse(req.body);
        const proposal = await s.actions.propose(body);
        res.status(201).json({ ok: true, proposal, snapshot: await snapshot() });
      },
    },
    {
      method: 'post',
      path: '/api/actions/:actionId/approve',
      auth: 'session+fresh',
      handler: async (req, res) => {
        const { expectedRevision } = approveActionSchema.parse(req.body);
        const proposal = await s.actions.approve(String(req.params.actionId), expectedRevision);
        res.json({ ok: true, proposal, snapshot: await snapshot() });
      },
    },
    {
      method: 'post',
      path: '/api/actions/:actionId/reject',
      auth: 'session',
      handler: async (req, res) => {
        const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
        const proposal = await s.actions.reject(String(req.params.actionId), reason);
        res.json({ ok: true, proposal, snapshot: await snapshot() });
      },
    },
    {
      // Legacy compatibility/status adapter: reports the dispatcher's outcome; never bypasses it.
      method: 'post',
      path: '/api/actions/:actionId/execute',
      auth: 'session+fresh',
      handler: async (req, res) => {
        const result = await s.actions.executeStatus(String(req.params.actionId));
        res.json({ ok: true, ...result, snapshot: await snapshot() });
      },
    },
    {
      method: 'post',
      path: '/api/customer/:caseId/contact',
      auth: 'session',
      handler: async (req, res) => {
        const body = customerContactSchema.parse(req.body);
        const verification = await s.customers.sendContact(String(req.params.caseId), body.channel, body.text);
        res.json({ ok: true, verification, snapshot: await snapshot() });
      },
    },
    {
      method: 'post',
      path: '/api/customer/:caseId/reply',
      auth: 'session',
      handler: async (req, res) => {
        const body = customerReplySchema.parse(req.body);
        const verification = await s.customers.recordReply(
          String(req.params.caseId),
          body.channel,
          body.replyText,
          body.verifiedDecision
        );
        res.json({ ok: true, verification, snapshot: await snapshot() });
      },
    },
    {
      // Multipart parsing runs only after the session, Origin and CSRF checks have passed.
      method: 'post',
      path: '/api/documents/analyze',
      auth: 'session',
      handler: async (req, res) => {
        await runMulter(req, res);
        const file = req.file;
        const caseId = typeof req.body?.caseId === 'string' ? req.body.caseId : '';
        if (!file) {
          throw new DomainConflictError('FILE_REQUIRED', 'Attach a .pdf, .docx, .xlsx, or .pptx file to analyze.', 400);
        }
        if (!caseId) {
          throw new DomainConflictError('CASE_ID_REQUIRED', 'Select an active case before uploading evidence.', 400);
        }
        const record = await s.documents.register({
          caseId,
          fileName: file.originalname,
          mimeType: file.mimetype || 'application/octet-stream',
          buffer: file.buffer,
        });
        res.status(201).json({ ok: true, document: record, snapshot: await snapshot() });
      },
    },
    {
      method: 'post',
      path: '/api/documents/analyze-sample',
      auth: 'session',
      handler: async (req, res) => {
        const caseId = typeof req.body?.caseId === 'string' ? req.body.caseId : '';
        if (!caseId) {
          throw new DomainConflictError('CASE_ID_REQUIRED', 'Select an active case first.', 400);
        }
        const record = await s.documents.register({
          caseId,
          fileName: 'Konkan_Partner_Attestation_NB-0034.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from(PARTNER_ATTESTATION_SAMPLE, 'utf8'),
        });
        res.status(201).json({ ok: true, document: record, snapshot: await snapshot() });
      },
    },
    {
      method: 'post',
      path: '/api/documents/:docId/ask',
      auth: 'session',
      handler: async (req, res) => {
        const { question } = docQuestionSchema.parse(req.body);
        const doc = await s.documents.ask(String(req.params.docId), question);
        await s.oversight.recordDocumentQa(doc);
        res.json({ ok: true, document: doc });
      },
    },
    {
      method: 'get',
      path: '/api/voice/status',
      auth: 'session',
      handler: async (_req, res, session) => {
        const actor = requireSession(session).context.actor;
        const policy = await s.policies.getTenantPolicy(actor.tenantId);
        res.json(getVoiceGatewayStatus(policy.aiKillSwitch));
      },
    },
    {
      // Short-lived voice ticket bound to this server session and membership.
      method: 'post',
      path: '/api/voice/session',
      auth: 'session',
      handler: async (req, res, session) => {
        const current = requireSession(session);
        const actor = current.context.actor;
        const { language, caseId } = voiceSessionSchema.parse(req.body ?? {});
        const policy = await s.policies.getTenantPolicy(actor.tenantId);
        const status = getVoiceGatewayStatus(policy.aiKillSwitch);
        if (status.availability === 'AI_KILL_SWITCH' || !status.configured) {
          res.status(503).json({
            ok: false,
            code: status.availability === 'AI_KILL_SWITCH' ? 'AI_KILL_SWITCH' : 'NOT_CONFIGURED',
            missingEnvVars: status.missingEnvVars,
            message: status.message,
            voiceStatus: status,
          });
          return;
        }
        await s.quotas.liveSession.consume(actor.tenantId);
        const focusCase = await s.readModel.resolveFocusCase(caseId);
        const ticket = issueVoiceSessionToken(actor, language, focusCase?.id, {
          sessionId: current.session.sessionId,
          membershipId: current.membership.membershipId,
        });
        res.json({ ok: true, ...ticket, actorId: actor.actorId, tenantId: actor.tenantId, language, voiceStatus: status });
      },
    },
    {
      method: 'post',
      path: '/api/voice/command',
      auth: 'session',
      handler: async (req, res, session) => {
        const actor = requireSession(session).context.actor;
        const body = commandSchema.parse(req.body);
        const snap = await snapshot();
        const policy = await s.policies.getTenantPolicy(actor.tenantId);
        const primaryCase = await s.readModel.resolveFocusCase(body.caseId);
        if (primaryCase) await s.oversight.recordCaseAccess(primaryCase, 'VOICE');

        const txMatch =
          (await s.readModel.lookupTransaction(body.transactionId || body.utterance)) ??
          snap.transactions[snap.transactions.length - 1] ??
          null;

        const caseSummaryText = primaryCase
          ? body.language === 'ta'
            ? `வழக்கு ${primaryCase.displayCode} (${primaryCase.maskedAccount}) — நிலை: ${primaryCase.status}, Observed மதிப்பு: ${formatINR(primaryCase.totalObservedExposure)}, செயல்படுத்தப்பட்ட ஹோல்டுகள்: ${snap.receipts.length}.`
            : `Case ${primaryCase.displayCode} on ${primaryCase.maskedAccount} is ${primaryCase.status} with ${formatINR(primaryCase.totalObservedExposure)} observed exposure (${primaryCase.disposition}). Executed holds: ${snap.receipts.length}.`
          : body.language === 'ta'
            ? `${actor.bankName} பிரிவில் திறந்த வழக்குகள் இல்லை.`
            : `No open cases currently visible inside ${actor.bankName}.`;

        const txLookupText = txMatch
          ? body.language === 'ta'
            ? `பரிவர்த்தனை ${txMatch.id}: ${txMatch.maskedAccount} → ${txMatch.counterpartyName} (${txMatch.counterpartyMasked}), தொகை ${formatINR(txMatch.amount)}, நிலை ${txMatch.paymentStatus}, மதிப்பீடு ${txMatch.riskDisposition} (மதிப்பெண் ${txMatch.riskScore}).`
            : `Transaction ${txMatch.id}: ${txMatch.maskedAccount} to ${txMatch.counterpartyName} (${txMatch.counterpartyMasked}) via ${txMatch.channel} for ${formatINR(txMatch.amount)}. Payment state: ${txMatch.paymentStatus}; risk assessment: ${txMatch.riskDisposition} (score ${txMatch.riskScore}).`
          : 'No matching transaction found in the active bank workspace.';

        const riskExplanationText =
          txMatch && txMatch.triggeredRules.length > 0
            ? body.language === 'ta'
              ? `${txMatch.id} (${formatINR(txMatch.amount)}) விதிகள்: ${txMatch.triggeredRules.join(', ')}. இது deterministic ஆபத்து மதிப்பீடு மட்டுமே, உறுதிப்படுத்தப்பட்ட மோசடி அல்ல.`
              : `${txMatch.id} (${formatINR(txMatch.amount)}) triggered deterministic rules: ${txMatch.triggeredRules.join(', ')}. This is an observed risk assessment (${txMatch.riskDisposition}), not confirmed fraud.`
            : primaryCase
              ? `Deterministic rules flagged ${primaryCase.maskedAccount} after observed 5-minute outflow reached ${formatINR(primaryCase.totalObservedExposure)} following new-device login and rapid beneficiary enrollment. This is a risk assessment awaiting human review.`
              : 'All observed transactions in this workspace are currently within deterministic policy thresholds.';

        let fundTraceText =
          snap.scenarioTier === 'P0'
            ? `P0 Vaigai-only view: observed outflow originates from ${primaryCase?.maskedAccount ?? 'Vaigai'} to internal Vaigai payees and exits to UNKNOWN BOUNDARY for unlinked external rails. Konkan and Nandi are not connected in P0.`
            : `P1 Multi-Bank view: observed Vaigai outflow links to partner-attested Konkan and Nandi corridors while keeping INFERRED device-cohort links excluded from verified sums, terminating at UNKNOWN BOUNDARY.`;

        if (primaryCase) {
          try {
            const g = await s.cases.getFundGraph(primaryCase.id);
            if (body.language === 'ta') {
              fundTraceText =
                snap.scenarioTier === 'P0'
                  ? `P0 நிதி வழித்தடம் (${primaryCase.displayCode}): Vaigai Observed வெளியேற்றம் ${formatINR(g.observedTotal)}; வெளிப்புற பரிமாற்றங்கள் UNKNOWN BOUNDARY-இல் முடிவடைகின்றன.`
                  : `P1 பல-வங்கி வழித்தடம் (${primaryCase.displayCode}): Observed ${formatINR(g.observedTotal)}, Partner-Attested ${formatINR(g.partnerAttestedTotal)}, Inferred ${formatINR(g.inferredTotal)} (மொத்தத்தில் சேர்க்கப்படவில்லை), Unknown Boundary: ${g.unknownBoundaryCount}.`;
            } else {
              fundTraceText =
                snap.scenarioTier === 'P0'
                  ? `P0 Fund Trace (${primaryCase.displayCode}): Observed Vaigai outflow ${formatINR(g.observedTotal)}; downstream external destinations stop at UNKNOWN BOUNDARY (${g.unknownBoundaryCount}).`
                  : `P1 Fund Trace (${primaryCase.displayCode}): Observed ${formatINR(g.observedTotal)}, Partner-Attested ${formatINR(g.partnerAttestedTotal)}, Inferred ${formatINR(g.inferredTotal)} (excluded from verified totals), Unknown Boundaries: ${g.unknownBoundaryCount}.`;
            }
          } catch {
            // keep default summary
          }
        }

        const parsed = await parseCommandIntent({
          utterance: body.utterance,
          language: body.language,
          contextSummary: snap.shiftBrief.text,
          caseSummaryText,
          riskExplanationText,
          transactionLookupText: txLookupText,
          fundTraceText,
          aiKillSwitch: policy.aiKillSwitch,
        });

        // Read-only or governed draft-only side effects. NEVER executes a hold.
        const activeCaseId = primaryCase?.id;
        let focusTransactionId: string | undefined;
        let proposalCreatedId: string | undefined;

        if (parsed.intent === 'lookup_transaction') {
          const refTx = await s.readModel.lookupTransaction(
            parsed.extractedTransactionRef || body.transactionId || body.utterance
          );
          if (refTx) focusTransactionId = refTx.id;
        } else if (parsed.intent === 'trace_funds' || parsed.intent === 'explain_risk') {
          if (txMatch) focusTransactionId = txMatch.id;
        } else if (parsed.intent === 'start_investigation' && activeCaseId && canOperate(actor)) {
          await s.cases.runFullInvestigation(activeCaseId);
        } else if (parsed.intent === 'propose_protective_action' && activeCaseId && canOperate(actor)) {
          const targetTx = parsed.extractedTransactionRef
            ? await s.readModel.lookupTransaction(parsed.extractedTransactionRef)
            : null;
          const proposal = await s.actions.propose({
            caseId: activeCaseId,
            actionType: 'HOLD_PAYMENT',
            targetTransactionId: targetTx?.paymentStatus === 'PENDING' ? targetTx.id : undefined,
            rationale: `Voice-command proposal by ${actor.displayName}: "${body.utterance}" (requires independent 4-eyes approval).`,
          });
          proposalCreatedId = proposal.id;
          focusTransactionId = proposal.targetTransactionId;
        } else if (parsed.intent === 'summarize_shift') {
          await s.briefs.refresh(body.language);
        }

        let audioWavBase64: string | null = null;
        if (body.speakReply && !policy.aiKillSwitch) {
          await s.quotas.tts.consume(actor.tenantId);
          const tts = await synthesizeAlertSpeechWav(parsed.spokenReply, policy.aiKillSwitch);
          audioWavBase64 = tts.audioWavBase64;
          if (tts.audioWavBase64) recordVoiceLatency(s, tts.latencyMs);
        }

        res.json({
          ok: true,
          ...parsed,
          focusTransactionId,
          focusCaseId: activeCaseId,
          proposalCreatedId,
          audioWavBase64,
          snapshot: await snapshot(),
        });
      },
    },
    {
      method: 'post',
      path: '/api/voice/tts',
      auth: 'session',
      handler: async (req, res, session) => {
        const actor = requireSession(session).context.actor;
        const { text } = ttsSchema.parse(req.body);
        const policy = await s.policies.getTenantPolicy(actor.tenantId);
        if (!policy.aiKillSwitch) await s.quotas.tts.consume(actor.tenantId);
        const tts = await synthesizeAlertSpeechWav(text, policy.aiKillSwitch);
        if (tts.audioWavBase64) recordVoiceLatency(s, tts.latencyMs);
        res.json({ ok: true, ...tts });
      },
    },
    {
      method: 'post',
      path: '/api/brief',
      auth: 'session',
      handler: async (req, res) => {
        const language = req.body?.language === 'ta' ? 'ta' : 'en';
        const brief = await s.briefs.refresh(language);
        res.json({ ok: true, shiftBrief: brief });
      },
    },
    {
      method: 'patch',
      path: '/api/admin/policy',
      auth: 'session+fresh',
      handler: async (req, res) => {
        const patch = policyPatchSchema.parse(req.body);
        const policy = await s.policies.updateOwnPolicy(patch);
        res.json({ ok: true, policy, snapshot: await snapshot() });
      },
    },
    {
      method: 'post',
      path: '/api/stress/start',
      auth: 'session',
      handler: async (req, res) => {
        const simulateCrash = req.body?.simulateCrash !== false;
        res.json({ ok: true, stressRun: await s.stress.start(simulateCrash) });
      },
    },
    {
      method: 'post',
      path: '/api/stress/resume',
      auth: 'session',
      handler: async (_req, res) => {
        res.json({ ok: true, stressRun: await s.stress.resume() });
      },
    },
    {
      method: 'get',
      path: '/api/export/bundle',
      auth: 'session',
      handler: async (_req, res, session) => {
        const actor = requireSession(session).context.actor;
        const bundle = await s.readModel.buildComplianceExport();
        await s.oversight.recordExport('BUNDLE', actor.tenantId);
        res.setHeader('Content-Disposition', `attachment; filename="alpha-vyze-bundle-${actor.tenantId}.json"`);
        res.json(bundle);
      },
    },
    {
      method: 'get',
      path: '/api/export/report.md',
      auth: 'session',
      handler: async (_req, res, session) => {
        const actor = requireSession(session).context.actor;
        const md = await s.readModel.buildMarkdownExecutiveReport();
        await s.oversight.recordExport('REPORT', actor.tenantId);
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="alpha-vyze-report-${actor.tenantId}.md"`);
        res.send(md);
      },
    },
  ];
}

/** Wraps a route handler with its declared authentication decision. */
function guarded(deps: AppDeps, route: RouteDef) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const unsafe = UNSAFE_METHODS.has(req.method);
      if (unsafe) assertAllowedOrigin(req);
      await deps.services.ready;
      if (route.auth === 'public') {
        if (unsafe) assertCsrf(req);
        await route.handler(req, res, null);
        return;
      }
      const resolved = await deps.sessions.resolve(sessionTokenFrom(req));
      if (unsafe) assertCsrf(req, resolved.session.csrfToken);
      if (route.auth === 'session+fresh') await deps.sessions.assertFreshIdentity(resolved);
      await runWithContext(resolved.context, () => route.handler(req, res, resolved));
    } catch (err) {
      next(err);
    }
  };
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  if (err instanceof DomainConflictError) {
    res.status(err.statusCode).json({ error: err.code, message: err.message });
    return;
  }
  if (err instanceof z.ZodError) {
    res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    });
    return;
  }
  if (err instanceof multer.MulterError) {
    res.status(400).json({ error: err.code, message: err.message });
    return;
  }
  if (err instanceof TenantContextMissingError) {
    console.error('[server] missing tenant context:', err);
    res.status(500).json({ error: 'TENANT_CONTEXT_MISSING', message: 'Internal authorization error.' });
    return;
  }
  console.error('[server] unhandled error:', err);
  res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Internal server error.' });
}

export interface CreatedApp {
  app: express.Express;
  routeDecisions: RouteDecision[];
}

export function createApp(deps: AppDeps): CreatedApp {
  const app = express();
  app.disable('x-powered-by');
  if (deps.identity.mode === 'emulator') {
    // Emulator lockdown: unsigned emulator tokens are only acceptable from this machine. This
    // runs before every route, the SPA and the dev middleware.
    app.use((req, _res, next) => {
      try {
        assertLocalRequest(req);
        next();
      } catch (err) {
        next(err);
      }
    });
  }
  app.use(express.json({ limit: '2mb' }));

  const routes = buildRoutes(deps);
  for (const route of routes) {
    if (!route.auth) throw new Error(`Route ${route.method.toUpperCase()} ${route.path} has no auth decision.`);
    app[route.method](route.path, guarded(deps, route));
  }
  // Unknown API paths are 404 JSON, never the SPA shell.
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'NOT_FOUND', message: 'Unknown API route.' });
  });

  // Revocation (logout, sign-out-everywhere, expiry, failed re-check) ends bound streams/sockets.
  deps.sessions.onRevoked((sessionId) => {
    deps.services.deps.hub.closeSession(sessionId);
    closeLiveSocketsForSession(sessionId);
  });

  return {
    app,
    routeDecisions: routes.map((r) => ({ method: r.method.toUpperCase(), path: r.path, auth: r.auth })),
  };
}

/** Finishes the app: static/Vite middleware is mounted by the caller before this. */
export function mountErrorHandler(app: express.Express): void {
  app.use(errorHandler);
}

/**
 * Gemini Live proxy wiring. The upgrade is authenticated by the session cookie (and Origin);
 * every prompt build and tool call re-resolves the bound session and runs inside its context,
 * so a revoked session or a removed membership stops the socket's authority immediately.
 */
export function attachLive(httpServer: HttpServer, deps: AppDeps) {
  const { services: s, sessions } = deps;

  const withSession = async <T>(sessionId: string | undefined, actor: ActorContext, fn: (r: ResolvedSession) => Promise<T>) => {
    const resolved = await sessions.resolveById(sessionId);
    if (resolved.context.actor.actorId !== actor.actorId || resolved.context.actor.tenantId !== actor.tenantId) {
      throw new DomainConflictError('UNAUTHENTICATED', 'Voice session no longer matches the signed-in membership.', 401);
    }
    return runWithContext(resolved.context, () => fn(resolved));
  };

  return attachGeminiLiveProxy(
    httpServer,
    (actor, language, focusCaseId, sessionId) =>
      withSession(sessionId, actor, () => s.readModel.liveVoiceSystemPrompt(language, focusCaseId)),
    (ms) => recordVoiceLatency(s, ms),
    async (toolName, args, actor, language, ctx): Promise<LiveToolHandlerResult> => {
      try {
        return await withSession(ctx?.sessionId, actor, async () => {
          const snap = await s.readModel.getSnapshot();
          const requestedCaseId = typeof args.caseId === 'string' ? args.caseId : ctx?.focusCaseId;
          const primaryCase = await s.readModel.resolveFocusCase(requestedCaseId);
          if (primaryCase && (toolName === 'case_summary' || toolName === 'trace_funds')) {
            await s.oversight.recordCaseAccess(primaryCase, 'VOICE');
          }

          if (toolName === 'summarize_shift') {
            const brief = await s.briefs.refresh(language);
            return { summary: brief.text, refreshSnapshot: true };
          }
          if (toolName === 'case_summary') {
            if (!primaryCase) return { summary: `No active cases inside ${actor.bankName}.` };
            return {
              summary: `Case ${primaryCase.displayCode} on ${primaryCase.maskedAccount} is ${primaryCase.status}. Observed exposure is ${formatINR(primaryCase.totalObservedExposure)} (${primaryCase.disposition}). Executed holds: ${snap.receipts.length}.`,
              focusCaseId: primaryCase.id,
            };
          }
          if (toolName === 'lookup_transaction') {
            const q = typeof args.query === 'string' ? args.query : '';
            const tx = await s.readModel.lookupTransaction(q);
            if (!tx) return { summary: `No transaction matching "${q}" found in ${actor.bankName}.` };
            return {
              summary: `${tx.id}: ${tx.maskedAccount} to ${tx.counterpartyName} (${tx.counterpartyMasked}) via ${tx.channel} for ${formatINR(tx.amount)}. Payment status is ${tx.paymentStatus}, deterministic risk is ${tx.riskDisposition} (score ${tx.riskScore}).`,
              focusTransactionId: tx.id,
            };
          }
          if (toolName === 'trace_funds') {
            if (!primaryCase) return { summary: 'No active case available to trace funds.' };
            const g = await s.cases.getFundGraph(primaryCase.id);
            const topTx = await s.readModel.lookupTransaction();
            return {
              summary:
                snap.scenarioTier === 'P0'
                  ? `P0 Vaigai trace for ${primaryCase.displayCode}: Observed outflow ${formatINR(g.observedTotal)}; downstream external rails terminate at UNKNOWN BOUNDARY.`
                  : `P1 multi-bank trace for ${primaryCase.displayCode}: Observed ${formatINR(g.observedTotal)}, Partner-Attested ${formatINR(g.partnerAttestedTotal)}, Inferred ${formatINR(g.inferredTotal)} (excluded from verified sums), Unknown Boundaries: ${g.unknownBoundaryCount}.`,
              focusCaseId: primaryCase.id,
              focusTransactionId: topTx?.id,
            };
          }
          if (toolName === 'explain_risk') {
            const txId = typeof args.transactionId === 'string' ? args.transactionId : undefined;
            const tx = await s.readModel.lookupTransaction(txId);
            if (!tx) return { summary: 'No flagged transaction found to explain.' };
            return {
              summary: `${tx.id} (${formatINR(tx.amount)}) triggered deterministic rules: ${tx.triggeredRules.join(', ') || 'none'}. Risk disposition is ${tx.riskDisposition} — an automated risk assessment, not confirmed fraud.`,
              focusTransactionId: tx.id,
            };
          }
          if (toolName === 'propose_protective_action') {
            if (!primaryCase) return { summary: 'No active case available to propose a protective action.' };
            if (!canOperate(actor)) {
              return { summary: `${actor.role === 'AUDITOR' ? 'Auditor' : 'Lawful oversight'} access is read-only and cannot propose protective actions.` };
            }
            const txId = typeof args.transactionId === 'string' ? args.transactionId : undefined;
            const rationale =
              typeof args.rationale === 'string' && args.rationale.trim().length >= 5
                ? args.rationale.trim()
                : `Voice-proposed protective hold by ${actor.displayName} (requires independent 4-eyes approval).`;
            const proposal = await s.actions.propose({
              caseId: primaryCase.id,
              actionType: 'HOLD_PAYMENT',
              targetTransactionId: txId,
              rationale,
            });
            return {
              summary: `Created proposal ${proposal.id} (${proposal.actionType}, status ${proposal.status}) for ${proposal.targetTransactionId ?? proposal.targetAccountMasked}. No payment has been held yet; independent 4-eyes approval is required.`,
              proposalCreatedId: proposal.id,
              focusTransactionId: proposal.targetTransactionId,
              refreshSnapshot: true,
            };
          }
          return { summary: snap.shiftBrief.text };
        });
      } catch (err) {
        if (err instanceof DomainConflictError) {
          if (err.statusCode === 401 && ctx?.sessionId) closeLiveSocketsForSession(ctx.sessionId, 'Session invalid');
          return { summary: `Request refused: ${err.message}` };
        }
        throw err;
      }
    },
    async (request) => {
      try {
        const resolved = await sessions.resolve(sessionTokenFrom(request), { touch: false });
        return { actor: resolved.context.actor, sessionId: resolved.session.sessionId };
      } catch {
        return null;
      }
    },
    (request) => isAllowedOrigin(request) && (deps.identity.mode !== 'emulator' || isLocalRequest(request))
  );
}
