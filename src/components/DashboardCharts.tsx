import { useMemo, useState } from 'react';
import type { Severity, WorkspaceSnapshot } from '../domain/types';

/**
 * Command Center analytics band: risk-disposition flow over time (stacked area), payment channel
 * mix (donut) and alert severity (ring + top triggered rules). Every value is counted from the
 * tenant-scoped snapshot; nothing is estimated.
 */

const BUCKETS = 16;
const FLOW = [
  { k: 'ALLOW', label: 'Allowed', color: '#38BDF8' },
  { k: 'REVIEW', label: 'Review', color: '#E5A12B' },
  { k: 'HOLD_RECOMMENDED', label: 'Hold', color: '#E53945' },
] as const;
const CHANNEL_COLORS = ['#1769E0', '#38BDF8', '#8064D8', '#10A66A', '#E5A12B', '#F97316', '#94A3B8'];
const SEVERITY: Array<{ s: Severity; color: string }> = [
  { s: 'CRITICAL', color: '#E53945' },
  { s: 'HIGH', color: '#F97316' },
  { s: 'MEDIUM', color: '#E5A12B' },
  { s: 'LOW', color: '#38BDF8' },
];

function smoothPath(pts: Array<[number, number]>): string {
  if (pts.length === 0) return '';
  let d = `M${pts[0][0]},${pts[0][1]}`;
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1];
    const [x1, y1] = pts[i];
    const cx = (x0 + x1) / 2;
    d += ` C${cx},${y0} ${cx},${y1} ${x1},${y1}`;
  }
  return d;
}

function Ring({
  parts,
  size = 92,
  stroke = 12,
  center,
  sub,
}: {
  parts: Array<{ v: number; color: string; label: string }>;
  size?: number;
  stroke?: number;
  center: string;
  sub: string;
}) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const total = parts.reduce((s, p) => s + p.v, 0);
  let acc = 0;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={parts.map((p) => `${p.label} ${p.v}`).join(', ')} className="shrink-0">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#EDF2F9" strokeWidth={stroke} />
      {total > 0 &&
        parts.map((p) => {
          if (p.v === 0) return null;
          const len = (p.v / total) * c;
          const gap = parts.filter((x) => x.v > 0).length > 1 ? 2 : 0;
          const el = (
            <circle
              key={p.label}
              cx={size / 2}
              cy={size / 2}
              r={r}
              fill="none"
              stroke={p.color}
              strokeWidth={stroke}
              strokeDasharray={`${Math.max(0, len - gap)} ${c}`}
              strokeDashoffset={-acc}
              transform={`rotate(-90 ${size / 2} ${size / 2})`}
            >
              <title>{`${p.label}: ${p.v}`}</title>
            </circle>
          );
          acc += len;
          return el;
        })}
      <text x="50%" y="47%" textAnchor="middle" className="fill-[#102B50] font-mono" fontSize="17" fontWeight="600">
        {center}
      </text>
      <text x="50%" y="64%" textAnchor="middle" className="fill-[#64748B]" fontSize="9">
        {sub}
      </text>
    </svg>
  );
}

export function DashboardCharts({ snapshot }: { snapshot: WorkspaceSnapshot }) {
  const [hover, setHover] = useState<number | null>(null);

  const flow = useMemo(() => {
    const txs = [...snapshot.transactions, ...snapshot.partnerFeedTransactions].filter((t) => !Number.isNaN(Date.parse(t.timestamp)));
    if (txs.length === 0) return null;
    const times = txs.map((t) => Date.parse(t.timestamp));
    const min = Math.min(...times);
    const max = Math.max(...times);
    const span = Math.max(1, max - min);
    const buckets = Array.from({ length: BUCKETS }, (_, i) => ({ t: min + (span * (i + 0.5)) / BUCKETS, ALLOW: 0, REVIEW: 0, HOLD_RECOMMENDED: 0 }));
    const counts = { ALLOW: 0, REVIEW: 0, HOLD_RECOMMENDED: 0 };
    for (const t of txs) {
      const idx = Math.min(BUCKETS - 1, Math.floor(((Date.parse(t.timestamp) - min) / span) * BUCKETS));
      buckets[idx][t.riskDisposition] += 1;
      counts[t.riskDisposition] += 1;
    }
    const peak = Math.max(1, ...buckets.map((b) => b.ALLOW + b.REVIEW + b.HOLD_RECOMMENDED));
    return { buckets, peak, counts, total: txs.length, min, max };
  }, [snapshot.transactions, snapshot.partnerFeedTransactions]);

  const channels = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of [...snapshot.transactions, ...snapshot.partnerFeedTransactions]) map.set(t.channel, (map.get(t.channel) ?? 0) + 1);
    const rows = [...map.entries()].sort((a, b) => b[1] - a[1]);
    const total = rows.reduce((s, [, n]) => s + n, 0);
    return { total, rows: rows.map(([channel, n], i) => ({ channel, n, pct: total ? (n / total) * 100 : 0, color: CHANNEL_COLORS[i % CHANNEL_COLORS.length] })) };
  }, [snapshot.transactions, snapshot.partnerFeedTransactions]);

  const sev = useMemo(() => {
    const counts: Record<Severity, number> = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
    const rules = new Map<string, number>();
    for (const a of snapshot.alerts) {
      counts[a.severity] += 1;
      for (const r of a.triggeredRules) rules.set(r, (rules.get(r) ?? 0) + 1);
    }
    return { counts, topRules: [...rules.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3) };
  }, [snapshot.alerts]);

  const fmtTime = (ms: number) => new Date(ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false });

  // Chart geometry (viewBox units; the SVG scales to its box).
  const W = 520;
  const H = 104;
  const PAD_L = 22;
  const PAD_B = 14;
  const plotW = W - PAD_L - 4;
  const plotH = H - PAD_B - 4;
  const xAt = (i: number) => PAD_L + (i / (BUCKETS - 1)) * plotW;
  const yAt = (v: number, peak: number) => 4 + plotH - (v / peak) * plotH;

  const layers = useMemo(() => {
    if (!flow) return [];
    const base = new Array(BUCKETS).fill(0);
    return FLOW.map((f) => {
      const lower = base.slice();
      const upper = flow.buckets.map((b, i) => (base[i] += b[f.k]));
      const top: Array<[number, number]> = upper.map((v, i) => [xAt(i), yAt(v, flow.peak)]);
      const bottom: Array<[number, number]> = lower.map((v, i): [number, number] => [xAt(i), yAt(v, flow.peak)]).reverse();
      const area = `${smoothPath(top)} L${bottom[0][0]},${bottom[0][1]} ${smoothPath(bottom).slice(1).replace(/^[^C]*/, '')} Z`;
      return { ...f, area, line: smoothPath(top) };
    });
  }, [flow]);

  const hb = flow && hover !== null ? flow.buckets[hover] : null;

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-[minmax(0,2.1fr)_minmax(0,1fr)_minmax(0,1fr)] gap-3 xl:h-full" data-testid="dashboard-charts">
      {/* Transaction risk flow */}
      <section className="vyze-card px-4 py-3 min-w-0 md:col-span-2 xl:col-span-1 flex flex-col" aria-label="Transaction risk flow">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-[12.5px] font-semibold text-[#102B50]">Transaction risk flow</h3>
            <p className="text-[10.5px] text-[#64748B] truncate">
              {flow ? `${flow.total} scored payments · ${fmtTime(flow.min)} – ${fmtTime(flow.max)} IST` : 'No payments in scope'}
            </p>
          </div>
          {flow && (
            <div className="flex gap-3 text-[10.5px] shrink-0">
              {FLOW.map((f) => (
                <span key={f.k} className="inline-flex items-center gap-1.5 text-[#475569]">
                  <span className="w-2 h-2 rounded-sm" style={{ background: f.color }} />
                  {f.label} <b className="font-mono text-[#102B50]">{flow.counts[f.k]}</b>
                </span>
              ))}
            </div>
          )}
        </div>
        {flow && (
          <div className="relative flex-1 min-h-[96px] mt-1">
            <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="absolute inset-0 w-full h-full" onMouseLeave={() => setHover(null)} role="img" aria-label="Stacked area chart of allowed, review and hold payments over time">
              <defs>
                {FLOW.map((f) => (
                  <linearGradient key={f.k} id={`grad-${f.k}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={f.color} stopOpacity="0.55" />
                    <stop offset="100%" stopColor={f.color} stopOpacity="0.08" />
                  </linearGradient>
                ))}
              </defs>
              {[0.25, 0.5, 0.75, 1].map((g) => (
                <line key={g} x1={PAD_L} x2={W - 4} y1={yAt(flow.peak * g, flow.peak)} y2={yAt(flow.peak * g, flow.peak)} stroke="#EDF2F9" strokeWidth="1" vectorEffect="non-scaling-stroke" />
              ))}
              {layers.map((l) => (
                <g key={l.k}>
                  <path d={l.area} fill={`url(#grad-${l.k})`} />
                  <path d={l.line} fill="none" stroke={l.color} strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
                </g>
              ))}
              {hover !== null && <line x1={xAt(hover)} x2={xAt(hover)} y1={4} y2={4 + plotH} stroke="#102B50" strokeOpacity="0.35" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />}
              {flow.buckets.map((_, i) => (
                <rect key={i} x={xAt(i) - plotW / BUCKETS / 2} y={0} width={plotW / BUCKETS} height={H} fill="transparent" onMouseEnter={() => setHover(i)} />
              ))}
            </svg>
            <span className="absolute left-0 top-0 font-mono text-[9px] text-[#94A3B8]">{flow.peak}</span>
            <div className="absolute left-[4%] right-0 -bottom-0.5 flex justify-between font-mono text-[9px] text-[#94A3B8] pointer-events-none">
              <span>{fmtTime(flow.buckets[0].t)}</span>
              <span>{fmtTime(flow.buckets[Math.floor(BUCKETS / 2)].t)}</span>
              <span>{fmtTime(flow.buckets[BUCKETS - 1].t)}</span>
            </div>
            {hb && hover !== null && (
              <div
                className="pointer-events-none absolute top-0 z-10 rounded-lg border border-[#E2EAF4] bg-white/95 px-2.5 py-1.5 text-[10.5px] shadow-sm"
                style={{ left: `calc(${(xAt(hover) / W) * 100}% ${hover > BUCKETS / 2 ? '- 128px' : '+ 8px'})` }}
              >
                <div className="font-mono text-[#64748B]">{fmtTime(hb.t)}</div>
                {FLOW.map((f) => (
                  <div key={f.k} className="flex items-center justify-between gap-3">
                    <span className="inline-flex items-center gap-1"><span className="w-1.5 h-1.5 rounded-full" style={{ background: f.color }} />{f.label}</span>
                    <b className="font-mono text-[#102B50]">{hb[f.k]}</b>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Channel mix */}
      <section className="vyze-card px-4 py-3 min-w-0 flex flex-col" aria-label="Payment channel mix">
        <h3 className="text-[12.5px] font-semibold text-[#102B50]">Channel mix</h3>
        <p className="text-[10.5px] text-[#64748B]">Payments by rail</p>
        <div className="flex-1 flex items-center gap-3 mt-1 min-h-0">
          <Ring parts={channels.rows.map((r) => ({ v: r.n, color: r.color, label: r.channel }))} center={String(channels.total)} sub="payments" size={86} stroke={11} />
          <ul className="flex-1 min-w-0 space-y-1">
            {channels.rows.slice(0, 5).map((r) => (
              <li key={r.channel} className="flex items-center gap-1.5 text-[10.5px]">
                <span className="w-2 h-2 rounded-sm shrink-0" style={{ background: r.color }} />
                <span className="truncate font-medium text-[#102B50]">{r.channel}</span>
                <span className="ml-auto font-mono text-[#64748B]">{r.n}</span>
                <span className="w-9 text-right font-mono text-[#102B50]">{r.pct.toFixed(0)}%</span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      {/* Alert severity */}
      <section className="vyze-card px-4 py-3 min-w-0 flex flex-col" aria-label="Alerts by severity">
        <h3 className="text-[12.5px] font-semibold text-[#102B50]">Alerts by severity</h3>
        <p className="text-[10.5px] text-[#64748B]">{snapshot.alerts.length} triggered in scope</p>
        <div className="flex-1 flex items-center gap-3 mt-1 min-h-0">
          <Ring parts={SEVERITY.map((x) => ({ v: sev.counts[x.s], color: x.color, label: x.s }))} center={String(snapshot.alerts.length)} sub="alerts" size={86} stroke={11} />
          <div className="flex-1 min-w-0 space-y-1">
            {SEVERITY.map((x) => (
              <div key={x.s} className="flex items-center gap-1.5 text-[10.5px]">
                <span className="w-2 h-2 rounded-sm shrink-0" style={{ background: x.color }} />
                <span className="text-[#475569]">{x.s[0] + x.s.slice(1).toLowerCase()}</span>
                <span className="ml-auto font-mono font-semibold text-[#102B50]">{sev.counts[x.s]}</span>
              </div>
            ))}
            {sev.topRules[0] && (
              <div className="pt-1 mt-1 border-t border-[#EEF2F8] text-[9.5px] text-[#64748B] truncate" title={sev.topRules.map(([r, n]) => `${r} ×${n}`).join(', ')}>
                Top rule <span className="font-mono text-[#102B50]">{sev.topRules[0][0]}</span> ×{sev.topRules[0][1]}
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
