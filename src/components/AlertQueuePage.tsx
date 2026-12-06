import { useMemo, useState } from 'react';
import { ArrowRight, BellRing } from 'lucide-react';
import type { AlertRecord, Severity, WorkspaceSnapshot } from '../domain/types';
import { formatINR } from '../domain/types';
import { SeverityBadge } from './InvestigateSurface';

const SEVERITY_RANK: Record<Severity, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };

/** Page 03 — Alert & Event Queue. Every row is a real triggered alert from the snapshot. */
export function AlertQueuePage({
  snapshot,
  onOpenCase,
}: {
  snapshot: WorkspaceSnapshot;
  onOpenCase: (caseId: string) => void;
}) {
  const [severity, setSeverity] = useState<'ALL' | Severity>('ALL');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const rows = useMemo(
    () =>
      snapshot.alerts
        .filter((a) => severity === 'ALL' || a.severity === severity)
        .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.createdAt.localeCompare(a.createdAt)),
    [snapshot.alerts, severity]
  );
  const selected: AlertRecord | undefined = rows.find((a) => a.id === selectedId) ?? rows[0];

  return (
    <div className="space-y-5" data-testid="page-alert-queue">
      <header>
        <div className="text-[11px] font-mono font-semibold tracking-wide text-[#1769E0]">OBSERVE · 03</div>
        <h1 className="font-display text-xl font-bold text-[#102B50] mt-0.5">Alert &amp; Event Queue</h1>
        <p className="text-xs text-[#64748B] mt-1 max-w-2xl">
          Alerts raised by the bank&apos;s deterministic rules, most severe first. Open one to continue in its case.
        </p>
      </header>

      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_380px] gap-4 items-start">
        <section className="vyze-card overflow-hidden min-w-0">
          <div className="px-4 py-3 border-b border-[#E2EAF4] flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[13px] font-semibold text-[#102B50]">Triggered alerts ({rows.length})</h2>
            <div role="tablist" aria-label="Severity filter" className="inline-flex rounded-lg border border-[#E2EAF4] bg-[#F4F7FC] p-0.5">
              {(['ALL', 'CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const).map((f) => (
                <button
                  key={f}
                  role="tab"
                  type="button"
                  aria-selected={severity === f}
                  onClick={() => setSeverity(f)}
                  className={`px-2.5 py-1 text-[11px] font-semibold rounded-md ${severity === f ? 'bg-white text-[#1769E0] shadow-xs' : 'text-[#64748B]'}`}
                >
                  {f === 'ALL' ? 'All' : f[0] + f.slice(1).toLowerCase()}
                </button>
              ))}
            </div>
          </div>
          {rows.length === 0 ? (
            <p className="px-4 py-10 text-center text-xs text-[#64748B]">
              No alerts in scope. Run a scenario in the Scenario Lab to generate rule-triggered alerts.
            </p>
          ) : (
            <ul className="divide-y divide-[#EEF2F8] max-h-[calc(100vh-280px)] overflow-y-auto">
              {rows.map((a) => (
                <li key={a.id}>
                  <button
                    type="button"
                    onClick={() => setSelectedId(a.id)}
                    aria-current={selected?.id === a.id}
                    className={`w-full text-left px-4 py-3 grid grid-cols-[auto_minmax(0,1fr)_auto] gap-3 items-start ${selected?.id === a.id ? 'bg-[#F4F8FF]' : 'hover:bg-[#F8FBFF]'}`}
                  >
                    <SeverityBadge severity={a.severity} />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-[#102B50] truncate">{a.title}</div>
                      <div className="text-[11px] text-[#64748B] truncate">
                        <span className="font-mono">{a.maskedAccount}</span> · {a.intentCount} transfer intents · {formatINR(a.windowOutflow)} in window
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="font-mono text-[10.5px] text-[#64748B]">
                        {new Date(a.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false })}
                      </div>
                      <div className={`font-mono text-[10px] ${a.acknowledged ? 'text-[#10A66A]' : 'text-[#A16207]'}`}>
                        {a.acknowledged ? 'ACKNOWLEDGED' : 'NEW'}
                      </div>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {selected && (
          <aside className="vyze-card p-4 space-y-3 xl:sticky xl:top-4" aria-label="Alert details">
            <div className="flex items-center gap-2">
              <BellRing className="w-4 h-4 text-[#1769E0]" aria-hidden="true" />
              <span className="font-mono text-[11px] text-[#64748B]">{selected.id}</span>
            </div>
            <h2 className="text-sm font-semibold text-[#102B50]">{selected.title}</h2>
            <p className="text-xs leading-relaxed text-[#334155]">{selected.summary}</p>
            <dl className="grid grid-cols-2 gap-2 text-[11px]">
              <div><dt className="text-[#64748B]">Severity</dt><dd className="mt-0.5"><SeverityBadge severity={selected.severity} /></dd></div>
              <div><dt className="text-[#64748B]">Disposition</dt><dd className="mt-0.5 font-mono font-semibold text-[#102B50]">{selected.disposition}</dd></div>
              <div><dt className="text-[#64748B]">Window outflow</dt><dd className="mt-0.5 font-mono tabular-nums text-[#102B50]">{formatINR(selected.windowOutflow)}</dd></div>
              <div><dt className="text-[#64748B]">Scenario</dt><dd className="mt-0.5 font-mono text-[#102B50]">{selected.scenarioCode}</dd></div>
            </dl>
            <div>
              <div className="text-[11px] text-[#64748B] mb-1">Triggered rules</div>
              <ul className="space-y-1">
                {selected.triggeredRules.map((r) => (
                  <li key={r} className="font-mono text-[11px] text-[#102B50] rounded-md bg-[#F4F7FC] border border-[#E2EAF4] px-2 py-1">{r}</li>
                ))}
              </ul>
            </div>
            <div className="text-[11px] text-[#64748B]">{selected.evidenceIds.length} linked evidence records</div>
            <button
              type="button"
              onClick={() => onOpenCase(selected.caseId)}
              className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold bg-[#1769E0] hover:bg-[#1358BF] text-white rounded-xl"
            >
              Open case in Investigation Room
              <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </aside>
        )}
      </div>
    </div>
  );
}
