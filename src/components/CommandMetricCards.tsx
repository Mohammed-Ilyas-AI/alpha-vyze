import type { ReactNode } from 'react';
import { ArrowLeftRight, Building2, Clock, FolderKanban, ShieldAlert } from 'lucide-react';
import type { BankScope, Severity, WorkspaceSnapshot } from '../domain/types';
import { formatCompactINR, paiseBigInt } from '../domain/types';

interface CommandMetricCardsProps {
  snapshot: WorkspaceSnapshot;
  onSelectBankScope?: (scope: BankScope) => void;
}

const SEV: Array<{ s: Severity; c: string; l: string }> = [
  { s: 'CRITICAL', c: '#E53945', l: 'Crit' },
  { s: 'HIGH', c: '#F97316', l: 'High' },
  { s: 'MEDIUM', c: '#E5A12B', l: 'Med' },
  { s: 'LOW', c: '#38BDF8', l: 'Low' },
];

function Card({
  testId,
  label,
  icon,
  iconTone,
  value,
  unit,
  children,
  onClick,
}: {
  testId: string;
  label: string;
  icon: ReactNode;
  iconTone: string;
  value: ReactNode;
  unit?: ReactNode;
  children: ReactNode;
  onClick?: () => void;
}) {
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      data-testid={testId}
      className="vyze-card px-3.5 py-2.5 flex flex-col gap-1.5 text-left min-w-0 hover:border-[#C6DCF9] transition-colors"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11.5px] font-medium text-[#64748B] truncate">{label}</span>
        <span className={`w-6 h-6 rounded-md inline-flex items-center justify-center shrink-0 ${iconTone}`}>{icon}</span>
      </div>
      <div className="flex items-baseline gap-2 min-w-0">
        <span className="font-mono text-[22px] leading-none font-semibold tabular-nums text-[#102B50]">{value}</span>
        {unit && <span className="text-[11px] text-[#64748B] truncate">{unit}</span>}
      </div>
      <div className="min-w-0">{children}</div>
    </Tag>
  );
}

function StackBar({ parts }: { parts: Array<{ v: number; c: string; title: string }> }) {
  const total = parts.reduce((s, p) => s + p.v, 0);
  return (
    <div className="flex h-1.5 w-full rounded-full overflow-hidden bg-[#EDF2F9]" role="img" aria-label={parts.map((p) => `${p.title} ${p.v}`).join(', ')}>
      {total > 0 && parts.map((p) => (p.v > 0 ? <span key={p.title} title={`${p.title}: ${p.v}`} style={{ width: `${(p.v / total) * 100}%`, background: p.c }} /> : null))}
    </div>
  );
}

/** Five Command Center KPIs. Every number is derived from the tenant-scoped snapshot. */
export function CommandMetricCards({ snapshot, onSelectBankScope }: CommandMetricCardsProps) {
  const txs = [...snapshot.transactions, ...snapshot.partnerFeedTransactions];
  const disp = { ALLOW: 0, REVIEW: 0, HOLD_RECOMMENDED: 0 };
  let valuePaise = 0n;
  for (const t of txs) {
    disp[t.riskDisposition] += 1;
    valuePaise += paiseBigInt(t.amount);
  }

  const sevCounts: Record<Severity, number> = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
  for (const a of snapshot.alerts) sevCounts[a.severity] += 1;
  const unacked = snapshot.alerts.filter((a) => !a.acknowledged).length;

  const openCases = snapshot.cases.filter((c) => c.status !== 'CLOSED' && c.status !== 'RESOLVED');
  const exposure = openCases.reduce((acc, c) => acc + paiseBigInt(c.totalObservedExposure), 0n);
  const investigating = openCases.filter((c) => c.status === 'INVESTIGATING' || c.status === 'NEW').length;
  const awaiting = openCases.length - investigating;

  const awaitingApproval = snapshot.actions.filter((a) => a.status === 'APPROVAL_REQUIRED' || a.status === 'PROPOSED' || a.status === 'POLICY_EVALUATED').length;
  const approved = snapshot.actions.filter((a) => a.status === 'APPROVED' || a.status === 'AUTO_PERMITTED').length;
  const receipts = snapshot.actions.filter((a) => a.status === 'ACKNOWLEDGED' || a.status === 'REQUESTED').length;
  const pending = awaitingApproval + approved;

  const banks = snapshot.connectedBanks;

  return (
    <section
      aria-label="Command Center key metrics"
      data-testid="command-metric-cards"
      className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3"
    >
      <Card
        testId="metric-total-transactions"
        label="Total Transactions"
        icon={<ArrowLeftRight className="w-3.5 h-3.5" aria-hidden="true" />}
        iconTone="bg-[#EFF5FF] text-[#1769E0]"
        value={txs.length.toLocaleString('en-IN')}
        unit={`${formatCompactINR(valuePaise)} · +${snapshot.auxiliaryEvents.length} aux`}
      >
        <StackBar
          parts={[
            { v: disp.ALLOW, c: '#38BDF8', title: 'Allowed' },
            { v: disp.REVIEW, c: '#E5A12B', title: 'Review' },
            { v: disp.HOLD_RECOMMENDED, c: '#E53945', title: 'Hold' },
          ]}
        />
        <div className="mt-1 flex justify-between font-mono text-[10px] text-[#64748B]">
          <span>{disp.ALLOW} allow</span>
          <span className="text-[#A16207]">{disp.REVIEW} review</span>
          <span className="text-[#E53945]">{disp.HOLD_RECOMMENDED} hold</span>
        </div>
      </Card>

      <Card
        testId="metric-active-alerts"
        label="Active Alerts"
        icon={<ShieldAlert className="w-3.5 h-3.5" aria-hidden="true" />}
        iconTone="bg-[#FDECEE] text-[#E53945]"
        value={snapshot.alerts.length}
        unit={`${unacked} unacknowledged`}
      >
        <div className="grid grid-cols-4 gap-1">
          {SEV.map(({ s, c, l }) => (
            <div key={s} className="rounded-md bg-[#F8FBFF] border border-[#E2EAF4] px-1 py-0.5 text-center" title={`${s}: ${sevCounts[s]}`}>
              <div className="font-mono text-[11px] font-semibold tabular-nums" style={{ color: sevCounts[s] ? c : '#94A3B8' }}>
                {sevCounts[s]}
              </div>
              <div className="text-[9px] text-[#64748B] leading-none">{l}</div>
            </div>
          ))}
        </div>
      </Card>

      <Card
        testId="metric-open-cases"
        label="Open Cases"
        icon={<FolderKanban className="w-3.5 h-3.5" aria-hidden="true" />}
        iconTone="bg-[#F3F0FC] text-[#8064D8]"
        value={openCases.length}
        unit={`${formatCompactINR(exposure)} exposure`}
      >
        <StackBar
          parts={[
            { v: investigating, c: '#1769E0', title: 'Investigating' },
            { v: awaiting, c: '#E5A12B', title: 'Awaiting action/customer' },
          ]}
        />
        <div className="mt-1 flex justify-between font-mono text-[10px] text-[#64748B]">
          <span className="text-[#1769E0]">{investigating} investigating</span>
          <span>{awaiting} awaiting</span>
        </div>
      </Card>

      <Card
        testId="metric-pending-actions"
        label="Pending Actions"
        icon={<Clock className="w-3.5 h-3.5" aria-hidden="true" />}
        iconTone="bg-[#FDF6E3] text-[#A16207]"
        value={pending}
        unit={`${receipts} receipt${receipts === 1 ? '' : 's'}`}
      >
        <div className="flex items-center gap-1.5 font-mono text-[10px]">
          <span className="rounded bg-[#FDF6E3] text-[#A16207] px-1.5 py-0.5">{awaitingApproval} need 4-eyes</span>
          <span className="rounded bg-[#E8F7F0] text-[#0B7A50] px-1.5 py-0.5">{approved} approved</span>
        </div>
      </Card>

      <Card
        testId="metric-connected-banks"
        label="Connected Banks"
        icon={<Building2 className="w-3.5 h-3.5" aria-hidden="true" />}
        iconTone="bg-[#E8F7F0] text-[#10A66A]"
        value={banks.length}
        unit={banks.length > 1 ? 'multi-bank scope' : 'single-bank scope'}
        onClick={banks.length > 1 ? () => onSelectBankScope?.('ALL_AUTHORIZED') : undefined}
      >
        <div className="flex flex-wrap gap-1">
          {banks.map((b) => (
            <span key={b.id} className="inline-flex items-center gap-1 rounded-md border border-[#E2EAF4] bg-[#F8FBFF] px-1.5 py-0.5 text-[10px] text-[#102B50]" title={`${b.name} · ${b.transactionCount} txns · ${b.flaggedCount} flagged`}>
              <span className={`w-1.5 h-1.5 rounded-full ${b.status === 'LIVE' ? 'bg-[#10A66A]' : 'bg-[#1769E0]'}`} />
              {b.shortName}
              <span className="font-mono text-[#64748B]">{b.flaggedCount}</span>
            </span>
          ))}
        </div>
      </Card>
    </section>
  );
}
