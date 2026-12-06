import {
  ArrowLeftRight,
  Building2,
  Clock,
  FolderKanban,
  ShieldAlert,
} from 'lucide-react';
import type { BankScope, WorkspaceSnapshot } from '../domain/types';
import { formatCompactINR } from '../domain/types';

interface CommandMetricCardsProps {
  snapshot: WorkspaceSnapshot;
  onSelectBankScope?: (scope: BankScope) => void;
}

export function CommandMetricCards({
  snapshot,
  onSelectBankScope,
}: CommandMetricCardsProps) {
  const allVisibleTxs = [
    ...snapshot.transactions,
    ...snapshot.partnerFeedTransactions,
  ];
  const flaggedTxCount = allVisibleTxs.filter(
    (t) => t.riskDisposition === 'HOLD_RECOMMENDED' || t.riskDisposition === 'REVIEW'
  ).length;

  const openCases = snapshot.cases.filter(
    (c) => c.status !== 'CLOSED' && c.status !== 'RESOLVED'
  );
  const totalObservedExposurePaise = openCases.reduce(
    (acc, c) => acc + BigInt(c.totalObservedExposure.paise),
    0n
  );

  const pendingActionsCount = snapshot.actions.filter(
    (a) =>
      a.status === 'PROPOSED' ||
      a.status === 'APPROVAL_REQUIRED' ||
      a.status === 'APPROVED' ||
      a.status === 'AUTO_PERMITTED'
  ).length;

  const connectedBankNames = snapshot.connectedBanks.map((b) => b.shortName).join(' · ');

  return (
    <section
      aria-label="Command Center key metrics"
      data-testid="command-metric-cards"
      className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3"
    >
      {/* 1. Total Transactions */}
      <div
        data-testid="metric-total-transactions"
        className="vyze-card px-4 py-3 flex flex-col justify-between min-h-[84px]"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-[#64748B]">Total Transactions</span>
          <span className="w-6 h-6 rounded-md bg-[#EFF5FF] text-[#1769E0] inline-flex items-center justify-center shrink-0">
            <ArrowLeftRight className="w-3.5 h-3.5" aria-hidden="true" />
          </span>
        </div>
        <div className="mt-1.5 flex items-baseline justify-between gap-2">
          <span className="font-mono text-[22px] font-semibold tabular-nums text-[#1769E0] leading-none">
            {snapshot.financialTransactionCount.toLocaleString('en-IN')}
          </span>
          <span className="font-mono text-[11px] font-medium text-[#64748B] whitespace-nowrap">
            +{snapshot.auxiliaryEventCount} aux
          </span>
        </div>
        <div className="mt-1.5 text-[11px] text-[#64748B] truncate">
          {snapshot.scenarioTier === 'P0'
            ? 'P0 · Vaigai single-bank scope'
            : snapshot.activeBankScope === 'ALL_AUTHORIZED'
              ? `P1 · ${snapshot.connectedBanks.length}-bank authorized scope`
              : `P1 · Isolated ${snapshot.connectedBanks[0]?.shortName ?? 'bank'} scope`}
        </div>
      </div>

      {/* 2. Active Alerts */}
      <div
        data-testid="metric-active-alerts"
        className="vyze-card px-4 py-3 flex flex-col justify-between min-h-[84px]"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-[#64748B]">Active Alerts</span>
          <span className="w-6 h-6 rounded-md bg-[#FEF2F3] text-[#E53945] inline-flex items-center justify-center shrink-0">
            <ShieldAlert className="w-3.5 h-3.5" aria-hidden="true" />
          </span>
        </div>
        <div className="mt-1.5 flex items-baseline justify-between gap-2">
          <span className="font-mono text-[22px] font-semibold tabular-nums text-[#1769E0] leading-none">
            {snapshot.alerts.length}
          </span>
          {snapshot.alerts.length > 0 ? (
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#E53945] whitespace-nowrap">
              <span className="w-1.5 h-1.5 rounded-full bg-[#E53945]" />
              Attention
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#10A66A] whitespace-nowrap">
              <span className="w-1.5 h-1.5 rounded-full bg-[#10A66A]" />
              Clear
            </span>
          )}
        </div>
        <div className="mt-1.5 text-[11px] text-[#64748B] truncate">
          {flaggedTxCount} flagged risk signal{flaggedTxCount === 1 ? '' : 's'}
        </div>
      </div>

      {/* 3. Open Cases */}
      <div
        data-testid="metric-open-cases"
        className="vyze-card px-4 py-3 flex flex-col justify-between min-h-[84px]"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-[#64748B]">Open Cases</span>
          <span className="w-6 h-6 rounded-md bg-[#EFF5FF] text-[#1769E0] inline-flex items-center justify-center shrink-0">
            <FolderKanban className="w-3.5 h-3.5" aria-hidden="true" />
          </span>
        </div>
        <div className="mt-1.5 flex items-baseline justify-between gap-2">
          <span className="font-mono text-[22px] font-semibold tabular-nums text-[#1769E0] leading-none">
            {openCases.length}
          </span>
          <span className="font-mono text-[11px] font-medium text-[#102B50] tabular-nums whitespace-nowrap">
            {openCases.length > 0 ? formatCompactINR(totalObservedExposurePaise) : '₹0.00'}
          </span>
        </div>
        <div className="mt-1.5 text-[11px] text-[#64748B] truncate">
          {openCases[0]
            ? `${openCases[0].id} · ${openCases[0].status}`
            : 'No unresolved cases'}
        </div>
      </div>

      {/* 4. Pending Actions */}
      <div
        data-testid="metric-pending-actions"
        className="vyze-card px-4 py-3 flex flex-col justify-between min-h-[84px]"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-[#64748B]">Pending Actions</span>
          <span className="w-6 h-6 rounded-md bg-[#FFF8EB] text-[#E5A12B] inline-flex items-center justify-center shrink-0">
            <Clock className="w-3.5 h-3.5" aria-hidden="true" />
          </span>
        </div>
        <div className="mt-1.5 flex items-baseline justify-between gap-2">
          <span className="font-mono text-[22px] font-semibold tabular-nums text-[#1769E0] leading-none">
            {pendingActionsCount}
          </span>
          <span className="font-mono text-[11px] font-medium text-[#64748B] whitespace-nowrap">
            {snapshot.receipts.length} receipt{snapshot.receipts.length === 1 ? '' : 's'}
          </span>
        </div>
        <div className="mt-1.5 text-[11px] text-[#64748B] truncate">
          {snapshot.receipts.length === 0
            ? 'No hold executed yet'
            : `${snapshot.receipts.length} simulated receipt`}
        </div>
      </div>

      {/* 5. Connected Banks */}
      <button
        type="button"
        data-testid="metric-connected-banks"
        onClick={() => onSelectBankScope?.('ALL_AUTHORIZED')}
        className="vyze-card px-4 py-3 flex flex-col justify-between min-h-[84px] text-left hover:border-[#1769E0]/40 transition-colors col-span-2 md:col-span-1"
      >
        <div className="flex items-center justify-between gap-2 w-full">
          <span className="text-xs font-medium text-[#64748B]">Connected Banks</span>
          <span className="w-6 h-6 rounded-md bg-[#ECFDF5] text-[#10A66A] inline-flex items-center justify-center shrink-0">
            <Building2 className="w-3.5 h-3.5" aria-hidden="true" />
          </span>
        </div>
        <div className="mt-1.5 flex items-baseline justify-between gap-2 w-full">
          <span className="font-mono text-[22px] font-semibold tabular-nums text-[#1769E0] leading-none">
            {snapshot.connectedBanks.length}
          </span>
          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#10A66A] whitespace-nowrap">
            <span className="w-1.5 h-1.5 rounded-full bg-[#10A66A]" />
            Healthy
          </span>
        </div>
        <div className="mt-1.5 text-[11px] text-[#64748B] truncate w-full" title={connectedBankNames}>
          {connectedBankNames || snapshot.actor.bankName}
        </div>
      </button>
    </section>
  );
}
