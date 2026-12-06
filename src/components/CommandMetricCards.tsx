import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import { ArrowLeftRight, Building2, FolderKanban, ShieldAlert, Zap } from 'lucide-react';
import type { BankScope, Severity, WorkspaceSnapshot } from '../domain/types';
import { formatCompactINR, paiseBigInt } from '../domain/types';
import { bankColorOf, networkAt } from '../domain/syntheticNetwork';

interface CommandMetricCardsProps {
  snapshot: WorkspaceSnapshot;
  onSelectBankScope?: (scope: BankScope) => void;
}

const SEV: Array<{ s: Severity; c: string; l: string }> = [
  { s: 'CRITICAL', c: '#E53945', l: 'Critical' },
  { s: 'HIGH', c: '#F97316', l: 'High' },
  { s: 'MEDIUM', c: '#E5A12B', l: 'Medium' },
  { s: 'LOW', c: '#38BDF8', l: 'Low' },
];

export const KEYFRAMES = `
@keyframes vz-shimmer { 0% { transform: translateX(-100%) } 100% { transform: translateX(100%) } }
@keyframes vz-draw { from { stroke-dashoffset: var(--len) } to { stroke-dashoffset: 0 } }
@keyframes vz-fade-up { from { opacity: 0; transform: translateY(4px) } to { opacity: 1; transform: none } }
@keyframes vz-slide { 0%,100% { transform: translateX(-2px) } 50% { transform: translateX(2px) } }
@keyframes vz-siren { 0% { box-shadow: 0 0 0 0 rgba(229,57,69,.45) } 100% { box-shadow: 0 0 0 10px rgba(229,57,69,0) } }
@keyframes vz-sweep { to { transform: rotate(360deg) } }
@keyframes vz-ecg { from { stroke-dashoffset: 0 } to { stroke-dashoffset: -240 } }
@keyframes vz-grow { from { transform: scaleX(0) } to { transform: scaleX(1) } }
@keyframes vz-bounce { 0%,80%,100% { transform: scale(.5); opacity:.4 } 40% { transform: scale(1); opacity:1 } }
@keyframes vz-bolt { 0%,90%,100% { opacity: 1 } 93% { opacity: .35 } 96% { opacity: 1 } }
.vz-card { animation: vz-fade-up .5s ease-out both }
@media (prefers-reduced-motion: reduce) { .vz-anim, .vz-card { animation: none !important } }
`;

/** Boot delay per card so each shows its own loader before revealing data. */
export function useBoot(ms: number) {
  const [booted, setBooted] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setBooted(true), ms);
    return () => window.clearTimeout(t);
  }, [ms]);
  return booted;
}

/** Eased tween towards the latest target. */
export function useTween(target: number, enabled: boolean, duration = 900) {
  const [v, setV] = useState(0);
  const from = useRef(0);
  const cur = useRef(0);
  useEffect(() => {
    if (!enabled) return;
    from.current = cur.current;
    const start = performance.now();
    let raf = 0;
    const step = () => {
      const k = Math.min(1, (performance.now() - start) / duration);
      const e = 1 - Math.pow(1 - k, 3);
      cur.current = from.current + (target - from.current) * e;
      setV(cur.current);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, enabled, duration]);
  return v;
}

export function Shell({
  testId,
  label,
  icon,
  tag,
  children,
  onClick,
  delay,
}: {
  testId: string;
  label: string;
  icon: ReactNode;
  tag?: ReactNode;
  children: ReactNode;
  onClick?: () => void;
  delay: number;
}) {
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      data-testid={testId}
      style={{ animationDelay: `${delay}ms` }}
      className="vz-card vyze-card relative overflow-hidden px-3.5 py-2.5 flex flex-col gap-1 text-left min-w-0 hover:-translate-y-px hover:shadow-[0_8px_22px_-12px_rgba(23,105,224,0.45)] hover:border-[#C6DCF9] transition-all"
    >
      <div className="flex items-center gap-2">
        {icon}
        <span className="text-[12px] font-semibold text-[#102B50] whitespace-nowrap">{label}</span>
        {tag && <span className="ml-auto shrink-0 whitespace-nowrap">{tag}</span>}
      </div>
      {children}
    </Tag>
  );
}

export function Delta({ pct, invert = false, title }: { pct: number; invert?: boolean; title?: string }) {
  const good = invert ? pct <= 0 : pct >= 0;
  return (
    <span title={title} className={`inline-flex items-center gap-0.5 rounded-md px-1.5 py-px font-mono text-[10.5px] font-semibold ${good ? 'bg-[#E8F7F0] text-[#0B7A50]' : 'bg-[#FDECEE] text-[#C62835]'}`}>
      {pct >= 0 ? '▲' : '▼'} {Math.abs(pct).toFixed(1)}%
    </span>
  );
}

function Sparkline({ data, color, booted, id }: { data: number[]; color: string; booted: boolean; id: string }) {
  const w = 80;
  const h = 34;
  const max = Math.max(1, ...data);
  const min = Math.min(...data);
  const pts = data.map((d, i) => [(i / (data.length - 1)) * w, h - 3 - ((d - min) / Math.max(1, max - min)) * (h - 8)] as [number, number]);
  const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const last = pts[pts.length - 1];
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="h-[34px] w-[80px] shrink-0 overflow-visible" aria-hidden="true">
      <defs>
        <linearGradient id={`sg-${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor={color} stopOpacity="0.35" />
          <stop offset="1" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      {booted && (
        <>
          <path d={`${line} L${w},${h} L0,${h} Z`} fill={`url(#sg-${id})`} className="vz-anim" style={{ animation: 'vz-fade-up .8s ease-out both' }} />
          <path
            d={line}
            fill="none"
            stroke={color}
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="vz-anim"
            style={{ strokeDasharray: 400, ['--len' as string]: 400, animation: 'vz-draw 1.1s ease-out both' }}
          />
          <circle cx={last[0]} cy={last[1]} r="2.6" fill={color} />
          <circle cx={last[0]} cy={last[1]} r="2.6" fill={color} className="vz-anim origin-center animate-ping" style={{ transformBox: 'fill-box' }} />
        </>
      )}
    </svg>
  );
}

export function Shimmer({ w = 'w-24', h = 'h-6' }: { w?: string; h?: string }) {
  return (
    <span className={`relative block overflow-hidden rounded-md bg-[#EDF2F9] ${w} ${h}`}>
      <span className="vz-anim absolute inset-0 bg-gradient-to-r from-transparent via-white/80 to-transparent" style={{ animation: 'vz-shimmer 1.1s infinite' }} />
    </span>
  );
}


/** Hover tooltip rendered in a portal so card overflow and transforms never clip it. */
export function Tip({ label, children, className = '' }: { label: ReactNode; children: ReactNode; className?: string }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const show = () => {
    const r = ref.current?.getBoundingClientRect();
    if (r) setPos({ x: r.left + r.width / 2, y: r.top });
  };
  return (
    <span ref={ref} className={className} onMouseEnter={show} onMouseLeave={() => setPos(null)} onFocus={show} onBlur={() => setPos(null)}>
      {children}
      {pos &&
        createPortal(
          <div
            role="tooltip"
            className="pointer-events-none fixed z-[1000] -translate-x-1/2 -translate-y-full rounded-lg border border-[#E2EAF4] bg-white/95 px-2.5 py-1.5 text-[11px] leading-snug text-[#102B50] shadow-[0_10px_28px_-12px_rgba(16,43,80,0.45)] backdrop-blur"
            style={{ left: Math.min(window.innerWidth - 120, Math.max(120, pos.x)), top: pos.y - 6, maxWidth: 260 }}
          >
            {label}
          </div>,
          document.body
        )}
    </span>
  );
}

export const fmt = (n: number) => Math.round(n).toLocaleString('en-IN');

/** Five Command Center KPIs, each with its own loader and motion. */
export function CommandMetricCards({ snapshot, onSelectBankScope }: CommandMetricCardsProps) {
  const banks = snapshot.connectedBanks;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);
  const net = useMemo(() => networkAt(banks, now), [banks, now]);

  // Workspace (scored) figures.
  const txs = [...snapshot.transactions, ...snapshot.partnerFeedTransactions];
  let valuePaise = 0n;
  for (const t of txs) valuePaise += paiseBigInt(t.amount);
  const sevCounts: Record<Severity, number> = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
  for (const a of snapshot.alerts) sevCounts[a.severity] += 1;
  const unacked = snapshot.alerts.filter((a) => !a.acknowledged).length;
  const openCases = snapshot.cases.filter((c) => c.status !== 'CLOSED' && c.status !== 'RESOLVED');
  const exposure = openCases.reduce((acc, c) => acc + paiseBigInt(c.totalObservedExposure), 0n);
  const prio = { P0: 0, P1: 0, P2: 0 };
  for (const c of openCases) prio[c.severity === 'CRITICAL' ? 'P0' : c.severity === 'HIGH' ? 'P1' : 'P2'] += 1;
  const investigating = openCases.filter((c) => c.status === 'INVESTIGATING' || c.status === 'NEW').length;
  const awaitingApproval = snapshot.actions.filter((a) => a.status === 'APPROVAL_REQUIRED' || a.status === 'PROPOSED' || a.status === 'POLICY_EVALUATED').length;
  const approved = snapshot.actions.filter((a) => a.status === 'APPROVED' || a.status === 'AUTO_PERMITTED').length;
  const receipts = snapshot.actions.filter((a) => a.status === 'ACKNOWLEDGED' || a.status === 'REQUESTED').length;
  const pending = awaitingApproval + approved;

  const b1 = useBoot(450);
  const b2 = useBoot(650);
  const b3 = useBoot(850);
  const b4 = useBoot(1000);
  const b5 = useBoot(1150);
  const tTotal = useTween(net.totalToday, b1, 1200);
  const tAlerts = useTween(snapshot.alerts.length, b2);
  const tCases = useTween(openCases.length, b3);
  const tPending = useTween(pending, b4);
  const tBanks = useTween(banks.length, b5);
  const deltaToday = net.totalYesterdaySameTime ? ((net.totalToday - net.totalYesterdaySameTime) / net.totalYesterdaySameTime) * 100 : 0;
  const sevTotal = Math.max(1, snapshot.alerts.length);
  const invRatio = openCases.length ? investigating / openCases.length : 0;
  const actionPending = openCases.filter((c) => c.status === 'ACTION_PENDING').length;
  const pendRatio = openCases.length ? actionPending / openCases.length : 0;
  const R = 15;
  const C = 2 * Math.PI * R;

  return (
    <section aria-label="Command Center key metrics" data-testid="command-metric-cards" className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3">
      <style>{KEYFRAMES}</style>

      {/* 1. Transactions: live ticking network counter + hourly sparkline */}
      <Shell
        testId="metric-total-transactions"
        delay={0}
        label="Total Transactions"
        icon={
          <span className="grid h-7 w-7 place-items-center rounded-lg bg-[#EFF5FF] text-[#1769E0]">
            <ArrowLeftRight className="vz-anim h-4 w-4" style={{ animation: 'vz-slide 1.6s ease-in-out infinite' }} aria-hidden="true" />
          </span>
        }
      >
        <div className="flex items-end justify-between gap-2">
          <div className="min-w-0">
            {b1 ? (
              <div className="font-mono text-[22px] leading-none font-semibold tabular-nums text-[#102B50]">{fmt(tTotal)}</div>
            ) : (
              <Shimmer w="w-32" />
            )}
            <div className="mt-1 text-[10.5px] text-[#64748B] truncate" title="Network-wide count is a synthetic replay; scored transactions come from the workspace">
              {b1 && <Delta pct={deltaToday} title="vs same time yesterday (synthetic replay)" />} <span className="font-semibold text-[#A16207]">synthetic today</span> · {txs.length} scored · {formatCompactINR(valuePaise)}
            </div>
          </div>
          <Sparkline data={net.hourly} color="#1769E0" booted={b1} id="tx" />
        </div>
      </Shell>

      {/* 2. Alerts: siren + animated severity bars */}
      <Shell
        testId="metric-active-alerts"
        delay={70}
        label="Active Alerts"
        icon={
          <span
            className="vz-anim grid h-7 w-7 place-items-center rounded-lg bg-[#FDECEE] text-[#E53945]"
            style={sevCounts.CRITICAL > 0 ? { animation: 'vz-siren 1.4s ease-out infinite' } : undefined}
          >
            <ShieldAlert className="h-4 w-4" aria-hidden="true" />
          </span>
        }
        tag={
          unacked > 0 ? (
            <span className="inline-flex items-center gap-1 rounded-md bg-[#FDECEE] px-1.5 py-px font-mono text-[10.5px] font-semibold text-[#C62835]">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#E53945]" /> {unacked} new
            </span>
          ) : null
        }
      >
        <div className="flex items-end justify-between gap-3">
          <div className="min-w-0">
            {b2 ? (
              <div className="font-mono text-[24px] leading-none font-semibold tabular-nums text-[#102B50]">{fmt(tAlerts)}</div>
            ) : (
              <span className="relative grid h-6 w-6 place-items-center" aria-label="Loading alerts">
                <span className="absolute inset-0 rounded-full border border-[#FBD5D8]" />
                <span className="vz-anim absolute inset-0 rounded-full border-t-2 border-[#E53945]" style={{ animation: 'vz-sweep .8s linear infinite' }} />
              </span>
            )}
            <div className="mt-1 text-[10.5px] text-[#64748B] truncate">
              Critical {sevCounts.CRITICAL} · High {sevCounts.HIGH} · <span className="text-[#A16207]">{fmt(net.anomaliesToday)} net anomalies (synthetic)</span>
            </div>
          </div>
          <div className="flex h-[38px] items-end gap-1.5 shrink-0">
            {SEV.map(({ s, c, l }, i) => {
              const list = snapshot.alerts.filter((a) => a.severity === s);
              return (
                <Tip
                  key={s}
                  className="flex flex-col items-center gap-0.5"
                  label={
                    <span>
                      <b style={{ color: c }}>{l}</b> · {sevCounts[s]} alert{sevCounts[s] === 1 ? '' : 's'}
                      {list.slice(0, 4).map((a) => (
                        <span key={a.id} className="block font-mono text-[10px] text-[#64748B]">{a.id} · {a.maskedAccount}</span>
                      ))}
                    </span>
                  }
                >
                  <span className="font-mono text-[9px] leading-none text-[#64748B]">{sevCounts[s]}</span>
                  <span className="relative w-3 overflow-hidden rounded-t bg-[#F1F5F9]" style={{ height: 26 }}>
                    <span
                      className="vz-anim absolute bottom-0 left-0 right-0 rounded-t transition-[height] duration-700"
                      style={{ height: b2 ? `${Math.max(8, (sevCounts[s] / sevTotal) * 100)}%` : '0%', background: sevCounts[s] ? c : '#CBD5E1', transitionDelay: `${i * 90}ms` }}
                    />
                  </span>
                </Tip>
              );
            })}
          </div>
        </div>
      </Shell>

      {/* 3. Open cases: radial investigating gauge + priority split */}
      <Shell
        testId="metric-open-cases"
        delay={140}
        label="Open Cases"
        icon={
          <span className="grid h-7 w-7 place-items-center rounded-lg bg-[#F3F0FC] text-[#8064D8]">
            <FolderKanban className="h-4 w-4" aria-hidden="true" />
          </span>
        }
        tag={<span className="font-mono text-[10.5px] text-[#64748B]">{formatCompactINR(exposure)}</span>}
      >
        <div className="flex items-end justify-between gap-2">
          <div className="min-w-0">
            {b3 ? (
              <div className="font-mono text-[24px] leading-none font-semibold tabular-nums text-[#102B50]">{fmt(tCases)}</div>
            ) : (
              <Shimmer w="w-12" />
            )}
            <div className="mt-1 flex gap-1 font-mono text-[10px]">
              {(
                [
                  ['P0', 'CRITICAL', 'bg-[#FDECEE] text-[#C62835]'],
                  ['P1', 'HIGH', 'bg-[#FFF4E5] text-[#B45309]'],
                  ['P2', 'OTHER', 'bg-[#EFF5FF] text-[#1769E0]'],
                ] as const
              ).map(([p, sev, cls]) => {
                const list = openCases.filter((c) => (sev === 'OTHER' ? c.severity !== 'CRITICAL' && c.severity !== 'HIGH' : c.severity === sev));
                return (
                  <Tip
                    key={p}
                    label={
                      <span>
                        <b>{p}</b> · {list.length} open case{list.length === 1 ? '' : 's'}
                        {list.slice(0, 5).map((c) => (
                          <span key={c.id} className="block font-mono text-[10px] text-[#64748B]">{c.displayCode} · {c.maskedAccount} · {c.status.replace(/_/g, ' ').toLowerCase()}</span>
                        ))}
                      </span>
                    }
                  >
                    <span className={`rounded px-1 ${cls}`}>{p} {prio[p]}</span>
                  </Tip>
                );
              })}
            </div>
          </div>
          <Tip
            className="shrink-0"
            label={
              <span>
                <b className="text-[#8064D8]">{investigating}</b> investigating · <b className="text-[#D97706]">{actionPending}</b> action pending
                <span className="block text-[10px] text-[#64748B]">Exposure {formatCompactINR(exposure)}</span>
              </span>
            }
          >
            <svg viewBox="0 0 40 40" className="h-[40px] w-[40px] -rotate-90" aria-label={`${investigating} investigating, ${actionPending} action pending`}>
              <circle cx="20" cy="20" r={R} fill="none" stroke="#EEE9FB" strokeWidth="5" />
              {b3 ? (
                <>
                  <circle cx="20" cy="20" r={R} fill="none" stroke="#8064D8" strokeWidth="5" strokeDasharray={`${C * invRatio} ${C}`} style={{ transition: 'stroke-dasharray 1s cubic-bezier(.2,.8,.2,1)' }} />
                  <circle cx="20" cy="20" r={R} fill="none" stroke="#E5A12B" strokeWidth="5" strokeDasharray={`${C * pendRatio} ${C}`} strokeDashoffset={-C * invRatio} style={{ transition: 'stroke-dasharray 1s cubic-bezier(.2,.8,.2,1)' }} />
                </>
              ) : (
                <circle cx="20" cy="20" r={R} fill="none" stroke="#8064D8" strokeWidth="5" strokeDasharray={`${C * 0.25} ${C}`} className="vz-anim origin-center" style={{ animation: 'vz-sweep .9s linear infinite', transformBox: 'fill-box' }} />
              )}
            </svg>
          </Tip>
        </div>
      </Shell>

      {/* 4. Pending actions: bolt + four-eyes queue */}
      <Shell
        testId="metric-pending-actions"
        delay={210}
        label="Pending Actions"
        icon={
          <span className="grid h-7 w-7 place-items-center rounded-lg bg-[#FDF6E3] text-[#D97706]">
            <Zap className="vz-anim h-4 w-4" style={{ animation: 'vz-bolt 3s infinite' }} aria-hidden="true" />
          </span>
        }
      >
        <div className="flex items-end justify-between gap-2">
          <div className="min-w-0">
            {b4 ? (
              <div className="font-mono text-[24px] leading-none font-semibold tabular-nums text-[#102B50]">{fmt(tPending)}</div>
            ) : (
              <span className="flex h-6 items-center gap-1" aria-label="Loading actions">
                {[0, 1, 2].map((i) => (
                  <span key={i} className="vz-anim h-2 w-2 rounded-full bg-[#E5A12B]" style={{ animation: `vz-bounce 1s ${i * 0.15}s infinite` }} />
                ))}
              </span>
            )}
            <div className="mt-1 text-[10.5px] text-[#64748B] truncate">{awaitingApproval} need 4-eyes · {approved} approved · {receipts} receipts</div>
          </div>
          <div className="flex w-[72px] flex-col gap-1.5 shrink-0">
            {(
              [
                ['#E5A12B', awaitingApproval, 'Awaiting 4-eyes approval', ['APPROVAL_REQUIRED', 'PROPOSED', 'POLICY_EVALUATED']],
                ['#10A66A', approved, 'Approved, ready to dispatch', ['APPROVED', 'AUTO_PERMITTED']],
                ['#1769E0', receipts, 'Sent to bank / receipts', ['ACKNOWLEDGED', 'REQUESTED']],
              ] as const
            ).map(([c, n, l, sts], i) => {
              const list = snapshot.actions.filter((a) => (sts as readonly string[]).includes(a.status));
              return (
                <Tip
                  key={l}
                  className="block"
                  label={
                    <span>
                      <b style={{ color: c }}>{l}</b> · {n}
                      {list.slice(0, 5).map((a) => (
                        <span key={a.id} className="block font-mono text-[10px] text-[#64748B]">
                          {a.id} · {a.actionType.replace(/_/g, ' ').toLowerCase()} · {snapshot.cases.find((k) => k.id === a.caseId)?.displayCode ?? a.caseId} · {a.targetAccountMasked}
                        </span>
                      ))}
                      {list.length === 0 && <span className="block text-[10px] text-[#64748B]">None right now</span>}
                    </span>
                  }
                >
                  <span className="block h-2 overflow-hidden rounded-full bg-[#F1F5F9]">
                    <span
                      className="vz-anim block h-full origin-left rounded-full"
                      style={{ width: `${Math.max(6, (n / Math.max(1, pending + receipts)) * 100)}%`, background: c, animation: b4 ? `vz-grow .8s ${i * 0.12}s ease-out both` : undefined, transform: b4 ? undefined : 'scaleX(0)' }}
                    />
                  </span>
                </Tip>
              );
            })}
          </div>
        </div>
      </Shell>

      {/* 5. Connected banks: heartbeat + pinging bank chips */}
      <Shell
        testId="metric-connected-banks"
        delay={280}
        label="Connected Banks"
        icon={
          <span className="grid h-7 w-7 place-items-center rounded-lg bg-[#E8F7F0] text-[#10A66A]">
            <Building2 className="h-4 w-4" aria-hidden="true" />
          </span>
        }
        tag={
          <span className="inline-flex items-center gap-1 rounded-md bg-[#E8F7F0] px-1.5 py-px text-[10.5px] font-semibold text-[#0B7A50]">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#10A66A]" /> Healthy
          </span>
        }
        onClick={banks.length > 1 ? () => onSelectBankScope?.('ALL_AUTHORIZED') : undefined}
      >
        <div className="flex items-end justify-between gap-2">
          <div className="min-w-0">
            {b5 ? (
              <div className="font-mono text-[24px] leading-none font-semibold tabular-nums text-[#102B50]">{fmt(tBanks)}</div>
            ) : (
              <Shimmer w="w-8" />
            )}
            <div className="mt-1 flex flex-wrap gap-1">
              {banks.map((b) => (
                <span key={b.id} title={`${b.name} · ${b.transactionCount} scored · ${b.flaggedCount} flagged`} className="inline-flex items-center gap-1 text-[10.5px] text-[#334155]">
                  <span className="relative inline-flex h-1.5 w-1.5">
                    <span className="absolute inset-0 animate-ping rounded-full opacity-60" style={{ background: bankColorOf(b.id) }} />
                    <span className="relative h-1.5 w-1.5 rounded-full" style={{ background: bankColorOf(b.id) }} />
                  </span>
                  {b.shortName}
                </span>
              ))}
            </div>
          </div>
          <svg viewBox="0 0 120 36" className="h-[36px] w-[96px] shrink-0" aria-hidden="true">
            {banks.slice(0, 3).map((b, i) => {
              const y = banks.length === 1 ? 18 : 6 + i * 12;
              const amp = banks.length === 1 ? 10 : 5;
              return (
                <g key={b.id}>
                  <path d={`M0,${y} L120,${y}`} stroke={bankColorOf(b.id)} strokeOpacity="0.18" strokeWidth="1" />
                  <path
                    d={`M0,${y} L20,${y} L24,${y - amp} L28,${y + amp} L32,${y} L62,${y} L66,${y - amp} L70,${y + amp} L74,${y} L120,${y}`}
                    fill="none"
                    stroke={bankColorOf(b.id)}
                    strokeWidth="1.6"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    className="vz-anim"
                    style={{ strokeDasharray: '60 180', animation: b5 ? `vz-ecg ${2 + i * 0.35}s linear ${i * 0.4}s infinite` : undefined, opacity: b5 ? 1 : 0.25 }}
                  />
                </g>
              );
            })}
          </svg>
        </div>
      </Shell>
    </section>
  );
}
