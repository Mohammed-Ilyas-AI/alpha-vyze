import { Check, Circle } from 'lucide-react';
import type { TruthStageStatus } from '../domain/types';

interface TruthChainRibbonProps {
  stages: TruthStageStatus[];
}

export function TruthChainRibbon({ stages }: TruthChainRibbonProps) {
  return (
    <section
      aria-label="Domain truth provenance chain"
      className="vyze-card px-5 py-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <h3 className="font-display text-sm font-bold text-[#0F1E46]">
          Domain Truth Hierarchy
        </h3>
        <p className="text-xs text-slate-500">
          Proposed ≠ Approved ≠ Executed · Stages illuminate strictly on verified server records
        </p>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5">
        {stages.map((item, idx) => {
          const isReceipt = item.stage === 'EXECUTION_RECEIPT';
          const isFinality = item.stage === 'EXTERNAL_FINALITY';
          const cardStyle = item.reached
            ? isReceipt
              ? 'border-emerald-200 bg-emerald-50/75 text-emerald-700'
              : isFinality
                ? 'border-amber-200 bg-amber-50/75 text-amber-700'
                : 'border-blue-200 bg-[#EFF5FF] text-[#1D4ED8]'
            : 'border-[#E6ECF5] bg-[#F8FAFF] text-slate-400';

          return (
            <div
              key={item.stage}
              className={`relative rounded-xl border px-3 py-2.5 transition-colors ${cardStyle}`}
            >
              <div className="flex items-center justify-between gap-1.5 mb-1">
                <span className="font-mono text-[11px] font-semibold tabular-nums opacity-80">
                  0{idx + 1}
                </span>
                {item.reached ? (
                  <Check className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <Circle className="w-3 h-3 opacity-45 shrink-0" aria-hidden="true" />
                )}
              </div>
              <div className="text-xs font-bold text-[#0F1E46] leading-snug">
                {item.label}
              </div>
              <p className="mt-1 text-[11px] text-slate-600 leading-snug line-clamp-2">
                {item.detail}
              </p>
            </div>
          );
        })}
      </div>
    </section>
  );
}
