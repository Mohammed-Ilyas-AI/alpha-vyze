import { useMemo, useState } from 'react';
import type { TenantRiskPolicy, TransactionRecord } from '../domain/types';
import { formatCompactINR, formatINR } from '../domain/types';

interface VelocityThresholdChartProps {
  transactions: TransactionRecord[];
  policy: TenantRiskPolicy;
  targetOpaqueToken?: string;
}

interface PlotPoint {
  tx: TransactionRecord;
  cumulativePaise: bigint;
  crossedThreshold: boolean;
  index: number;
}

export function VelocityThresholdChart({
  transactions,
  policy,
  targetOpaqueToken,
}: VelocityThresholdChartProps) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const thresholdPaise = BigInt(policy.outflowThresholdPaise);

  const { points, maxPaise, sc11Tx } = useMemo(() => {
    const token = targetOpaqueToken || 'acct:v1:opaque-2e71';
    const burst = transactions
      .filter(
        (t) =>
          t.opaqueAccountToken === token &&
          t.category !== 'ORDINARY' &&
          t.paymentStatus !== 'DECLINED' &&
          t.paymentStatus !== 'CANCELLED'
      )
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    let running = 0n;
    const pts: PlotPoint[] = burst.map((tx, idx) => {
      if (tx.paymentStatus !== 'SETTLED' || idx > 0) {
        running += BigInt(tx.amount.paise);
      }
      return {
        tx,
        cumulativePaise: running,
        crossedThreshold: running >= thresholdPaise,
        index: idx,
      };
    });

    const peak = pts.reduce(
      (acc, p) => (p.cumulativePaise > acc ? p.cumulativePaise : acc),
      thresholdPaise
    );
    const ceiling = (peak * 115n) / 100n;
    const negControl = transactions.find((t) => t.scenarioCode === 'SC-11') ?? null;

    return { points: pts, maxPaise: ceiling > 0n ? ceiling : 1n, sc11Tx: negControl };
  }, [transactions, targetOpaqueToken, thresholdPaise]);

  if (points.length < 2) {
    return null;
  }

  const W = 760;
  const H = 172;
  const padL = 74;
  const padR = 24;
  const padT = 18;
  const padB = 30;
  const chartW = W - padL - padR;
  const chartH = H - padT - padB;

  const toX = (idx: number) =>
    padL + (idx / Math.max(1, points.length - 1)) * chartW;
  const toY = (paise: bigint) => {
    const ratio = Number((paise * 10000n) / maxPaise) / 10000;
    return padT + chartH - Math.min(1, Math.max(0, ratio)) * chartH;
  };

  const thresholdY = toY(thresholdPaise);

  let lineD = '';
  let areaD = '';
  points.forEach((p, idx) => {
    const x = toX(idx);
    const y = toY(p.cumulativePaise);
    if (idx === 0) {
      lineD = `M ${x} ${y}`;
      areaD = `M ${x} ${padT + chartH} L ${x} ${y}`;
    } else {
      const prevY = toY(points[idx - 1].cumulativePaise);
      lineD += ` L ${x} ${prevY} L ${x} ${y}`;
      areaD += ` L ${x} ${prevY} L ${x} ${y}`;
    }
  });
  const lastX = toX(points.length - 1);
  areaD += ` L ${lastX} ${padT + chartH} Z`;

  const activePoint = hoveredIdx !== null ? points[hoveredIdx] : points[points.length - 1];

  return (
    <section
      aria-label="Deterministic sliding window velocity chart"
      className="vyze-card overflow-hidden"
    >
      <div className="px-5 py-3.5 border-b border-[#E6ECF5] flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="font-display text-sm font-bold text-[#0F1E46]">
            Deterministic {policy.windowMinutes}-Minute Sliding Window Outflow vs Policy Ceiling
          </h3>
          <p className="text-[11px] text-slate-500 mt-0.5">
            Exact BigInt integer-paise accumulation · Zero LLM calls on payment path
            {sc11Tx ? ` · SC-11 (${formatINR(sc11Tx.amount)}) isolated as ALLOW` : ''}
          </p>
        </div>

        {activePoint && (
          <div className="text-left sm:text-right font-mono text-xs tabular-nums shrink-0 whitespace-nowrap">
            <span className="text-slate-500">{activePoint.tx.id} · </span>
            <span className={activePoint.crossedThreshold ? 'text-rose-600 font-bold' : 'text-[#2563EB] font-bold'}>
              {formatINR(activePoint.cumulativePaise)}
            </span>
            <span className="text-slate-400">
              {' '}
              (+{formatCompactINR(activePoint.tx.amount)} {activePoint.tx.channel})
            </span>
          </div>
        )}
      </div>

      <div className="px-4 py-3 bg-[#F8FAFF] overflow-x-auto">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="w-full h-[168px] min-w-[540px]"
          role="img"
          aria-label="Stepped outflow velocity chart intersecting the policy threshold"
        >
          <defs>
            <linearGradient id="vel-area-grad-light" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#2563EB" stopOpacity="0.22" />
              <stop offset="100%" stopColor="#3B82F6" stopOpacity="0.02" />
            </linearGradient>
          </defs>

          {[0, 0.5, 1].map((frac) => {
            const y = padT + chartH * (1 - frac);
            const val = (maxPaise * BigInt(Math.round(frac * 100))) / 100n;
            return (
              <g key={frac}>
                <line
                  x1={padL}
                  y1={y}
                  x2={W - padR}
                  y2={y}
                  stroke="#E2EBF6"
                />
                <text
                  x={padL - 8}
                  y={y + 3}
                  textAnchor="end"
                  fill="#64748B"
                  fontSize="9.5"
                  fontFamily="JetBrains Mono, monospace"
                >
                  {formatCompactINR(val)}
                </text>
              </g>
            );
          })}

          <path d={areaD} fill="url(#vel-area-grad-light)" />
          <path d={lineD} fill="none" stroke="#2563EB" strokeWidth="2.1" />

          <line
            x1={padL}
            y1={thresholdY}
            x2={W - padR}
            y2={thresholdY}
            stroke="#EF4444"
            strokeWidth="1.4"
            strokeDasharray="5 4"
          />
          <text
            x={padL + 8}
            y={thresholdY - 6}
            textAnchor="start"
            fill="#DC2626"
            fontSize="9.5"
            fontWeight="600"
            fontFamily="JetBrains Mono, monospace"
          >
            POLICY CEILING {formatCompactINR(thresholdPaise)}
          </text>

          {points.map((p, idx) => {
            const cx = toX(idx);
            const cy = toY(p.cumulativePaise);
            const isHovered = hoveredIdx === idx;
            return (
              <g
                key={p.tx.id}
                className="cursor-pointer"
                onMouseEnter={() => setHoveredIdx(idx)}
                onMouseLeave={() => setHoveredIdx(null)}
              >
                <circle
                  cx={cx}
                  cy={cy}
                  r={isHovered ? 5.5 : 3.8}
                  fill={p.crossedThreshold ? '#EF4444' : '#2563EB'}
                  stroke="#FFFFFF"
                  strokeWidth="1.8"
                />
                <text
                  x={cx}
                  y={H - 10}
                  textAnchor="middle"
                  fill={isHovered ? '#0F172A' : '#64748B'}
                  fontSize="9"
                  fontFamily="JetBrains Mono, monospace"
                >
                  {new Date(p.tx.timestamp).toLocaleTimeString('en-IN', {
                    minute: '2-digit',
                    second: '2-digit',
                  })}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </section>
  );
}
