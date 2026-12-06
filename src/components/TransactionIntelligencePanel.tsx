import { useMemo } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Building2,
  FileCheck2,
  ShieldAlert,
} from 'lucide-react';
import { detectPromptInjectionAttempt } from '../domain/evidenceGuard';
import type {
  AlertRecord,
  CaseRecord,
  Severity,
  TenantId,
  WorkspaceSnapshot,
} from '../domain/types';
import { formatINR } from '../domain/types';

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

      {/* SECTION 2: SINGLE PRIORITY CASE WITH IMMEDIATELY VISIBLE OPEN CASE CTA */}
      <div
        data-testid="priority-case-panel"
        className="vyze-card shrink-0 flex flex-col overflow-hidden bg-white"
      >
        <div className="px-3.5 py-2.5 border-b border-[#E2EAF4] flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-1.5">
            <ShieldAlert className="w-4 h-4 text-[#1769E0]" aria-hidden="true" />
            <h2 className="text-[13.5px] font-semibold text-[#102B50]">
              Priority Case
            </h2>
          </div>
          {priorityCase && (
            <span
              className={`font-mono text-[10px] font-semibold px-2 py-0.5 rounded ${severityPillClass(
                priorityCase.severity
              )}`}
            >
              {priorityCase.severity}
            </span>
          )}
        </div>

        {priorityCase ? (
          <>
            <div className="px-3.5 py-2.5 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div data-testid="priority-case-id" className="font-mono text-[12.5px] font-semibold text-[#102B50] truncate">
                    {priorityCase.displayCode} <span className="text-[#94A3B8] font-normal">· {priorityCase.id}</span>
                  </div>
                  <div className="text-[11px] text-[#475569] truncate">{priorityCase.title}</div>
                </div>
                <div className="text-right shrink-0">
                  <div data-testid="priority-case-amount" className="font-mono text-[14px] font-semibold text-[#102B50] tabular-nums">
                    {formatINR(priorityCase.totalObservedExposure)}
                  </div>
                  <div className="text-[9.5px] text-[#64748B]">observed exposure</div>
                </div>
              </div>
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="inline-flex items-center gap-1.5 text-[#102B50] truncate">
                  <Building2 className="w-3.5 h-3.5 text-[#1769E0] shrink-0" aria-hidden="true" />
                  <span className="truncate">{priorityCase.bankName}</span>
                  <span className="font-mono text-[#475569]">{priorityCase.maskedAccount.replace(/^[A-Za-z]+\s+/, '')}</span>
                </span>
                <span data-testid="priority-related-txn-id" className="font-mono text-[10.5px] text-[#1769E0] shrink-0">
                  {relatedTransaction?.id ?? '—'}
                </span>
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {[
                  ['Agents done', `${priorityCase.agentTasks.filter((t) => t.status === 'COMPLETED').length}/${priorityCase.agentTasks.filter((t) => t.status !== 'NOT_APPLICABLE').length}`],
                  ['Evidence', String(priorityCase.evidenceIds.length)],
                  ['Truth chain', `${priorityCase.truthChain.filter((t) => t.reached).length}/${priorityCase.truthChain.length}`],
                ].map(([k, v]) => (
                  <div key={k} className="rounded-lg bg-[#F8FBFF] border border-[#E2EAF4] px-2 py-1">
                    <div className="text-[9.5px] text-[#64748B]">{k}</div>
                    <div className="font-mono text-[12px] font-semibold text-[#102B50] tabular-nums">{v}</div>
                  </div>
                ))}
              </div>
              <p className="text-[11px] text-[#334155] leading-snug line-clamp-2" title={shortRiskExplanation}>
                {shortRiskExplanation}
              </p>
              {hasPromptInjectionEvidence && (
                <p className="text-[10px] text-[#B45309] bg-[#FFF8EB] border border-[#F5DAA6] rounded px-2 py-0.5">
                  Untrusted memo prompt-injection text quarantined as literal evidence.
                </p>
              )}
              <div className="flex items-center gap-1.5 font-mono text-[10.5px] font-semibold">
                {acknowledgedReceipts.length > 0 ? (
                  <span className="inline-flex items-center gap-1 text-[#10A66A]">
                    <FileCheck2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    SIMULATED_EXECUTION · {acknowledgedReceipts[0].bankConnectorRef}
                  </span>
                ) : caseActions.length > 0 ? (
                  <span className="text-[#B45309]">
                    {caseActions[0].status === 'APPROVAL_REQUIRED' ? 'PROPOSED · awaiting 4-eyes approval' : `${caseActions[0].status} · no hold receipt yet`}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-[#475569]">
                    <AlertTriangle className="w-3.5 h-3.5 text-[#E5A12B] shrink-0" aria-hidden="true" />
                    NO HOLD EXECUTED · {priorityCase.status}
                  </span>
                )}
              </div>
            </div>

            {/* Pinned Prominent CTA — Always visible above the fold at 1440x900 */}
            <div className="px-3.5 py-2 border-t border-[#E2EAF4] bg-[#F8FBFF] shrink-0 flex gap-2">
              <button
                type="button"
                data-testid="open-priority-case-btn"
                onClick={() => onOpenCase(priorityCase.id, 'inv-top')}
                className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg bg-[#1769E0] hover:bg-[#1358BF] text-white text-xs font-semibold tracking-wide shadow-xs transition-colors"
              >
                <span>OPEN CASE</span>
                
                <ArrowUpRight className="w-4 h-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => onOpenCase(priorityCase.id, 'inv-fund-map')}
                className="inline-flex items-center px-3 rounded-lg border border-[#D4E3FA] bg-white text-[11px] font-semibold text-[#1769E0] hover:bg-[#EFF5FF]"
              >
                Fund map
              </button>
            </div>
          </>
        ) : (
          <div className="p-6 flex-1 flex items-center justify-center text-center text-xs text-[#64748B]">
            No unresolved priority cases in the selected bank scope.
          </div>
        )}
      </div>
    </aside>
  );
}
