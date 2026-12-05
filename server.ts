/**
 * ALPHA VYZE — Full-Stack Express + Vite + WebSocket Server (Port 3000)
 */

import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import http from 'http';
import multer from 'multer';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { z } from 'zod';

// Load .env.local first (matching README instructions), then fallback to .env
if (fs.existsSync(path.resolve(process.cwd(), '.env.local'))) {
  dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });
}
dotenv.config();

import { SCENARIO_CATALOG } from './src/domain/scenarioKit.ts';
import { DomainConflictError } from './src/domain/stateMachines.ts';
import { formatINR } from './src/domain/types.ts';
import {
  attachGeminiLiveProxy,
  getVoiceGatewayStatus,
  issueVoiceSessionToken,
  parseCommandIntent,
  synthesizeAlertSpeechWav,
} from './server/geminiService.ts';
import {
  buildClearedSessionCookie,
  buildSessionCookie,
  createSessionToken,
  getSessionActor,
  isDemoSignInEnabled,
  requireSessionActor,
} from './server/auth/demoSession.ts';
import { liveSessionQuota, ttsQuota } from './server/quota.ts';
import { AlphaVyzeStore, DEMO_ACTORS } from './server/store.ts';

const PORT = Number.parseInt(process.env.PORT ?? "", 10) || 3000;
const app = express();
const store = new AlphaVyzeStore();

app.use(express.json({ limit: '2mb' }));

// Allowed forensic document extensions & MIME types (max 12 MB)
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

/**
 * Authenticated actor for this request. Identity comes ONLY from the server-issued, signed
 * session cookie; headers, query strings and bodies are never trusted. Throws 401 otherwise.
 */
function getActorFromRequest(req: Request) {
  return requireSessionActor(req);
}

// --- REST API Routes ---

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'alpha-vyze-command', timestamp: new Date().toISOString() });
});

// Public: the demo principal catalog is only exposed while demo sign-in is enabled (never in production).
app.get('/api/actors', (_req, res) => {
  res.json({
    actors: isDemoSignInEnabled() ? Object.values(DEMO_ACTORS) : [],
    scenarios: SCENARIO_CATALOG,
    demoSignInEnabled: isDemoSignInEnabled(),
  });
});

// --- Session (Phase 1 interim; replaced by Firebase ID-token exchange in Phase 2 / ADR 0002) ---
const demoSessionSchema = z.object({ actorId: z.string().min(3).max(64) });

app.post('/api/auth/demo-session', (req, res, next) => {
  try {
    if (!isDemoSignInEnabled()) {
      throw new DomainConflictError(
        'DEMO_SIGN_IN_DISABLED',
        'Demo sign-in is disabled in this environment.',
        403
      );
    }
    const { actorId } = demoSessionSchema.parse(req.body);
    const actor = DEMO_ACTORS[actorId];
    if (!actor) {
      throw new DomainConflictError('UNKNOWN_PRINCIPAL', 'Unknown demo principal.', 401);
    }
    res.setHeader('Set-Cookie', buildSessionCookie(createSessionToken(actor.actorId)));
    res.json({ ok: true, actor });
  } catch (err) {
    next(err);
  }
});

app.get('/api/auth/session', (req, res) => {
  const actor = getSessionActor(req);
  if (!actor) {
    res.status(401).json({ error: 'UNAUTHENTICATED', message: 'No active session.' });
    return;
  }
  res.json({ ok: true, actor });
});

app.post('/api/auth/logout', (_req, res) => {
  res.setHeader('Set-Cookie', buildClearedSessionCookie());
  res.json({ ok: true });
});

const bankScopeSchema = z
  .enum([
    'ALL_AUTHORIZED',
    'tenant-velora-demo',
    'tenant-northstar-demo',
    'tenant-orbis-demo',
  ])
  .default('ALL_AUTHORIZED');

app.get('/api/snapshot', (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const bankScope = bankScopeSchema.parse(
      typeof req.query.bankScope === 'string' ? req.query.bankScope : 'ALL_AUTHORIZED'
    );
    res.json(store.getSnapshot(actor, bankScope));
  } catch (err) {
    next(err);
  }
});

// Tenant-scoped SSE live stream
app.get('/api/stream', (req, res) => {
  const actor = getActorFromRequest(req);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const clientId = store.subscribeSse(actor, res);
  const keepAlive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(keepAlive);
    }
  }, 20_000);

  req.on('close', () => {
    clearInterval(keepAlive);
    store.unsubscribeSse(clientId);
  });
});

// Load P0/P1 scenario or inject SC-01..SC-14 typology
const scenarioRunSchema = z.object({
  scenarioId: z.string().min(2).max(40),
});

app.post('/api/scenarios/run', (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const { scenarioId } = scenarioRunSchema.parse(req.body);

    if (scenarioId === 'velora-p0-flagship' || scenarioId === 'cross-bank-10k') {
      const snap = store.loadScenario(scenarioId, actor);
      res.json({ ok: true, snapshot: snap });
      return;
    }
    if (scenarioId === 'STRESS-1M') {
      const checkpoint = store.startStressRun(actor, true);
      res.json({ ok: true, stressRun: checkpoint, snapshot: store.getSnapshot(actor) });
      return;
    }

    const result = store.injectTypologyScenario(scenarioId, actor);
    res.json({ ok: true, ...result, snapshot: store.getSnapshot(actor) });
  } catch (err) {
    next(err);
  }
});

// Case access (enforces strict 403 tenant isolation!)
app.get('/api/cases/:caseId', (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const c = store.getCaseOrThrow(req.params.caseId, actor);
    const graph = store.getFundGraph(c.id, actor);
    res.json({ caseRecord: c, fundGraph: graph });
  } catch (err) {
    next(err);
  }
});

app.get('/api/cases/:caseId/graph', (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const graph = store.getFundGraph(req.params.caseId, actor);
    res.json(graph);
  } catch (err) {
    next(err);
  }
});

app.post('/api/cases/:caseId/investigate', async (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const updated = await store.runFullInvestigation(req.params.caseId, actor);
    res.json({ ok: true, caseRecord: updated, snapshot: store.getSnapshot(actor) });
  } catch (err) {
    next(err);
  }
});

const caseStatusSchema = z.object({
  status: z.enum([
    'NEW',
    'INVESTIGATING',
    'ACTION_PENDING',
    'AWAITING_CUSTOMER',
    'RESOLVED',
    'ESCALATED',
    'CLOSED',
  ]),
  reopenReason: z.string().max(400).optional(),
});

app.patch('/api/cases/:caseId/status', (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const body = caseStatusSchema.parse(req.body);
    const updated = store.transitionCaseStatus(
      req.params.caseId,
      body.status,
      actor,
      body.reopenReason
    );
    res.json({ ok: true, caseRecord: updated, snapshot: store.getSnapshot(actor) });
  } catch (err) {
    next(err);
  }
});

// Governed Financial Actions (Propose -> 4-Eyes Approve -> Mock-Bank Execute)
const proposeActionSchema = z.object({
  caseId: z.string().min(2),
  actionType: z.enum([
    'HOLD_PAYMENT',
    'FREEZE_BENEFICIARY',
    'STEP_UP_CHALLENGE',
    'ESCALATE_TIER2',
  ]),
  targetTransactionId: z.string().optional(),
  rationale: z.string().min(5).max(500),
});

app.post('/api/actions/propose', (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const body = proposeActionSchema.parse(req.body);
    const proposal = store.proposeAction({ ...body, actor });
    res.status(201).json({ ok: true, proposal, snapshot: store.getSnapshot(actor) });
  } catch (err) {
    next(err);
  }
});

const approveActionSchema = z.object({
  expectedRevision: z.number().int().positive(),
});

app.post('/api/actions/:actionId/approve', (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const { expectedRevision } = approveActionSchema.parse(req.body);
    const proposal = store.approveAction(req.params.actionId, expectedRevision, actor);
    res.json({ ok: true, proposal, snapshot: store.getSnapshot(actor) });
  } catch (err) {
    next(err);
  }
});

app.post('/api/actions/:actionId/reject', (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const proposal = store.rejectAction(req.params.actionId, actor, reason);
    res.json({ ok: true, proposal, snapshot: store.getSnapshot(actor) });
  } catch (err) {
    next(err);
  }
});

app.post('/api/actions/:actionId/execute', (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const result = store.executeApprovedAction(req.params.actionId, actor);
    res.json({ ok: true, ...result, snapshot: store.getSnapshot(actor) });
  } catch (err) {
    next(err);
  }
});

// Customer Assurance Desk
const customerContactSchema = z.object({
  channel: z.enum(['SMS_SANDBOX', 'WHATSAPP_SANDBOX', 'EMAIL_SANDBOX']),
  text: z.string().max(600).optional(),
});

app.post('/api/customer/:caseId/contact', (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const body = customerContactSchema.parse(req.body);
    const verification = store.sendCustomerContact(
      req.params.caseId,
      body.channel,
      body.text,
      actor
    );
    res.json({ ok: true, verification, snapshot: store.getSnapshot(actor) });
  } catch (err) {
    next(err);
  }
});

const customerReplySchema = z.object({
  channel: z.enum(['SMS_SANDBOX', 'WHATSAPP_SANDBOX', 'TRUSTED_BANK_APP']),
  replyText: z.string().min(1).max(400),
  verifiedDecision: z.enum(['CONFIRMED_FRAUD', 'CONFIRMED_LEGIT']).optional(),
});

app.post('/api/customer/:caseId/reply', (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const body = customerReplySchema.parse(req.body);
    const verification = store.recordCustomerReply(
      req.params.caseId,
      body.channel,
      body.replyText,
      body.verifiedDecision,
      actor
    );
    res.json({ ok: true, verification, snapshot: store.getSnapshot(actor) });
  } catch (err) {
    next(err);
  }
});

// Forensic Document & File Analyzer (.pdf, .docx, .xlsx, .pptx)
app.post('/api/documents/analyze', upload.single('file'), async (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const file = req.file;
    const caseId = typeof req.body?.caseId === 'string' ? req.body.caseId : '';
    if (!file) {
      throw new DomainConflictError('FILE_REQUIRED', 'Attach a .pdf, .docx, .xlsx, or .pptx file to analyze.', 400);
    }
    if (!caseId) {
      throw new DomainConflictError('CASE_ID_REQUIRED', 'Select an active case before uploading evidence.', 400);
    }

    const record = await store.registerAnalyzedDocument({
      caseId,
      fileName: file.originalname,
      mimeType: file.mimetype || 'application/octet-stream',
      buffer: file.buffer,
      actor,
    });
    res.status(201).json({ ok: true, document: record, snapshot: store.getSnapshot(actor) });
  } catch (err) {
    next(err);
  }
});

// One-click synthetic Partner Attestation sample routed through the real Gemini Document Analyzer
app.post('/api/documents/analyze-sample', async (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const caseId = typeof req.body?.caseId === 'string' ? req.body.caseId : '';
    if (!caseId) {
      throw new DomainConflictError('CASE_ID_REQUIRED', 'Select an active case first.', 400);
    }

    const sampleContent = `NORTHSTAR DEMO BANK — PARTNER FRAUD ATTESTATION & LEDGER EXTRACT
Document Reference: NB-ATT-2026-1122-0034
Attestation Tier: PARTNER_ATTESTED (Interbank Fraud Exchange)
Timestamp: 2026-11-22T10:04:18Z

1. SUBJECT ACCOUNT DETAILS
- Institution: Northstar Demo Bank (tenant-northstar-demo)
- Account Mask: Northstar ••••0034 (Opaque Token: acct:v1:northstar-0034)
- Registered Holder: Rohan Traders Mule-A (KYC Tier: Newly Onboarded — 9 Days Old)
- Note on Suffix Collision: This account is strictly distinct from Velora Demo Bank account ••••0034 (acct:v1:velora-0034).

2. OBSERVED INWARD CREDITS FROM VELORA DEMO BANK (Velora ••••4821)
- 09:52:00Z | IMPS | ₹45,000.00 | Status: SETTLED (External finality reached; cannot be reversed via hold)
- 09:55:15Z | IMPS | ₹95,000.00 | Status: PENDING / FLAGGED
- 09:56:08Z | IMPS | ₹92,000.00 | Status: PENDING / FLAGGED
- 09:57:35Z | UPI  | ₹49,000.00 | Status: PENDING / FLAGGED

3. OBSERVED OUTWARD LAYERING (HOP 2)
- 09:59:40Z | IMPS | ₹1,80,000.00 -> Orbis Demo Bank ••••8821 (Meridian Shell Escrow, acct:v1:orbis-8821)
- Device Fingerprint Cohort: Android-Redmi-K90 (DEV-UNTRUSTED-991X) observed initiating inward/outward sweep within 4 minutes.

4. COMPLIANCE & PRIVACY CONFIRMATION
- Zero customer OTP values, PINs, or credentials are transmitted in this attestation.
- Downstream movement past Orbis ••••8821 exits to an external non-participating rail (UNKNOWN_BOUNDARY).`;

    const record = await store.registerAnalyzedDocument({
      caseId,
      fileName: 'Northstar_Partner_Attestation_NB-0034.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(sampleContent, 'utf8'),
      actor,
    });
    res.status(201).json({ ok: true, document: record, snapshot: store.getSnapshot(actor) });
  } catch (err) {
    next(err);
  }
});

const docQuestionSchema = z.object({
  question: z.string().min(2).max(500),
});

app.post('/api/documents/:docId/ask', async (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const { question } = docQuestionSchema.parse(req.body);
    const doc = await store.askDocumentQuestion(req.params.docId, question, actor);
    res.json({ ok: true, document: doc });
  } catch (err) {
    next(err);
  }
});

// Voice Gateway Status & Authenticated Session Token Exchange
app.get('/api/voice/status', (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const policy = store.getTenantPolicy(actor.tenantId);
    res.json(getVoiceGatewayStatus(policy.aiKillSwitch));
  } catch (err) {
    next(err);
  }
});

const voiceSessionSchema = z.object({
  language: z.enum(['en', 'ta']).default('en'),
  caseId: z.string().max(64).optional(),
});

app.post('/api/voice/session', (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const { language, caseId } = voiceSessionSchema.parse(req.body ?? {});
    const policy = store.getTenantPolicy(actor.tenantId);
    const status = getVoiceGatewayStatus(policy.aiKillSwitch);

    if (status.availability === 'AI_KILL_SWITCH') {
      res.status(503).json({
        ok: false,
        code: 'AI_KILL_SWITCH',
        missingEnvVars: status.missingEnvVars,
        message: status.message,
        voiceStatus: status,
      });
      return;
    }

    if (!status.configured) {
      res.status(503).json({
        ok: false,
        code: 'NOT_CONFIGURED',
        missingEnvVars: status.missingEnvVars,
        message: status.message,
        voiceStatus: status,
      });
      return;
    }

    liveSessionQuota.consume(actor.tenantId);
    const focusCase = store.resolveFocusCase(actor, caseId);
    const ticket = issueVoiceSessionToken(actor, language, focusCase?.id);
    res.json({
      ok: true,
      ...ticket,
      actorId: actor.actorId,
      tenantId: actor.tenantId,
      language,
      voiceStatus: status,
    });
  } catch (err) {
    next(err);
  }
});

// Voice & Bilingual Command Bar (Text fallback + TTS fallback + Shift Brief)
const commandSchema = z.object({
  utterance: z.string().min(1).max(400),
  language: z.enum(['en', 'ta']).default('en'),
  caseId: z.string().optional(),
  transactionId: z.string().optional(),
  speakReply: z.boolean().optional(),
});

app.post('/api/voice/command', async (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const body = commandSchema.parse(req.body);
    const snap = store.getSnapshot(actor);
    const policy = store.getTenantPolicy(actor.tenantId);
    const primaryCase = store.resolveFocusCase(actor, body.caseId);

    // Pre-compute grounded lookup & summaries for accurate voice answers
    const txMatch =
      store.lookupTransactionForActor(actor, body.transactionId || body.utterance) ??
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

    const riskExplanationText = txMatch && txMatch.triggeredRules.length > 0
      ? body.language === 'ta'
        ? `${txMatch.id} (${formatINR(txMatch.amount)}) விதிகள்: ${txMatch.triggeredRules.join(', ')}. இது deterministic ஆபத்து மதிப்பீடு மட்டுமே, உறுதிப்படுத்தப்பட்ட மோசடி அல்ல.`
        : `${txMatch.id} (${formatINR(txMatch.amount)}) triggered deterministic rules: ${txMatch.triggeredRules.join(', ')}. This is an observed risk assessment (${txMatch.riskDisposition}), not confirmed fraud.`
      : primaryCase
        ? `Deterministic rules flagged ${primaryCase.maskedAccount} after observed 5-minute outflow reached ${formatINR(primaryCase.totalObservedExposure)} following new-device login and rapid beneficiary enrollment. This is a risk assessment awaiting human review.`
        : 'All observed transactions in this workspace are currently within deterministic policy thresholds.';

    let fundTraceText =
      snap.scenarioTier === 'P0'
        ? `P0 Velora-only view: observed outflow originates from ${primaryCase?.maskedAccount ?? 'Velora'} to internal Velora payees and exits to UNKNOWN BOUNDARY for unlinked external rails. Northstar and Orbis are not connected in P0.`
        : `P1 Multi-Bank view: observed Velora outflow links to partner-attested Northstar and Orbis corridors while keeping INFERRED device-cohort links excluded from verified sums, terminating at UNKNOWN BOUNDARY.`;

    if (primaryCase) {
      try {
        const g = store.getFundGraph(primaryCase.id, actor);
        if (body.language === 'ta') {
          fundTraceText =
            snap.scenarioTier === 'P0'
              ? `P0 நிதி வழித்தடம் (${primaryCase.displayCode}): Velora Observed வெளியேற்றம் ${formatINR(g.observedTotal)}; வெளிப்புற பரிமாற்றங்கள் UNKNOWN BOUNDARY-இல் முடிவடைகின்றன.`
              : `P1 பல-வங்கி வழித்தடம் (${primaryCase.displayCode}): Observed ${formatINR(g.observedTotal)}, Partner-Attested ${formatINR(g.partnerAttestedTotal)}, Inferred ${formatINR(g.inferredTotal)} (மொத்தத்தில் சேர்க்கப்படவில்லை), Unknown Boundary: ${g.unknownBoundaryCount}.`;
        } else {
          fundTraceText =
            snap.scenarioTier === 'P0'
              ? `P0 Fund Trace (${primaryCase.displayCode}): Observed Velora outflow ${formatINR(g.observedTotal)}; downstream external destinations stop at UNKNOWN BOUNDARY (${g.unknownBoundaryCount}).`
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

    // Execute safe read-only or governed draft-only side effects (NEVER executes holds!)
    const activeCaseId = primaryCase?.id;
    let focusTransactionId: string | undefined;
    let proposalCreatedId: string | undefined;

    if (parsed.intent === 'lookup_transaction') {
      const refTx = store.lookupTransactionForActor(
        actor,
        parsed.extractedTransactionRef || body.transactionId || body.utterance
      );
      if (refTx) {
        focusTransactionId = refTx.id;
      }
    } else if (parsed.intent === 'trace_funds' || parsed.intent === 'explain_risk') {
      if (txMatch) {
        focusTransactionId = txMatch.id;
      }
    } else if (parsed.intent === 'start_investigation' && activeCaseId && actor.role !== 'AUDITOR') {
      await store.runFullInvestigation(activeCaseId, actor);
    } else if (
      parsed.intent === 'propose_protective_action' &&
      activeCaseId &&
      actor.role !== 'AUDITOR'
    ) {
      const targetTx = parsed.extractedTransactionRef
        ? store.lookupTransactionForActor(actor, parsed.extractedTransactionRef)
        : null;
      const proposal = store.proposeAction({
        caseId: activeCaseId,
        actionType: 'HOLD_PAYMENT',
        targetTransactionId: targetTx?.paymentStatus === 'PENDING' ? targetTx.id : undefined,
        rationale: `Voice-command proposal by ${actor.displayName}: "${body.utterance}" (requires independent 4-eyes approval).`,
        actor,
      });
      proposalCreatedId = proposal.id;
      focusTransactionId = proposal.targetTransactionId;
    } else if (parsed.intent === 'summarize_shift') {
      await store.refreshShiftBrief(body.language, actor);
    }

    let audioWavBase64: string | null = null;
    if (body.speakReply && !policy.aiKillSwitch) {
      ttsQuota.consume(actor.tenantId);
      const tts = await synthesizeAlertSpeechWav(parsed.spokenReply, policy.aiKillSwitch);
      audioWavBase64 = tts.audioWavBase64;
      if (tts.audioWavBase64) {
        store.recordVoiceLatency(tts.latencyMs);
      }
    }

    res.json({
      ok: true,
      ...parsed,
      focusTransactionId,
      focusCaseId: activeCaseId,
      proposalCreatedId,
      audioWavBase64,
      snapshot: store.getSnapshot(actor),
    });
  } catch (err) {
    next(err);
  }
});

const ttsSchema = z.object({
  text: z.string().min(2).max(500),
});

app.post('/api/voice/tts', async (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const { text } = ttsSchema.parse(req.body);
    const policy = store.getTenantPolicy(actor.tenantId);
    if (!policy.aiKillSwitch) {
      ttsQuota.consume(actor.tenantId);
    }
    const tts = await synthesizeAlertSpeechWav(text, policy.aiKillSwitch);
    if (tts.audioWavBase64) {
      store.recordVoiceLatency(tts.latencyMs);
    }
    res.json({ ok: true, ...tts });
  } catch (err) {
    next(err);
  }
});

app.post('/api/brief', async (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const language = req.body?.language === 'ta' ? 'ta' : 'en';
    const brief = await store.refreshShiftBrief(language, actor);
    res.json({ ok: true, shiftBrief: brief });
  } catch (err) {
    next(err);
  }
});

// Admin Policy, 1M Stress Run, and Compliance Export
const policyPatchSchema = z.object({
  windowMinutes: z.number().int().min(1).max(60).optional(),
  outflowThresholdPaise: z.string().regex(/^\d+$/).optional(),
  minTransferIntents: z.number().int().min(1).max(20).optional(),
  requireFourEyesApproval: z.boolean().optional(),
  actionExpiryMinutes: z.number().int().min(1).max(120).optional(),
  aiKillSwitch: z.boolean().optional(),
  maxModelCallsPerCase: z.number().int().min(1).max(20).optional(),
});

app.patch('/api/admin/policy', (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const patch = policyPatchSchema.parse(req.body);
    const policy = store.updateTenantPolicy(actor, patch);
    res.json({ ok: true, policy, snapshot: store.getSnapshot(actor) });
  } catch (err) {
    next(err);
  }
});

app.post('/api/stress/start', (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const simulateCrash = req.body?.simulateCrash !== false;
    const stressRun = store.startStressRun(actor, simulateCrash);
    res.json({ ok: true, stressRun });
  } catch (err) {
    next(err);
  }
});

app.post('/api/stress/resume', (req, res, next) => {
  try {
    const actor = getActorFromRequest(req);
    const stressRun = store.resumeStressRun(actor);
    res.json({ ok: true, stressRun });
  } catch (err) {
    next(err);
  }
});

app.get('/api/export/bundle', (req, res) => {
  const actor = getActorFromRequest(req);
  const bundle = store.buildComplianceExport(actor);
  res.setHeader('Content-Disposition', `attachment; filename="alpha-vyze-bundle-${actor.tenantId}.json"`);
  res.json(bundle);
});

app.get('/api/export/report.md', (req, res) => {
  const actor = getActorFromRequest(req);
  const md = store.buildMarkdownExecutiveReport(actor);
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="alpha-vyze-report-${actor.tenantId}.md"`);
  res.send(md);
});

// Centralized typed error handler
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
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
  const message = err instanceof Error ? err.message : 'Internal server error';
  console.error('[server] unhandled error:', err);
  res.status(500).json({ error: 'INTERNAL_ERROR', message });
});

async function startServer() {
  const httpServer = http.createServer(app);

  // Attach authenticated Gemini Live WebSocket proxy on /ws/live
  attachGeminiLiveProxy(
    httpServer,
    (actor, language, focusCaseId) => store.getLiveVoiceSystemPrompt(actor, language, focusCaseId),
    (ms) => store.recordVoiceLatency(ms),
    async (toolName, args, actor, language, ctx) => {
      const snap = store.getSnapshot(actor);
      // Explicit tool arg > analyst's focused case in the dock > first visible case (tenant-scoped).
      const requestedCaseId = typeof args.caseId === 'string' ? args.caseId : ctx?.focusCaseId;
      const primaryCase = store.resolveFocusCase(actor, requestedCaseId);

      if (toolName === 'summarize_shift') {
        const brief = await store.refreshShiftBrief(language, actor);
        return { summary: brief.text, refreshSnapshot: true };
      }

      if (toolName === 'case_summary') {
        if (!primaryCase) {
          return { summary: `No active cases inside ${actor.bankName}.` };
        }
        return {
          summary: `Case ${primaryCase.displayCode} on ${primaryCase.maskedAccount} is ${primaryCase.status}. Observed exposure is ${formatINR(primaryCase.totalObservedExposure)} (${primaryCase.disposition}). Executed holds: ${snap.receipts.length}.`,
          focusCaseId: primaryCase.id,
        };
      }

      if (toolName === 'lookup_transaction') {
        const q = typeof args.query === 'string' ? args.query : '';
        const tx = store.lookupTransactionForActor(actor, q);
        if (!tx) {
          return { summary: `No transaction matching "${q}" found in ${actor.bankName}.` };
        }
        return {
          summary: `${tx.id}: ${tx.maskedAccount} to ${tx.counterpartyName} (${tx.counterpartyMasked}) via ${tx.channel} for ${formatINR(tx.amount)}. Payment status is ${tx.paymentStatus}, deterministic risk is ${tx.riskDisposition} (score ${tx.riskScore}).`,
          focusTransactionId: tx.id,
        };
      }

      if (toolName === 'trace_funds') {
        if (!primaryCase) {
          return { summary: 'No active case available to trace funds.' };
        }
        const g = store.getFundGraph(primaryCase.id, actor);
        const topTx = store.lookupTransactionForActor(actor);
        return {
          summary:
            snap.scenarioTier === 'P0'
              ? `P0 Velora trace for ${primaryCase.displayCode}: Observed outflow ${formatINR(g.observedTotal)}; downstream external rails terminate at UNKNOWN BOUNDARY.`
              : `P1 multi-bank trace for ${primaryCase.displayCode}: Observed ${formatINR(g.observedTotal)}, Partner-Attested ${formatINR(g.partnerAttestedTotal)}, Inferred ${formatINR(g.inferredTotal)} (excluded from verified sums), Unknown Boundaries: ${g.unknownBoundaryCount}.`,
          focusCaseId: primaryCase.id,
          focusTransactionId: topTx?.id,
        };
      }

      if (toolName === 'explain_risk') {
        const txId = typeof args.transactionId === 'string' ? args.transactionId : undefined;
        const tx = store.lookupTransactionForActor(actor, txId);
        if (!tx) {
          return { summary: 'No flagged transaction found to explain.' };
        }
        return {
          summary: `${tx.id} (${formatINR(tx.amount)}) triggered deterministic rules: ${tx.triggeredRules.join(', ') || 'none'}. Risk disposition is ${tx.riskDisposition} — an automated risk assessment, not confirmed fraud.`,
          focusTransactionId: tx.id,
        };
      }

      if (toolName === 'propose_protective_action') {
        if (!primaryCase) {
          return { summary: 'No active case available to propose a protective action.' };
        }
        if (actor.role === 'AUDITOR') {
          return { summary: 'Auditor role is read-only and cannot propose protective actions.' };
        }
        const txId = typeof args.transactionId === 'string' ? args.transactionId : undefined;
        const rationale =
          typeof args.rationale === 'string' && args.rationale.trim().length >= 5
            ? args.rationale.trim()
            : `Voice-proposed protective hold by ${actor.displayName} (requires independent 4-eyes approval).`;
        const proposal = store.proposeAction({
          caseId: primaryCase.id,
          actionType: 'HOLD_PAYMENT',
          targetTransactionId: txId,
          rationale,
          actor,
        });
        return {
          summary: `Created proposal ${proposal.id} (${proposal.actionType}, status ${proposal.status}) for ${proposal.targetTransactionId ?? proposal.targetAccountMasked}. No payment has been held yet; independent 4-eyes approval is required.`,
          proposalCreatedId: proposal.id,
          focusTransactionId: proposal.targetTransactionId,
          refreshSnapshot: true,
        };
      }

      return { summary: snap.shiftBrief.text };
    },
    (request) => getSessionActor(request)
  );

  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    // Express 5 (path-to-regexp v8) requires a named wildcard; bare '*' throws at startup.
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`[ALPHA VYZE] VYZE Command listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('[ALPHA VYZE] Fatal startup error:', err);
  process.exit(1);
});
