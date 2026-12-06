import { useMemo } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Building2,
  FileCheck2,
  ShieldAlert,
  FolderOpen,
} from 'lucide-react';
import { detectPromptInjectionAttempt } from '../domain/evidenceGuard';
import type {
  AlertRecord,
  CaseRecord,
  Severity,
  TenantId,
  WorkspaceSnapshot,
} from '../domain/types';
import { formatINR, paiseBigInt } from '../domain/types';

export interface DerivedTriggeredAlert {
  id: string;
  title: string;
  severity: Severity;
  tenantId: TenantId;
  bankName: string;
  bankShortName: string;
  maskedAccount: string;
  amountLabel?: string;
  timestamp: string;
  explanation: string;
  relatedTransactionId?: string;
  caseId?: string;
  alertRecord?: AlertRecord;
}

interface TransactionIntelligencePanelProps {
  snapshot: WorkspaceSnapshot;
  selectedAlertId: string | null;
  priorityCase: CaseRecord | null;
  onSelectAlert: (alert: DerivedTriggeredAlert) => void;
  onOpenCase: (caseId: string, sectionId?: string) => void;
}

function freshness(ts: string): string {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(ts)) / 60000));
  if (Number.isNaN(m)) return '';
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.round(m / 60)}h ago`;
  return `${Math.round(m / 1440)}d ago`;
}

const SEVERITY_ORDER: Record<Severity, number> = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3,
};

const BANK_LABELS: Record<TenantId, { full: string; short: string }> = {
  'tenant-velora-demo': { full: 'Vaigai Bank', short: 'Vaigai' },
  'tenant-northstar-demo': { full: 'Konkan Bank', short: 'Konkan' },
  'tenant-orbis-demo': { full: 'Nandi Bank', short: 'Nandi' },
};

function formatShortTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function severityPillClass(severity: Severity): string {
  if (severity === 'CRITICAL') {
    return 'bg-[#FEF2F3] text-[#C81E2B] border border-[#F8B4B9]';
  }
  if (severity === 'HIGH') {
    return 'bg-[#FEF2F3] text-[#E53945] border border-[#FAD1D5]';
  }
  if (severity === 'MEDIUM') {
    return 'bg-[#FFF8EB] text-[#B45309] border border-[#F5DAA6]';
  }
  return 'bg-[#ECFEFF] text-[#0E7490] border border-[#A5F3FC]';
}

export function buildSortedTriggeredAlerts(
  snapshot: WorkspaceSnapshot
): DerivedTriggeredAlert[] {
  const items: DerivedTriggeredAlert[] = [];
  const allTxs = [...snapshot.transactions, ...snapshot.partnerFeedTransactions];

  for (const alert of snapshot.alerts) {
    const bankMeta = BANK_LABELS[alert.tenantId] ?? {
      full: 'Vaigai Bank',
      short: 'Vaigai',
    };
    const relatedTx =
      allTxs.find(
        (t) =>
          t.tenantId === alert.tenantId &&
          t.accountId === alert.accountId &&
          t.riskDisposition === 'HOLD_RECOMMENDED' &&
          t.paymentStatus === 'PENDING'
      ) ??
      allTxs.find(
        (t) =>
          t.tenantId === alert.tenantId &&
          t.accountId === alert.accountId &&
          t.riskDisposition !== 'ALLOW'
      );

    const cleanTitle = alert.title.includes('—')
      ? alert.title.split('—')[0].trim()
      : alert.title;

    items.push({
      id: alert.id,
      title: cleanTitle,
      severity: alert.severity,
      tenantId: alert.tenantId,
      bankName: bankMeta.full,
      bankShortName: bankMeta.short,
      maskedAccount: alert.maskedAccount,
      amountLabel: formatINR(alert.windowOutflow),
      timestamp: alert.createdAt,
      explanation: `${alert.intentCount} rapid transfer intents exceeded ${snapshot.policy.windowMinutes}m policy threshold.`,
      relatedTransactionId: relatedTx?.id,
      caseId: alert.caseId,
      alertRecord: alert,
    });
  }

  // Correlated security & beneficiary anomaly alerts strictly within authorized bankScope
  const veloraCase = snapshot.cases.find((c) => c.tenantId === 'tenant-velora-demo');
  const newDevice = snapshot.auxiliaryEvents.find(
    (e) => e.eventType === 'NEW_DEVICE_LOGIN'
  );
  if (newDevice) {
    const bankMeta = BANK_LABELS[newDevice.tenantId];
    const linkedTx = allTxs.find(
      (t) =>
        t.tenantId === newDevice.tenantId &&
        t.accountId === newDevice.accountId &&
        t.riskDisposition === 'HOLD_RECOMMENDED'
    );
    items.push({
      id: newDevice.id,
      title: 'Untrusted Device Session',
      severity: 'HIGH',
      tenantId: newDevice.tenantId,
      bankName: bankMeta.full,
      bankShortName: bankMeta.short,
      maskedAccount: linkedTx?.maskedAccount ?? newDevice.accountId,
      amountLabel: linkedTx ? formatINR(linkedTx.amount) : undefined,
      timestamp: newDevice.timestamp,
      explanation: newDevice.summary,
      relatedTransactionId: linkedTx?.id,
      caseId: veloraCase?.id ?? snapshot.cases[0]?.id,
    });
  }

  const newBeneficiary = snapshot.auxiliaryEvents.find(
    (e) => e.eventType === 'NEW_BENEFICIARY_ADDED'
  );
  if (newBeneficiary) {
    const bankMeta = BANK_LABELS[newBeneficiary.tenantId];
    const linkedTx = allTxs.find(
      (t) =>
        t.tenantId === newBeneficiary.tenantId &&
        t.accountId === newBeneficiary.accountId &&
        t.paymentStatus === 'PENDING' &&
        t.riskDisposition !== 'ALLOW'
    );
    items.push({
      id: newBeneficiary.id,
      title: 'New Payee Velocity Spike',
      severity: 'MEDIUM',
      tenantId: newBeneficiary.tenantId,
      bankName: bankMeta.full,
      bankShortName: bankMeta.short,
      maskedAccount: linkedTx?.maskedAccount ?? newBeneficiary.accountId,
      amountLabel: linkedTx ? formatINR(linkedTx.amount) : undefined,
      timestamp: newBeneficiary.timestamp,
      explanation: newBeneficiary.summary,
      relatedTransactionId: linkedTx?.id,
      caseId: veloraCase?.id ?? snapshot.cases[0]?.id,
    });
  }

  items.sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) return sevDiff;
    return new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime();
  });

  return items;
}

export function TransactionIntelligencePanel({
  snapshot,
  selectedAlertId,
  priorityCase,
  onSelectAlert,
  onOpenCase,
}: TransactionIntelligencePanelProps) {
  const triggeredAlerts = useMemo(
    () => buildSortedTriggeredAlerts(snapshot),
    [snapshot]
  );

  const allTxs = useMemo(
    () => [...snapshot.transactions, ...snapshot.partnerFeedTransactions],
    [snapshot.transactions, snapshot.partnerFeedTransactions]
  );

  const activeAlert = useMemo(() => {
    if (selectedAlertId) {
      const match = triggeredAlerts.find((a) => a.id === selectedAlertId);
      if (match) return match;
    }
    if (priorityCase) {
      const byCase = triggeredAlerts.find((a) => a.caseId === priorityCase.id);
      if (byCase) return byCase;
    }
    return triggeredAlerts[0] ?? null;
  }, [triggeredAlerts, selectedAlertId, priorityCase]);

  const priorityCases = useMemo(() => {
    const rank: Record<string, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
    return snapshot.cases
      .filter((c) => c.status !== 'CLOSED' && c.status !== 'RESOLVED')
      .sort((x, y) => rank[x.severity] - rank[y.severity] || Number(paiseBigInt(y.totalObservedExposure) - paiseBigInt(x.totalObservedExposure)))
      .slice(0, 6);
  }, [snapshot.cases]);

  const relatedTransaction = useMemo(() => {
    if (!priorityCase) return null;
    if (activeAlert?.relatedTransactionId) {
      const exact = allTxs.find((t) => t.id === activeAlert.relatedTransactionId);
      if (exact) return exact;
    }
    return (
      allTxs.find(
        (t) =>
          t.tenantId === priorityCase.tenantId &&
          t.opaqueAccountToken === priorityCase.opaqueAccountToken &&
          t.riskDisposition === 'HOLD_RECOMMENDED' &&
          t.paymentStatus === 'PENDING'
      ) ??
      allTxs.find(
        (t) =>
          t.tenantId === priorityCase.tenantId &&
          t.opaqueAccountToken === priorityCase.opaqueAccountToken &&
          t.riskDisposition !== 'ALLOW'
      ) ??
      null
    );
  }, [priorityCase, activeAlert, allTxs]);

  const caseActions = useMemo(() => {
    if (!priorityCase) return [];
    return snapshot.actions.filter((a) => a.caseId === priorityCase.id);
  }, [snapshot.actions, priorityCase]);

  const acknowledgedReceipts = useMemo(() => {
    if (!priorityCase) return [];
    return snapshot.receipts.filter(
      (r) => r.caseId === priorityCase.id && r.status === 'ACKNOWLEDGED'
    );
  }, [snapshot.receipts, priorityCase]);

  const hasPromptInjectionEvidence = useMemo(() => {
    if (!relatedTransaction) return false;
    return detectPromptInjectionAttempt(relatedTransaction.memo);
  }, [relatedTransaction]);

  const shortRiskExplanation = useMemo(() => {
    if (!priorityCase) return '';
    const matchingAlert = snapshot.alerts.find((a) => a.caseId === priorityCase.id);
    if (matchingAlert) {
      return `${matchingAlert.intentCount} rapid outbound intents (${formatINR(
        matchingAlert.windowOutflow
      )}) breached ${snapshot.policy.windowMinutes}m velocity policy (${matchingAlert.triggeredRules
        .slice(0, 2)
        .join(', ')}).`;
    }
    return priorityCase.supervisorSynthesis;
  }, [priorityCase, snapshot.alerts, snapshot.policy.windowMinutes]);

  return (
    <aside
      aria-label="Triggered Alerts and Priority Case"
      className="flex flex-col gap-3 h-full min-h-0"
    >
      {/* SECTION 1: TRIGGERED ALERTS (ORDERED CRITICAL -> HIGH -> MEDIUM -> LOW) */}
      <div
        data-testid="triggered-alerts-panel"
        className="vyze-card flex flex-col overflow-hidden flex-1 min-h-[92px] bg-white"
      >
        <div className="px-3.5 py-2.5 border-b border-[#E2EAF4] flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-[13.5px] font-semibold text-[#102B50]">
              Triggered Alerts
            </h2>
            <span className="font-mono text-[11px] font-semibold px-1.5 py-0.25 rounded-full bg-[#FEF2F3] text-[#E53945] tabular-nums">
              {triggeredAlerts.length}
            </span>
          </div>
          <span className="text-[10.5px] font-medium text-[#64748B]">
            Severity order
          </span>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[#EDF2F9]">
          {triggeredAlerts.length === 0 ? (
            <div className="p-4 text-center text-xs text-[#64748B]">
              No triggered alerts in active bank scope.
            </div>
          ) : (
            triggeredAlerts.map((alert) => {
              const isSelected = activeAlert?.id === alert.id;
              return (
                <button
                  key={alert.id}
                  type="button"
                  data-testid={`triggered-alert-row-${alert.id}`}
                  onClick={() => onSelectAlert(alert)}
                  className={`w-full text-left px-3.5 py-2 transition-colors space-y-1 ${
                    isSelected
                      ? 'bg-[#EDF4FF] border-l-[3px] border-l-[#1769E0]'
                      : alert.severity === 'CRITICAL' || alert.severity === 'HIGH'
                        ? 'hover:bg-[#FEF6F7] border-l-[3px] border-l-[#E53945]'
                        : 'hover:bg-[#FFFBF2] border-l-[3px] border-l-[#E5A12B]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[12px] font-semibold text-[#102B50] truncate">
                      {alert.title}
                    </span>
                    <span
                      className={`font-mono text-[9.5px] font-semibold px-1.5 py-0.5 rounded shrink-0 ${severityPillClass(
                        alert.severity
                      )}`}
                    >
                      {alert.severity}
                    </span>
                  </div>

                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="font-mono text-[#102B50] truncate">
                      {alert.maskedAccount
                        .toLowerCase()
                        .startsWith(alert.bankShortName.toLowerCase())
                        ? alert.maskedAccount
                        : `${alert.bankShortName} · ${alert.maskedAccount}`}
                    </span>
                    {alert.amountLabel && (
                      <span className="font-mono font-semibold text-[#102B50] tabular-nums whitespace-nowrap shrink-0">
                        {alert.amountLabel}
                      </span>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2 text-[10px] text-[#64748B]">
                    <span className="truncate">{alert.bankName}</span>
                    <span className="font-mono tabular-nums shrink-0">
                      {formatShortTime(alert.timestamp)} IST · {freshness(alert.timestamp)}
                    </span>
                  </div>
                  <div className="flex items-center gap-1 min-w-0">
                    {(alert.alertRecord?.triggeredRules ?? []).slice(0, 2).map((r) => (
                      <span key={r} className="truncate rounded bg-[#F4F7FC] border border-[#E2EAF4] px-1 py-px font-mono text-[9px] text-[#475569]">
                        {r}
                      </span>
                    ))}
                    {alert.caseId && (
                      <span className="ml-auto shrink-0 rounded bg-[#EFF5FF] px-1 py-px font-mono text-[9px] font-semibold text-[#1769E0]">
                        {snapshot.cases.find((c) => c.id === alert.caseId)?.displayCode ?? 'CASE'} · {snapshot.cases.find((c) => c.id === alert.caseId)?.status ?? 'LINKED'}
                      </span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* SECTION 2: PRIORITY CASES — each row opens the Investigation Room */}
      <div data-testid="priority-case-panel" className="vyze-card shrink-0 flex flex-col overflow-hidden bg-white">
        <div className="px-3.5 py-2.5 border-b border-[#E2EAF4] flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-1.5">
            <FolderOpen className="w-4 h-4 text-[#1769E0]" aria-hidden="true" />
            <h2 className="text-[13.5px] font-semibold text-[#102B50]">Priority Cases</h2>
            <span className="font-mono text-[11px] font-semibold px-1.5 rounded-full bg-[#FEF2F3] text-[#E53945] tabular-nums">{priorityCases.length}</span>
          </div>
          <span className="text-[10.5px] font-medium text-[#64748B]">Click to investigate</span>
        </div>
        {priorityCases.length === 0 ? (
          <div className="p-5 text-center text-xs text-[#64748B]">No unresolved cases in the selected bank scope.</div>
        ) : (
          <div className="max-h-[210px] overflow-y-auto divide-y divide-[#EDF2F9]">
            {priorityCases.map((c, idx) => {
              const pLevel = c.severity === 'CRITICAL' ? 'P0' : c.severity === 'HIGH' ? 'P1' : 'P2';
              const pClass = pLevel === 'P0' ? 'bg-[#FDECEE] text-[#C62835]' : pLevel === 'P1' ? 'bg-[#FFF4E5] text-[#B45309]' : 'bg-[#EFF5FF] text-[#1769E0]';
              const done = c.agentTasks.filter((t) => t.status === 'COMPLETED').length;
              const total = c.agentTasks.filter((t) => t.status !== 'NOT_APPLICABLE').length;
              const pending = snapshot.actions.some((a) => a.caseId === c.id && (a.status === 'APPROVAL_REQUIRED' || a.status === 'PROPOSED'));
              const statusLabel = pending ? 'Awaiting approval' : c.status.replace(/_/g, ' ').toLowerCase();
              return (
                <button
                  key={c.id}
                  type="button"
                  data-testid={idx === 0 ? 'open-priority-case-btn' : `priority-case-row-${c.id}`}
                  onClick={() => onOpenCase(c.id)}
                  className="group w-full text-left px-3.5 py-2 flex items-center gap-2.5 hover:bg-[#F5F9FF] transition-colors"
                  title={`${c.title} — open in Investigation Room`}
                >
                  <span className={`grid h-8 w-8 shrink-0 place-items-center rounded-lg ${c.severity === 'CRITICAL' ? 'bg-[#FDECEE] text-[#E53945]' : 'bg-[#EFF5FF] text-[#1769E0]'}`}>
                    <FolderOpen className="h-4 w-4" aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <span data-testid={idx === 0 ? 'priority-case-id' : undefined} className="font-mono text-[12px] font-semibold text-[#102B50]">{c.displayCode}</span>
                      <span className={`rounded px-1 font-mono text-[9.5px] font-semibold ${pClass}`}>{pLevel}</span>
                      <span className="ml-auto font-mono text-[12px] font-semibold tabular-nums text-[#102B50]" data-testid={idx === 0 ? 'priority-case-amount' : undefined}>{formatINR(c.totalObservedExposure)}</span>
                    </span>
                    <span className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-[#64748B]">
                      <span className="truncate">{c.title} · {c.bankName}</span>
                      <span className={`ml-auto shrink-0 inline-flex items-center gap-1 font-medium ${pending ? 'text-[#B45309]' : 'text-[#1769E0]'}`}>
                        <span className={`h-1.5 w-1.5 rounded-full ${pending ? 'bg-[#E5A12B]' : 'bg-[#1769E0] animate-pulse'}`} />
                        <span className="capitalize">{statusLabel}</span>
                      </span>
                    </span>
                    <span className="mt-1 flex items-center gap-2">
                      <span className="h-1 flex-1 overflow-hidden rounded-full bg-[#EDF2F9]">
                        <span className="block h-full rounded-full bg-gradient-to-r from-[#1769E0] to-[#38BDF8] transition-[width] duration-700" style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
                      </span>
                      <span className="font-mono text-[9.5px] text-[#64748B]">agents {done}/{total}</span>
                      <ArrowUpRight className="h-3.5 w-3.5 text-[#94A3B8] group-hover:text-[#1769E0] transition-colors" aria-hidden="true" />
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
}
