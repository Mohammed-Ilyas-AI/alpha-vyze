import { useMemo, useState } from 'react';
import {
  Cpu,
  Loader2,
  ShieldAlert,
  ArrowRight,
  Lock,
  Unlock,
} from 'lucide-react';
import type {
  CaseRecord,
  FundGraphSnapshot,
  WorkspaceSnapshot,
} from '../domain/types';
import { formatINR } from '../domain/types';
import { detectPromptInjectionAttempt } from '../domain/evidenceGuard';
import { DocumentAnalyzerPanel } from './DocumentAnalyzerPanel';
import { FundMapView } from './FundMapView';
import { TruthChainRibbon } from './TruthChainRibbon';

interface InvestigateSurfaceProps {
  snapshot: WorkspaceSnapshot;
  activeCase: CaseRecord | null;
  fundGraph: FundGraphSnapshot | null;
  onSelectCase: (caseId: string) => void;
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

export function InvestigateSurface({
  snapshot,
  activeCase,
  fundGraph,
  onSelectCase,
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

  const isReadOnly = snapshot.actor.role === 'AUDITOR';

  const caseDocs = useMemo(
    () =>
      activeCase
        ? snapshot.documents.filter((d) => d.caseId === activeCase.id)
        : [],
    [snapshot.documents, activeCase]
  );

  const timelineItems = useMemo(() => {
    if (!activeCase) return [];
    const txs = snapshot.transactions
      .filter(
        (t) =>
          t.opaqueAccountToken === activeCase.opaqueAccountToken &&
          t.category !== 'ORDINARY'
      )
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

  if (!activeCase) {
    return (
      <div className="vyze-card p-10 text-center space-y-2">
        <h2 className="font-display text-lg font-bold text-[#0F1E46]">
          No Active Cases in {snapshot.actor.bankName}
        </h2>
        <p className="text-sm text-slate-500 max-w-md mx-auto">
          Switch back to Velora Demo Bank or run a scenario from the Command Center to inspect a correlated fraud case.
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
      await onTransitionCase(
        activeCase.id,
        next,
        activeCase.status === 'CLOSED' ? reopenReason : undefined
      );
      setReopenReason('');
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Status transition blocked.');
    }
  };

  return (
    <div id="inv-top" className="space-y-6">
      {/* Case Header & Controls */}
      <section className="vyze-card p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
            {snapshot.cases.length > 1 ? (
              <select
                aria-label="Select case"
                value={activeCase.id}
                onChange={(e) => onSelectCase(e.target.value)}
                className="bg-[#F4F7FC] border border-[#DCE6F5] rounded-lg px-2 py-0.5 font-mono text-xs font-semibold text-[#0F1E46]"
              >
                {snapshot.cases.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.displayCode} · {c.maskedAccount}
                  </option>
                ))}
              </select>
            ) : (
              <span className="font-mono font-bold text-[#0F1E46]">
                {activeCase.displayCode}
              </span>
            )}
            <span aria-hidden="true">·</span>
            <span className="font-mono font-semibold text-rose-600">{activeCase.severity}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono font-semibold text-[#2563EB]">{activeCase.status}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono font-semibold tabular-nums text-slate-800">
              Exposure {formatINR(activeCase.totalObservedExposure)}
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums text-slate-500">
              Model Budget {activeCase.orchestrationBudget.modelCallsUsed}/
              {activeCase.orchestrationBudget.maxModelCallsPerCase}
            </span>
          </div>

          <h2 className="font-display text-xl font-bold text-[#0F1E46]">
            {activeCase.title}
          </h2>
          <p className="text-xs text-slate-500">
            Customer {activeCase.customerName} ({activeCase.customerId}) · Account{' '}
            <span className="font-mono font-medium text-slate-700">{activeCase.maskedAccount}</span> · Token{' '}
            <span className="font-mono font-medium text-slate-700">{activeCase.opaqueAccountToken}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            disabled={investigating || isReadOnly}
            onClick={() => void handleRunInvestigation()}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold bg-[#EFF5FF] hover:bg-[#E1ECFF] text-[#1D4ED8] border border-[#D4E3FA] rounded-xl whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            {investigating ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Cpu className="w-3.5 h-3.5 text-[#2563EB]" aria-hidden="true" />
            )}
            {investigating ? 'Orchestrating A01–A10...' : 'Run Full Investigation'}
          </button>

          {activeCase.status !== 'CLOSED' ? (
            <button
              type="button"
              disabled={isReadOnly}
              onClick={() => void handleCaseStatusChange('CLOSED')}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 hover:text-slate-900 bg-[#F4F7FC] hover:bg-slate-100 border border-[#DCE6F5] rounded-xl whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <Lock className="w-3.5 h-3.5" aria-hidden="true" />
              Close Case
            </button>
          ) : (
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={reopenReason}
                onChange={(e) => setReopenReason(e.target.value)}
                placeholder="Audit reason to reopen..."
                className="bg-[#F4F7FC] border border-[#DCE6F5] rounded-xl px-2.5 py-1.5 text-xs text-slate-900 w-44"
              />
              <button
                type="button"
                disabled={isReadOnly}
                onClick={() => void handleCaseStatusChange('INVESTIGATING')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-amber-500 hover:bg-amber-600 text-white rounded-xl whitespace-nowrap"
              >
                <Unlock className="w-3.5 h-3.5" aria-hidden="true" />
                Reopen
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={onGoToRespond}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold bg-gradient-to-r from-[#1E74FD] to-[#2563EB] hover:from-[#1D6CF2] hover:to-[#1D4ED8] text-white rounded-xl shadow-xs whitespace-nowrap shrink-0"
          >
            Respond Desk
            <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      </section>

      {statusError && (
        <div className="px-4 py-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700">
          {statusError}
        </div>
      )}

      {/* 7-Stage Sovereign Truth-Chain Ribbon */}
      <TruthChainRibbon stages={activeCase.truthChain} />

      {/* Supervisor Synthesis juxtaposed directly beside Mandatory A10 Counterevidence */}
      <section className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-stretch">
        <div className="vyze-card p-5 flex flex-col justify-between gap-3">
          <div>
            <div className="text-xs font-mono font-semibold text-[#2563EB]">
              VYZE Supervisor Synthesis
            </div>
            <h3 className="font-display text-base font-bold text-[#0F1E46] mt-1">
              Evidence-Grounded Case Assessment
            </h3>
            <p className="text-sm text-slate-700 mt-2.5 leading-relaxed">
              {activeCase.supervisorSynthesis}
            </p>
          </div>
          <div className="text-xs text-slate-500 pt-3 border-t border-[#E6ECF5]">
            Orchestration latency:{' '}
            <span className="font-mono font-semibold tabular-nums text-[#0F1E46]">
              {snapshot.clocks.orchestrationMs}ms
            </span>{' '}
            · Agents run:{' '}
            <span className="font-mono font-semibold tabular-nums text-[#0F1E46]">
              {activeCase.orchestrationBudget.agentTasksRun}/
              {activeCase.orchestrationBudget.maxAgentTasksPerCase}
            </span>
          </div>
        </div>

        <div className="vyze-card border-amber-200 bg-amber-50/40 p-5 flex flex-col justify-between gap-3">
          <div>
            <div className="flex items-center gap-1.5 text-xs font-mono font-semibold text-amber-700">
              <ShieldAlert className="w-3.5 h-3.5" aria-hidden="true" />
              A10 Counterevidence &amp; QA Dissent (Mandatory)
            </div>
            <h3 className="font-display text-base font-bold text-[#0F1E46] mt-1">
              Independent Challenge &amp; Finality Constraints
            </h3>
            <p className="text-sm text-slate-700 mt-2.5 leading-relaxed">
              {activeCase.counterevidenceHighlight}
            </p>
          </div>
          <div className="text-xs text-slate-600 pt-3 border-t border-amber-200/70">
            Dissent is structurally preserved alongside synthesis so confirmation bias cannot hide settled legs or unverified customer signals.
          </div>
        </div>
      </section>

      {/* A01–A10 Specialist Investigation Matrix */}
      <section id="inv-agents" className="vyze-card overflow-hidden">
        <div className="px-5 py-4 border-b border-[#E6ECF5] flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-display text-base font-bold text-[#0F1E46]">
              Specialist Investigation Matrix (A01–A10)
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Unselected agents explicitly remain NOT_APPLICABLE · Click any evidence ID to inspect the underlying record below
            </p>
          </div>
        </div>

        <div className="divide-y divide-[#EEF2F8]">
          {activeCase.agentTasks.map((agent) => {
            const statusColor =
              agent.status === 'COMPLETED'
                ? 'text-emerald-600'
                : agent.status === 'RUNNING'
                  ? 'text-[#2563EB]'
                  : agent.status === 'FAILED'
                    ? 'text-rose-600'
                    : 'text-slate-400';

            return (
              <div
                key={agent.agentId}
                className="px-5 py-3.5 hover:bg-[#F8FAFF] transition-colors grid grid-cols-1 lg:grid-cols-12 gap-3 items-start"
              >
                <div className="lg:col-span-3">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-bold text-[#2563EB]">
                      {agent.agentId}
                    </span>
                    <span className="text-xs font-bold text-[#0F1E46]">{agent.name}</span>
                  </div>
                  <div className="text-[11px] font-mono mt-1 flex items-center gap-1.5">
                    <span className={`font-semibold ${statusColor}`}>{agent.status}</span>
                    <span className="text-slate-300">·</span>
                    <span className="text-slate-500">{agent.scope}</span>
                    {agent.durationMs !== undefined && (
                      <>
                        <span className="text-slate-300">·</span>
                        <span className="text-slate-500 tabular-nums">{agent.durationMs}ms</span>
                      </>
                    )}
                  </div>
                </div>

                <div className="lg:col-span-6 space-y-1.5">
                  <p className="text-xs text-slate-700 leading-relaxed">{agent.summary}</p>
                  {agent.findings.length > 0 && (
                    <ul className="space-y-1 text-[11px] text-slate-500">
                      {agent.findings.map((f, i) => (
                        <li key={i}>— {f}</li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="lg:col-span-3 flex flex-wrap gap-x-2.5 gap-y-1 lg:justify-end">
                  {agent.citedEvidenceIds.length > 0 ? (
                    agent.citedEvidenceIds.map((eid) => (
                      <button
                        key={eid}
                        type="button"
                        onClick={() => setHighlightedEvidenceId(eid)}
                        className={`font-mono text-[11px] font-medium hover:underline ${
                          highlightedEvidenceId === eid
                            ? 'text-amber-600 underline font-bold'
                            : 'text-[#2563EB]'
                        }`}
                      >
                        {eid}
                      </button>
                    ))
                  ) : (
                    <span className="text-[11px] text-slate-400">No citations yet</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Forensic Fund-Flow Constellation */}
      <FundMapView
        graph={fundGraph}
        onSelectEvidence={(eid) => setHighlightedEvidenceId(eid)}
      />

      {/* Forensic Document & File Analyzer (.pdf, .docx, .xlsx, .pptx) */}
      <DocumentAnalyzerPanel
        caseId={activeCase.id}
        documents={caseDocs}
        isReadOnly={isReadOnly}
        onUploadDocument={(file) => onUploadDocument(activeCase.id, file)}
        onAnalyzeSample={() => onAnalyzeSampleDocument(activeCase.id)}
        onAskQuestion={onAskDocument}
      />

      {/* Chronological Linked Evidence Index */}
      <section className="vyze-card overflow-hidden">
        <div className="px-5 py-4 border-b border-[#E6ECF5] flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-display text-base font-bold text-[#0F1E46]">
              Linked Chronological Evidence Index ({timelineItems.length})
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Immutable ledger of target transactions, security events (zero OTP values stored), and beneficiary changes
            </p>
          </div>
          {highlightedEvidenceId && (
            <button
              type="button"
              onClick={() => setHighlightedEvidenceId(null)}
              className="text-xs font-semibold text-[#2563EB] hover:underline"
            >
              Clear focus ({highlightedEvidenceId})
            </button>
          )}
        </div>

        <div className="divide-y divide-[#EEF2F8] max-h-[380px] overflow-y-auto">
          {timelineItems.map((item) => {
            const focused = highlightedEvidenceId === item.evidenceId;
            return (
              <div
                key={item.evidenceId}
                className={`px-5 py-3 flex flex-col sm:flex-row sm:items-baseline justify-between gap-2 text-xs transition-colors ${
                  focused ? 'bg-[#EFF5FF]' : 'hover:bg-[#F8FAFF]'
                }`}
              >
                <div className="flex flex-wrap items-baseline gap-2.5 min-w-0">
                  <span className="font-mono font-semibold text-[#2563EB] shrink-0">
                    {item.evidenceId}
                  </span>
                  <span className="font-mono text-[11px] text-slate-400 tabular-nums shrink-0">
                    {new Date(item.timestamp).toLocaleTimeString('en-IN', {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                      hour12: false,
                    })}
                  </span>
                  <span className="font-semibold text-[#0F1E46]">{item.label}</span>
                  {item.injectionFenced && (
                    <span className="font-mono text-[10px] font-bold text-amber-700 shrink-0">
                      PROMPT_INJECTION_FENCED
                    </span>
                  )}
                  <span className="text-slate-600 break-words">{item.detail}</span>
                </div>
                <span className="font-mono text-[11px] text-slate-500 shrink-0">
                  {item.kind}
                </span>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
