import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, Loader2, Mic, MicOff, Send, Square, Volume2, VolumeX, X } from 'lucide-react';
import type { AgentTaskRecord, CaseRecord, VoiceSessionStatus, WorkspaceSnapshot } from '../domain/types';
import { formatINR } from '../domain/types';

/**
 * VYZE live agent (the "main brain").
 * - When a case triggers it says ONE short line aloud ("alert triggered, I've started working on it")
 *   and then works silently: agent progress shows in the feed, nothing more is spoken.
 * - Mic starts a Gemini Live conversation inside this card (the voice session runs headless in
 *   VoiceCommandDock and reports state through window events); Stop ends speech and the session.
 * Agent outcomes are read from the case's investigation record, shown at reading pace.
 */

type Phase = 'QUEUED' | 'RUNNING' | 'DONE';
interface FeedItem {
  id: number;
  at: number;
  tone: 'brain' | 'start' | 'done' | 'fail' | 'report';
  text: string;
}
interface VoiceState {
  status: VoiceSessionStatus;
  diagnostic: string | null;
  input: string;
  output: string;
  model: string;
  busy: boolean;
}

// Session-wide memory so returning to the dashboard does not re-announce or replay finished runs.
const announced = new Set<string>();
const finished = new Set<string>();

const firstSentence = (s: string, max = 140) => {
  const t = (s || '').split(/(?<=[.!?])\s/)[0] ?? '';
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const clock = (ms: number) => new Date(ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const ACTIVE: VoiceSessionStatus[] = ['ARMING', 'READY', 'LISTENING', 'THINKING', 'SPEAKING', 'INTERRUPTED', 'MUTED'];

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
  const [speaking, setSpeaking] = useState(false);
  const [voice, setVoice] = useState<VoiceState>({ status: 'DISARMED', diagnostic: null, input: '', output: '', model: '', busy: false });
  const [ask, setAsk] = useState('');
  const voiceRef = useRef(voiceOn);
  voiceRef.current = voiceOn;
  const feedRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const liveActive = ACTIVE.includes(voice.status);
  const liveRef = useRef(liveActive);
  liveRef.current = liveActive;

  const current: CaseRecord | undefined = incidents[Math.min(idx, Math.max(0, incidents.length - 1))];
  const agents = useMemo<AgentTaskRecord[]>(() => (current ? current.agentTasks.filter((t) => t.status !== 'NOT_APPLICABLE') : []), [current]);
  const alert = current ? snapshot.alerts.find((a) => a.caseId === current.id) : undefined;

  // Voice session state from the headless dock.
  useEffect(() => {
    const on = (e: Event) => setVoice((e as CustomEvent<VoiceState>).detail);
    window.addEventListener('vyze:voice-state', on);
    window.dispatchEvent(new CustomEvent('vyze:voice-ping'));
    return () => window.removeEventListener('vyze:voice-state', on);
  }, []);

  const speakOnce = (text: string) => {
    if (!voiceRef.current || liveRef.current || !('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-IN';
    u.rate = 1.04;
    const v = window.speechSynthesis.getVoices().find((x) => x.lang === 'en-IN') ?? window.speechSynthesis.getVoices().find((x) => x.lang.startsWith('en'));
    if (v) u.voice = v;
    u.onstart = () => setSpeaking(true);
    u.onend = () => setSpeaking(false);
    u.onerror = () => setSpeaking(false);
    window.speechSynthesis.speak(u);
  };

  const push = (tone: FeedItem['tone'], text: string) => {
    seq.current += 1;
    const item = { id: seq.current, at: Date.now(), tone, text };
    setFeed((f) => [...f.slice(-40), item]);
  };

  const reportLine = (c: CaseRecord, list: AgentTaskRecord[]) => {
    const done = list.filter((a) => a.status === 'COMPLETED').length;
    const rec = c.disposition === 'HOLD_RECOMMENDED' ? 'a protective hold (needs four-eyes approval)' : c.disposition === 'REVIEW' ? 'analyst review' : 'no action';
    return `Report ready for ${c.displayCode}: ${done}/${list.length} agents completed, exposure ${formatINR(c.totalObservedExposure)}. Recommendation: ${rec}.`;
  };

  // Run (silently, apart from the one trigger line) for the current incident.
  useEffect(() => {
    if (!current) {
      setStage('MONITORING');
      return;
    }
    const timers: number[] = [];
    const at = (ms: number, fn: () => void) => timers.push(window.setTimeout(fn, ms));
    const title = alert?.title ?? current.title;
    const amount = alert ? formatINR(alert.windowOutflow) : formatINR(current.totalObservedExposure);

    if (finished.has(current.id)) {
      setPhases(Object.fromEntries(agents.map((a) => [a.agentId, 'DONE' as Phase])));
      setStage('REPORTED');
      push('report', reportLine(current, agents));
      if (idx < incidents.length - 1) at(600, () => setIdx((n) => n + 1));
      return () => timers.forEach((x) => window.clearTimeout(x));
    }

    setStage('INVESTIGATING');
    setPhases(Object.fromEntries(agents.map((a) => [a.agentId, 'QUEUED' as Phase])));
    at(300, () => {
      push('brain', `Analyst — ${current.severity} alert triggered: ${title} · ${current.bankName} ${current.maskedAccount.replace(/^[A-Za-z]+\s+/, '')} · ${amount}. I've started working on it.`);
      if (!announced.has(current.id)) {
        announced.add(current.id);
        speakOnce(`Analyst, a ${current.severity.toLowerCase()} alert was triggered. ${title}. I have started working on it.`);
      }
    });
    let t = 1800;
    agents.forEach((a, i) => {
      at(t, () => {
        setPhases((p) => ({ ...p, [a.agentId]: 'RUNNING' }));
        push('start', `${a.agentId} · ${a.name} started`);
      });
      t += 1500 + (i % 3) * 400;
      at(t, () => {
        setPhases((p) => ({ ...p, [a.agentId]: 'DONE' }));
        const ok = a.status === 'COMPLETED';
        const summary = firstSentence(a.summary || a.findings[0] || '');
        push(ok ? 'done' : 'fail', `${a.agentId} · ${a.name} ${ok ? 'completed' : a.status.toLowerCase().replace('_', ' ')}${a.durationMs ? ` (${a.durationMs} ms)` : ''}${summary ? ` — ${summary}` : ''}`);
      });
      t += 300;
    });
    at(t + 600, () => {
      push('report', reportLine(current, agents));
      finished.add(current.id);
      setStage('REPORTED');
    });
    if (idx < incidents.length - 1) at(t + 5000, () => setIdx((n) => n + 1));
    return () => timers.forEach((x) => window.clearTimeout(x));
    // Re-run only when the incident changes.
  }, [current?.id, incidentKey]);

  useEffect(() => () => window.speechSynthesis?.cancel(), []);
  useEffect(() => {
    feedRef.current?.scrollTo({ top: feedRef.current.scrollHeight, behavior: 'smooth' });
  }, [feed, voice.input, voice.output]);

  const stopAll = () => {
    window.speechSynthesis?.cancel();
    setSpeaking(false);
    window.dispatchEvent(new CustomEvent('vyze:voice-stop'));
  };
  const toggleMic = () => {
    window.speechSynthesis?.cancel();
    window.dispatchEvent(new CustomEvent('vyze:voice-toggle'));
  };
  const submitAsk = () => {
    const q = ask.trim();
    if (!q) return;
    window.speechSynthesis?.cancel();
    window.dispatchEvent(new CustomEvent('vyze:voice-ask', { detail: q }));
    setAsk('');
  };

  const doneCount = agents.filter((a) => phases[a.agentId] === 'DONE').length;
  const running = agents.find((a) => phases[a.agentId] === 'RUNNING');
  const pct = agents.length ? (doneCount / agents.length) * 100 : 0;
  const liveLabel: Record<string, string> = {
    ARMING: 'Connecting…',
    READY: 'Listening',
    LISTENING: 'Listening',
    THINKING: 'Thinking…',
    SPEAKING: 'Speaking',
    INTERRUPTED: 'Ready',
    MUTED: 'Muted',
    DEGRADED_TEXT_ONLY: 'Text only',
  };
  const showLive = liveActive || !!voice.input || (voice.status === 'DEGRADED_TEXT_ONLY' && !!voice.output);

  return (
    <section aria-label="VYZE live agent" data-testid="vyze-agent-card" className="vyze-card relative flex h-full min-h-0 flex-col overflow-hidden bg-white">
      {/* Header */}
      <div className="flex items-center gap-3 border-b border-[#E2EAF4] bg-gradient-to-r from-[#F2F7FF] to-white px-3.5 py-2.5">
        <div className="relative h-10 w-10 shrink-0" aria-hidden="true">
          <span
            className="vz-anim absolute inset-0 rounded-full bg-[conic-gradient(from_0deg,#1769E0,#38BDF8,#8064D8,#1769E0)]"
            style={{ animation: `vz-sweep ${stage === 'INVESTIGATING' || liveActive ? 2 : 7}s linear infinite` }}
          />
          <span className="absolute inset-[3px] rounded-full bg-white" />
          <span className="absolute inset-[7px] rounded-full bg-gradient-to-br from-[#1769E0] to-[#38BDF8] shadow-[0_0_14px_rgba(23,105,224,0.55)]" />
          {(speaking || voice.status === 'SPEAKING' || voice.status === 'LISTENING') && <span className="absolute -inset-1 animate-ping rounded-full border-2 border-[#38BDF8]/60" />}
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
              {stage === 'INVESTIGATING' ? 'Working' : stage === 'REPORTED' ? 'Report ready' : 'Monitoring'}
            </span>
          </div>
          <p className="truncate text-[10.5px] text-[#64748B]">Main brain · {agents.length || 10} specialist agents</p>
        </div>
        <button
          type="button"
          onClick={() => {
            setVoiceOn((v) => !v);
            window.speechSynthesis?.cancel();
          }}
          aria-pressed={!voiceOn}
          title={voiceOn ? 'Mute trigger announcements' : 'Unmute trigger announcements'}
          aria-label={voiceOn ? 'Mute trigger announcements' : 'Unmute trigger announcements'}
          className={`grid h-8 w-8 place-items-center rounded-lg border ${voiceOn ? 'border-[#E2EAF4] text-[#1769E0]' : 'border-[#FAD1D5] bg-[#FEF2F3] text-[#E53945]'}`}
        >
          {voiceOn ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
        </button>
      </div>

      {/* Current incident */}
      {current ? (
        <button type="button" onClick={() => onOpenCase(current.id)} className="border-b border-[#EDF2F9] px-3.5 py-2 text-left hover:bg-[#F8FBFF]" title="Open in Investigation Room">
          <div className="flex items-center gap-2">
            <span className={`rounded px-1.5 py-0.5 font-mono text-[9.5px] font-semibold ${current.severity === 'CRITICAL' ? 'bg-[#FDECEE] text-[#C62835]' : 'bg-[#FFF4E5] text-[#B45309]'}`}>{current.severity}</span>
            <span className="truncate text-[12px] font-semibold text-[#102B50]">{alert?.title ?? current.title}</span>
            <span className="ml-auto font-mono text-[12px] font-semibold tabular-nums text-[#102B50]">{formatINR(current.totalObservedExposure)}</span>
          </div>
          <div className="mt-1.5 flex items-center gap-2">
            <span className="font-mono text-[10px] text-[#64748B]">{current.displayCode}</span>
            <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-[#EDF2F9]">
              <span className="block h-full rounded-full bg-gradient-to-r from-[#1769E0] to-[#38BDF8] transition-[width] duration-700" style={{ width: `${pct}%` }} />
            </span>
            <span className="font-mono text-[10px] text-[#64748B]">
              {doneCount}/{agents.length}
            </span>
          </div>
        </button>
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

      {/* Feed: silent agent progress + live conversation */}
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
              {f.tone === 'done' ? <Check className="h-2.5 w-2.5" /> : f.tone === 'fail' ? <AlertTriangle className="h-2.5 w-2.5" /> : f.tone === 'start' ? <Loader2 className="h-2.5 w-2.5" /> : <span className="text-[8px] font-bold">V</span>}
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
        {showLive && (
          <div className="mt-2 space-y-1.5 rounded-xl border border-[#D4E3FA] bg-[#F5F9FF] p-2" data-testid="vyze-live-transcript">
            <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-[#1769E0]">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#1769E0]" />
              {liveActive ? `Gemini Live · ${liveLabel[voice.status] ?? voice.status.toLowerCase()}` : voice.busy ? 'VYZE · thinking…' : 'VYZE · typed answer'}
            </div>
            {voice.input && (
              <p className="ml-auto max-w-[85%] rounded-lg rounded-br-sm bg-[#1769E0] px-2 py-1 text-[11px] text-white">{voice.input}</p>
            )}
            {voice.output && !/^Disarmed\./.test(voice.output) && <p className="max-w-[92%] rounded-lg rounded-bl-sm border border-[#E2EAF4] bg-white px-2 py-1 text-[11px] text-[#102B50]">{voice.output}</p>}
          </div>
        )}
      </div>

      {/* Controls: mic + stop, and a typed question */}
      <div className="flex items-center gap-2 border-t border-[#E2EAF4] bg-[#F8FBFF] px-3 py-2">
        <button
          type="button"
          onClick={toggleMic}
          data-testid="vyze-mic"
          aria-pressed={liveActive}
          aria-label={liveActive ? 'Turn microphone off' : 'Talk to VYZE'}
          title={liveActive ? 'Turn microphone off' : 'Talk to VYZE (Gemini Live)'}
          className={`relative grid h-9 w-9 shrink-0 place-items-center rounded-full text-white shadow-sm transition-colors ${liveActive ? 'bg-[#E53945]' : 'bg-[#1769E0] hover:bg-[#1358BF]'}`}
        >
          {liveActive && <span className="absolute inset-0 animate-ping rounded-full bg-[#E53945]/40" />}
          {liveActive ? <MicOff className="relative h-4 w-4" /> : <Mic className="relative h-4 w-4" />}
        </button>
        <button
          type="button"
          onClick={stopAll}
          data-testid="vyze-stop"
          aria-label="Stop speaking"
          title="Stop speaking and end the voice session"
          className="grid h-9 w-9 shrink-0 place-items-center rounded-full border border-[#E2EAF4] bg-white text-[#102B50] hover:bg-[#FEF2F3] hover:text-[#E53945]"
        >
          <Square className="h-3.5 w-3.5 fill-current" />
        </button>
        <form
          className="flex min-w-0 flex-1 items-center rounded-full border border-[#E2EAF4] bg-white pl-3 pr-1"
          onSubmit={(e) => {
            e.preventDefault();
            submitAsk();
          }}
        >
          <input
            value={ask}
            onChange={(e) => setAsk(e.target.value)}
            placeholder="Ask VYZE…"
            aria-label="Ask VYZE a question"
            className="min-w-0 flex-1 bg-transparent py-1.5 text-[11.5px] text-[#102B50] outline-none placeholder:text-[#94A3B8]"
          />
          <button type="submit" aria-label="Send" disabled={!ask.trim() || voice.busy} className="grid h-7 w-7 place-items-center rounded-full text-[#1769E0] disabled:text-[#CBD5E1]">
            {voice.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
          </button>
        </form>
      </div>
    </section>
  );
}
