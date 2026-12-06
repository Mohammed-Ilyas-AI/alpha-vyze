import { Activity, FolderOpen, PieChart, ShieldAlert, Siren } from 'lucide-react';
import type { Severity, WorkspaceSnapshot } from '../domain/types';
import { formatCompactINR, paiseBigInt } from '../domain/types';
import { Shell, Shimmer, fmt, useBoot, useTween } from './CommandMetricCards';

/** Bottom row of the Command Center: five count cards, workspace data only. */

const SEV: Array<{ s: Severity; c: string; l: string }> = [
  { s: 'CRITICAL', c: '#E53945', l: 'Crit' },
  { s: 'HIGH', c: '#F97316', l: 'High' },
  { s: 'MEDIUM', c: '#E5A12B', l: 'Med' },
  { s: 'LOW', c: '#38BDF8', l: 'Low' },
];
const RAIL_COLORS: Record<string, string> = { UPI: '#1769E0', IMPS: '#8064D8', NEFT: '#10A66A', CARD: '#E5A12B', RTGS: '#38BDF8' };

function Icon({ bg, fg, children }: { bg: string; fg: string; children: React.ReactNode }) {
  return (
    <span className="grid h-7 w-7 place-items-center rounded-lg" style={{ background: bg, color: fg }}>
      {children}
    </span>
  );
}

function Value({ booted, v, loader }: { booted: boolean; v: number; loader?: React.ReactNode }) {
  return booted ? <div className="font-mono text-[22px] leading-none font-semibold tabular-nums text-[#102B50]">{fmt(v)}</div> : <>{loader ?? <Shimmer w="w-14" />}</>;
}

export function DashboardCountCards({ snapshot }: { snapshot: WorkspaceSnapshot }) {
  const txs = [...snapshot.transactions, ...snapshot.partnerFeedTransactions];
  const disp = { ALLOW: 0, REVIEW: 0, HOLD_RECOMMENDED: 0 };
  for (const t of txs) disp[t.riskDisposition] += 1;

  // 12 time buckets of flagged (review + hold) vs all, for the mini flow bars.
  const times = txs.map((t) => Date.parse(t.timestamp)).filter((n) => !Number.isNaN(n));
  const tMin = Math.min(...times);
  const tMax = Math.max(...times);
  const buckets = Array.from({ length: 14 }, () => ({ all: 0, flagged: 0 }));
  for (const t of txs) {
    const ts = Date.parse(t.timestamp);
    if (Number.isNaN(ts)) continue;
    const k = tMax > tMin ? Math.min(13, Math.floor(((ts - tMin) / (tMax - tMin)) * 14)) : 0;
    buckets[k].all += 1;
    if (t.riskDisposition !== 'ALLOW') buckets[k].flagged += 1;
  }
  const bMax = Math.max(1, ...buckets.map((b) => b.all));

  const sev: Record<Severity, number> = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
  for (const a of snapshot.alerts) sev[a.severity] += 1;

  const rails = new Map<string, number>();
  for (const t of txs) rails.set(t.channel, (rails.get(t.channel) ?? 0) + 1);
  const railList = [...rails.entries()].sort((a, b) => b[1] - a[1]);
  const R = 14;
  const C = 2 * Math.PI * R;

  const open = snapshot.cases.filter((c) => c.status !== 'CLOSED' && c.status !== 'RESOLVED');
  const prio = { P0: 0, P1: 0, P2: 0 };
  for (const c of open) prio[c.severity === 'CRITICAL' ? 'P0' : c.severity === 'HIGH' ? 'P1' : 'P2'] += 1;
  const exposure = open.reduce((s, c) => s + paiseBigInt(c.totalObservedExposure), 0n);

  const ruleHits = new Map<string, number>();
  for (const a of snapshot.alerts) for (const r of a.triggeredRules) ruleHits.set(r, (ruleHits.get(r) ?? 0) + 1);
  const totalHits = [...ruleHits.values()].reduce((s, n) => s + n, 0);
  const topRule = [...ruleHits.entries()].sort((a, b) => b[1] - a[1])[0];

  const b1 = useBoot(500);
  const b2 = useBoot(650);
  const b3 = useBoot(800);
  const b4 = useBoot(950);
  const b5 = useBoot(1100);
  const v1 = useTween(txs.length, b1);
  const v2 = useTween(snapshot.alerts.length, b2);
  const v3 = useTween(txs.length, b3);
  const v4 = useTween(open.length, b4);
  const v5 = useTween(totalHits, b5);

  return (
    <section aria-label="Command Center counts" data-testid="dashboard-count-cards" className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3">
      {/* 1. Transaction risk flow */}
      <Shell
        testId="count-risk-flow"
        delay={0}
        label="Transaction Risk Flow"
        icon={
          <Icon bg="#EFF5FF" fg="#1769E0">
            <Activity className="h-4 w-4" aria-hidden="true" />
          </Icon>
        }
      >
        <div className="flex items-end justify-between gap-2">
          <div className="min-w-0">
            <Value booted={b1} v={v1} />
            <div className="mt-1 flex gap-1.5 font-mono text-[10px]">
              <span className="text-[#1769E0]">{disp.ALLOW} allow</span>
              <span className="text-[#A16207]">{disp.REVIEW} review</span>
              <span className="text-[#C62835]">{disp.HOLD_RECOMMENDED} hold</span>
            </div>
          </div>
          <div className="flex h-[34px] items-end gap-[3px] shrink-0" aria-hidden="true">
            {buckets.map((b, i) => (
              <span key={i} className="relative w-[5px] rounded-t bg-[#DCE8FB] transition-[height] duration-700 ease-out" style={{ height: b1 ? `${Math.max(6, (b.all / bMax) * 100)}%` : '6%', transitionDelay: `${i * 40}ms` }}>
                {b.flagged > 0 && <span className="absolute bottom-0 left-0 right-0 rounded-t bg-[#E53945]" style={{ height: `${(b.flagged / Math.max(1, b.all)) * 100}%`, minHeight: 3 }} />}
              </span>
            ))}
          </div>
        </div>
      </Shell>

      {/* 2. Alerts by severity */}
      <Shell
        testId="count-alerts-severity"
        delay={60}
        label="Alerts by Severity"
        icon={
          <Icon bg="#FDECEE" fg="#E53945">
            <ShieldAlert className="h-4 w-4" aria-hidden="true" />
          </Icon>
        }
      >
        <div className="flex items-end justify-between gap-2">
          <Value booted={b2} v={v2} />
          <div className="grid grid-cols-4 gap-1 shrink-0">
            {SEV.map(({ s, c, l }, i) => (
              <div key={s} className="w-[34px] rounded-md border border-[#E2EAF4] bg-[#F8FBFF] py-0.5 text-center" style={{ animation: b2 ? `vz-fade-up .5s ${i * 0.08}s both` : undefined, opacity: b2 ? undefined : 0.3 }}>
                <div className="font-mono text-[12px] font-semibold tabular-nums" style={{ color: sev[s] ? c : '#94A3B8' }}>
                  {sev[s]}
                </div>
                <div className="text-[9px] leading-none text-[#64748B]">{l}</div>
              </div>
            ))}
          </div>
        </div>
      </Shell>

      {/* 3. Channel mix */}
      <Shell
        testId="count-channel-mix"
        delay={120}
        label="Channel Mix"
        icon={
          <Icon bg="#F3F0FC" fg="#8064D8">
            <PieChart className="h-4 w-4" aria-hidden="true" />
          </Icon>
        }
      >
        <div className="flex items-end justify-between gap-2">
          <div className="min-w-0">
            <Value booted={b3} v={v3} />
            <div className="mt-1 flex gap-1.5 font-mono text-[10px] text-[#64748B]">
              {railList.slice(0, 3).map(([r, n]) => (
                <span key={r}>
                  <span style={{ color: RAIL_COLORS[r] }}>●</span> {r} {Math.round((n / Math.max(1, txs.length)) * 100)}%
                </span>
              ))}
            </div>
          </div>
          <svg viewBox="0 0 36 36" className="h-[36px] w-[36px] -rotate-90 shrink-0" aria-hidden="true">
            <circle cx="18" cy="18" r={R} fill="none" stroke="#EEF2F8" strokeWidth="5" />
            {(() => {
              let acc = 0;
              return railList.map(([r, n]) => {
                const len = (n / Math.max(1, txs.length)) * C;
                const el = (
                  <circle
                    key={r}
                    cx="18"
                    cy="18"
                    r={R}
                    fill="none"
                    stroke={RAIL_COLORS[r] ?? '#94A3B8'}
                    strokeWidth="5"
                    strokeDasharray={`${b3 ? Math.max(0, len - 0.8) : 0} ${C}`}
                    strokeDashoffset={-acc}
                    style={{ transition: 'stroke-dasharray .9s ease-out' }}
                  />
                );
                acc += len;
                return el;
              });
            })()}
          </svg>
        </div>
      </Shell>

      {/* 4. Priority cases */}
      <Shell
        testId="count-priority-cases"
        delay={180}
        label="Priority Cases"
        icon={
          <Icon bg="#FFF4E5" fg="#D97706">
            <FolderOpen className="h-4 w-4" aria-hidden="true" />
          </Icon>
        }
        tag={<span className="font-mono text-[10.5px] text-[#64748B]">{formatCompactINR(exposure)}</span>}
      >
        <div className="flex items-end justify-between gap-2">
          <Value booted={b4} v={v4} />
          <div className="flex gap-1 font-mono text-[10.5px] font-semibold shrink-0">
            <span className="rounded-md bg-[#FDECEE] px-1.5 py-0.5 text-[#C62835]">P0 {prio.P0}</span>
            <span className="rounded-md bg-[#FFF4E5] px-1.5 py-0.5 text-[#B45309]">P1 {prio.P1}</span>
            <span className="rounded-md bg-[#EFF5FF] px-1.5 py-0.5 text-[#1769E0]">P2 {prio.P2}</span>
          </div>
        </div>
      </Shell>

      {/* 5. Transaction triggers */}
      <Shell
        testId="count-triggers"
        delay={240}
        label="Transaction Triggers"
        icon={
          <Icon bg="#FDECEE" fg="#E53945">
            <Siren className="vz-anim h-4 w-4" style={{ animation: totalHits ? 'vz-bolt 2.4s infinite' : undefined }} aria-hidden="true" />
          </Icon>
        }
        tag={<span className="font-mono text-[10.5px] text-[#64748B]">{ruleHits.size} rules</span>}
      >
        <div className="min-w-0">
          <Value booted={b5} v={v5} />
          <div className="mt-1 truncate font-mono text-[10px] text-[#64748B]" title={topRule ? `${topRule[0]} · ${topRule[1]} hits` : undefined}>
            {topRule ? (
              <>
                top <span className="font-semibold text-[#102B50]">{topRule[0]}</span> × {topRule[1]}
              </>
            ) : (
              'no rule hits in scope'
            )}
          </div>
        </div>
      </Shell>
    </section>
  );
}
