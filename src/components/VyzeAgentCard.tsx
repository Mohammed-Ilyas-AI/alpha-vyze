import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, FileSearch, Loader2, Mic, Volume2, VolumeX, X } from 'lucide-react';
import type { AgentTaskRecord, CaseRecord, WorkspaceSnapshot } from '../domain/types';
import { formatINR } from '../domain/types';

/**
 * VYZE live agent (the "main brain"): when a case is triggered it announces it, then reports each
 * specialist agent as it starts and finishes, and closes with a report. Agent outcomes are read from
 * the case's investigation record and narrated at reading pace; speech uses the browser's own
 * text-to-speech. Gemini Live conversation opens from "Talk to VYZE".
 */

type Phase = 'QUEUED' | 'RUNNING' | 'DONE';
interface FeedItem {
  id: number;
  at: number;
  tone: 'brain' | 'start' | 'done' | 'fail' | 'report';
  text: string;
}

const firstSentence = (s: string, max = 150) => {
  const t = (s || '').split(/(?<=[.!?])\s/)[0] ?? '';
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

export function VyzeAgentCard({ snapshot, onOpenCase }: { snapshot: WorkspaceSnapshot; onOpenCase: (caseId: string, section?: string) => void }) {
  const incidents = useMemo(() => {
    const rank: Record<string, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
    return snapshot.cases.filter((c) => c.status !== 'CLOSED' && c.status !== 'RESOLVED').sort((a, b) => rank[a.severity] - rank[b.severity]);
  }, [snapshot.cases]);
  const incidentKey = incidents.map((c) => c.id).join('|');

  const [idx, setIdx] = useState(0);
  const [phases, setPhases] = useState<Record<string, Phase>>({});
  const [feed, setFeed] = useState<FeedItem[]>([]);
  const [stage, setStage] = useState<'MONITORING' | 'INVESTIGATING' | 'REPORTED'>('MONITORING');
  const [voiceOn, setVoiceOn] = useState(true);
  const [needsGesture, setNeedsGesture] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const voiceRef = useRef(voiceOn);
  voiceRef.current = voiceOn;
  const lastSpoken = useRef('');
  const feedRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  const current: CaseRecord | undefined = incidents[idx % Math.max(1, incidents.length)];
  const agents = useMemo<AgentTaskRecord[]>(() => (current ? current.agentTasks.filter((t) => t.status !== 'NOT_APPLICABLE') : []), [current]);
  const alert = current ? snapshot.alerts.find((a) => a.caseId === current.id) : undefined;

  const speak = (text: string) => {
    lastSpoken.current = text;
    if (!voiceRef.current || typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-IN';
    u.rate = 1.03;
    const v = window.speechSynthesis.getVoices().find((x) => x.lang === 'en-IN') ?? window.speechSynthesis.getVoices().find((x) => x.lang.startsWith('en'));
    if (v) u.voice = v;
    u.onstart = () => {
      setSpeaking(true);
      setNeedsGesture(false);
    };
    u.onend = () => setSpeaking(false);
    u.onerror = (e) => {
      setSpeaking(false);
      if ((e as SpeechSynthesisErrorEvent).error === 'not-allowed') setNeedsGesture(true);
    };
    window.speechSynthesis.speak(u);
  };

  const push = (tone: FeedItem['tone'], text: string, say?: string) => {
    seq.current += 1;
    const item = { id: seq.current, at: Date.now(), tone, text };
    setFeed((f) => [...f.slice(-40), item]);
    if (say) speak(say);
  };

  // Run script for the current incident.
  useEffect(() => {
    if (!current) {
      setStage('MONITORING');
      return;
    }
    const timers: number[] = [];
    const at = (ms: number, fn: () => void) => timers.push(window.setTimeout(fn, ms));
    setStage('INVESTIGATING');
    setPhases(Object.fromEntries(agents.map((a) => [a.agentId, 'QUEUED' as Phase])));
    const amount = alert ? formatINR(alert.windowOutflow) : formatINR(current.totalObservedExposure);
    const who = `${current.bankName} account ${current.maskedAccount.replace(/^[A-Za-z]+\s+/, '')}`;
    const title = alert?.title ?? current.title;
    at(400, () =>
      push(
        'brain',
        `Analyst — a ${current.severity} alert was triggered: ${title} on ${who} (${amount}). I've started working on it and will report as each agent finishes.`,
        `Analyst, a ${current.severity.toLowerCase()} alert was triggered. ${title}, on ${current.bankName}, amount ${amount.replace('₹', 'rupees ')}. I have started working on it. I will give you updates as each agent finishes.`
      )
    );
    let t = 2600;
    agents.forEach((a, i) => {
      at(t, () => {
        setPhases((p) => ({ ...p, [a.agentId]: 'RUNNING' }));
        push('start', `${a.agentId} · ${a.name} started${a.usedModel ? ' (model-assisted)' : ''}.`);
      });
      t += 2200 + (i % 3) * 500;
      at(t, () => {
        setPhases((p) => ({ ...p, [a.agentId]: 'DONE' }));
        const ok = a.status === 'COMPLETED';
        const summary = firstSentence(a.summary || a.findings[0] || '');
        push(
          ok ? 'done' : 'fail',
          `${a.agentId} · ${a.name} ${ok ? 'completed' : a.status.toLowerCase().replace('_', ' ')}${a.durationMs ? ` in ${a.durationMs} ms` : ''}${summary ? ` — ${summary}` : ''}`,
          `${a.name} ${ok ? 'completed' : a.status.toLowerCase().replace('_', ' ')}. ${summary}`
        );
      });
      t += 600;
    });
    at(t + 800, () => {
      const done = agents.filter((a) => a.status === 'COMPLETED').length;
      const rec = current.disposition === 'HOLD_RECOMMENDED' ? 'a protective hold, subject to four-eyes approval' : current.disposition === 'REVIEW' ? 'analyst review' : 'no action';
      push(
        'report',
        `Report ready for ${current.displayCode}: ${done}/${agents.length} agents completed. Exposure ${formatINR(current.totalObservedExposure)}. I recommend ${rec}. ${firstSentence(current.supervisorSynthesis, 160)}`,
        `Report ready for case ${current.displayCode}. ${done} of ${agents.length} agents completed. I recommend ${rec}. The decision is yours.`
      );
      setStage('REPORTED');
    });
    if (incidents.length > 1) at(t + 12000, () => setIdx((n) => n + 1));
    return () => timers.forEach((x) => window.clearTimeout(x));
  }, [current?.id, incidentKey]);

  useEffect(() => () => window.speechSynthesis?.cancel(), []);
  useEffect(() => {
    if (!voiceOn) window.speechSynthesis?.cancel();
  }, [voiceOn]);
  useEffect(() => {
    feedRef.current?.scrollTo({ top: feedRef.current.scrollHeight, behavior: 'smooth' });
  }, [feed]);

  const doneCount = agents.filter((a) => phases[a.agentId] === 'DONE').length;
  const running = agents.find((a) => phases[a.agentId] === 'RUNNING');
  const pct = agents.length ? (doneCount / agents.length) * 100 : 0;
  const voice = snapshot.voiceStatus;

  return (
    <section aria-label="VYZE live agent" data-testid="vyze-agent-card" className="vyze-card relative flex h-full min-h-0 flex-col overflow-hidden bg-white">
      {/* Header */}
      <div className="relative flex items-center gap-3 border-b border-[#E2EAF4] bg-gradient-to-r from-[#F2F7FF] to-white px-3.5 py-2.5">
        <div className="relative h-10 w-10 shrink-0" aria-hidden="true">
          <span className="absolute inset-0 rounded-full bg-[conic-gradient(from_0deg,#1769E0,#38BDF8,#8064D8,#1769E0)] vz-anim" style={{ animation: `vz-sweep ${stage === 'INVESTIGATING' ? 2 : 6}s linear infinite` }} />
          <span className="absolute inset-[3px] rounded-full bg-white" />
          <span className="absolute inset-[7px] rounded-full bg-gradient-to-br from-[#1769E0] to-[#38BDF8] shadow-[0_0_14px_rgba(23,105,224,0.55)]" />
          {speaking && <span className="absolute -inset-1 animate-ping rounded-full border-2 border-[#38BDF8]/60" />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h2 className="text-[13.5px] font-semibold text-[#102B50]">VYZE AI · Live Agent</h2>
            <span
              className={`inline-flex items-center gap-1 rounded-full px-1.5 py-px text-[9.5px] font-semibold ${
                stage === 'INVESTIGATING' ? 'bg-[#EFF5FF] text-[#1769E0]' : stage === 'REPORTED' ? 'bg-[#E8F7F0] text-[#0B7A50]' : 'bg-[#F4F7FC] text-[#64748B]'
              }`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${stage === 'INVESTIGATING' ? 'animate-pulse bg-[#1769E0]' : stage === 'REPORTED' ? 'bg-[#10A66A]' : 'bg-[#94A3B8]'}`} />
              {stage === 'INVESTIGATING' ? 'Investigating' : stage === 'REPORTED' ? 'Report ready' : 'Monitoring'}
            </span>
          </div>
          <p className="truncate text-[10.5px] text-[#64748B]">Main brain · orchestrating {agents.length || 10} specialist agents</p>
        </div>
        <button
          type="button"
          onClick={() => setVoiceOn((v) => !v)}
          aria-pressed={voiceOn}
          title={voiceOn ? 'Mute voice updates' : 'Speak updates aloud'}
          className={`grid h-8 w-8 place-items-center rounded-lg border ${voiceOn ? 'border-[#C6DCF9] bg-[#EFF5FF] text-[#1769E0]' : 'border-[#E2EAF4] text-[#64748B]'}`}
        >
          {voiceOn ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
        </button>
      </div>

      {/* Current incident */}
      {current ? (
        <div className="border-b border-[#EDF2F9] px-3.5 py-2">
          <div className="flex items-center gap-2">
            <span className={`rounded px-1.5 py-0.5 font-mono text-[9.5px] font-semibold ${current.severity === 'CRITICAL' ? 'bg-[#FDECEE] text-[#C62835]' : 'bg-[#FFF4E5] text-[#B45309]'}`}>{current.severity}</span>
            <span className="truncate text-[12px] font-semibold text-[#102B50]">{alert?.title ?? current.title}</span>
            <span className="ml-auto font-mono text-[12px] font-semibold tabular-nums text-[#102B50]">{formatINR(current.totalObservedExposure)}</span>
          </div>
          <div className="mt-0.5 flex items-center gap-2 text-[10.5px] text-[#64748B]">
            <span className="truncate">
              {current.displayCode} · {current.bankName} · {current.maskedAccount}
            </span>
            {incidents.length > 1 && <span className="ml-auto shrink-0 font-mono">incident {(idx % incidents.length) + 1}/{incidents.length}</span>}
          </div>
          <div className="mt-1.5 flex items-center gap-2">
            <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#EDF2F9]">
              <span className="block h-full rounded-full bg-gradient-to-r from-[#1769E0] to-[#38BDF8] transition-[width] duration-700" style={{ width: `${pct}%` }} />
            </span>
            <span className="font-mono text-[10px] text-[#64748B]">
              {doneCount}/{agents.length} agents
            </span>
          </div>
        </div>
      ) : (
        <div className="px-3.5 py-3 text-[11.5px] text-[#64748B]">No open incidents in scope. Monitoring the feed.</div>
      )}

      {/* Agent roster */}
      {agents.length > 0 && (
        <div className="grid grid-cols-5 gap-1 border-b border-[#EDF2F9] px-3.5 py-2">
          {agents.slice(0, 10).map((a) => {
            const ph = phases[a.agentId] ?? 'QUEUED';
            const failed = ph === 'DONE' && a.status !== 'COMPLETED';
            return (
              <div
                key={a.agentId}
                title={`${a.agentId} · ${a.name}`}
                className={`flex items-center justify-center gap-1 rounded-md border px-1 py-1 font-mono text-[10px] font-semibold transition-colors ${
                  ph === 'RUNNING'
                    ? 'border-[#C6DCF9] bg-[#EFF5FF] text-[#1769E0]'
                    : failed
                      ? 'border-[#FAD1D5] bg-[#FEF2F3] text-[#C62835]'
                      : ph === 'DONE'
                        ? 'border-[#B7EBCD] bg-[#ECFDF5] text-[#0B7A50]'
                        : 'border-[#E2EAF4] bg-[#F8FBFF] text-[#94A3B8]'
                }`}
              >
                {a.agentId}
                {ph === 'RUNNING' && <Loader2 className="h-3 w-3 animate-spin" />}
                {ph === 'DONE' && !failed && <Check className="h-3 w-3" />}
                {failed && <X className="h-3 w-3" />}
              </div>
            );
          })}
        </div>
      )}

      {/* Narration feed */}
      <div ref={feedRef} className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-3.5 py-2" aria-live="polite">
        {feed.map((f) => (
          <div key={f.id} className="flex gap-2 text-[11px] leading-snug" style={{ animation: 'vz-fade-up .35s ease-out both' }}>
            <span
              className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full ${
                f.tone === 'brain' || f.tone === 'report'
                  ? 'bg-gradient-to-br from-[#1769E0] to-[#38BDF8] text-white'
                  : f.tone === 'done'
                    ? 'bg-[#ECFDF5] text-[#10A66A]'
                    : f.tone === 'fail'
                      ? 'bg-[#FEF2F3] text-[#E53945]'
                      : 'bg-[#EFF5FF] text-[#1769E0]'
              }`}
            >
              {f.tone === 'done' ? <Check className="h-2.5 w-2.5" /> : f.tone === 'fail' ? <AlertTriangle className="h-2.5 w-2.5" /> : f.tone === 'start' ? <Loader2 className="h-2.5 w-2.5 animate-spin" /> : <span className="text-[8px] font-bold">V</span>}
            </span>
            <span className={`min-w-0 flex-1 ${f.tone === 'brain' || f.tone === 'report' ? 'font-medium text-[#102B50]' : 'text-[#334155]'}`}>
              {f.text}
              <span className="ml-1 font-mono text-[9.5px] text-[#94A3B8]">{clock(f.at)}</span>
            </span>
          </div>
        ))}
        {running && (
          <div className="flex items-center gap-1.5 pl-6 text-[10.5px] text-[#1769E0]">
            <span className="flex gap-0.5">
              {[0, 1, 2].map((i) => (
                <span key={i} className="h-1 w-1 rounded-full bg-[#1769E0]" style={{ animation: `vz-bounce 1s ${i * 0.15}s infinite` }} />
              ))}
            </span>
            {running.name} working…
          </div>
        )}
      </div>

      {needsGesture && voiceOn && (
        <button type="button" onClick={() => speak(lastSpoken.current)} className="mx-3.5 mb-1.5 rounded-lg border border-[#F5DAA6] bg-[#FFF8EB] px-2 py-1 text-[10.5px] font-semibold text-[#B45309]">
          Browser blocked autoplay — click to hear voice updates
        </button>
      )}

      {/* Footer */}
      <div className="flex items-center gap-2 border-t border-[#E2EAF4] bg-[#F8FBFF] px-3.5 py-2">
        <button
          type="button"
          onClick={() => window.dispatchEvent(new CustomEvent('vyze:open-voice'))}
          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-[#1769E0] px-3 py-2 text-[11.5px] font-semibold text-white hover:bg-[#1358BF]"
        >
          <Mic className="h-3.5 w-3.5" /> Talk to VYZE
        </button>
        {current && (
          <button
            type="button"
            onClick={() => onOpenCase(current.id)}
            className="inline-flex items-center gap-1 rounded-lg border border-[#D4E3FA] bg-white px-2.5 py-2 text-[11px] font-semibold text-[#1769E0] hover:bg-[#EFF5FF]"
          >
            <FileSearch className="h-3.5 w-3.5" /> Report
          </button>
        )}
      </div>
      <p className="px-3.5 pb-1.5 text-[9.5px] text-[#94A3B8] truncate" title={voice?.message}>
        Agent results from the investigation record · voice: browser TTS · Gemini Live {voice?.configured ? 'configured' : 'not configured'}
      </p>
    </section>
  );
}
