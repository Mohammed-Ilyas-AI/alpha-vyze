import { useMemo } from 'react';
import type { Severity, WorkspaceSnapshot } from '../domain/types';

/**
 * Command Center graphs: risk-scored transaction flow over time, channel mix and alert severity.
 * Plain SVG/CSS (no chart library); every number is derived from the live snapshot.
 */

const BUCKETS = 12;
const DISPOSITION_COLORS = { ALLOW: '#38BDF8', REVIEW: '#F59E0B', HOLD_RECOMMENDED: '#E53945' } as const;
const SEVERITY_ORDER: Severity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
const SEVERITY_COLORS: Record<Severity, string> = {
  CRITICAL: '#E53945',
  HIGH: '#F97316',
  MEDIUM: '#F59E0B',
  LOW: '#38BDF8',
};

export function DashboardCharts({ snapshot }: { snapshot: WorkspaceSnapshot }) {
  const flow = useMemo(() => {
    const txs = [...snapshot.transactions, ...snapshot.partnerFeedTransactions].filter((t) => !Number.isNaN(Date.parse(t.timestamp)));
    if (txs.length === 0) return null;
    const times = txs.map((t) => Date.parse(t.timestamp));
    const min = Math.min(...times);
    const max = Math.max(...times);
    const span = Math.max(1, max - min);
    const buckets = Array.from({ length: BUCKETS }, () => ({ ALLOW: 0, REVIEW: 0, HOLD_RECOMMENDED: 0 }));
    for (const t of txs) {
      const idx = Math.min(BUCKETS - 1, Math.floor(((Date.parse(t.timestamp) - min) / span) * BUCKETS));
      buckets[idx][t.riskDisposition] += 1;
    }
    const peak = Math.max(1, ...buckets.map((b) => b.ALLOW + b.REVIEW + b.HOLD_RECOMMENDED));
    const fmt = (ms: number) => new Date(ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    const counts = { ALLOW: 0, REVIEW: 0, HOLD_RECOMMENDED: 0 };
    for (const t of txs) counts[t.riskDisposition] += 1;
    return { buckets, peak, from: fmt(min), to: fmt(max), counts, total: txs.length };
  }, [snapshot.transactions, snapshot.partnerFeedTransactions]);

  const channels = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of [...snapshot.transactions, ...snapshot.partnerFeedTransactions]) {
      map.set(t.channel, (map.get(t.channel) ?? 0) + 1);
    }
    const rows = [...map.entries()].sort((a, b) => b[1] - a[1]);
    const total = rows.reduce((s, [, n]) => s + n, 0) || 1;
    return rows.map(([channel, n]) => ({ channel, n, pct: Math.round((n / total) * 100) }));
  }, [snapshot.transactions, snapshot.partnerFeedTransactions]);

  const severities = useMemo(() => {
    const counts: Record<Severity, number> = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
    for (const a of snapshot.alerts) counts[a.severity] += 1;
    const peak = Math.max(1, ...Object.values(counts));
    return SEVERITY_ORDER.map((s) => ({ severity: s, n: counts[s], pct: (counts[s] / peak) * 100 }));
  }, [snapshot.alerts]);

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)] gap-3.5" data-testid="dashboard-charts">
      {/* Transaction risk flow */}
      <section className="vyze-card p-4 min-w-0 md:col-span-2 xl:col-span-1" aria-label="Transaction risk flow">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-[13px] font-semibold text-[#102B50]">Transaction risk flow</h3>
            <p className="text-[11px] text-[#64748B]">
              {flow ? `${flow.total} payments · ${flow.from} – ${flow.to}` : 'No payments in scope'}
            </p>
          </div>
          {flow && (
            <div className="flex flex-wrap justify-end gap-x-3 gap-y-1 text-[10.5px] text-[#475569]">
              <Legend color={DISPOSITION_COLORS.ALLOW} label={`Allowed ${flow.counts.ALLOW}`} />
              <Legend color={DISPOSITION_COLORS.REVIEW} label={`Review ${flow.counts.REVIEW}`} />
              <Legend color={DISPOSITION_COLORS.HOLD_RECOMMENDED} label={`Hold ${flow.counts.HOLD_RECOMMENDED}`} />
            </div>
          )}
        </div>
        {flow && (
          <div className="mt-3 h-[120px] flex items-end gap-1.5" role="img" aria-label="Stacked bars of allowed, review and hold payments over time">
            {flow.buckets.map((b, i) => {
              const total = b.ALLOW + b.REVIEW + b.HOLD_RECOMMENDED;
              return (
                <div key={i} className="flex-1 h-full flex flex-col justify-end rounded-t-md overflow-hidden bg-[#F4F7FC]" title={`${total} payments`}>
                  {(['HOLD_RECOMMENDED', 'REVIEW', 'ALLOW'] as const).map((k) =>
                    b[k] > 0 ? (
                      <div key={k} style={{ height: `${(b[k] / flow.peak) * 100}%`, background: DISPOSITION_COLORS[k] }} />
                    ) : null
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Channel mix */}
      <section className="vyze-card p-4 min-w-0" aria-label="Payment channel mix">
        <h3 className="text-[13px] font-semibold text-[#102B50]">Channel mix</h3>
        <p className="text-[11px] text-[#64748B]">Share of payments by rail</p>
        <ul className="mt-3 space-y-2">
          {channels.map((c) => (
            <li key={c.channel} className="text-[11px]">
              <div className="flex justify-between text-[#475569]">
                <span className="font-medium text-[#102B50]">{c.channel}</span>
                <span className="font-mono">{c.pct}%</span>
              </div>
              <div className="mt-1 h-1.5 rounded-full bg-[#EDF2F9] overflow-hidden">
                <div className="h-full rounded-full bg-gradient-to-r from-[#1769E0] to-[#38BDF8]" style={{ width: `${c.pct}%` }} />
              </div>
            </li>
          ))}
        </ul>
      </section>

      {/* Alert severity */}
      <section className="vyze-card p-4 min-w-0" aria-label="Alerts by severity">
        <h3 className="text-[13px] font-semibold text-[#102B50]">Alerts by severity</h3>
        <p className="text-[11px] text-[#64748B]">{snapshot.alerts.length} triggered in scope</p>
        <ul className="mt-3 space-y-2">
          {severities.map((s) => (
            <li key={s.severity} className="flex items-center gap-2 text-[11px]">
              <span className="w-16 font-medium text-[#475569]">{s.severity}</span>
              <div className="flex-1 h-2 rounded-full bg-[#EDF2F9] overflow-hidden">
                <div className="h-full rounded-full" style={{ width: `${s.pct}%`, background: SEVERITY_COLORS[s.severity] }} />
              </div>
              <span className="w-5 text-right font-mono text-[#102B50]">{s.n}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

function Legend({ color, label }: { color: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <span className="w-2 h-2 rounded-sm" style={{ background: color }} />
      {label}
    </span>
  );
}
