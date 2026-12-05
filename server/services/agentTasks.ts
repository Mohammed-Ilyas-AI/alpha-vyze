/**
 * Default P0 specialist task records A01..A10 created with every new case. Moved verbatim from the
 * Phase 1 AlphaVyzeStore (createInitialAgentTasks); pure apart from the current timestamp.
 */
import { detectPromptInjectionAttempt } from '../../src/domain/evidenceGuard.ts';
import type { AgentTaskRecord, AuxiliaryEvent, TransactionRecord } from '../../src/domain/types.ts';

export function createInitialAgentTasks(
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
