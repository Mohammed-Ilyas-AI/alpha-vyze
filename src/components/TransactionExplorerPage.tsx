import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Building2, FileSearch, FolderKanban, GitBranch, Pause, Play, Radio, Search, X } from 'lucide-react';
import type { TransactionRecord, WorkspaceSnapshot } from '../domain/types';
import { formatCompactINR, formatINR, paiseBigInt } from '../domain/types';

/**
 * Page 02 — Transaction Explorer.
 *
 * Two sources, never mixed:
 *  - "Live stream": a deterministic SYNTHETIC REPLAY generator that shows what a connected bank
 *    feed looks like at volume (lakhs of payments). Rows carry amount, banks, channel and time only;
 *    they are not risk-scored and are labelled as replay.
 *  - "Scored ledger": the tenant-scoped transactions from the server, with rule results, linked
 *    alerts/cases and evidence.
 * The table keeps a bounded window of rows; counters track the full stream.
 */

type Channel = TransactionRecord['channel'];
interface StreamRow {
  kind: 'REPLAY';
  id: string;
  ts: number;
  bank: string;
  bankId: string;
  toBank: string;
  from: string;
  to: string;
  channel: Channel;
  paise: bigint;
  status: 'SETTLED' | 'PENDING';
}
interface ScoredRow {
  kind: 'SCORED';
  tx: TransactionRecord;
}
type Row = StreamRow | ScoredRow;

const WINDOW = 250;
const RATES = [100, 1_000, 5_000] as const;
const CHANNELS: Channel[] = ['UPI', 'UPI', 'UPI', 'UPI', 'IMPS', 'IMPS', 'NEFT', 'CARD', 'CARD', 'RTGS'];

// Small deterministic PRNG (mulberry32) so a replay run is reproducible from its seed.
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DISP_STYLE = {
  ALLOW: 'text-[#0B7A50] bg-[#E8F7F0] border-[#BFE8D5]',
  REVIEW: 'text-[#A16207] bg-[#FDF6E3] border-[#F3DFA8]',
  HOLD_RECOMMENDED: 'text-[#E53945] bg-[#FDECEE] border-[#F7C6CB]',
} as const;

export function TransactionExplorerPage({
  snapshot,
  onOpenCase,
}: {
  snapshot: WorkspaceSnapshot;
  onOpenCase: (caseId: string, section?: string) => void;
}) {
  const [tab, setTab] = useState<'stream' | 'scored'>('stream');
  const [rate, setRate] = useState<(typeof RATES)[number]>(1_000);
  const [paused, setPaused] = useState(false);
  const [rows, setRows] = useState<StreamRow[]>([]);
  const [selected, setSelected] = useState<Row | null>(null);
  const [query, setQuery] = useState('');
  const [bankFilter, setBankFilter] = useState<string>('ALL');
  const [stats, setStats] = useState({ total: 0, paise: 0n, perBank: {} as Record<string, { n: number; paise: bigint }>, startedAt: Date.now(), eps: 0 });
  const rngRef = useRef(prng(20261122));
  const seqRef = useRef(0);

  const banks = snapshot.connectedBanks.length
    ? snapshot.connectedBanks.map((b) => ({ id: b.id as string, name: b.name }))
    : [{ id: snapshot.actor.tenantId as string, name: snapshot.actor.bankName }];
  const bankKey = banks.map((b) => b.id).join('|');

  // Synthetic replay stream: emits `rate` rows per second in 250 ms ticks.
  useEffect(() => {
    if (paused || tab !== 'stream') return;
    const perTick = Math.max(1, Math.round(rate / 4));
    let lastTick = Date.now();
    const timer = window.setInterval(() => {
      const rnd = rngRef.current;
      const now = Date.now();
      const fresh: StreamRow[] = [];
      let addPaise = 0n;
      const perBank: Record<string, { n: number; paise: bigint }> = {};
      for (let i = 0; i < perTick; i++) {
        const src = banks[Math.floor(rnd() * banks.length)];
        const dstRoll = rnd();
        const dst = dstRoll < 0.6 ? src.name : dstRoll < 0.85 && banks.length > 1 ? banks[Math.floor(rnd() * banks.length)].name : 'External bank';
        const channel = CHANNELS[Math.floor(rnd() * CHANNELS.length)];
        // Log-normal-ish amounts by rail (paise).
        const base = channel === 'RTGS' ? 250000 : channel === 'NEFT' ? 15000 : channel === 'CARD' ? 2500 : 900;
        const rupees = Math.round(base * Math.exp((rnd() - 0.5) * 2.6));
        const paise = BigInt(rupees) * 100n;
        seqRef.current += 1;
        addPaise += paise;
        perBank[src.name] = { n: (perBank[src.name]?.n ?? 0) + 1, paise: (perBank[src.name]?.paise ?? 0n) + paise };
        if (i >= perTick - 12) {
          fresh.push({
            kind: 'REPLAY',
            id: `RPL-${String(seqRef.current).padStart(8, '0')}`,
            ts: now - Math.floor(rnd() * 250),
            bank: src.name,
            bankId: src.id,
            toBank: dst,
            from: `••••${String(Math.floor(rnd() * 10000)).padStart(4, '0')}`,
            to: `••••${String(Math.floor(rnd() * 10000)).padStart(4, '0')}`,
            channel,
            paise,
            status: rnd() < 0.93 ? 'SETTLED' : 'PENDING',
          });
        }
      }
      fresh.sort((a, b) => b.ts - a.ts);
      setRows((prev) => [...fresh, ...prev].slice(0, WINDOW));
      setStats((s) => {
        const merged = { ...s.perBank };
        for (const [k, v] of Object.entries(perBank)) merged[k] = { n: (merged[k]?.n ?? 0) + v.n, paise: (merged[k]?.paise ?? 0n) + v.paise };
        const dt = Math.max(1, now - lastTick) / 1000;
        lastTick = now;
        return { ...s, total: s.total + perTick, paise: s.paise + addPaise, perBank: merged, eps: Math.round(perTick / dt) };
      });
    }, 250);
    return () => window.clearInterval(timer);
  }, [paused, rate, tab, bankKey]);

  const scored = useMemo(
    () => [...snapshot.transactions, ...snapshot.partnerFeedTransactions].sort((a, b) => b.timestamp.localeCompare(a.timestamp)),
    [snapshot.transactions, snapshot.partnerFeedTransactions]
  );

  const q = query.trim().toLowerCase();
  const visibleStream = rows.filter(
    (r) => (bankFilter === 'ALL' || r.bank === bankFilter) && (!q || r.id.toLowerCase().includes(q) || r.channel.toLowerCase().includes(q) || r.bank.toLowerCase().includes(q))
  );
  const visibleScored = scored.filter(
    (t) =>
      (bankFilter === 'ALL' || t.bankName === bankFilter) &&
      (!q || t.id.toLowerCase().includes(q) || t.maskedAccount.toLowerCase().includes(q) || t.counterpartyName.toLowerCase().includes(q) || t.channel.toLowerCase().includes(q))
  );

  const linkedCaseFor = (tx: TransactionRecord) =>
    snapshot.cases.find((c) => c.evidenceIds.includes(tx.evidenceId)) ?? snapshot.cases.find((c) => c.opaqueAccountToken === tx.opaqueAccountToken && tx.category !== 'ORDINARY');
  const linkedAlertsFor = (tx: TransactionRecord) => snapshot.alerts.filter((a) => a.evidenceIds.includes(tx.evidenceId));

  const fmtTime = (ms: number) => new Date(ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

  return (
    <div className="flex flex-col gap-3 xl:h-[calc(100dvh-96px)] xl:min-h-[560px]" data-testid="page-transaction-explorer">
      <header className="flex flex-col lg:flex-row lg:items-end justify-between gap-3">
        <div>
          <div className="text-[11px] font-mono font-semibold tracking-wide text-[#1769E0]">OBSERVE · 02</div>
          <h1 className="font-display text-xl font-bold text-[#102B50] mt-0.5">Transaction Explorer</h1>
          <p className="text-xs text-[#64748B] mt-0.5">
            Live payment feed across connected banks. Select a row for full details and next steps.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div role="tablist" aria-label="Transaction source" className="inline-flex rounded-lg border border-[#E2EAF4] bg-[#F4F7FC] p-0.5">
            {(
              [
                ['stream', 'Live stream'],
                ['scored', `Scored ledger (${scored.length})`],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                role="tab"
                type="button"
                aria-selected={tab === id}
                onClick={() => {
                  setTab(id);
                  setSelected(null);
                }}
                className={`px-3 py-1.5 text-[11.5px] font-semibold rounded-md ${tab === id ? 'bg-white text-[#1769E0] shadow-xs' : 'text-[#64748B]'}`}
              >
                {label}
              </button>
            ))}
          </div>
          <label className="relative">
            <Search className="w-3.5 h-3.5 text-[#94A3B8] absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search ID, account, channel…"
              aria-label="Search transactions"
              className="w-56 bg-white border border-[#E2EAF4] focus:border-[#1769E0] rounded-lg pl-8 pr-2 py-1.5 text-xs text-[#102B50] focus:outline-none"
            />
          </label>
          <select
            aria-label="Filter by bank"
            value={bankFilter}
            onChange={(e) => setBankFilter(e.target.value)}
            className="bg-white border border-[#E2EAF4] rounded-lg px-2 py-1.5 text-xs text-[#102B50]"
          >
            <option value="ALL">All banks</option>
            {banks.map((b) => (
              <option key={b.id} value={b.name}>
                {b.name}
              </option>
            ))}
          </select>
        </div>
      </header>

      {tab === 'stream' && (
        <section className="vyze-card px-4 py-2.5 flex flex-wrap items-center gap-x-6 gap-y-2" aria-label="Stream statistics">
          <span className="inline-flex items-center gap-1.5 rounded-md border border-[#D4E3FA] bg-[#EFF5FF] px-2 py-1 font-mono text-[10.5px] font-semibold text-[#1769E0]">
            <Radio className={`w-3.5 h-3.5 ${paused ? '' : 'animate-pulse'}`} aria-hidden="true" />
            {paused ? 'PAUSED' : 'STREAMING'} · SYNTHETIC REPLAY
          </span>
          <Stat label="Payments streamed" value={stats.total.toLocaleString('en-IN')} />
          <Stat label="Value streamed" value={formatCompactINR(stats.paise)} />
          <Stat label="Avg throughput" value={`${Math.round(stats.total / Math.max(1, (Date.now() - stats.startedAt) / 1000)).toLocaleString('en-IN')}/s`} />
          {Object.entries(stats.perBank)
            .sort((a, b) => b[1].n - a[1].n)
            .slice(0, 3)
            .map(([name, v]) => (
              <Stat key={name} label={name} value={`${v.n.toLocaleString('en-IN')} · ${formatCompactINR(v.paise)}`} icon />
            ))}
          <div className="ml-auto flex items-center gap-1.5">
            <div className="inline-flex rounded-lg border border-[#E2EAF4] bg-[#F4F7FC] p-0.5" role="group" aria-label="Replay rate">
              {RATES.map((r) => (
                <button
                  key={r}
                  type="button"
                  aria-pressed={rate === r}
                  onClick={() => setRate(r)}
                  className={`px-2 py-1 font-mono text-[10.5px] font-semibold rounded-md ${rate === r ? 'bg-white text-[#1769E0] shadow-xs' : 'text-[#64748B]'}`}
                >
                  {r.toLocaleString('en-IN')}/s
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setPaused((p) => !p)}
              className="inline-flex items-center gap-1 rounded-lg border border-[#E2EAF4] bg-white px-2.5 py-1.5 text-[11px] font-semibold text-[#102B50] hover:bg-[#F4F7FC]"
            >
              {paused ? <Play className="w-3.5 h-3.5" aria-hidden="true" /> : <Pause className="w-3.5 h-3.5" aria-hidden="true" />}
              {paused ? 'Resume' : 'Pause'}
            </button>
          </div>
        </section>
      )}

      <div className={`grid gap-3 flex-1 min-h-0 ${selected ? 'grid-cols-1 xl:grid-cols-[minmax(0,1fr)_400px]' : 'grid-cols-1'}`}>
        <section className="vyze-card overflow-hidden flex flex-col min-h-[420px] xl:min-h-0">
          <div className="overflow-auto flex-1">
            <table className="w-full text-xs">
              <thead className="sticky top-0 z-10 bg-[#F8FBFF] text-[11px] text-[#64748B] shadow-[0_1px_0_#E2EAF4]">
                <tr>
                  <th className="text-left font-medium px-4 py-2">Time (IST)</th>
                  <th className="text-left font-medium px-3 py-2">Transaction</th>
                  <th className="text-left font-medium px-3 py-2">From bank</th>
                  <th className="text-left font-medium px-3 py-2">To bank</th>
                  <th className="text-left font-medium px-3 py-2">Channel</th>
                  <th className="text-right font-medium px-3 py-2">Amount</th>
                  <th className="text-left font-medium px-4 py-2">{tab === 'stream' ? 'Status' : 'Risk'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EEF2F8]">
                {tab === 'stream' &&
                  visibleStream.map((r) => {
                    const sel = selected?.kind === 'REPLAY' && selected.id === r.id;
                    return (
                      <tr key={r.id} onClick={() => setSelected(r)} aria-selected={sel} className={`cursor-pointer ${sel ? 'bg-[#EFF5FF]' : 'hover:bg-[#F8FBFF]'}`}>
                        <td className="px-4 py-1.5 font-mono text-[#64748B] tabular-nums">{fmtTime(r.ts)}</td>
                        <td className="px-3 py-1.5 font-mono font-semibold text-[#102B50]">{r.id}</td>
                        <td className="px-3 py-1.5 text-[#102B50]">{r.bank}</td>
                        <td className="px-3 py-1.5 text-[#475569]">{r.toBank}</td>
                        <td className="px-3 py-1.5"><ChannelTag c={r.channel} /></td>
                        <td className="px-3 py-1.5 text-right font-mono font-semibold tabular-nums text-[#102B50]">{formatINR(r.paise)}</td>
                        <td className="px-4 py-1.5 font-mono text-[10.5px] text-[#64748B]">{r.status}</td>
                      </tr>
                    );
                  })}
                {tab === 'scored' &&
                  visibleScored.map((t) => {
                    const sel = selected?.kind === 'SCORED' && selected.tx.id === t.id;
                    return (
                      <tr key={t.id} onClick={() => setSelected({ kind: 'SCORED', tx: t })} aria-selected={sel} className={`cursor-pointer ${sel ? 'bg-[#EFF5FF]' : 'hover:bg-[#F8FBFF]'}`}>
                        <td className="px-4 py-1.5 font-mono text-[#64748B] tabular-nums">{fmtTime(Date.parse(t.timestamp))}</td>
                        <td className="px-3 py-1.5 font-mono font-semibold text-[#102B50]">{t.id}</td>
                        <td className="px-3 py-1.5 text-[#102B50]">{t.bankName}</td>
                        <td className="px-3 py-1.5 text-[#475569]">{t.counterpartyBankName}</td>
                        <td className="px-3 py-1.5"><ChannelTag c={t.channel} /></td>
                        <td className="px-3 py-1.5 text-right font-mono font-semibold tabular-nums text-[#102B50]">{formatINR(t.amount)}</td>
                        <td className="px-4 py-1.5">
                          <span className={`inline-flex rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${DISP_STYLE[t.riskDisposition]}`}>
                            {t.riskDisposition === 'HOLD_RECOMMENDED' ? 'HOLD' : t.riskDisposition} · {t.riskScore}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
              </tbody>
            </table>
            {tab === 'stream' && rows.length === 0 && <p className="px-4 py-10 text-center text-xs text-[#64748B]">{paused ? 'Stream paused.' : 'Connecting to the replay stream…'}</p>}
          </div>
          <div className="px-4 py-1.5 border-t border-[#E2EAF4] text-[10.5px] text-[#64748B] flex justify-between">
            <span>
              {tab === 'stream'
                ? `Showing the latest ${visibleStream.length} of ${stats.total.toLocaleString('en-IN')} streamed rows (bounded window).`
                : `${visibleScored.length} scored transactions from the server.`}
            </span>
            {tab === 'stream' && <span>Replay rows are synthetic and are not risk-scored.</span>}
          </div>
        </section>

        {selected && (
          <aside className="vyze-card overflow-y-auto min-h-0" aria-label="Transaction details">
            <div className="px-4 py-3 border-b border-[#E2EAF4] flex items-start justify-between gap-2 sticky top-0 bg-white z-10">
              <div className="min-w-0">
                <div className="font-mono text-[11px] text-[#64748B]">{selected.kind === 'SCORED' ? selected.tx.evidenceId : 'SYNTHETIC REPLAY'}</div>
                <h2 className="font-mono text-sm font-bold text-[#102B50] truncate">{selected.kind === 'SCORED' ? selected.tx.id : selected.id}</h2>
              </div>
              <button type="button" onClick={() => setSelected(null)} aria-label="Close details" className="p-1 rounded-lg text-[#64748B] hover:bg-[#F4F7FC]">
                <X className="w-4 h-4" />
              </button>
            </div>
            {selected.kind === 'REPLAY' ? (
              <div className="p-4 space-y-3 text-xs">
                <div className="font-mono text-2xl font-semibold text-[#102B50]">{formatINR(selected.paise)}</div>
                <Detail rows={[
                  ['From', `${selected.bank} · ${selected.from}`],
                  ['To', `${selected.toBank} · ${selected.to}`],
                  ['Channel', selected.channel],
                  ['Status', selected.status],
                  ['Event time', new Date(selected.ts).toLocaleString('en-IN')],
                ]} />
                <p className="rounded-lg border border-[#E2EAF4] bg-[#F8FBFF] p-3 text-[11px] text-[#64748B]">
                  This row comes from the synthetic replay stream that demonstrates feed volume. It is not linked to a customer, case or evidence record and was not risk-scored. Switch to the scored ledger to investigate real scenario transactions.
                </p>
              </div>
            ) : (
              <ScoredDetail
                tx={selected.tx}
                caseId={linkedCaseFor(selected.tx)?.id}
                caseCode={linkedCaseFor(selected.tx)?.displayCode}
                caseStatus={linkedCaseFor(selected.tx)?.status}
                alerts={linkedAlertsFor(selected.tx).map((a) => `${a.severity} · ${a.title}`)}
                onOpenCase={onOpenCase}
              />
            )}
          </aside>
        )}
      </div>
    </div>
  );
}

function Stat({ label, value, icon }: { label: string; value: string; icon?: boolean }) {
  return (
    <div className="min-w-0">
      <div className="text-[10px] text-[#64748B] inline-flex items-center gap-1 truncate">
        {icon && <Building2 className="w-3 h-3" aria-hidden="true" />}
        {label}
      </div>
      <div className="font-mono text-[13px] font-semibold tabular-nums text-[#102B50]">{value}</div>
    </div>
  );
}

function ChannelTag({ c }: { c: Channel }) {
  return <span className="inline-flex rounded border border-[#E2EAF4] bg-[#F8FBFF] px-1.5 py-px font-mono text-[10px] font-semibold text-[#475569]">{c}</span>;
}

function Detail({ rows }: { rows: Array<[string, string]> }) {
  return (
    <dl className="divide-y divide-[#EEF2F8] rounded-lg border border-[#E2EAF4]">
      {rows.map(([k, v]) => (
        <div key={k} className="flex justify-between gap-3 px-3 py-1.5">
          <dt className="text-[#64748B] shrink-0">{k}</dt>
          <dd className="font-mono text-[11px] text-[#102B50] text-right break-all">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function ScoredDetail({
  tx,
  caseId,
  caseCode,
  caseStatus,
  alerts,
  onOpenCase,
}: {
  tx: TransactionRecord;
  caseId?: string;
  caseCode?: string;
  caseStatus?: string;
  alerts: string[];
  onOpenCase: (caseId: string, section?: string) => void;
}) {
  const big = paiseBigInt(tx.amount);
  return (
    <div className="p-4 space-y-3 text-xs">
      <div className="flex items-end justify-between gap-2">
        <div className="font-mono text-2xl font-semibold text-[#102B50]">{formatINR(big)}</div>
        <span className={`inline-flex rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold ${DISP_STYLE[tx.riskDisposition]}`}>
          {tx.riskDisposition} · score {tx.riskScore}
        </span>
      </div>
      <Detail
        rows={[
          ['From', `${tx.bankName} · ${tx.maskedAccount}`],
          ['To', `${tx.counterpartyBankName} · ${tx.counterpartyName} (${tx.counterpartyMasked})`],
          ['Channel', tx.channel],
          ['Payment status', tx.paymentStatus],
          ['Event time', new Date(tx.timestamp).toLocaleString('en-IN')],
          ...(tx.geoCity ? ([['Location', tx.geoCity]] as Array<[string, string]>) : []),
          ...(tx.deviceId ? ([['Device', tx.deviceId]] as Array<[string, string]>) : []),
          ['Category', tx.category],
        ]}
      />
      <div>
        <div className="text-[11px] font-semibold text-[#102B50] mb-1">Rule signals</div>
        {tx.triggeredRules.length ? (
          <div className="flex flex-wrap gap-1">
            {tx.triggeredRules.map((r) => (
              <span key={r} className="rounded border border-[#E2EAF4] bg-[#F4F7FC] px-1.5 py-0.5 font-mono text-[10px] text-[#102B50]">{r}</span>
            ))}
          </div>
        ) : (
          <p className="text-[11px] text-[#64748B]">No rule triggered.</p>
        )}
      </div>
      {tx.memo && (
        <div>
          <div className="text-[11px] font-semibold text-[#102B50] mb-1">Memo (untrusted text)</div>
          <p className="rounded-lg bg-[#F8FBFF] border border-[#E2EAF4] px-2.5 py-1.5 text-[11px] text-[#475569] break-words">“{tx.memo}”</p>
        </div>
      )}
      <div>
        <div className="text-[11px] font-semibold text-[#102B50] mb-1">Linked alerts</div>
        {alerts.length ? (
          <ul className="space-y-1">{alerts.map((a) => <li key={a} className="text-[11px] text-[#475569]">• {a}</li>)}</ul>
        ) : (
          <p className="text-[11px] text-[#64748B]">None.</p>
        )}
      </div>
      {caseId ? (
        <div className="space-y-2 pt-1">
          <div className="text-[11px] text-[#64748B]">
            Case <span className="font-mono font-semibold text-[#102B50]">{caseCode}</span> · {caseStatus}
          </div>
          <div className="grid grid-cols-1 gap-1.5">
            <button type="button" onClick={() => onOpenCase(caseId)} className="inline-flex items-center justify-between rounded-xl bg-[#1769E0] hover:bg-[#1358BF] px-3 py-2 text-xs font-semibold text-white">
              <span className="inline-flex items-center gap-1.5"><FileSearch className="w-3.5 h-3.5" aria-hidden="true" />Open investigation</span>
              <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button type="button" onClick={() => onOpenCase(caseId, 'case-observatory')} className="inline-flex items-center justify-between rounded-xl border border-[#D4E3FA] bg-[#EFF5FF] hover:bg-[#E1ECFF] px-3 py-2 text-xs font-semibold text-[#1769E0]">
              <span className="inline-flex items-center gap-1.5"><FolderKanban className="w-3.5 h-3.5" aria-hidden="true" />Case summary</span>
              <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button type="button" onClick={() => onOpenCase(caseId, 'inv-fund-map')} className="inline-flex items-center justify-between rounded-xl border border-[#D4E3FA] bg-[#EFF5FF] hover:bg-[#E1ECFF] px-3 py-2 text-xs font-semibold text-[#1769E0]">
              <span className="inline-flex items-center gap-1.5"><GitBranch className="w-3.5 h-3.5" aria-hidden="true" />Network graph (Fund Map)</span>
              <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      ) : (
        <p className="text-[11px] text-[#64748B] pt-1">Not linked to a case.</p>
      )}
    </div>
  );
}
