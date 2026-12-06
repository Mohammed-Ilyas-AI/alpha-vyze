import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Play, RotateCcw, Zap } from 'lucide-react';
import type {
  BankScope,
  CaseRecord,
  RiskHotspotRecord,
  ScenarioDescriptor,
  Severity,
  TenantId,
  WorkspaceSnapshot,
} from '../domain/types';
import { CommandMetricCards } from './CommandMetricCards';
import { DashboardCharts } from './DashboardCharts';
import { AlertQueuePage } from './AlertQueuePage';
import { TransactionExplorerPage } from './TransactionExplorerPage';
import { LiveTransactionFeed, type FeedEventItem } from './LiveTransactionFeed';
import { MultiBankMap } from './MultiBankMap';
import {
  buildSortedTriggeredAlerts,
  TransactionIntelligencePanel,
  type DerivedTriggeredAlert,
} from './TransactionIntelligencePanel';

interface ObserveSurfaceProps {
  snapshot: WorkspaceSnapshot;
  scenarios: ScenarioDescriptor[];
  activeNavItemId: string;
  bankScope: BankScope;
  busyScenario: boolean;
  globalSearch: string;
  externalFocusCaseId: string | null;
  onClearExternalFocusCaseId: () => void;
  onSelectBankScope: (scope: BankScope) => void;
  onRunScenario: (scenarioId: string) => Promise<void>;
  onStartStressRun: (simulateCrash: boolean) => Promise<void>;
  onResumeStressRun: () => Promise<void>;
  onOpenCase: (caseId: string, sectionId?: string) => void;
  onBackToCommandCenter: () => void;
}

const SEVERITY_RANK: Record<Severity, number> = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3,
};

export function ObserveSurface({
  snapshot,
  scenarios,
  activeNavItemId,
  bankScope,
  busyScenario,
  globalSearch,
  externalFocusCaseId,
  onClearExternalFocusCaseId,
  onSelectBankScope,
  onRunScenario,
  onStartStressRun,
  onResumeStressRun,
  onOpenCase,
  onBackToCommandCenter,
}: ObserveSurfaceProps) {
  const [selectedAlertId, setSelectedAlertId] = useState<string | null>(null);
  const [selectedCaseId, setSelectedCaseId] = useState<string | null>(null);
  const [selectedHotspotId, setSelectedHotspotId] = useState<string | null>(null);

  // Dedicated Transactions sub-page state (strictly isolated from Command Center)
  const [txPageSelectedId, setTxPageSelectedId] = useState<string | null>(null);
  const [txPageBankFilter, setTxPageBankFilter] = useState<TenantId | null>(null);
  const [txPagePaused, setTxPagePaused] = useState(false);
  const [selectedTypology, setSelectedTypology] = useState('SC-02');

  const unresolvedCasesSorted = useMemo(() => {
    return [...snapshot.cases]
      .filter((c) => c.status !== 'CLOSED' && c.status !== 'RESOLVED')
      .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
  }, [snapshot.cases]);

  const sortedAlerts = useMemo(
    () => buildSortedTriggeredAlerts(snapshot),
    [snapshot]
  );

  // Auto-select highest-severity unresolved incident on load and whenever scenario or bankScope changes
  useEffect(() => {
    const topCase = unresolvedCasesSorted[0] ?? snapshot.cases[0] ?? null;
    setSelectedCaseId((prev) => {
      if (prev && unresolvedCasesSorted.some((c) => c.id === prev)) {
        return prev;
      }
      return topCase?.id ?? null;
    });

    const topAlert = sortedAlerts[0] ?? null;
    setSelectedAlertId((prev) => {
      if (prev && sortedAlerts.some((a) => a.id === prev)) {
        return prev;
      }
      return topAlert?.id ?? null;
    });

    setSelectedHotspotId((prev) => {
      if (prev && snapshot.riskHotspots.some((h) => h.id === prev)) {
        return prev;
      }
      const matchingHotspot =
        snapshot.riskHotspots.find(
          (h) => topCase && h.relatedCaseId === topCase.id && !h.isInstitutionHub
        ) ??
        snapshot.riskHotspots.find(
          (h) => topCase && h.relatedCaseId === topCase.id
        ) ??
        snapshot.riskHotspots[0] ??
        null;
      return matchingHotspot?.id ?? null;
    });
  }, [
    snapshot.activeScenarioId,
    snapshot.activeBankScope,
    unresolvedCasesSorted,
    snapshot.cases,
    sortedAlerts,
    snapshot.riskHotspots,
  ]);

  // Sync external focus requests (e.g. from VYZE Voice or header notification bell)
  useEffect(() => {
    if (!externalFocusCaseId) return;
    if (snapshot.cases.some((c) => c.id === externalFocusCaseId)) {
      setSelectedCaseId(externalFocusCaseId);
      const alertMatch = sortedAlerts.find((a) => a.caseId === externalFocusCaseId);
      if (alertMatch) setSelectedAlertId(alertMatch.id);
      const hsMatch = snapshot.riskHotspots.find(
        (h) => h.relatedCaseId === externalFocusCaseId
      );
      if (hsMatch) setSelectedHotspotId(hsMatch.id);
    }
    onClearExternalFocusCaseId();
  }, [
    externalFocusCaseId,
    onClearExternalFocusCaseId,
    snapshot.cases,
    sortedAlerts,
    snapshot.riskHotspots,
  ]);

  const priorityCase: CaseRecord | null = useMemo(() => {
    if (selectedCaseId) {
      const exact = unresolvedCasesSorted.find((c) => c.id === selectedCaseId);
      if (exact) return exact;
    }
    return unresolvedCasesSorted[0] ?? snapshot.cases[0] ?? null;
  }, [selectedCaseId, unresolvedCasesSorted, snapshot.cases]);

  const handleSelectAlert = (alert: DerivedTriggeredAlert) => {
    setSelectedAlertId(alert.id);
    if (alert.caseId) {
      setSelectedCaseId(alert.caseId);
    }
    const matchingHotspot =
      snapshot.riskHotspots.find(
        (h) =>
          alert.id === 'E-SEC-001' && h.id === 'hotspot-velora-noida-origin'
      ) ??
      snapshot.riskHotspots.find(
        (h) => alert.caseId && h.relatedCaseId === alert.caseId
      ) ??
      snapshot.riskHotspots.find((h) => h.bankId === alert.tenantId);
    if (matchingHotspot) {
      setSelectedHotspotId(matchingHotspot.id);
    }
  };

  const handleSelectHotspot = (hotspot: RiskHotspotRecord) => {
    setSelectedHotspotId(hotspot.id);
    if (hotspot.relatedCaseId) {
      setSelectedCaseId(hotspot.relatedCaseId);
      const matchingAlert = sortedAlerts.find(
        (a) => a.caseId === hotspot.relatedCaseId
      );
      if (matchingAlert) {
        setSelectedAlertId(matchingAlert.id);
      }
    }
  };

  if (activeNavItemId === 'alerts-events') {
    return <AlertQueuePage snapshot={snapshot} onOpenCase={(cid) => onOpenCase(cid)} />;
  }

  if (activeNavItemId === 'transactions') {
    return <TransactionExplorerPage snapshot={snapshot} onOpenCase={onOpenCase} />;
  }

  // Dedicated Transactions sub-route (Transaction rows & filters belong ONLY here, never on Command Center)
  if (activeNavItemId === 'transactions') {
    const handleSelectFeedItem = (item: FeedEventItem) => {
      setTxPageSelectedId(item.kind === 'TXN' ? item.tx.id : item.aux.id);
    };

    return (
      <div id="observe-transactions" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold text-[#102B50]">Transaction Explorer</h1>
            <p className="text-xs text-[#64748B]">
              Scoped institutional transaction ledger and security telemetry ({snapshot.actor.bankName}).
            </p>
          </div>
          <button
            type="button"
            onClick={onBackToCommandCenter}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1769E0] hover:bg-[#1358BF] text-white text-xs font-medium"
          >
            <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
            Back to Command Center
          </button>
        </div>

        <div className="h-[calc(100vh-220px)] min-h-[420px]">
          <LiveTransactionFeed
            snapshot={snapshot}
            selectedId={txPageSelectedId}
            selectedBankId={txPageBankFilter}
            globalSearch={globalSearch}
            paused={txPagePaused}
            onTogglePause={() => setTxPagePaused((p) => !p)}
            onClearBankFilter={() => setTxPageBankFilter(null)}
            onSelectItem={handleSelectFeedItem}
          />
        </div>
      </div>
    );
  }

  // Dedicated Scenario Lab sub-route (kept completely out of the Command Center dashboard)
  if (activeNavItemId === 'scenario-lab') {
    const isReadOnly = snapshot.actor.role === 'AUDITOR';
    const stress = snapshot.stressRun;
    const stressPct = Math.min(
      100,
      Math.round((stress.processedEvents / Math.max(1, stress.totalTargetEvents)) * 100)
    );

    return (
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold text-[#102B50]">Scenario Lab</h1>
            <p className="text-xs text-[#64748B]">
              Deterministic P0 / P1 scenario datasets, SC-01..SC-14 typology injectors, and 1M checkpointed stress worker.
            </p>
          </div>
          <button
            type="button"
            onClick={onBackToCommandCenter}
            className="px-3 py-1.5 rounded-lg bg-[#1769E0] hover:bg-[#1358BF] text-white text-xs font-medium"
          >
            Back to Command Center
          </button>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <section className="vyze-card p-5 space-y-4">
            <h2 className="text-sm font-semibold text-[#102B50]">Seeded Scenario Datasets</h2>
            <div className="space-y-2.5">
              <button
                type="button"
                disabled={busyScenario || isReadOnly}
                onClick={() => void onRunScenario('velora-p0-flagship')}
                className="w-full text-left px-3.5 py-2.5 rounded-xl bg-[#F8FBFF] hover:bg-[#EFF5FF] border border-[#E2EAF4] transition-colors disabled:opacity-50"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[#102B50]">
                    P0 · Vaigai Flagship (200 txns + 16 aux)
                  </span>
                  <span className="font-mono text-[11px] text-[#1769E0]">Seed 20261122</span>
                </div>
                <p className="text-[11px] text-[#64748B] mt-0.5">
                  Vaigai Bank only · 170 ordinary + 18 benign controls + 12 target intents
                </p>
              </button>

              <button
                type="button"
                disabled={busyScenario || isReadOnly}
                onClick={() => void onRunScenario('cross-bank-10k')}
                className="w-full text-left px-3.5 py-2.5 rounded-xl bg-[#F8FBFF] hover:bg-[#EFF5FF] border border-[#E2EAF4] transition-colors disabled:opacity-50"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[#102B50]">
                    P1 · 3-Bank Cross-Trace (10,000 txns)
                  </span>
                  <span className="font-mono text-[11px] text-[#10A66A]">SC-08</span>
                </div>
                <p className="text-[11px] text-[#64748B] mt-0.5">
                  Vaigai, Konkan &amp; Nandi · ••••0034 collision proof &amp; unknown boundary
                </p>
              </button>
            </div>

            <div className="pt-3 border-t border-[#E2EAF4] space-y-2">
              <label htmlFor="typology-select" className="block text-xs font-medium text-[#102B50]">
                Inject Targeted Fraud Typology (SC-01..SC-14)
              </label>
              <div className="flex items-center gap-2">
                <select
                  id="typology-select"
                  value={selectedTypology}
                  onChange={(e) => setSelectedTypology(e.target.value)}
                  className="flex-1 bg-[#F4F7FC] border border-[#E2EAF4] rounded-lg px-2.5 py-2 text-xs text-[#102B50]"
                >
                  {scenarios
                    .filter((s) => s.code.startsWith('SC-'))
                    .map((s) => (
                      <option key={s.code} value={s.code}>
                        {s.code} — {s.name}
                      </option>
                    ))}
                </select>
                <button
                  type="button"
                  disabled={busyScenario || isReadOnly}
                  onClick={() => void onRunScenario(selectedTypology)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium bg-[#1769E0] hover:bg-[#1358BF] text-white rounded-lg disabled:opacity-50"
                >
                  <Zap className="w-3.5 h-3.5" aria-hidden="true" />
                  Inject
                </button>
              </div>
              <p className="text-[11px] text-[#64748B]">
                {scenarios.find((s) => s.code === selectedTypology)?.description}
              </p>
            </div>
          </section>

          <section className="vyze-card p-5 space-y-4">
            <div>
              <h2 className="text-sm font-semibold text-[#102B50]">
                P1 · 1,000,000-Event Checkpointed Stress Worker
              </h2>
              <div className="font-mono text-[11px] text-[#64748B] mt-0.5">
                State: {stress.status} · Gemini calls: {stress.geminiCallsMade}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex justify-between text-xs font-mono tabular-nums">
                <span className="text-[#102B50]">
                  {stress.processedEvents.toLocaleString('en-IN')} / 1,000,000
                </span>
                <span className="font-semibold text-[#1769E0]">{stressPct}%</span>
              </div>
              <div className="h-2 w-full bg-[#EDF2F9] rounded-full overflow-hidden">
                <div
                  className={`h-full transition-all duration-150 ${
                    stress.status === 'CRASHED_SIMULATED'
                      ? 'bg-[#E5A12B]'
                      : stress.status === 'COMPLETED'
                        ? 'bg-[#10A66A]'
                        : 'bg-[#1769E0]'
                  }`}
                  style={{ width: `${stressPct}%` }}
                />
              </div>
            </div>

            <dl className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <dt className="text-[#64748B]">Checkpoint Chunk</dt>
                <dd className="font-mono font-medium text-[#102B50]">
                  {stress.lastCheckpointChunk} / {stress.totalChunks}
                </dd>
              </div>
              <div>
                <dt className="text-[#64748B]">Throughput</dt>
                <dd className="font-mono font-medium text-[#102B50]">
                  {stress.eventsPerSec.toLocaleString('en-IN')} ev/s
                </dd>
              </div>
              <div>
                <dt className="text-[#64748B]">Unique Holds</dt>
                <dd className="font-mono font-medium text-[#1769E0]">
                  {stress.uniqueHoldsProposed}
                </dd>
              </div>
              <div>
                <dt className="text-[#64748B]">Duplicates Prevented</dt>
                <dd className="font-mono font-medium text-[#10A66A]">
                  {stress.duplicateHoldsPrevented}
                </dd>
              </div>
            </dl>

            <div className="pt-1">
              {stress.status === 'CRASHED_SIMULATED' ? (
                <button
                  type="button"
                  disabled={isReadOnly}
                  onClick={() => void onResumeStressRun()}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium bg-[#E5A12B] hover:bg-[#D18E1D] text-white rounded-lg"
                >
                  <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                  Resume From Checkpoint
                </button>
              ) : (
                <button
                  type="button"
                  disabled={stress.status === 'RUNNING' || isReadOnly}
                  onClick={() => void onStartStressRun(true)}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium bg-[#EFF5FF] hover:bg-[#E1ECFF] text-[#1769E0] border border-[#C6DCF9] rounded-lg disabled:opacity-50"
                >
                  <Play className="w-3.5 h-3.5" aria-hidden="true" />
                  {stress.status === 'RUNNING' ? 'Streaming 1M...' : 'Run 1M + Crash Test'}
                </button>
              )}
            </div>
          </section>
        </div>
      </div>
    );
  }

  // COMMAND CENTER FINAL REDESIGN:
  // 1. Five Top-Level Metric Cards (zero sparklines/mini charts)
  // 2. Two-Column Geospatial Operations Workspace:
  //    - Left/Main (~68% width): Large Genuinely Interactive 3D WebGL Map
  //    - Right (~32% width): Triggered Alerts + Single Priority Case with prominent OPEN CASE button
  //    - Zero Live Transaction Feed on Command Center
  return (
    <div id="observe-hero" data-testid="command-center-root" className="flex flex-col gap-3 xl:h-[calc(100dvh-var(--cc-offset,96px))] xl:min-h-[600px]">
      <CommandMetricCards
        snapshot={snapshot}
        onSelectBankScope={onSelectBankScope}
      />

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,68fr)_minmax(340px,32fr)] lg:grid-rows-[minmax(0,1fr)] gap-3 items-stretch xl:flex-1 xl:min-h-0">
        {/* MAIN 3D GEOSPATIAL RISK MAP (~68% WIDTH ON DESKTOP) */}
        <div className="min-w-0 min-h-[390px] lg:min-h-0 h-full">
          <MultiBankMap
            snapshot={snapshot}
            selectedHotspotId={selectedHotspotId}
            selectedCaseId={priorityCase?.id ?? null}
            bankScope={bankScope}
            onSelectBankScope={onSelectBankScope}
            onSelectHotspot={handleSelectHotspot}
          />
        </div>

        {/* RIGHT PANEL (~32% WIDTH ON DESKTOP): TRIGGERED ALERTS + SINGLE PRIORITY CASE */}
        <div className="min-w-0 min-h-0 h-full">
          <TransactionIntelligencePanel
            snapshot={snapshot}
            selectedAlertId={selectedAlertId}
            priorityCase={priorityCase}
            onSelectAlert={handleSelectAlert}
            onOpenCase={onOpenCase}
          />
        </div>
      </div>

      <div className="xl:h-[clamp(132px,19dvh,190px)] shrink-0">
        <DashboardCharts snapshot={snapshot} />
      </div>
    </div>
  );
}
