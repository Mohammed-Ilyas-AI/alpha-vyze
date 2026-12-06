import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { Activity, FolderOpen, PieChart, ShieldAlert, Siren } from 'lucide-react';
import type { CaseRecord, Severity, WorkspaceSnapshot } from '../domain/types';
import { formatCompactINR, formatINR } from '../domain/types';
import { Shell, Shimmer, fmt, useBoot, useTween } from './CommandMetricCards';

/** Bottom row of the Command Center: five compact cards, one main number each, detail on hover. */

const RAIL_COLORS: Record<string, string> = { UPI: '#1769E0', IMPS: '#8064D8', NEFT: '#10A66A', CARD: '#E5A12B', RTGS: '#38BDF8' };
const SEV_LAYERS: Array<{ s: Severity; c: string; side: string; l: string }> = [
  { s: 'CRITICAL', c: '#E53945', side: '#B42330', l: 'Critical' },
  { s: 'HIGH', c: '#F97316', side: '#C2570C', l: 'High' },
  { s: 'MEDIUM', c: '#F5B82E', side: '#C48D12', l: 'Medium' },
  { s: 'LOW', c: '#38BDF8', side: '#1C8FC4', l: 'Low' },
];

function Icon({ bg, fg, children }: { bg: string; fg: string; children: ReactNode }) {
  return (
    <span className="grid h-7 w-7 place-items-center rounded-lg" style={{ background: bg, color: fg }}>
      {children}
    </span>
  );
}
function Value({ booted, v, suffix }: { booted: boolean; v: number; suffix?: ReactNode }) {
  return booted ? (
    <div className="flex items-baseline gap-1.5">
      <span className="font-mono text-[22px] leading-none font-semibold tabular-nums text-[#102B50]">{fmt(v)}</span>
      {suffix && <span className="text-[10.5px] text-[#64748B]">{suffix}</span>}
    </div>
  ) : (
    <Shimmer w="w-14" />
  );
}
function Tip({ x, y, children }: { x: number; y: number; children: ReactNode }) {
  return (
    <span className="pointer-events-none absolute z-20 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded-md bg-[#0F1E33] px-2 py-1 text-[10.5px] font-medium text-white shadow-lg" style={{ left: x, top: y - 6 }}>
      {children}
    </span>
  );
}

/** Smooth stacked area: allowed (blue), review (amber), hold (red), with hover crosshair. */
function RiskArea({ buckets, booted }: { buckets: Array<{ t: number; allow: number; review: number; hold: number }>; booted: boolean }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 150;
  const H = 46;
  const max = Math.max(1, ...buckets.map((b) => b.allow + b.review + b.hold));
  const x = (i: number) => (i / Math.max(1, buckets.length - 1)) * W;
  const y = (v: number) => H - 2 - (v / max) * (H - 6);
  const path = (vals: number[]) => {
    const pts = vals.map((v, i) => [x(i), y(v)]);
    let d = `M${pts[0][0]},${pts[0][1]}`;
    for (let i = 1; i < pts.length; i++) {
      const [x0, y0] = pts[i - 1];
      const [x1, y1] = pts[i];
      const cx = (x0 + x1) / 2;
      d += ` C${cx},${y0} ${cx},${y1} ${x1},${y1}`;
    }
    return d;
  };
  const tot = buckets.map((b) => b.allow + b.review + b.hold);
  const flagged = buckets.map((b) => b.review + b.hold);
  const holds = buckets.map((b) => b.hold);
  const area = (vals: number[]) => `${path(vals)} L${W},${H} L0,${H} Z`;
  const hb = hover !== null ? buckets[hover] : null;
  return (
    <div className="relative shrink-0" onMouseLeave={() => setHover(null)}>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-[46px] w-[150px]"
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          setHover(Math.max(0, Math.min(buckets.length - 1, Math.round(((e.clientX - r.left) / r.width) * (buckets.length - 1)))));
        }}
        role="img"
        aria-label="Transaction risk flow over time"
      >
        <defs>
          <linearGradient id="ra-all" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#1769E0" stopOpacity=".32" />
            <stop offset="1" stopColor="#1769E0" stopOpacity="0" />
          </linearGradient>
          <linearGradient id="ra-flag" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#F5B82E" stopOpacity=".55" />
            <stop offset="1" stopColor="#F5B82E" stopOpacity=".05" />
          </linearGradient>
          <linearGradient id="ra-hold" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#E53945" stopOpacity=".75" />
            <stop offset="1" stopColor="#E53945" stopOpacity=".1" />
          </linearGradient>
          <clipPath id="ra-reveal">
            <rect x="0" y="0" height={H} width={booted ? W : 0} style={{ transition: 'width 1.2s ease-out' }} />
          </clipPath>
        </defs>
        <g clipPath="url(#ra-reveal)">
          <path d={area(tot)} fill="url(#ra-all)" />
          <path d={path(tot)} fill="none" stroke="#1769E0" strokeWidth="1.6" />
          <path d={area(flagged)} fill="url(#ra-flag)" />
          <path d={area(holds)} fill="url(#ra-hold)" />
          <path d={path(holds)} fill="none" stroke="#E53945" strokeWidth="1.2" />
        </g>
        {hover !== null && (
          <>
            <line x1={x(hover)} x2={x(hover)} y1="0" y2={H} stroke="#94A3B8" strokeDasharray="2 2" />
            <circle cx={x(hover)} cy={y(tot[hover])} r="2.6" fill="#1769E0" stroke="#fff" />
          </>
        )}
      </svg>
      {hb && hover !== null && (
        <Tip x={(hover / Math.max(1, buckets.length - 1)) * 150} y={0}>
          {new Date(hb.t).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false })} · {hb.allow} allow · {hb.review} review · {hb.hold} hold
        </Tip>
      )}
    </div>
  );
}

/** Four-layer 3D pyramid, critical at the apex. */
function SeverityPyramid({ counts, booted }: { counts: Record<Severity, number>; booted: boolean }) {
  const [hover, setHover] = useState<number | null>(null);
  const total = Math.max(1, Object.values(counts).reduce((s, n) => s + n, 0));
  const W = 72;
  const H = 50;
  const cx = W / 2 - 4;
  const layerH = H / 4;
  return (
    <div className="relative shrink-0" onMouseLeave={() => setHover(null)}>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-[60px] w-[88px]" role="img" aria-label="Alerts by severity pyramid">
        {SEV_LAYERS.map((L, i) => {
          const topHalf = (i / 4) * (W / 2 - 6);
          const botHalf = ((i + 1) / 4) * (W / 2 - 6);
          const y0 = i * layerH + (i ? 1 : 0);
          const y1 = (i + 1) * layerH;
          const front = `${cx - topHalf},${y0} ${cx + topHalf},${y0} ${cx + botHalf},${y1} ${cx - botHalf},${y1}`;
          const side = `${cx + topHalf},${y0} ${cx + topHalf + 4 + i},${y0 - 1} ${cx + botHalf + 5 + i},${y1 - 2} ${cx + botHalf},${y1}`;
          const active = counts[L.s] > 0;
          return (
            <g
              key={L.s}
              onMouseEnter={() => setHover(i)}
              style={{ opacity: booted ? (active ? 1 : 0.35) : 0, transform: booted ? 'none' : 'translateY(-6px)', transition: `all .5s ${0.1 * (3 - i)}s ease-out`, cursor: 'default' }}
            >
              <polygon points={side} fill={L.side} />
              <polygon points={front} fill={L.c} stroke={hover === i ? '#0F1E33' : 'none'} strokeWidth="0.8" />
            </g>
          );
        })}
      </svg>
      {hover !== null && (
        <Tip x={36} y={hover * 12.5}>
          {SEV_LAYERS[hover].l}: {counts[SEV_LAYERS[hover].s]} ({Math.round((counts[SEV_LAYERS[hover].s] / total) * 100)}%)
        </Tip>
      )}
    </div>
  );
}

/** Pie chart with hover values per rail. */
function RailPie({ rails, total, booted }: { rails: Array<[string, number]>; total: number; booted: boolean }) {
  const [hover, setHover] = useState<number | null>(null);
  const R = 22;
  let acc = 0;
  return (
    <div className="relative shrink-0" onMouseLeave={() => setHover(null)}>
      <svg viewBox="0 0 50 50" className="h-[60px] w-[60px]" role="img" aria-label="Channel mix">
        {rails.map(([r, n], i) => {
          const a0 = (acc / Math.max(1, total)) * Math.PI * 2 - Math.PI / 2;
          acc += n;
          const a1 = (acc / Math.max(1, total)) * Math.PI * 2 - Math.PI / 2;
          const large = a1 - a0 > Math.PI ? 1 : 0;
          const mid = (a0 + a1) / 2;
          const pop = hover === i ? 2 : 0;
          const ox = Math.cos(mid) * pop;
          const oy = Math.sin(mid) * pop;
          const d =
            rails.length === 1
              ? `M25,3 A22,22 0 1 1 24.99,3 Z`
              : `M${25 + ox},${25 + oy} L${25 + ox + R * Math.cos(a0)},${25 + oy + R * Math.sin(a0)} A${R},${R} 0 ${large} 1 ${25 + ox + R * Math.cos(a1)},${25 + oy + R * Math.sin(a1)} Z`;
          return (
            <path
              key={r}
              d={d}
              fill={RAIL_COLORS[r] ?? '#94A3B8'}
              stroke="#fff"
              strokeWidth="1"
              onMouseEnter={() => setHover(i)}
              style={{ transformOrigin: '25px 25px', transform: booted ? 'scale(1)' : 'scale(0)', transition: `transform .6s ${i * 0.08}s cubic-bezier(.2,.9,.3,1.2)` }}
            />
          );
        })}
        <circle cx="25" cy="25" r="9" fill="#fff" />
      </svg>
      {hover !== null && rails[hover] && (
        <Tip x={25} y={0}>
          {rails[hover][0]} · {rails[hover][1]} payments · {Math.round((rails[hover][1] / Math.max(1, total)) * 100)}%
        </Tip>
      )}
    </div>
  );
}

function caseOutcome(c: CaseRecord, snapshot: WorkspaceSnapshot): { label: string; tone: string } {
  const held = snapshot.receipts.some((r) => r.caseId === c.id && r.status === 'ACKNOWLEDGED');
  if (held) return { label: 'Held', tone: 'text-[#0B7A50]' };
  const pending = snapshot.actions.some((a) => a.caseId === c.id && (a.status === 'APPROVAL_REQUIRED' || a.status === 'PROPOSED'));
  if (pending) return { label: 'Awaiting approval', tone: 'text-[#B45309]' };
  if (c.disposition === 'HOLD_RECOMMENDED') return { label: 'Hold advised', tone: 'text-[#C62835]' };
  if (c.status === 'ESCALATED') return { label: 'Escalated', tone: 'text-[#C62835]' };
  if (c.status === 'AWAITING_CUSTOMER') return { label: 'Customer check', tone: 'text-[#B45309]' };
  return { label: 'Investigating', tone: 'text-[#1769E0]' };
}
const shortType = (title: string) => title.replace(/\b(Pattern|Suspected|Confirmed|Session)\b/gi, '').trim().split(/\s+/).slice(0, 2).join(' ');

export function DashboardCountCards({ snapshot }: { snapshot: WorkspaceSnapshot }) {
  const txs = useMemo(() => [...snapshot.transactions, ...snapshot.partnerFeedTransactions], [snapshot.transactions, snapshot.partnerFeedTransactions]);

  const buckets = useMemo(() => {
    const times = txs.map((t) => Date.parse(t.timestamp)).filter((n) => !Number.isNaN(n));
    const tMin = Math.min(...times);
    const tMax = Math.max(...times);
    const N = 16;
    const out = Array.from({ length: N }, (_, i) => ({ t: tMin + ((tMax - tMin) * (i + 0.5)) / N, allow: 0, review: 0, hold: 0 }));
    for (const t of txs) {
      const ts = Date.parse(t.timestamp);
      if (Number.isNaN(ts)) continue;
      const k = tMax > tMin ? Math.min(N - 1, Math.floor(((ts - tMin) / (tMax - tMin)) * N)) : 0;
      if (t.riskDisposition === 'ALLOW') out[k].allow += 1;
      else if (t.riskDisposition === 'REVIEW') out[k].review += 1;
      else out[k].hold += 1;
    }
    return out;
  }, [txs]);

  const sev: Record<Severity, number> = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
  for (const a of snapshot.alerts) sev[a.severity] += 1;

  const rails = useMemo(() => {
    const m = new Map<string, number>();
    for (const t of txs) m.set(t.channel, (m.get(t.channel) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [txs]);

  const open = useMemo(() => {
    const rank: Record<string, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
    return snapshot.cases.filter((c) => c.status !== 'CLOSED' && c.status !== 'RESOLVED').sort((a, b) => rank[a.severity] - rank[b.severity]);
  }, [snapshot.cases]);

  // Trigger feed: flagged transactions (hold / review), newest first, looped as a running ticker.
  const triggers = useMemo(
    () =>
      txs
        .filter((t) => t.riskDisposition !== 'ALLOW')
        .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
        .slice(0, 12),
    [txs]
  );
  const holds = triggers.filter((t) => t.riskDisposition === 'HOLD_RECOMMENDED').length;
  // Live trigger count = alerts whose case is still open: rises on a new trigger, falls when a case closes.
  const openAlerts = snapshot.alerts.filter((a) => {
    const c = snapshot.cases.find((k) => k.id === a.caseId);
    return !c || (c.status !== 'CLOSED' && c.status !== 'RESOLVED');
  });
  const flaggedTotal = openAlerts.length;
  const alertForTx = (t: { tenantId: string; accountId: string }) =>
    snapshot.alerts.find((a) => a.tenantId === t.tenantId && a.accountId === t.accountId)?.id;

  const b1 = useBoot(500);
  const b2 = useBoot(650);
  const b3 = useBoot(800);
  const b4 = useBoot(950);
  const b5 = useBoot(1100);
  const v1 = useTween(txs.length, b1);
  const v2 = useTween(snapshot.alerts.length, b2);
  const v3 = useTween(txs.length, b3);
  const v4 = useTween(open.length, b4);
  const v5 = useTween(flaggedTotal, b5);

  return (
    <section aria-label="Command Center counts" data-testid="dashboard-count-cards" className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3">
      <style>{`@keyframes vz-ticker { from { transform: translateY(0) } to { transform: translateY(-50%) } }`}</style>

      <Shell testId="count-risk-flow" delay={0} label="Transaction Risk Flow" icon={<Icon bg="#EFF5FF" fg="#1769E0"><Activity className="h-4 w-4" aria-hidden="true" /></Icon>}>
        <div className="flex items-end justify-between gap-2">
          <Value booted={b1} v={v1} suffix="scored" />
          <RiskArea buckets={buckets} booted={b1} />
        </div>
      </Shell>

      <Shell testId="count-alerts-severity" delay={60} label="Alerts by Severity" icon={<Icon bg="#FDECEE" fg="#E53945"><ShieldAlert className="h-4 w-4" aria-hidden="true" /></Icon>}>
        <div className="flex items-end justify-between gap-2">
          <Value booted={b2} v={v2} suffix="alerts" />
          <SeverityPyramid counts={sev} booted={b2} />
        </div>
      </Shell>

      <Shell testId="count-channel-mix" delay={120} label="Channel Mix" icon={<Icon bg="#F3F0FC" fg="#8064D8"><PieChart className="h-4 w-4" aria-hidden="true" /></Icon>}>
        <div className="flex items-end justify-between gap-2">
          <Value booted={b3} v={v3} suffix="payments" />
          <RailPie rails={rails} total={txs.length} booted={b3} />
        </div>
      </Shell>

      <Shell
        testId="count-priority-cases"
        delay={180}
        label="Priority Cases"
        icon={<Icon bg="#FFF4E5" fg="#D97706"><FolderOpen className="h-4 w-4" aria-hidden="true" /></Icon>}
        tag={<span className="font-mono text-[18px] font-semibold leading-none tabular-nums text-[#102B50]">{b4 ? fmt(v4) : ''}</span>}
      >
        {b4 ? (
          <div className="flex flex-col gap-0.5">
            {open.slice(0, 3).map((c) => {
              const p = c.severity === 'CRITICAL' ? 'P0' : c.severity === 'HIGH' ? 'P1' : 'P2';
              const o = caseOutcome(c, snapshot);
              return (
                <div key={c.id} className="flex items-center gap-1.5 text-[10.5px]" title={`${c.title} · ${formatINR(c.totalObservedExposure)}`} style={{ animation: 'vz-fade-up .4s both' }}>
                  <span className={`rounded px-1 font-mono text-[9.5px] font-semibold ${p === 'P0' ? 'bg-[#FDECEE] text-[#C62835]' : p === 'P1' ? 'bg-[#FFF4E5] text-[#B45309]' : 'bg-[#EFF5FF] text-[#1769E0]'}`}>{p}</span>
                  <span className="whitespace-nowrap font-mono font-semibold text-[#102B50]">{c.displayCode}</span>
                  <span className="min-w-0 truncate text-[#64748B]">{shortType(c.title)}</span>
                  <span className={`ml-auto shrink-0 whitespace-nowrap font-semibold ${o.tone}`}>{o.label}</span>
                </div>
              );
            })}
            {open.length === 0 && <span className="text-[10.5px] text-[#64748B]">No open cases</span>}
          </div>
        ) : (
          <Shimmer w="w-full" h="h-8" />
        )}
      </Shell>

      <Shell
        testId="count-triggers"
        delay={240}
        label="Transaction Triggers"
        icon={<Icon bg="#FDECEE" fg="#E53945"><Siren className="vz-anim h-4 w-4" style={{ animation: flaggedTotal ? 'vz-bolt 2.4s infinite' : undefined }} aria-hidden="true" /></Icon>}
        tag={<span className="font-mono text-[18px] font-semibold leading-none tabular-nums text-[#102B50]">{b5 ? fmt(v5) : ''}</span>}
      >
        <div className="relative h-[38px] overflow-hidden [mask-image:linear-gradient(to_bottom,transparent,black_20%,black_80%,transparent)]" aria-label={`${flaggedTotal} open triggered alerts, ${holds} holds in the latest ${triggers.length}`}>
          {triggers.length > 0 ? (
            <div className="vz-anim" style={{ animation: `vz-ticker ${Math.max(8, triggers.length * 1.6)}s linear infinite` }}>
              {[...triggers, ...triggers].map((t, i) => (
                <div key={`${t.id}-${i}`} className="flex h-[19px] items-center gap-1.5 text-[10.5px]">
                  <span className={`h-1.5 w-1.5 rounded-full ${t.riskDisposition === 'HOLD_RECOMMENDED' ? 'bg-[#E53945]' : 'bg-[#F5B82E]'}`} />
                  <span className="shrink-0 font-mono font-semibold text-[#102B50]">{alertForTx(t) ?? '—'}</span>
                  <span className="min-w-0 truncate font-mono text-[#64748B]">{t.id.replace('TXN-', '')}</span>
                  <span className="shrink-0 font-mono text-[#64748B]">{formatCompactINR(t.amount)}</span>
                  <span className={`ml-auto shrink-0 font-mono text-[9.5px] font-semibold ${t.riskDisposition === 'HOLD_RECOMMENDED' ? 'text-[#C62835]' : 'text-[#B45309]'}`}>
                    {t.riskDisposition === 'HOLD_RECOMMENDED' ? 'HOLD' : 'REVIEW'}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <span className="text-[10.5px] text-[#64748B]">No triggers in scope</span>
          )}
        </div>
      </Shell>
    </section>
  );
}
