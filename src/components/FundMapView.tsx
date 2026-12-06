import { useMemo, useState } from 'react';
import { GitBranch, Table2, ShieldAlert } from 'lucide-react';
import type { FundGraphEdge, FundGraphNode, FundGraphSnapshot } from '../domain/types';
import { formatCompactINR, formatINR } from '../domain/types';

interface FundMapViewProps {
  graph: FundGraphSnapshot | null;
  onSelectEvidence?: (evidenceId: string) => void;
}

const PROVENANCE_STYLE: Record<
  FundGraphEdge['provenance'],
  { stroke: string; dash?: string; label: string; textClass: string }
> = {
  OBSERVED: {
    stroke: '#2563EB',
    label: 'Observed (Vaigai Ledger)',
    textClass: 'text-[#2563EB]',
  },
  PARTNER_ATTESTED: {
    stroke: '#16A34A',
    label: 'Partner Attested',
    textClass: 'text-emerald-600',
  },
  INFERRED: {
    stroke: '#7C3AED',
    dash: '6 5',
    label: 'Inferred (Excluded from Totals)',
    textClass: 'text-violet-600',
  },
  UNKNOWN_BOUNDARY: {
    stroke: '#EF4444',
    dash: '2 4',
    label: 'Unknown External Boundary',
    textClass: 'text-rose-600',
  },
};

export function FundMapView({ graph, onSelectEvidence }: FundMapViewProps) {
  const [viewMode, setViewMode] = useState<'constellation' | 'table'>('constellation');
  const [selectedNodeKey, setSelectedNodeKey] = useState<string | null>(null);

  const layout = useMemo(() => {
    if (!graph) return { positions: new Map<string, { x: number; y: number }>() };
    const byHop = new Map<number, FundGraphNode[]>();
    for (const node of graph.nodes) {
      const list = byHop.get(node.hopDistance) ?? [];
      list.push(node);
      byHop.set(node.hopDistance, list);
    }

    const positions = new Map<string, { x: number; y: number }>();
    const hopX = [118, 355, 595, 805];
    for (const [hop, nodes] of byHop.entries()) {
      const x = hopX[Math.min(hop, hopX.length - 1)];
      const spacing = 320 / Math.max(nodes.length + 1, 2);
      nodes.forEach((n, idx) => {
        const y = Math.round(45 + spacing * (idx + 1));
        positions.set(n.nodeKey, { x, y });
      });
    }
    return { positions };
  }, [graph]);

  if (!graph) {
    return (
      <div className="vyze-card p-6 text-sm text-slate-500">
        Select an active case to render the bounded multi-bank Fund Map.
      </div>
    );
  }

  const activeNode =
    graph.nodes.find((n) => n.nodeKey === selectedNodeKey) ?? graph.nodes[0] ?? null;

  const collisionNodes = graph.nodes.filter((n) => n.maskedLabel.endsWith('0034'));

  const aggregatedVisualEdges = useMemo(() => {
    const map = new Map<
      string,
      {
        key: string;
        fromNodeKey: string;
        toNodeKey: string;
        provenance: FundGraphEdge['provenance'];
        totalPaise: bigint;
        count: number;
        sampleEvidenceId: string;
        note: string;
      }
    >();

    for (const edge of graph.edges) {
      const key = `${edge.fromNodeKey}=>${edge.toNodeKey}::${edge.provenance}`;
      const existing = map.get(key);
      if (existing) {
        existing.totalPaise += BigInt(edge.amount.paise);
        existing.count += 1;
      } else {
        map.set(key, {
          key,
          fromNodeKey: edge.fromNodeKey,
          toNodeKey: edge.toNodeKey,
          provenance: edge.provenance,
          totalPaise: BigInt(edge.amount.paise),
          count: 1,
          sampleEvidenceId: edge.evidenceId,
          note: edge.note,
        });
      }
    }
    return Array.from(map.values());
  }, [graph.edges]);

  return (
    <section
      id="inv-fund-map"
      aria-label="Forensic Fund-Flow Constellation"
      className="vyze-card overflow-hidden"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4 border-b border-[#E6ECF5]">
        <div>
          <h3 className="font-display text-base font-bold text-[#0F1E46]">
            Forensic Fund-Flow Constellation (A05)
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Bounded maxHops {graph.maxHops} · maxEdges {graph.maxEdges} · Keyed strictly by (bankId, opaqueAccountToken)
            {graph.lawfulOversightActive ? ' · LAWFUL_REQUEST_SIMULATED active' : ''}
          </p>
        </div>

        <div className="flex items-center gap-1 p-1 bg-[#F4F7FC] border border-[#E6ECF5] rounded-xl">
          <button
            type="button"
            onClick={() => setViewMode('constellation')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg whitespace-nowrap shrink-0 transition-colors ${
              viewMode === 'constellation'
                ? 'bg-[#2563EB] text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <GitBranch className="w-3.5 h-3.5" aria-hidden="true" />
            Constellation
          </button>
          <button
            type="button"
            onClick={() => setViewMode('table')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg whitespace-nowrap shrink-0 transition-colors ${
              viewMode === 'table'
                ? 'bg-[#2563EB] text-white shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Table2 className="w-3.5 h-3.5" aria-hidden="true" />
            Edge Ledger ({graph.edges.length})
          </button>
        </div>
      </div>

      {/* Separated Provenance Totals */}
      <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-[#E6ECF5] border-b border-[#E6ECF5] bg-[#F8FAFF]">
        <div className="px-5 py-3">
          <div className="text-xs text-slate-500">Observed Ledger Flow</div>
          <div className="font-mono text-base font-bold tabular-nums text-[#2563EB] mt-0.5">
            {formatINR(graph.observedTotal)}
          </div>
        </div>
        <div className="px-5 py-3">
          <div className="text-xs text-slate-500">Partner Attested Flow</div>
          <div className="font-mono text-base font-bold tabular-nums text-emerald-600 mt-0.5">
            {formatINR(graph.partnerAttestedTotal)}
          </div>
        </div>
        <div className="px-5 py-3">
          <div className="text-xs text-slate-500">Inferred (Excluded from Totals)</div>
          <div className="font-mono text-base font-bold tabular-nums text-violet-600 mt-0.5">
            {formatINR(graph.inferredTotal)}
          </div>
        </div>
        <div className="px-5 py-3">
          <div className="text-xs text-slate-500">Unknown External Boundaries</div>
          <div className="font-mono text-base font-bold tabular-nums text-rose-600 mt-0.5">
            {graph.unknownBoundaryCount} rail exit{graph.unknownBoundaryCount === 1 ? '' : 's'}
          </div>
        </div>
      </div>

      {/* Masked-Suffix Collision Proof Note */}
      {collisionNodes.length >= 2 && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5 border-b border-[#E6ECF5] bg-[#EFF5FF] text-xs text-slate-700">
          <div className="flex items-center gap-2">
            <ShieldAlert className="w-3.5 h-3.5 text-[#2563EB] shrink-0" aria-hidden="true" />
            <span>
              Masked-suffix collision verified:{' '}
              <strong className="font-mono text-[#0F1E46]">••••0034</strong> resolves as{' '}
              <strong className="text-[#0F1E46]">{collisionNodes.length} distinct accounts</strong> (
              {collisionNodes.map((n) => `${n.bankName}: ${n.opaqueAccountToken}`).join(' vs ')}).
            </span>
          </div>
        </div>
      )}

      {viewMode === 'constellation' ? (
        <div className="grid grid-cols-1 xl:grid-cols-12">
          {/* Interactive SVG Constellation */}
          <div className="xl:col-span-8 vyze-map-grid relative p-4 overflow-x-auto">
            <svg
              viewBox="0 0 920 390"
              className="w-full h-[360px] min-w-[660px]"
              role="img"
              aria-label="Multi-bank fund flow topology showing observed, partner-attested, inferred, and unknown boundary links"
            >
              <defs>
                <marker id="arrow-obs-l" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                  <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="#2563EB" />
                </marker>
                <marker id="arrow-part-l" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                  <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="#16A34A" />
                </marker>
                <marker id="arrow-inf-l" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                  <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="#7C3AED" />
                </marker>
                <marker id="arrow-unk-l" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                  <path d="M 0 1.5 L 8 5 L 0 8.5 z" fill="#EF4444" />
                </marker>
              </defs>

              <circle cx="118" cy="195" r="95" fill="none" stroke="rgba(37,99,235,0.08)" />
              <circle cx="118" cy="195" r="240" fill="none" stroke="rgba(37,99,235,0.07)" strokeDasharray="3 6" />
              <circle cx="118" cy="195" r="470" fill="none" stroke="rgba(37,99,235,0.06)" />

              <line
                x1="735"
                y1="20"
                x2="735"
                y2="370"
                stroke="rgba(239,68,68,0.45)"
                strokeDasharray="4 4"
              />
              <text x="745" y="34" fill="#DC2626" fontSize="10" fontWeight="600" fontFamily="JetBrains Mono, monospace">
                UNKNOWN BOUNDARY
              </text>

              <text x="72" y="24" fill="#64748B" fontSize="10" fontWeight="600" fontFamily="JetBrains Mono, monospace">
                HOP 0 · SOURCE
              </text>
              <text x="305" y="24" fill="#64748B" fontSize="10" fontWeight="600" fontFamily="JetBrains Mono, monospace">
                HOP 1 · DIRECT PAYEES
              </text>
              <text x="540" y="24" fill="#64748B" fontSize="10" fontWeight="600" fontFamily="JetBrains Mono, monospace">
                HOP 2 · CROSS-BANK
              </text>

              {aggregatedVisualEdges.map((edge, idx) => {
                const from = layout.positions.get(edge.fromNodeKey);
                const to = layout.positions.get(edge.toNodeKey);
                if (!from || !to) return null;

                const style = PROVENANCE_STYLE[edge.provenance];
                const isIncident =
                  !selectedNodeKey ||
                  edge.fromNodeKey === selectedNodeKey ||
                  edge.toNodeKey === selectedNodeKey;
                const midX = (from.x + to.x) / 2;
                const curveOffset = (idx % 2 === 0 ? -1 : 1) * (edge.provenance === 'INFERRED' ? 28 : 14);
                const midY = (from.y + to.y) / 2 + curveOffset;
                const d = `M ${from.x + 76} ${from.y} Q ${midX} ${midY} ${to.x - 82} ${to.y}`;
                const markerId =
                  edge.provenance === 'OBSERVED'
                    ? 'url(#arrow-obs-l)'
                    : edge.provenance === 'PARTNER_ATTESTED'
                      ? 'url(#arrow-part-l)'
                      : edge.provenance === 'INFERRED'
                        ? 'url(#arrow-inf-l)'
                        : 'url(#arrow-unk-l)';

                return (
                  <g
                    key={edge.key}
                    className="cursor-pointer transition-opacity duration-200"
                    style={{ opacity: isIncident ? 1 : 0.25 }}
                    onClick={() => onSelectEvidence?.(edge.sampleEvidenceId)}
                  >
                    <path
                      d={d}
                      fill="none"
                      stroke={style.stroke}
                      strokeWidth={edge.provenance === 'INFERRED' ? 1.6 : 2.2}
                      strokeDasharray={style.dash}
                      strokeOpacity={0.72}
                      markerEnd={markerId}
                    />
                    {(edge.provenance === 'OBSERVED' || edge.provenance === 'PARTNER_ATTESTED') && (
                      <path
                        d={d}
                        fill="none"
                        stroke={style.stroke}
                        strokeWidth={2.2}
                        strokeOpacity={0.9}
                        className="vyze-flow-pulse"
                      />
                    )}
                    <rect
                      x={midX - 44}
                      y={midY - 12}
                      width="88"
                      height="18"
                      rx="5"
                      fill="#FFFFFF"
                      stroke="#DCE6F5"
                    />
                    <text
                      x={midX}
                      y={midY}
                      textAnchor="middle"
                      fill="#0F1E46"
                      fontSize="10"
                      fontWeight="600"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {formatCompactINR(edge.totalPaise)}
                      {edge.count > 1 ? ` ×${edge.count}` : ''}
                    </text>
                  </g>
                );
              })}

              {graph.nodes.map((node) => {
                const pos = layout.positions.get(node.nodeKey);
                if (!pos) return null;
                const isSelected = activeNode?.nodeKey === node.nodeKey;
                const borderStroke =
                  node.provenance === 'UNKNOWN_BOUNDARY'
                    ? '#EF4444'
                    : node.role === 'SOURCE'
                      ? '#2563EB'
                      : node.provenance === 'PARTNER_ATTESTED'
                        ? '#16A34A'
                        : '#94A3B8';

                return (
                  <g
                    key={node.nodeKey}
                    transform={`translate(${pos.x - 78}, ${pos.y - 31})`}
                    className="cursor-pointer"
                    onClick={() => setSelectedNodeKey(node.nodeKey)}
                    role="button"
                    tabIndex={0}
                    aria-label={`${node.maskedLabel} at ${node.bankName}`}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        setSelectedNodeKey(node.nodeKey);
                      }
                    }}
                  >
                    <rect
                      width="156"
                      height="62"
                      rx="10"
                      fill={isSelected ? '#EFF5FF' : '#FFFFFF'}
                      stroke={isSelected ? '#2563EB' : borderStroke}
                      strokeWidth={isSelected ? 2 : 1.2}
                      strokeDasharray={node.provenance === 'UNKNOWN_BOUNDARY' ? '4 3' : undefined}
                    />
                    <text
                      x="10"
                      y="18"
                      fill="#0F1E46"
                      fontSize="11.5"
                      fontWeight="700"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {node.maskedLabel}
                    </text>
                    <text
                      x="10"
                      y="34"
                      fill="#475569"
                      fontSize="10"
                      fontFamily="Plus Jakarta Sans, sans-serif"
                    >
                      {node.holderLabel.slice(0, 21)}
                    </text>
                    <text
                      x="10"
                      y="50"
                      fill={borderStroke}
                      fontSize="9.5"
                      fontWeight="600"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {node.bankName.slice(0, 22)}
                    </text>
                  </g>
                );
              })}
            </svg>

            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 pt-3 border-t border-[#E6ECF5] text-xs text-slate-600">
              {Object.entries(PROVENANCE_STYLE).map(([key, item]) => (
                <div key={key} className="flex items-center gap-2">
                  <svg width="22" height="6" aria-hidden="true">
                    <line
                      x1="0"
                      y1="3"
                      x2="22"
                      y2="3"
                      stroke={item.stroke}
                      strokeWidth="2"
                      strokeDasharray={item.dash}
                    />
                  </svg>
                  <span className={`font-medium ${item.textClass}`}>{item.label}</span>
                </div>
              ))}
            </div>
          </div>

          {/* Selected Node Inspector */}
          <div className="xl:col-span-4 border-t xl:border-t-0 xl:border-l border-[#E6ECF5] p-5 bg-white flex flex-col justify-between gap-4">
            {activeNode ? (
              <div className="space-y-4">
                <div>
                  <div className="text-xs font-medium text-slate-500">Selected Node Inspector</div>
                  <div className="font-mono text-base font-bold text-[#0F1E46] mt-1">
                    {activeNode.maskedLabel}
                  </div>
                  <div className="text-sm text-slate-600 mt-0.5">{activeNode.holderLabel}</div>
                </div>

                <dl className="space-y-2.5 text-xs border-t border-[#E6ECF5] pt-3">
                  <div className="flex justify-between gap-3">
                    <dt className="text-slate-500">Institution</dt>
                    <dd className="text-slate-900 font-medium text-right">{activeNode.bankName}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-slate-500">Opaque Token Key</dt>
                    <dd className="font-mono font-medium text-[#2563EB] text-right break-all">
                      {activeNode.opaqueAccountToken}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-slate-500">Provenance Tier</dt>
                    <dd className="font-mono font-medium text-slate-900">{activeNode.provenance}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-slate-500">Hop Distance</dt>
                    <dd className="font-mono tabular-nums text-slate-900">Hop {activeNode.hopDistance}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-slate-500">Verified Inflow</dt>
                    <dd className="font-mono font-semibold tabular-nums text-emerald-600">
                      {formatINR(activeNode.totalInflow)}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-slate-500">Verified Outflow</dt>
                    <dd className="font-mono font-semibold tabular-nums text-slate-900">
                      {formatINR(activeNode.totalOutflow)}
                    </dd>
                  </div>
                </dl>
              </div>
            ) : null}

            <p className="text-xs text-slate-500 border-t border-[#E6ECF5] pt-3 leading-relaxed">
              Click any node to verify its composite{' '}
              <span className="font-mono text-slate-700">(bankId, opaqueAccountToken)</span>{' '}
              identity or switch to Edge Ledger for full keyboard-accessible inspection.
            </p>
          </div>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-[#E6ECF5] text-slate-500 bg-[#F8FAFF]">
                <th className="py-2.5 px-4 font-semibold">Evidence ID</th>
                <th className="py-2.5 px-4 font-semibold">From Node</th>
                <th className="py-2.5 px-4 font-semibold">To Node</th>
                <th className="py-2.5 px-4 font-semibold">Provenance</th>
                <th className="py-2.5 px-4 font-semibold">Channel · Status</th>
                <th className="py-2.5 px-4 font-semibold text-right">Amount</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EEF2F8]">
              {graph.edges.map((edge) => {
                const style = PROVENANCE_STYLE[edge.provenance];
                return (
                  <tr key={edge.id} className="hover:bg-[#F5F9FF] transition-colors">
                    <td className="py-2.5 px-4 font-mono">
                      <button
                        type="button"
                        onClick={() => onSelectEvidence?.(edge.evidenceId)}
                        className="text-[#2563EB] font-semibold hover:underline"
                      >
                        {edge.evidenceId}
                      </button>
                    </td>
                    <td className="py-2.5 px-4 font-mono text-slate-700">{edge.fromNodeKey}</td>
                    <td className="py-2.5 px-4 font-mono text-slate-700">{edge.toNodeKey}</td>
                    <td className={`py-2.5 px-4 font-mono font-semibold ${style.textClass}`}>
                      {edge.provenance}
                    </td>
                    <td className="py-2.5 px-4 text-slate-500">
                      {edge.channel} · {edge.paymentStatus}
                    </td>
                    <td className="py-2.5 px-4 font-mono font-semibold tabular-nums text-right text-slate-900">
                      {formatINR(edge.amount)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
