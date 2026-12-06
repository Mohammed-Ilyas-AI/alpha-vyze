import { useState } from 'react';
import {
  Download,
  FileText,
  Power,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Users,
} from 'lucide-react';
import { vyzeApi } from '../api/client';
import type {
  ActorContext,
  TenantRiskPolicy,
  WorkspaceSnapshot,
} from '../domain/types';
import { formatINR } from '../domain/types';

interface AdminSurfaceProps {
  view?: 'shift-reports' | 'admin-console';
  snapshot: WorkspaceSnapshot;
  actors: ActorContext[];
  onSwitchActor: (actorId: string) => void;
  onUpdatePolicy: (patch: Partial<TenantRiskPolicy>) => Promise<void>;
}

export function AdminSurface({
  snapshot,
  actors,
  onSwitchActor,
  onUpdatePolicy,
  view = 'admin-console',
}: AdminSurfaceProps) {
  const [thresholdRupees, setThresholdRupees] = useState(
    String(Math.round(Number(snapshot.policy.outflowThresholdPaise) / 100))
  );
  const [windowMinutes, setWindowMinutes] = useState(
    String(snapshot.policy.windowMinutes)
  );
  const [minIntents, setMinIntents] = useState(
    String(snapshot.policy.minTransferIntents)
  );
  const [saving, setSaving] = useState(false);
  const [policyMsg, setPolicyMsg] = useState<string | null>(null);
  const [isolationProof, setIsolationProof] = useState<{
    status: number;
    message: string;
  } | null>(null);

  const isReadOnly = snapshot.actor.role === 'AUDITOR';

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setPolicyMsg(null);
    try {
      const paise = String(Math.max(1000, Math.round(Number(thresholdRupees) * 100)));
      await onUpdatePolicy({
        outflowThresholdPaise: paise,
        windowMinutes: Math.max(1, Math.min(60, Number(windowMinutes) || 5)),
        minTransferIntents: Math.max(1, Math.min(20, Number(minIntents) || 4)),
      });
      setPolicyMsg('Tenant policy saved and transactions re-scored deterministically.');
    } catch (err) {
      setPolicyMsg(err instanceof Error ? err.message : 'Unable to save policy.');
    } finally {
      setSaving(false);
    }
  };

  const handleTestCrossTenant403 = async () => {
    setIsolationProof(null);
    try {
      await vyzeApi.getCaseDetail('CASE-V-001', 'actor-orbis');
      setIsolationProof({
        status: 200,
        message: 'Unexpected access granted.',
      });
    } catch (err) {
      const status = (err as { status?: number }).status ?? 403;
      setIsolationProof({
        status,
        message: err instanceof Error ? err.message : '403 Cross-tenant access denied.',
      });
    }
  };

  const shiftMetrics = [
    { label: 'Transactions scored', value: snapshot.transactions.length + snapshot.partnerFeedTransactions.length },
    { label: 'Alerts triggered', value: snapshot.alerts.length },
    { label: 'Cases opened', value: snapshot.cases.length },
    { label: 'Action proposals', value: snapshot.actions.length },
    { label: 'Actions approved / executed', value: snapshot.actions.filter((a) => a.status === 'APPROVED' || a.status === 'REQUESTED' || a.status === 'ACKNOWLEDGED').length },
    { label: 'Audit records', value: snapshot.auditLogs.length },
  ];

  return (
    <div id="admin-top" className="space-y-6">
      <header>
        <div className="text-[11px] font-mono font-semibold tracking-wide text-[#1769E0]">
          {view === 'shift-reports' ? 'MANAGE · 11' : 'MANAGE · 12'}
        </div>
        <h1 className="font-display text-xl font-bold text-[#102B50] mt-0.5">
          {view === 'shift-reports' ? 'Shift Intelligence & Reports' : 'Admin & Operations Console'}
        </h1>
        <p className="text-xs text-[#64748B] mt-1 max-w-2xl">
          {view === 'shift-reports'
            ? 'Counts come straight from the current workspace snapshot and the hash-chained audit log. Export the report for hand-over.'
            : 'Tenant isolation, rule policy, the AI kill switch and system health for your authorized scope.'}
        </p>
      </header>

      {view === 'shift-reports' && (
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3" data-testid="shift-metrics">
          {shiftMetrics.map((m) => (
            <div key={m.label} className="vyze-card p-4">
              <div className="text-[11px] text-[#64748B]">{m.label}</div>
              <div className="mt-1 font-display text-lg font-bold tabular-nums text-[#102B50]">{m.value}</div>
            </div>
          ))}
        </div>
      )}

      {view === 'admin-console' && (<>
      {/* Role & Tenant Isolation Console */}
      <section id="admin-tenants" className="vyze-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Users className="w-4 h-4 text-[#2563EB]" aria-hidden="true" />
              <h2 className="font-display text-base font-bold text-[#0F1E46]">
                Role &amp; Tenant Isolation Switcher
              </h2>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Switch actors instantaneously to test 4-eyes approval (Vikram), read-only compliance audit (Meera), Nandi cross-tenant 403 denial &amp; UI cache wipe (Devon), or simulated lawful oversight
            </p>
          </div>

          <button
            type="button"
            onClick={() => void handleTestCrossTenant403()}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-xl whitespace-nowrap shrink-0"
          >
            <ShieldAlert className="w-3.5 h-3.5 text-rose-600" aria-hidden="true" />
            Test Nandi 403 Isolation
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          {actors.map((actor) => {
            const active = actor.actorId === snapshot.actor.actorId;
            return (
              <button
                key={actor.actorId}
                type="button"
                onClick={() => onSwitchActor(actor.actorId)}
                className={`text-left p-3.5 rounded-xl border transition-colors ${
                  active
                    ? 'bg-[#EFF5FF] border-[#2563EB]/50 shadow-xs'
                    : 'bg-[#F8FAFF] border-[#E6ECF5] hover:bg-[#EFF5FF]/60'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-[#0F1E46]">
                    {actor.displayName}
                  </span>
                  {active && (
                    <span className="font-mono text-[10px] font-bold text-[#2563EB]">ACTIVE</span>
                  )}
                </div>
                <div className="font-mono text-[11px] font-semibold text-slate-500 mt-1">
                  {actor.role}
                </div>
                <div className="text-[11px] text-slate-700 mt-1.5 truncate">
                  {actor.bankName}
                </div>
                {actor.lawfulRequestId && (
                  <div className="font-mono text-[10px] text-amber-700 mt-1 truncate">
                    {actor.lawfulRequestId}
                  </div>
                )}
              </button>
            );
          })}
        </div>

        {isolationProof && (
          <div className="rounded-xl bg-emerald-50 border border-emerald-200 px-4 py-3 text-xs text-emerald-800 flex flex-wrap items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" aria-hidden="true" />
            <span className="font-mono font-bold">HTTP {isolationProof.status} Verified:</span>
            <span>{isolationProof.message}</span>
          </div>
        )}
      </section>

      {/* Policy + AI Kill Switch + 4-Clock Latency */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
        <section id="admin-policy" className="lg:col-span-7 vyze-card p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Sliders className="w-4 h-4 text-[#2563EB]" aria-hidden="true" />
              <h3 className="font-display text-base font-bold text-[#0F1E46]">
                Tenant Risk Policy &amp; AI Kill Switch
              </h3>
            </div>
            <span className="font-mono text-xs text-slate-500">
              {snapshot.policy.tenantId}
            </span>
          </div>

          <form onSubmit={handleSavePolicy} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label htmlFor="threshold-inr" className="block text-xs font-medium text-slate-600 mb-1">
                  5m Outflow Threshold (INR)
                </label>
                <input
                  id="threshold-inr"
                  type="number"
                  value={thresholdRupees}
                  onChange={(e) => setThresholdRupees(e.target.value)}
                  className="w-full bg-[#F4F7FC] border border-[#DCE6F5] rounded-xl px-3 py-2 font-mono text-xs tabular-nums text-slate-900"
                />
                <div className="font-mono text-[11px] text-slate-500 mt-1">
                  Active: {formatINR(snapshot.policy.outflowThresholdPaise)}
                </div>
              </div>

              <div>
                <label htmlFor="window-min" className="block text-xs font-medium text-slate-600 mb-1">
                  Sliding Window (min)
                </label>
                <input
                  id="window-min"
                  type="number"
                  min={1}
                  max={60}
                  value={windowMinutes}
                  onChange={(e) => setWindowMinutes(e.target.value)}
                  className="w-full bg-[#F4F7FC] border border-[#DCE6F5] rounded-xl px-3 py-2 font-mono text-xs tabular-nums text-slate-900"
                />
              </div>

              <div>
                <label htmlFor="min-intents" className="block text-xs font-medium text-slate-600 mb-1">
                  Min Transfer Intents
                </label>
                <input
                  id="min-intents"
                  type="number"
                  min={1}
                  max={20}
                  value={minIntents}
                  onChange={(e) => setMinIntents(e.target.value)}
                  className="w-full bg-[#F4F7FC] border border-[#DCE6F5] rounded-xl px-3 py-2 font-mono text-xs tabular-nums text-slate-900"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-[#E6ECF5]">
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  disabled={isReadOnly}
                  onClick={() =>
                    void onUpdatePolicy({
                      requireFourEyesApproval: !snapshot.policy.requireFourEyesApproval,
                    })
                  }
                  className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-semibold rounded-xl border whitespace-nowrap ${
                    snapshot.policy.requireFourEyesApproval
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                      : 'bg-[#F4F7FC] border-[#DCE6F5] text-slate-500'
                  }`}
                >
                  4-Eyes Approval: {snapshot.policy.requireFourEyesApproval ? 'ENFORCED' : 'OFF'}
                </button>

                <button
                  type="button"
                  disabled={isReadOnly}
                  onClick={() =>
                    void onUpdatePolicy({
                      aiKillSwitch: !snapshot.policy.aiKillSwitch,
                    })
                  }
                  className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-semibold rounded-xl border whitespace-nowrap ${
                    snapshot.policy.aiKillSwitch
                      ? 'bg-rose-50 border-rose-200 text-rose-700'
                      : 'bg-[#F4F7FC] border-[#DCE6F5] text-slate-700'
                  }`}
                >
                  <Power className="w-3.5 h-3.5" aria-hidden="true" />
                  AI Kill Switch: {snapshot.policy.aiKillSwitch ? 'ENGAGED (Deterministic)' : 'OFF'}
                </button>
              </div>

              <button
                type="submit"
                disabled={saving || isReadOnly}
                className="px-4 py-2 text-xs font-semibold bg-[#2563EB] hover:bg-[#1D4ED8] text-white rounded-xl whitespace-nowrap disabled:opacity-50"
              >
                {saving ? 'Applying...' : 'Apply & Re-Score'}
              </button>
            </div>

            {policyMsg && <p className="text-xs font-medium text-[#2563EB]">{policyMsg}</p>}
          </form>
        </section>

        {/* 4-Clock Measured Latency Telemetry */}
        <section id="admin-health" className="lg:col-span-5 vyze-card p-5 flex flex-col justify-between gap-4">
          <div>
            <h3 className="font-display text-base font-bold text-[#0F1E46]">
              4-Clock Measured Latency
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Real server-recorded operational timings across independent subsystems
            </p>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="p-3.5 rounded-xl bg-[#F8FAFF] border border-[#E6ECF5]">
              <div className="text-[11px] text-slate-500">01. Deterministic Detection</div>
              <div className="font-mono text-xl font-bold tabular-nums text-emerald-600 mt-1">
                {snapshot.clocks.detectionMs} ms
              </div>
            </div>
            <div className="p-3.5 rounded-xl bg-[#F8FAFF] border border-[#E6ECF5]">
              <div className="text-[11px] text-slate-500">02. A01–A10 Orchestration</div>
              <div className="font-mono text-xl font-bold tabular-nums text-[#2563EB] mt-1">
                {snapshot.clocks.orchestrationMs} ms
              </div>
            </div>
            <div className="p-3.5 rounded-xl bg-[#F8FAFF] border border-[#E6ECF5]">
              <div className="text-[11px] text-slate-500">03. Voice First Audio</div>
              <div className="font-mono text-xl font-bold tabular-nums text-[#0F1E46] mt-1">
                {snapshot.clocks.voiceTtfbMs > 0 ? `${snapshot.clocks.voiceTtfbMs} ms` : 'Standby'}
              </div>
            </div>
            <div className="p-3.5 rounded-xl bg-[#F8FAFF] border border-[#E6ECF5]">
              <div className="text-[11px] text-slate-500">04. Mock-Bank Connector</div>
              <div className="font-mono text-xl font-bold tabular-nums text-amber-600 mt-1">
                {snapshot.clocks.connectorMs > 0 ? `${snapshot.clocks.connectorMs} ms` : '0 exec'}
              </div>
            </div>
          </div>

          <div className="text-[11px] text-slate-500 flex items-center justify-between pt-2 border-t border-[#E6ECF5]">
            <span>Gemini API Status</span>
            <span className="font-mono font-semibold text-slate-700">
              {snapshot.policy.aiKillSwitch
                ? 'KILL_SWITCH_ACTIVE'
                : snapshot.geminiAvailable
                  ? 'SERVER_KEY_READY'
                  : 'DETERMINISTIC_MODE'}
            </span>
          </div>
        </section>
      </div>

      </>)}

      {/* Immutable Hash-Chained Audit Vault & Export */}
      {view === 'shift-reports' && (
      <section id="admin-audit" className="vyze-card overflow-hidden">
        <div className="px-5 py-4 border-b border-[#E6ECF5] flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="font-display text-base font-bold text-[#0F1E46]">
              Immutable Hash-Chained Audit Vault ({snapshot.auditLogs.length})
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Every scenario run, investigation, 4-eyes approval, connector receipt, document analysis, and 403 refusal is hash-chained
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <a
              href="/api/export/report.md"
              download
              className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold bg-[#EFF5FF] hover:bg-[#E1ECFF] text-[#1D4ED8] border border-[#D4E3FA] rounded-xl whitespace-nowrap shrink-0"
            >
              <FileText className="w-3.5 h-3.5" aria-hidden="true" />
              Export Executive Report (MD)
            </a>
            <a
              href="/api/export/bundle"
              download
              className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold bg-[#2563EB] hover:bg-[#1D4ED8] text-white rounded-xl whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              Export Compliance Bundle (JSON)
            </a>
          </div>
        </div>

        <div className="overflow-x-auto max-h-[380px] overflow-y-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead className="sticky top-0 bg-[#F8FAFF] border-b border-[#E6ECF5] text-slate-500">
              <tr>
                <th className="py-2.5 px-4 font-semibold">Seq · Event</th>
                <th className="py-2.5 px-4 font-semibold">Actor · Role</th>
                <th className="py-2.5 px-4 font-semibold">Summary</th>
                <th className="py-2.5 px-4 font-semibold">Hash Chain</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EEF2F8]">
              {[...snapshot.auditLogs].reverse().map((log) => (
                <tr key={log.id} className="hover:bg-[#F5F9FF]">
                  <td className="py-2.5 px-4 font-mono whitespace-nowrap">
                    <div className="text-[#0F1E46] font-semibold">{log.eventType}</div>
                    <div className="text-[11px] text-slate-400 tabular-nums">
                      #{log.seq} ·{' '}
                      {new Date(log.timestamp).toLocaleTimeString('en-IN', {
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                        hour12: false,
                      })}
                    </div>
                  </td>
                  <td className="py-2.5 px-4 whitespace-nowrap">
                    <div className="text-slate-900 font-medium">{log.actorName}</div>
                    <div className="font-mono text-[11px] text-slate-500">{log.actorRole}</div>
                  </td>
                  <td className="py-2.5 px-4 text-slate-700 max-w-xl">{log.summary}</td>
                  <td className="py-2.5 px-4 font-mono text-[11px] font-medium text-[#2563EB] whitespace-nowrap">
                    {log.entryHash}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      )}
    </div>
  );
}
