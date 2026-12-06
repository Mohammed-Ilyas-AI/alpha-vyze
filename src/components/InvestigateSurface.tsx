import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Circle,
  Clock3,
  Cpu,
  FileSearch,
  HelpCircle,
  Loader2,
  Lock,
  MinusCircle,
  ShieldAlert,
  Unlock,
  XCircle,
} from 'lucide-react';
import type {
  AgentTaskRecord,
  CaseRecord,
  FundGraphSnapshot,
  Severity,
  WorkspaceSnapshot,
} from '../domain/types';
import { formatINR, paiseBigInt } from '../domain/types';
import { detectPromptInjectionAttempt } from '../domain/evidenceGuard';
import { DocumentAnalyzerPanel } from './DocumentAnalyzerPanel';
import { FundMapView } from './FundMapView';
import { TruthChainRibbon } from './TruthChainRibbon';

export type InvestigateView = 'case-observatory' | 'investigation-room' | 'fund-map' | 'evidence-vault';

interface InvestigateSurfaceProps {
  snapshot: WorkspaceSnapshot;
  activeCase: CaseRecord | null;
  fundGraph: FundGraphSnapshot | null;
  view?: InvestigateView;
  onSelectCase: (caseId: string) => void;
  onOpenInvestigationRoom?: (caseId: string) => void;
  onRunInvestigation: (caseId: string) => Promise<void>;
  onTransitionCase: (
    caseId: string,
    status: CaseRecord['status'],
    reopenReason?: string
  ) => Promise<void>;
  onUploadDocument: (caseId: string, file: File) => Promise<void>;
  onAnalyzeSampleDocument: (caseId: string) => Promise<void>;
  onAskDocument: (docId: string, question: string) => Promise<void>;
  onGoToRespond: () => void;
}

/* ---------- small shared primitives (existing light tokens only) ---------- */

const SEVERITY_STYLE: Record<Severity, { text: string; bg: string; border: string }> = {
  CRITICAL: { text: 'text-[#E53945]', bg: 'bg-[#FDECEE]', border: 'border-[#F7C6CB]' },
  HIGH: { text: 'text-[#C2410C]', bg: 'bg-[#FFF1E6]', border: 'border-[#FBD3B0]' },
  MEDIUM: { text: 'text-[#A16207]', bg: 'bg-[#FDF6E3]', border: 'border-[#F3DFA8]' },
  LOW: { text: 'text-[#1769E0]', bg: 'bg-[#EFF5FF]', border: 'border-[#D4E3FA]' },
};

export function SeverityBadge({ severity }: { severity: Severity }) {
  const s = SEVERITY_STYLE[severity];
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10.5px] font-bold ${s.text} ${s.bg} ${s.border}`}
    >
      {severity === 'CRITICAL' || severity === 'HIGH' ? (
        <AlertTriangle className="w-3 h-3" aria-hidden="true" />
      ) : (
        <Circle className="w-2.5 h-2.5" aria-hidden="true" />
      )}
      {severity}
    </span>
  );
}

function StatusChip({ label, tone = 'blue' }: { label: string; tone?: 'blue' | 'green' | 'amber' | 'slate' | 'red' }) {
  const tones = {
    blue: 'text-[#1769E0] bg-[#EFF5FF] border-[#D4E3FA]',
    green: 'text-[#0B7A50] bg-[#E8F7F0] border-[#BFE8D5]',
    amber: 'text-[#A16207] bg-[#FDF6E3] border-[#F3DFA8]',
    slate: 'text-[#64748B] bg-[#F4F7FC] border-[#E2EAF4]',
    red: 'text-[#E53945] bg-[#FDECEE] border-[#F7C6CB]',
  } as const;
  return (
    <span className={`inline-flex items-center rounded-md border px-1.5 py-0.5 font-mono text-[10.5px] font-semibold ${tones[tone]}`}>
      {label}
    </span>
  );
}

function caseStatusTone(status: CaseRecord['status']): 'blue' | 'green' | 'amber' | 'slate' | 'red' {
  if (status === 'RESOLVED' || status === 'CLOSED') return 'green';
  if (status === 'ESCALATED') return 'red';
  if (status === 'ACTION_PENDING' || status === 'AWAITING_CUSTOMER') return 'amber';
  if (status === 'NEW') return 'slate';
  return 'blue';
}

function AgentStatusIcon({ status }: { status: AgentTaskRecord['status'] }) {
  if (status === 'COMPLETED') return <CheckCircle2 className="w-4 h-4 text-[#10A66A]" aria-hidden="true" />;
  if (status === 'RUNNING') return <Loader2 className="w-4 h-4 text-[#1769E0] animate-spin" aria-hidden="true" />;
  if (status === 'QUEUED') return <Clock3 className="w-4 h-4 text-[#64748B]" aria-hidden="true" />;
  if (status === 'FAILED' || status === 'TIMED_OUT') return <XCircle className="w-4 h-4 text-[#E53945]" aria-hidden="true" />;
  return <MinusCircle className="w-4 h-4 text-[#CBD5E1]" aria-hidden="true" />;
}

function PageHeader({ eyebrow, title, description, children }: { eyebrow: string; title: string; description: string; children?: React.ReactNode }) {
  return (
    <header className="flex flex-col lg:flex-row lg:items-end justify-between gap-3">
      <div className="min-w-0">
        <div className="text-[11px] font-mono font-semibold tracking-wide text-[#1769E0]">{eyebrow}</div>
        <h1 className="font-display text-xl font-bold text-[#102B50] mt-0.5">{title}</h1>
        <p className="text-xs text-[#64748B] mt-1 max-w-2xl">{description}</p>
      </div>
      {children && <div className="flex flex-wrap items-center gap-2 shrink-0">{children}</div>}
    </header>
  );
}

/* ------------------------------- surface ------------------------------- */

export function InvestigateSurface({
  snapshot,
  activeCase,
  fundGraph,
  view = 'investigation-room',
  onSelectCase,
  onOpenInvestigationRoom,
  onRunInvestigation,
  onTransitionCase,
  onUploadDocument,
  onAnalyzeSampleDocument,
  onAskDocument,
  onGoToRespond,
}: InvestigateSurfaceProps) {
  const [investigating, setInvestigating] = useState(false);
  const [highlightedEvidenceId, setHighlightedEvidenceId] = useState<string | null>(null);
  const [reopenReason, setReopenReason] = useState('');
  const [statusError, setStatusError] = useState<string | null>(null);
  const [findingsTab, setFindingsTab] = useState<'summary' | 'agents' | 'counter' | 'unknowns' | 'timeline'>('summary');
  const [caseFilter, setCaseFilter] = useState<'ALL' | 'OPEN' | 'CLOSED'>('OPEN');

  const isReadOnly = snapshot.actor.role === 'AUDITOR';

  const caseDocs = useMemo(
    () => (activeCase ? snapshot.documents.filter((d) => d.caseId === activeCase.id) : []),
    [snapshot.documents, activeCase]
  );

  const timelineItems = useMemo(() => {
    if (!activeCase) return [];
    const txs = snapshot.transactions
      .filter((t) => t.opaqueAccountToken === activeCase.opaqueAccountToken && t.category !== 'ORDINARY')
      .map((t) => ({
        evidenceId: t.evidenceId,
        timestamp: t.timestamp,
        kind: 'TRANSACTION' as const,
        label: `${t.id} · ${t.channel} · ${t.paymentStatus}`,
        detail: `${formatINR(t.amount)} -> ${t.counterpartyName} (${t.counterpartyMasked}) — "${t.memo}"`,
        risk: t.riskDisposition,
        injectionFenced: detectPromptInjectionAttempt(t.memo),
      }));
    const aux = snapshot.auxiliaryEvents
      .filter((a) => a.accountId === activeCase.accountId)
      .map((a) => ({
        evidenceId: a.evidenceId,
        timestamp: a.timestamp,
        kind: a.group,
        label: `${a.eventType} (${a.group})`,
        detail: a.summary,
        risk: a.group === 'SECURITY' ? 'SECURITY_SIGNAL' : 'CONTEXT',
        injectionFenced: false,
      }));
    return [...txs, ...aux].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }, [snapshot.transactions, snapshot.auxiliaryEvents, activeCase]);

  const caseActions = useMemo(
    () => (activeCase ? snapshot.actions.filter((a) => a.caseId === activeCase.id) : []),
    [snapshot.actions, activeCase]
  );

  /* ---------------------- Case Observatory (page 05) ---------------------- */
  if (view === 'case-observatory') {
    const rows = snapshot.cases.filter((c) =>
      caseFilter === 'ALL' ? true : caseFilter === 'CLOSED' ? c.status === 'CLOSED' || c.status === 'RESOLVED' : c.status !== 'CLOSED' && c.status !== 'RESOLVED'
    );
    const counts = {
      open: snapshot.cases.filter((c) => c.status !== 'CLOSED' && c.status !== 'RESOLVED').length,
      critical: snapshot.cases.filter((c) => c.severity === 'CRITICAL').length,
      pendingAction: snapshot.cases.filter((c) => c.status === 'ACTION_PENDING').length,
      exposure: snapshot.cases.reduce((s, c) => s + paiseBigInt(c.totalObservedExposure), 0n),
    };
    return (
      <div id="inv-top" className="space-y-5" data-testid="page-case-observatory">
        <PageHeader
          eyebrow="INVESTIGATE · 05"
          title="Case Observatory"
          description="Every correlated case in your authorized scope. Open a case to continue in the Investigation Room."
        />
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {[
            { label: 'Open cases', value: String(counts.open) },
            { label: 'Critical severity', value: String(counts.critical) },
            { label: 'Awaiting action decision', value: String(counts.pendingAction) },
            { label: 'Observed exposure (all cases)', value: formatINR(counts.exposure) },
          ].map((m) => (
            <div key={m.label} className="vyze-card p-4">
              <div className="text-[11px] text-[#64748B]">{m.label}</div>
              <div className="mt-1 font-display text-lg font-bold tabular-nums text-[#102B50]">{m.value}</div>
            </div>
          ))}
        </div>

        <section className="vyze-card overflow-hidden">
          <div className="px-4 py-3 border-b border-[#E2EAF4] flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[13px] font-semibold text-[#102B50]">Cases ({rows.length})</h2>
            <div role="tablist" aria-label="Case filter" className="inline-flex rounded-lg border border-[#E2EAF4] bg-[#F4F7FC] p-0.5">
              {(['OPEN', 'CLOSED', 'ALL'] as const).map((f) => (
                <button
                  key={f}
                  role="tab"
                  aria-selected={caseFilter === f}
                  type="button"
                  onClick={() => setCaseFilter(f)}
                  className={`px-2.5 py-1 text-[11px] font-semibold rounded-md ${caseFilter === f ? 'bg-white text-[#1769E0] shadow-xs' : 'text-[#64748B]'}`}
                >
                  {f === 'OPEN' ? 'Open' : f === 'CLOSED' ? 'Closed' : 'All'}
                </button>
              ))}
            </div>
          </div>
          {rows.length === 0 ? (
            <p className="px-4 py-10 text-center text-xs text-[#64748B]">
              No cases in this view. Run a scenario from the Command Center to create a correlated case.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-[#F8FBFF] text-[11px] text-[#64748B]">
                  <tr>
                    <th className="text-left font-medium px-4 py-2">Case</th>
                    <th className="text-left font-medium px-3 py-2">Severity</th>
                    <th className="text-left font-medium px-3 py-2">Status</th>
                    <th className="text-left font-medium px-3 py-2">Bank</th>
                    <th className="text-left font-medium px-3 py-2">Account</th>
                    <th className="text-right font-medium px-3 py-2">Exposure</th>
                    <th className="text-left font-medium px-3 py-2">Agents run</th>
                    <th className="text-left font-medium px-3 py-2">Updated</th>
                    <th className="px-4 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EEF2F8]">
                  {rows.map((c) => (
                    <tr key={c.id} className={`hover:bg-[#F8FBFF] ${activeCase?.id === c.id ? 'bg-[#F4F8FF]' : ''}`}>
                      <td className="px-4 py-2.5">
                        <div className="font-mono font-bold text-[#102B50]">{c.displayCode}</div>
                        <div className="text-[11px] text-[#64748B] truncate max-w-[260px]">{c.title}</div>
                      </td>
                      <td className="px-3 py-2.5"><SeverityBadge severity={c.severity} /></td>
                      <td className="px-3 py-2.5"><StatusChip label={c.status} tone={caseStatusTone(c.status)} /></td>
                      <td className="px-3 py-2.5 text-[#102B50]">{c.bankName}</td>
                      <td className="px-3 py-2.5 font-mono text-[#475569]">{c.maskedAccount}</td>
                      <td className="px-3 py-2.5 text-right font-mono tabular-nums text-[#102B50]">{formatINR(c.totalObservedExposure)}</td>
                      <td className="px-3 py-2.5 font-mono tabular-nums text-[#475569]">
                        {c.orchestrationBudget.agentTasksRun}/{c.orchestrationBudget.maxAgentTasksPerCase}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-[#64748B]">
                        {new Date(c.updatedAt).toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short' })}
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        <button
                          type="button"
                          onClick={() => (onOpenInvestigationRoom ? onOpenInvestigationRoom(c.id) : onSelectCase(c.id))}
                          className="inline-flex items-center gap-1 rounded-lg border border-[#D4E3FA] bg-[#EFF5FF] px-2.5 py-1 text-[11px] font-semibold text-[#1769E0] hover:bg-[#E1ECFF]"
                        >
                          Open <ArrowRight className="w-3 h-3" aria-hidden="true" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    );
  }

  if (!activeCase) {
    return (
      <div className="vyze-card p-10 text-center space-y-2">
        <h2 className="font-display text-lg font-bold text-[#102B50]">No active cases in {snapshot.actor.bankName}</h2>
        <p className="text-sm text-[#64748B] max-w-md mx-auto">
          Switch back to Vaigai Bank or run a scenario from the Command Center to inspect a correlated fraud case.
        </p>
      </div>
    );
  }

  const handleRunInvestigation = async () => {
    setInvestigating(true);
    setStatusError(null);
    try {
      await onRunInvestigation(activeCase.id);
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Investigation failed.');
    } finally {
      setInvestigating(false);
    }
  };

  const handleCaseStatusChange = async (next: CaseRecord['status']) => {
    setStatusError(null);
    try {
      await onTransitionCase(activeCase.id, next, activeCase.status === 'CLOSED' ? reopenReason : undefined);
      setReopenReason('');
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Status transition blocked.');
    }
  };

  const caseSelector =
    snapshot.cases.length > 1 ? (
      <select
        aria-label="Select case"
        value={activeCase.id}
        onChange={(e) => onSelectCase(e.target.value)}
        className="bg-white border border-[#E2EAF4] rounded-lg px-2 py-1 font-mono text-xs font-semibold text-[#102B50]"
      >
        {snapshot.cases.map((c) => (
          <option key={c.id} value={c.id}>
            {c.displayCode} · {c.maskedAccount}
          </option>
        ))}
      </select>
    ) : (
      <span className="font-mono text-xs font-bold text-[#102B50]">{activeCase.displayCode}</span>
    );

  /** Case context strip: shown at the top of every case-scoped page. */
  const caseStrip = (
    <section className="vyze-card p-4" aria-label="Case context">
      <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            {caseSelector}
            <SeverityBadge severity={activeCase.severity} />
            <StatusChip label={activeCase.status} tone={caseStatusTone(activeCase.status)} />
            <StatusChip label={activeCase.bankName} tone="slate" />
            <StatusChip label="SYNTHETIC DEMO DATA" tone="slate" />
          </div>
          <h2 className="font-display text-base font-bold text-[#102B50] truncate">{activeCase.title}</h2>
          <dl className="flex flex-wrap gap-x-5 gap-y-1 text-[11px] text-[#64748B]">
            <div>
              <dt className="inline">Account </dt>
              <dd className="inline font-mono font-medium text-[#102B50]">{activeCase.maskedAccount}</dd>
            </div>
            <div>
              <dt className="inline">Customer </dt>
              <dd className="inline font-mono font-medium text-[#102B50]">{activeCase.customerId}</dd>
            </div>
            <div>
              <dt className="inline">Observed exposure </dt>
              <dd className="inline font-mono font-semibold tabular-nums text-[#102B50]">{formatINR(activeCase.totalObservedExposure)}</dd>
            </div>
            <div>
              <dt className="inline">Scenario </dt>
              <dd className="inline font-mono font-medium text-[#102B50]">{activeCase.scenarioCode}</dd>
            </div>
            <div>
              <dt className="inline">Opened </dt>
              <dd className="inline font-mono text-[#102B50]">
                {new Date(activeCase.createdAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}
              </dd>
            </div>
          </dl>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={investigating || isReadOnly}
            onClick={() => void handleRunInvestigation()}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold bg-[#EFF5FF] hover:bg-[#E1ECFF] text-[#1769E0] border border-[#D4E3FA] rounded-xl disabled:opacity-50"
          >
            {investigating ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Cpu className="w-3.5 h-3.5" aria-hidden="true" />}
            {investigating ? 'Running specialist agents…' : 'Run investigation'}
          </button>
          {activeCase.status !== 'CLOSED' ? (
            <button
              type="button"
              disabled={isReadOnly}
              onClick={() => void handleCaseStatusChange('CLOSED')}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#475569] bg-white hover:bg-[#F4F7FC] border border-[#E2EAF4] rounded-xl disabled:opacity-50"
            >
              <Lock className="w-3.5 h-3.5" aria-hidden="true" />
              Close case
            </button>
          ) : (
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={reopenReason}
                onChange={(e) => setReopenReason(e.target.value)}
                placeholder="Audit reason to reopen…"
                aria-label="Reason to reopen case"
                className="bg-white border border-[#E2EAF4] rounded-xl px-2.5 py-1.5 text-xs text-[#102B50] w-44"
              />
              <button
                type="button"
                disabled={isReadOnly}
                onClick={() => void handleCaseStatusChange('INVESTIGATING')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-[#E5A12B] hover:bg-[#cf8f22] text-white rounded-xl"
              >
                <Unlock className="w-3.5 h-3.5" aria-hidden="true" />
                Reopen
              </button>
            </div>
          )}
        </div>
      </div>
      {statusError && (
        <div className="mt-3 px-3 py-2 rounded-lg bg-[#FDECEE] border border-[#F7C6CB] text-xs text-[#B4232F]">{statusError}</div>
      )}
    </section>
  );

  const evidenceIndex = (maxH = 'max-h-[420px]') => (
    <section className="vyze-card overflow-hidden">
      <div className="px-4 py-3 border-b border-[#E2EAF4] flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-[13px] font-semibold text-[#102B50]">Chronological evidence index ({timelineItems.length})</h3>
          <p className="text-[11px] text-[#64748B]">Transactions, security events (no OTP values stored) and beneficiary changes</p>
        </div>
        {highlightedEvidenceId && (
          <button type="button" onClick={() => setHighlightedEvidenceId(null)} className="text-xs font-semibold text-[#1769E0] hover:underline">
            Clear focus ({highlightedEvidenceId})
          </button>
        )}
      </div>
      <div className={`divide-y divide-[#EEF2F8] ${maxH} overflow-y-auto`}>
        {timelineItems.map((item) => {
          const focused = highlightedEvidenceId === item.evidenceId;
          return (
            <div
              key={item.evidenceId}
              id={`ev-${item.evidenceId}`}
              className={`px-4 py-2.5 flex flex-col sm:flex-row sm:items-baseline justify-between gap-2 text-xs ${focused ? 'bg-[#EFF5FF]' : 'hover:bg-[#F8FBFF]'}`}
            >
              <div className="flex flex-wrap items-baseline gap-2.5 min-w-0">
                <span className="font-mono font-semibold text-[#1769E0] shrink-0">{item.evidenceId}</span>
                <span className="font-mono text-[11px] text-[#94A3B8] tabular-nums shrink-0">
                  {new Date(item.timestamp).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}
                </span>
                <span className="font-semibold text-[#102B50]">{item.label}</span>
                {item.injectionFenced && <StatusChip label="PROMPT_INJECTION_FENCED" tone="amber" />}
                <span className="text-[#475569] break-words">{item.detail}</span>
              </div>
              <span className="font-mono text-[11px] text-[#64748B] shrink-0">{item.kind}</span>
            </div>
          );
        })}
      </div>
    </section>
  );

  /* ---------------------------- Fund Map (07) ---------------------------- */
  if (view === 'fund-map') {
    return (
      <div id="inv-fund-map" className="space-y-5" data-testid="page-fund-map">
        <PageHeader
          eyebrow="INVESTIGATE · 07"
          title="Fund Map"
          description="Observed hops, partner-attested legs and unknown borders for the selected case. Inferred legs are labelled and never merged with observed funds."
        />
        {caseStrip}
        <FundMapView graph={fundGraph} onSelectEvidence={(eid) => setHighlightedEvidenceId(eid)} />
        {evidenceIndex('max-h-[300px]')}
      </div>
    );
  }

  /* ------------------------- Evidence Vault (08) ------------------------- */
  if (view === 'evidence-vault') {
    return (
      <div id="inv-evidence" className="space-y-5" data-testid="page-evidence-vault">
        <PageHeader
          eyebrow="INVESTIGATE · 08"
          title="Evidence Vault & Document Analyzer"
          description="Immutable case evidence and analyst-uploaded documents. Document text is treated as untrusted data; injection attempts are fenced."
        />
        {caseStrip}
        <DocumentAnalyzerPanel
          caseId={activeCase.id}
          documents={caseDocs}
          isReadOnly={isReadOnly}
          onUploadDocument={(file) => onUploadDocument(activeCase.id, file)}
          onAnalyzeSample={() => onAnalyzeSampleDocument(activeCase.id)}
          onAskQuestion={onAskDocument}
        />
        {evidenceIndex()}
      </div>
    );
  }

  /* ----------------------- Investigation Room (06) ----------------------- */
  const tasks = activeCase.agentTasks;
  const ran = tasks.filter((t) => t.status !== 'NOT_APPLICABLE');
  const completed = tasks.filter((t) => t.status === 'COMPLETED').length;
  const counterTask = tasks.find((t) => t.isCounterevidence || t.agentId === 'A10');
  const unreachedStages = activeCase.truthChain.filter((s) => !s.reached);
  const failedTasks = tasks.filter((t) => t.status === 'FAILED' || t.status === 'TIMED_OUT' || t.status === 'CANCELLED');
  const latestAction = caseActions[caseActions.length - 1];

  const TABS: Array<{ id: typeof findingsTab; label: string }> = [
    { id: 'summary', label: 'Summary' },
    { id: 'agents', label: `Agent findings (${ran.length})` },
    { id: 'counter', label: 'Counterevidence' },
    { id: 'unknowns', label: `Unknowns (${unreachedStages.length + failedTasks.length})` },
    { id: 'timeline', label: 'Timeline' },
  ];

  const citation = (eid: string) => (
    <button
      key={eid}
      type="button"
      onClick={() => {
        setHighlightedEvidenceId(eid);
        setFindingsTab('timeline');
      }}
      className={`font-mono text-[10.5px] font-medium rounded px-1 py-px border ${
        highlightedEvidenceId === eid ? 'border-[#E5A12B] bg-[#FDF6E3] text-[#A16207]' : 'border-[#D4E3FA] bg-[#EFF5FF] text-[#1769E0] hover:underline'
      }`}
    >
      {eid}
    </button>
  );

  return (
    <div id="inv-top" className="space-y-4" data-testid="page-investigation-room">
      <PageHeader
        eyebrow="INVESTIGATE · 06"
        title="Investigation Room"
        description="What happened, what the specialist agents found, what challenges the hypothesis, and the next safe step. Agents propose; people decide."
      />
      {caseStrip}
      <TruthChainRibbon stages={activeCase.truthChain} />

      <div className="grid grid-cols-1 lg:grid-cols-[280px_minmax(0,1fr)] xl:grid-cols-[280px_minmax(0,1fr)_320px] gap-4 items-start">
        {/* Left: specialist agents */}
        <section id="inv-agents" className="vyze-card overflow-hidden" aria-label="Specialist agents">
          <div className="px-4 py-3 border-b border-[#E2EAF4]">
            <h3 className="text-[13px] font-semibold text-[#102B50]">Specialist agents</h3>
            <p className="text-[11px] text-[#64748B]">
              {completed} completed · {ran.length} selected of {tasks.length}
            </p>
            <div className="mt-2 h-1.5 rounded-full bg-[#EDF2F9] overflow-hidden" role="progressbar" aria-valuemin={0} aria-valuemax={Math.max(1, ran.length)} aria-valuenow={completed} aria-label="Selected agents completed">
              <div className="h-full bg-[#1769E0]" style={{ width: `${ran.length ? (completed / ran.length) * 100 : 0}%` }} />
            </div>
          </div>
          <ul className="divide-y divide-[#EEF2F8]">
            {tasks.map((t) => (
              <li key={t.agentId} className={`px-4 py-2.5 flex items-start gap-2.5 ${t.status === 'NOT_APPLICABLE' ? 'opacity-60' : ''}`}>
                <AgentStatusIcon status={t.status} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-xs font-semibold text-[#102B50] truncate">
                      <span className="font-mono text-[#1769E0] mr-1.5">{t.agentId}</span>
                      {t.name}
                    </span>
                    {t.durationMs !== undefined && (
                      <span className="font-mono text-[10.5px] tabular-nums text-[#94A3B8] shrink-0">{t.durationMs}ms</span>
                    )}
                  </div>
                  <div className="font-mono text-[10.5px] text-[#64748B]">
                    {t.status}
                    {t.status === 'NOT_APPLICABLE' ? '' : t.usedModel ? ' · model' : ' · deterministic'}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>

        {/* Center: findings */}
        <section className="vyze-card overflow-hidden min-w-0" aria-label="Investigation findings">
          <div className="px-4 pt-3 border-b border-[#E2EAF4]">
            <h3 className="text-[13px] font-semibold text-[#102B50]">Investigation findings</h3>
            <div role="tablist" aria-label="Findings sections" className="mt-2 flex gap-1 overflow-x-auto">
              {TABS.map((tab) => (
                <button
                  key={tab.id}
                  role="tab"
                  type="button"
                  aria-selected={findingsTab === tab.id}
                  onClick={() => setFindingsTab(tab.id)}
                  className={`whitespace-nowrap px-3 py-2 text-[11.5px] font-semibold border-b-2 -mb-px ${
                    findingsTab === tab.id ? 'border-[#1769E0] text-[#1769E0]' : 'border-transparent text-[#64748B] hover:text-[#102B50]'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <div className="p-4">
            {findingsTab === 'summary' && (
              <div className="space-y-4">
                <div>
                  <div className="flex items-center gap-2">
                    <StatusChip label="SUPERVISOR SYNTHESIS" tone="blue" />
                    <StatusChip label="INFERENCE — VERIFY AGAINST CITED FACTS" tone="slate" />
                  </div>
                  <p className="mt-2 text-sm leading-relaxed text-[#102B50]">{activeCase.supervisorSynthesis}</p>
                </div>
                <div>
                  <h4 className="text-[11px] font-semibold text-[#64748B] mb-1.5">Observed facts (from completed agents)</h4>
                  <ul className="space-y-1.5">
                    {ran
                      .filter((t) => t.status === 'COMPLETED' && !t.usedModel)
                      .flatMap((t) => t.findings.map((f, i) => ({ t, f, i })))
                      .slice(0, 6)
                      .map(({ t, f, i }) => (
                        <li key={`${t.agentId}-${i}`} className="flex gap-2 text-xs text-[#334155]">
                          <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 text-[#10A66A] shrink-0" aria-hidden="true" />
                          <span>
                            <span className="font-mono text-[10.5px] text-[#1769E0] mr-1">{t.agentId}</span>
                            {f}
                          </span>
                        </li>
                      ))}
                    {ran.filter((t) => t.status === 'COMPLETED' && !t.usedModel).length === 0 && (
                      <li className="text-xs text-[#64748B]">No deterministic agent has completed yet. Run the investigation to collect facts.</li>
                    )}
                  </ul>
                </div>
                <div className="rounded-xl border border-[#F3DFA8] bg-[#FDF6E3]/60 p-3">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[#A16207]">
                    <ShieldAlert className="w-3.5 h-3.5" aria-hidden="true" />
                    A10 counterevidence (always shown)
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-[#334155]">{activeCase.counterevidenceHighlight}</p>
                </div>
              </div>
            )}

            {findingsTab === 'agents' && (
              <ul className="space-y-3">
                {ran.length === 0 && <li className="text-xs text-[#64748B]">No agents selected for this case yet.</li>}
                {ran.map((t) => (
                  <li key={t.agentId} className="rounded-xl border border-[#E2EAF4] p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-[#102B50]">
                        <span className="font-mono text-[#1769E0] mr-1.5">{t.agentId}</span>
                        {t.name}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <StatusChip label={t.usedModel ? 'MODEL · INFERRED' : 'DETERMINISTIC · OBSERVED'} tone={t.usedModel ? 'slate' : 'green'} />
                        <StatusChip label={t.status} tone={t.status === 'COMPLETED' ? 'green' : t.status === 'RUNNING' ? 'blue' : t.status === 'QUEUED' ? 'slate' : 'red'} />
                      </div>
                    </div>
                    <p className="mt-1.5 text-xs leading-relaxed text-[#334155]">{t.summary}</p>
                    {t.findings.length > 0 && (
                      <ul className="mt-1.5 space-y-1 text-[11.5px] text-[#475569] list-disc pl-4">
                        {t.findings.map((f, i) => (
                          <li key={i}>{f}</li>
                        ))}
                      </ul>
                    )}
                    <div className="mt-2 flex flex-wrap items-center gap-1">
                      <span className="text-[10.5px] text-[#94A3B8] mr-1">Evidence</span>
                      {t.citedEvidenceIds.length > 0 ? t.citedEvidenceIds.map(citation) : <span className="text-[10.5px] text-[#94A3B8]">none cited</span>}
                      {t.strippedFabricatedIds && t.strippedFabricatedIds.length > 0 && (
                        <StatusChip label={`${t.strippedFabricatedIds.length} UNSUPPORTED ID(S) REMOVED`} tone="amber" />
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}

            {findingsTab === 'counter' && (
              <div className="space-y-3">
                <p className="text-sm leading-relaxed text-[#102B50]">{activeCase.counterevidenceHighlight}</p>
                {counterTask && (
                  <div className="rounded-xl border border-[#F3DFA8] bg-[#FDF6E3]/50 p-3">
                    <div className="text-[11px] font-semibold text-[#A16207]">
                      {counterTask.agentId} {counterTask.name} · {counterTask.status}
                    </div>
                    <p className="mt-1 text-xs text-[#334155]">{counterTask.summary}</p>
                    {counterTask.findings.length > 0 && (
                      <ul className="mt-1.5 space-y-1 text-[11.5px] text-[#475569] list-disc pl-4">
                        {counterTask.findings.map((f, i) => (
                          <li key={i}>{f}</li>
                        ))}
                      </ul>
                    )}
                    <div className="mt-2 flex flex-wrap gap-1">{counterTask.citedEvidenceIds.map(citation)}</div>
                  </div>
                )}
              </div>
            )}

            {findingsTab === 'unknowns' && (
              <ul className="space-y-2">
                {unreachedStages.map((s) => (
                  <li key={s.stage} className="flex gap-2 text-xs text-[#334155]">
                    <HelpCircle className="w-3.5 h-3.5 mt-0.5 text-[#E5A12B] shrink-0" aria-hidden="true" />
                    <span>
                      <span className="font-semibold text-[#102B50]">{s.label}:</span> {s.detail}
                    </span>
                  </li>
                ))}
                {failedTasks.map((t) => (
                  <li key={t.agentId} className="flex gap-2 text-xs text-[#334155]">
                    <XCircle className="w-3.5 h-3.5 mt-0.5 text-[#E53945] shrink-0" aria-hidden="true" />
                    <span>
                      <span className="font-mono text-[#1769E0] mr-1">{t.agentId}</span>
                      {t.name} {t.status.toLowerCase().replace('_', ' ')} — its findings are not included.
                    </span>
                  </li>
                ))}
                {unreachedStages.length + failedTasks.length === 0 && (
                  <li className="text-xs text-[#64748B]">Every truth-chain stage is reached and no agent failed.</li>
                )}
              </ul>
            )}

            {findingsTab === 'timeline' && <div className="-m-4">{evidenceIndex('max-h-[460px]')}</div>}
          </div>
        </section>

        {/* Right: linked evidence + risk & recommendation */}
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-1 gap-4 lg:col-span-2 xl:col-span-1">
          <section className="vyze-card overflow-hidden" aria-label="Linked evidence">
            <div className="px-4 py-3 border-b border-[#E2EAF4] flex items-center justify-between">
              <h3 className="text-[13px] font-semibold text-[#102B50]">Linked evidence</h3>
              <span className="font-mono text-[11px] text-[#64748B]">{activeCase.evidenceIds.length}</span>
            </div>
            <ul className="divide-y divide-[#EEF2F8] max-h-[240px] overflow-y-auto">
              {timelineItems.slice(0, 12).map((e) => (
                <li key={e.evidenceId}>
                  <button
                    type="button"
                    onClick={() => {
                      setHighlightedEvidenceId(e.evidenceId);
                      setFindingsTab('timeline');
                    }}
                    className="w-full text-left px-4 py-2 hover:bg-[#F8FBFF]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono text-[11px] font-semibold text-[#1769E0]">{e.evidenceId}</span>
                      <span className="font-mono text-[10px] text-[#94A3B8]">{e.kind}</span>
                    </div>
                    <div className="text-[11px] text-[#475569] truncate">{e.label}</div>
                  </button>
                </li>
              ))}
              {timelineItems.length === 0 && <li className="px-4 py-3 text-[11px] text-[#64748B]">No linked evidence yet.</li>}
            </ul>
            <div className="px-4 py-2 border-t border-[#E2EAF4] text-[11px] text-[#64748B]">
              {caseDocs.length} document{caseDocs.length === 1 ? '' : 's'} in the Evidence Vault
            </div>
          </section>

          <section className="vyze-card p-4" aria-label="Risk and recommendation">
            <h3 className="text-[13px] font-semibold text-[#102B50]">Risk &amp; recommendation</h3>
            <dl className="mt-2 space-y-2 text-xs">
              <div className="flex justify-between gap-2">
                <dt className="text-[#64748B]">Rule disposition (deterministic)</dt>
                <dd>
                  <StatusChip
                    label={activeCase.disposition}
                    tone={activeCase.disposition === 'HOLD_RECOMMENDED' ? 'red' : activeCase.disposition === 'REVIEW' ? 'amber' : 'green'}
                  />
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-[#64748B]">Severity</dt>
                <dd><SeverityBadge severity={activeCase.severity} /></dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-[#64748B]">Four-eyes approval</dt>
                <dd className="font-mono text-[11px] text-[#102B50]">{snapshot.policy.requireFourEyesApproval ? 'REQUIRED' : 'NOT REQUIRED'}</dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-[#64748B]">Model calls used</dt>
                <dd className="font-mono text-[11px] tabular-nums text-[#102B50]">
                  {activeCase.orchestrationBudget.modelCallsUsed}/{activeCase.orchestrationBudget.maxModelCallsPerCase}
                </dd>
              </div>
            </dl>
            <p className="mt-3 text-[11px] leading-relaxed text-[#64748B]">
              The disposition comes from the bank&apos;s rule policy, not from a model. Any action still needs a proposal, policy evaluation and human approval.
            </p>
          </section>
        </div>
      </div>

      {/* Bottom: investigation outcome / next safe step */}
      <section className="vyze-card p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-[#D4E3FA] bg-[#F8FBFF]" aria-label="Investigation outcome">
        <div className="flex items-start gap-3 min-w-0">
          <FileSearch className="w-5 h-5 text-[#1769E0] shrink-0 mt-0.5" aria-hidden="true" />
          <div className="min-w-0">
            <h3 className="text-[13px] font-semibold text-[#102B50]">Investigation outcome</h3>
            <p className="text-xs text-[#475569]">
              {latestAction
                ? `Latest action ${latestAction.actionType.replaceAll('_', ' ').toLowerCase()} is ${latestAction.status.replaceAll('_', ' ').toLowerCase()}${latestAction.approverName ? ` (approver ${latestAction.approverName})` : ''}.`
                : completed > 0
                  ? 'Findings are ready for review. Next safe step: draft an action proposal on the Action Desk for policy evaluation and four-eyes approval.'
                  : 'Next safe step: run the investigation to collect cited facts before proposing any action.'}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="hidden sm:inline font-mono text-[10.5px] text-[#64748B]">PROPOSE → POLICY → APPROVE → EXECUTE</span>
          <button
            type="button"
            onClick={onGoToRespond}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-[#1769E0] hover:bg-[#1358BF] text-white rounded-xl"
          >
            Open Action Desk
            <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      </section>
    </div>
  );
}
