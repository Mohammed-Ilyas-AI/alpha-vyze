import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { bankColorOf } from '../domain/syntheticNetwork';
import { AlertTriangle, Check, Loader2, Maximize2, Mic, MicOff, Send, Square, Volume2, VolumeX, X } from 'lucide-react';
import type { AgentTaskRecord, AlertRecord, CaseRecord, VoiceSessionStatus, WorkspaceSnapshot } from '../domain/types';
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

interface ChatItem {
  id: number;
  role: 'user' | 'vyze';
  text: string;
  showAlerts?: boolean;
  caseId?: string;
}

const WAKE = /^\s*(?:hey|ok|okay|hi)?[\s,]*(?:alpha|alfa|alpa|alpha vyze)\b[\s,.:!?-]*/i;
const RULE_TEXT: Record<string, string> = {
  RULE_OUTFLOW_VELOCITY_THRESHOLD: 'outflow above the 5-minute threshold',
  RULE_RAPID_INTENT_BURST: 'a rapid burst of transfer attempts',
  RULE_NEW_BENEFICIARY_PROXIMITY: 'transfers right after new beneficiaries were added',
  RULE_NEW_DEVICE_AND_OTP_CORRELATION: 'a new-device login and OTP challenge just before',
  RULE_MULTI_HOP_CROSS_BANK_CHAIN: 'a multi-hop cross-bank chain (mule pattern)',
};
const STATUS_TEXT: Record<string, string> = {
  NEW: 'new, not yet worked',
  INVESTIGATING: 'under investigation',
  ACTION_PENDING: 'a protective action is waiting for approval',
  ACTION_APPROVED: 'action approved, waiting for bank execution',
  ACTION_EXECUTED: 'action executed at the bank',
  CUSTOMER_CONTACTED: 'customer contacted',
  RESOLVED: 'resolved',
  CLOSED: 'closed',
};
const human = (s: string) => s.replace(/_/g, ' ').toLowerCase();

/** Find the alert the analyst means: alert id, case code, transaction id or any 2–4 digit fragment. */
function resolveAlert(q: string, snapshot: WorkspaceSnapshot): AlertRecord | undefined {
  const text = q.toUpperCase().replace(/\s+/g, ' ');
  const caseCode = text.match(/VY[\s-]?(\d{1,4})/);
  if (caseCode) {
    const c = snapshot.cases.find((k) => Number(k.displayCode.replace(/\D/g, '')) === Number(caseCode[1]));
    if (c) return snapshot.alerts.find((a) => a.caseId === c.id);
  }
  const digits = text.match(/(\d{1,4})(?!.*\d)/)?.[1] ?? text.match(/\d{1,4}/)?.[0];
  if (!digits) return undefined;
  const n = Number(digits);
  const txs = [...snapshot.transactions, ...snapshot.partnerFeedTransactions];
  const tx = txs.find((t) => t.id.endsWith(digits.padStart(4, '0')) && t.riskDisposition !== 'ALLOW') ?? (digits.length >= 3 ? txs.find((t) => t.id.endsWith(digits.padStart(4, '0'))) : undefined);
  if (/\b(TXN|TRANSACTION)\b/.test(text) && tx) {
    return snapshot.alerts.find((a) => a.tenantId === tx.tenantId && a.accountId === tx.accountId);
  }
  const byAlert = snapshot.alerts.find((a) => Number(a.id.replace(/\D/g, '')) === n);
  if (byAlert) return byAlert;
  if (tx) return snapshot.alerts.find((a) => a.tenantId === tx.tenantId && a.accountId === tx.accountId);
  return undefined;
}

function listAlertsAnswer(snapshot: WorkspaceSnapshot): string {
  const open = snapshot.alerts.filter((a) => {
    const c = snapshot.cases.find((k) => k.id === a.caseId);
    return !c || (c.status !== 'CLOSED' && c.status !== 'RESOLVED');
  });
  if (!open.length) return 'No triggered alerts are open in this scope right now.';
  const crit = open.filter((a) => a.severity === 'CRITICAL').length;
  const banks = new Set(open.map((a) => a.tenantId)).size;
  return `${open.length} alerts are triggered across ${banks} bank${banks === 1 ? '' : 's'}${crit ? `, ${crit} critical` : ''}. They are listed on the right. Which one should I explain? Say the alert number, for example "explain alert ${open[0].id.replace(/\D/g, '').replace(/^0+/, '')}".`;
}

function explainAlert(a: AlertRecord, snapshot: WorkspaceSnapshot): { text: string; spoken: string; caseId?: string } {
  const c = snapshot.cases.find((k) => k.id === a.caseId);
  const txs = [...snapshot.transactions, ...snapshot.partnerFeedTransactions].filter((t) => t.tenantId === a.tenantId && t.accountId === a.accountId && t.riskDisposition !== 'ALLOW');
  const trigger = txs.sort((x, y) => Date.parse(y.timestamp) - Date.parse(x.timestamp))[0];
  const rules = a.triggeredRules.map((r) => RULE_TEXT[r] ?? human(r));
  const bank = c?.bankName ?? a.tenantId;
  const agents = (c?.agentTasks ?? []).filter((t) => t.status !== 'NOT_APPLICABLE');
  const done = agents.filter((t) => t.status === 'COMPLETED');
  const keyFindings = done.map((t) => firstSentence(t.summary || t.findings[0] || '', 110)).filter(Boolean).slice(0, 2);
  const cv = c ? snapshot.customerVerifications[c.id] : undefined;
  const contact = !cv || cv.status === 'NOT_STARTED' ? 'The customer has not been contacted yet.' : `Customer contact: ${human(cv.status)}${cv.status.includes('UNVERIFIED') ? ' (SMS or WhatsApp replies stay unverified until bank-app step-up)' : ''}.`;
  const actions = c ? snapshot.actions.filter((x) => x.caseId === c.id) : [];
  const act = actions[0];
  const stage = c ? STATUS_TEXT[c.status] ?? human(c.status) : 'no case linked';
  const actionLine = act ? `Action ${act.id}: ${human(act.actionType)} is ${human(act.status)}${act.status === 'APPROVAL_REQUIRED' ? ' — it needs an independent four-eyes approver; nothing has been held yet' : ''}.` : 'No protective action has been proposed yet.';
  const text = [
    `${a.id} · case ${c?.displayCode ?? a.caseId} · ${bank} ${a.maskedAccount.replace(/^[A-Za-z]+\s+/, '')} · ${a.severity}.`,
    `Trigger: ${trigger ? `${trigger.id}, ${formatINR(trigger.amount)} via ${trigger.channel}` : 'correlated transfers'}; ${a.intentCount} transfer attempts, ${formatINR(a.windowOutflow)} in the window.`,
    `Findings: ${rules.length ? rules.join('; ') : 'deterministic risk rules'}.${keyFindings.length ? ` Agents (${done.length}/${agents.length} done): ${keyFindings.join(' ')}` : ''}`,
    contact,
    `Stage: ${stage}. ${actionLine}`,
    'This is a risk assessment, not confirmed fraud.',
  ].join('\n');
  const spoken = `Alert ${Number(a.id.replace(/\D/g, ''))}, case ${c?.displayCode.replace('-', ' ') ?? ''}, ${bank}. It triggered on ${rules.slice(0, 2).join(' and ') || 'risk rules'}, ${formatINR(a.windowOutflow)} across ${a.intentCount} attempts. ${contact} Current stage: ${stage}. ${act ? `${human(act.actionType)} is ${human(act.status)}.` : 'No action proposed yet.'}`;
  return { text, spoken, caseId: c?.id };
}

type SR = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
};
const getSR = (): (new () => SR) | null => {
  const w = window as unknown as { SpeechRecognition?: new () => SR; webkitSpeechRecognition?: new () => SR };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};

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
  const [expanded, setExpanded] = useState(false);
  const [chat, setChat] = useState<ChatItem[]>([]);
  const [listening, setListening] = useState(false);
  const [heard, setHeard] = useState('');
  const srRef = useRef<SR | null>(null);
  const wantListen = useRef(false);
  const wakeUntil = useRef(0);
  const speakingRef = useRef(false);
  const pendingServer = useRef(false);
  const prevBusy = useRef(false);
  const chatRef = useRef<HTMLDivElement>(null);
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
    if ((window as unknown as { __vyzeDemo?: boolean }).__vyzeDemo) return; // the live demo narrates instead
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

  const speakAnswer = (text: string) => {
    if (!voiceRef.current || !('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-IN';
    u.rate = 1.05;
    const v = window.speechSynthesis.getVoices().find((x) => x.lang === 'en-IN') ?? window.speechSynthesis.getVoices().find((x) => x.lang.startsWith('en'));
    if (v) u.voice = v;
    u.onstart = () => {
      speakingRef.current = true;
      setSpeaking(true);
    };
    const end = () => {
      speakingRef.current = false;
      setSpeaking(false);
      if (wantListen.current) wakeUntil.current = Date.now() + 10000; // follow-up without repeating "Alpha"
    };
    u.onend = end;
    u.onerror = end;
    window.speechSynthesis.speak(u);
  };

  const addChat = (role: ChatItem['role'], text: string, extra: Partial<ChatItem> = {}) => {
    seq.current += 1;
    const item: ChatItem = { id: seq.current, role, text, ...extra };
    setChat((c) => [...c.slice(-30), item]);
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

  const stopListening = () => {
    wantListen.current = false;
    srRef.current?.abort();
    srRef.current = null;
    setListening(false);
    setHeard('');
  };
  const stopAll = () => {
    window.speechSynthesis?.cancel();
    speakingRef.current = false;
    setSpeaking(false);
    stopListening();
    window.dispatchEvent(new CustomEvent('vyze:voice-stop'));
  };

  // The analyst's question: answered locally for alerts/cases (instant, grounded in the snapshot);
  // anything else goes to the server command endpoint (Gemini with deterministic fallback).
  const handleQuery = (raw: string) => {
    const said = raw.trim();
    const q = said.replace(WAKE, '').trim();
    setExpanded(true);
    if (said) addChat('user', said);
    if (!q) {
      const t = 'Yes, analyst? Ask me to show the triggered alerts, or name an alert to explain.';
      addChat('vyze', t);
      speakAnswer(t);
      return;
    }
    if (/^(stop|cancel|quiet|silence|be quiet)\b/i.test(q)) {
      window.speechSynthesis?.cancel();
      return;
    }
    const wantsList = !/\d/.test(q) && /\balerts?\b|\btriggers?\b/i.test(q) && !/\b(explain|why)\b/i.test(q);
    if (wantsList) {
      const t = listAlertsAnswer(snapshot);
      addChat('vyze', t, { showAlerts: true });
      speakAnswer(t);
      return;
    }
    const target = /\d/.test(q) ? resolveAlert(q, snapshot) : undefined;
    if (target) {
      const r = explainAlert(target, snapshot);
      addChat('vyze', r.text, { caseId: r.caseId });
      speakAnswer(r.spoken);
      return;
    }
    if (/\d/.test(q) && /\b(alert|case|txn|transaction|explain)\b/i.test(q)) {
      const t = 'I could not find that alert in the current bank scope. Say "show triggered alerts" to see the list.';
      addChat('vyze', t, { showAlerts: true });
      speakAnswer(t);
      return;
    }
    pendingServer.current = true;
    window.dispatchEvent(new CustomEvent('vyze:voice-ask', { detail: q }));
  };
  const handleQueryRef = useRef(handleQuery);
  handleQueryRef.current = handleQuery;

  // Live demo / external callers: ask the console or close it.
  useEffect(() => {
    const onAsk = (e: Event) => handleQueryRef.current(String((e as CustomEvent<string>).detail ?? ''));
    const onClose = () => setExpanded(false);
    window.addEventListener('vyze:console-ask', onAsk);
    window.addEventListener('vyze:console-close', onClose);
    return () => {
      window.removeEventListener('vyze:console-ask', onAsk);
      window.removeEventListener('vyze:console-close', onClose);
    };
  }, []);

  // Server answers (typed / fallback) land in the conversation and are spoken unless muted.
  useEffect(() => {
    const was = prevBusy.current;
    prevBusy.current = voice.busy;
    if (pendingServer.current && was && !voice.busy) {
      pendingServer.current = false;
      if (voice.output && !/^Disarmed\./.test(voice.output)) {
        addChat('vyze', voice.output);
        speakAnswer(voice.output);
      }
    }
  }, [voice.busy, voice.output]);

  const onFinal = (t: string) => {
    setHeard('');
    if (speakingRef.current) return; // ignore our own voice
    const now = Date.now();
    if (WAKE.test(t)) {
      wakeUntil.current = now + 10000;
      handleQueryRef.current(t);
    } else if (now < wakeUntil.current) {
      wakeUntil.current = now + 10000;
      handleQueryRef.current(t);
    }
  };

  const toggleMic = () => {
    window.speechSynthesis?.cancel();
    const Ctor = getSR();
    if (!Ctor) {
      // No browser speech recognition: fall back to the Gemini Live session.
      window.dispatchEvent(new CustomEvent('vyze:voice-toggle'));
      return;
    }
    if (wantListen.current) {
      stopListening();
      return;
    }
    const r = new Ctor();
    r.lang = 'en-IN';
    r.continuous = true;
    r.interimResults = true;
    r.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        const t = res[0]?.transcript ?? '';
        if (res.isFinal) onFinal(t);
        else interim += t;
      }
      if (!speakingRef.current) setHeard(interim);
    };
    r.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed' || e.error === 'audio-capture') {
        stopListening();
        setExpanded(true);
        addChat('vyze', 'The microphone is blocked in this browser. Allow microphone access, or type your question below.');
      }
    };
    r.onend = () => {
      if (wantListen.current) {
        try {
          r.start();
        } catch {
          /* already restarting */
        }
      } else setListening(false);
    };
    srRef.current = r;
    wantListen.current = true;
    setListening(true);
    try {
      r.start();
    } catch {
      /* started */
    }
  };
  const submitAsk = () => {
    const q = ask.trim();
    if (!q) return;
    window.speechSynthesis?.cancel();
    handleQuery(q);
    setAsk('');
  };

  useEffect(() => () => {
    wantListen.current = false;
    srRef.current?.abort();
  }, []);
  useEffect(() => {
    if (!expanded) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setExpanded(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [expanded]);
  useEffect(() => {
    chatRef.current?.scrollTo({ top: chatRef.current.scrollHeight, behavior: 'smooth' });
  }, [chat, heard, expanded]);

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
  const micOn = listening || liveActive;
  const showLive = liveActive || !!voice.input || (voice.status === 'DEGRADED_TEXT_ONLY' && !!voice.output);

  const controls = (
      <div className="flex items-center gap-2 border-t border-[#E2EAF4] bg-[#F8FBFF] px-3 py-2">
        <button
          type="button"
          onClick={toggleMic}
          data-testid="vyze-mic"
          aria-pressed={micOn}
          aria-label={micOn ? 'Turn microphone off' : 'Talk to VYZE'}
          title={micOn ? 'Turn microphone off' : 'Turn on the mic, then say “Alpha, show triggered alerts”'}
          className={`relative grid h-9 w-9 shrink-0 place-items-center rounded-full text-white shadow-sm transition-colors ${micOn ? 'bg-[#E53945]' : 'bg-[#1769E0] hover:bg-[#1358BF]'}`}
        >
          {micOn && <span className="absolute inset-0 animate-ping rounded-full bg-[#E53945]/40" />}
          {micOn ? <MicOff className="relative h-4 w-4" /> : <Mic className="relative h-4 w-4" />}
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
            placeholder={micOn ? 'Listening — say “Alpha…” or type' : 'Ask VYZE… e.g. show triggered alerts'}
            aria-label="Ask VYZE a question"
            className="min-w-0 flex-1 bg-transparent py-1.5 text-[11.5px] text-[#102B50] outline-none placeholder:text-[#94A3B8]"
          />
          <button type="submit" aria-label="Send" disabled={!ask.trim() || voice.busy} className="grid h-7 w-7 place-items-center rounded-full text-[#1769E0] disabled:text-[#CBD5E1]">
            {voice.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
          </button>
        </form>
      </div>
  );

  const openAlerts = snapshot.alerts.filter((a) => {
    const c = snapshot.cases.find((k) => k.id === a.caseId);
    return !c || (c.status !== 'CLOSED' && c.status !== 'RESOLVED');
  });
  const focusCase = [...chat].reverse().find((m) => m.caseId)?.caseId;
  const overlay =
    expanded &&
    createPortal(
      <div
        className="fixed inset-0 z-[80] flex items-start justify-center bg-[#0B1B33]/35 p-4 pt-[68px] backdrop-blur-[3px]"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) setExpanded(false);
        }}
      >
        <div role="dialog" aria-modal="true" aria-label="VYZE agent console" data-testid="vyze-console" className="flex h-[min(80vh,740px)] w-[min(1100px,100%)] flex-col overflow-hidden rounded-2xl border border-[#D4E3FA] bg-white shadow-[0_30px_80px_-30px_rgba(11,27,51,0.6)]" style={{ animation: 'vz-fade-up .25s ease-out both' }}>
          <div className="flex items-center gap-3 border-b border-[#E2EAF4] bg-gradient-to-r from-[#F2F7FF] to-white px-4 py-3">
            <div className="relative h-10 w-10 shrink-0" aria-hidden="true">
              <span className="vz-anim absolute inset-0 rounded-full bg-[conic-gradient(from_0deg,#1769E0,#38BDF8,#8064D8,#1769E0)]" style={{ animation: `vz-sweep ${listening || speaking ? 1.6 : 6}s linear infinite` }} />
              <span className="absolute inset-[3px] rounded-full bg-white" />
              <span className="absolute inset-[7px] rounded-full bg-gradient-to-br from-[#1769E0] to-[#38BDF8]" />
              {(speaking || listening) && <span className="absolute -inset-1 animate-ping rounded-full border-2 border-[#38BDF8]/60" />}
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="text-[15px] font-semibold text-[#102B50]">VYZE · Alpha console</h2>
              <p className="text-[11px] text-[#64748B]">
                {speaking ? 'Speaking…' : listening ? 'Listening — start with “Alpha”, e.g. “Alpha, show triggered alerts”' : voice.busy ? 'Thinking…' : 'Mic off — type a question or turn on the mic'} · {voiceOn ? 'voice answers on' : 'voice muted, text answers'}
              </p>
            </div>
            <button type="button" onClick={() => { setVoiceOn((v) => !v); window.speechSynthesis?.cancel(); }} aria-pressed={!voiceOn} aria-label={voiceOn ? 'Mute VYZE voice' : 'Unmute VYZE voice'} className={`grid h-9 w-9 place-items-center rounded-lg border ${voiceOn ? 'border-[#E2EAF4] text-[#1769E0]' : 'border-[#FAD1D5] bg-[#FEF2F3] text-[#E53945]'}`}>
              {voiceOn ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
            </button>
            <button type="button" onClick={() => setExpanded(false)} aria-label="Close the VYZE console (Esc)" data-testid="vyze-console-close" className="grid h-9 w-9 place-items-center rounded-lg border border-[#E2EAF4] text-[#102B50] hover:bg-[#F4F7FC]">
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[minmax(0,1.35fr)_minmax(300px,1fr)]">
            <div ref={chatRef} className="min-h-0 space-y-2.5 overflow-y-auto bg-[#FAFCFF] px-4 py-3" aria-live="polite">
              {chat.length === 0 && (
                <div className="rounded-xl border border-dashed border-[#D4E3FA] p-4 text-[12px] text-[#64748B]">
                  Try: <b className="text-[#102B50]">“Alpha, show triggered alerts”</b>, then <b className="text-[#102B50]">“explain alert 4”</b>, <b className="text-[#102B50]">“explain case VY-002”</b> or <b className="text-[#102B50]">“explain transaction 0193”</b>. Click any alert on the right to explain it.
                </div>
              )}
              {chat.map((m) => (
                <div key={m.id} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`} style={{ animation: 'vz-fade-up .3s ease-out both' }}>
                  <div className={m.role === 'user' ? 'max-w-[80%] rounded-2xl rounded-br-sm bg-[#1769E0] px-3 py-2 text-[12.5px] text-white' : 'max-w-[92%] whitespace-pre-line rounded-2xl rounded-bl-sm border border-[#E2EAF4] bg-white px-3 py-2 text-[12.5px] leading-relaxed text-[#102B50] shadow-sm'}>
                    {m.text}
                    {m.caseId && (
                      <button type="button" onClick={() => { setExpanded(false); onOpenCase(m.caseId!); }} className="mt-2 block rounded-lg bg-[#EFF5FF] px-2.5 py-1 text-[11.5px] font-semibold text-[#1769E0] hover:bg-[#E0ECFD]">
                        Open in Investigation Room →
                      </button>
                    )}
                  </div>
                </div>
              ))}
              {heard && <div className="flex justify-end"><div className="max-w-[80%] rounded-2xl rounded-br-sm bg-[#1769E0]/60 px-3 py-2 text-[12.5px] italic text-white">{heard}…</div></div>}
              {voice.busy && pendingServer.current && (
                <div className="flex items-center gap-1.5 text-[11px] text-[#1769E0]"><Loader2 className="h-3.5 w-3.5 animate-spin" /> VYZE is thinking…</div>
              )}
            </div>
            <div className="min-h-0 overflow-y-auto border-l border-[#E2EAF4] px-3 py-3">
              <div className="mb-2 flex items-center justify-between px-1">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-[#64748B]">Triggered alerts</span>
                <span className="rounded-md bg-[#FDECEE] px-1.5 font-mono text-[11px] font-semibold text-[#C62835]">{openAlerts.length}</span>
              </div>
              <div className="space-y-1.5">
                {openAlerts.map((a) => {
                  const c = snapshot.cases.find((k) => k.id === a.caseId);
                  const act = c ? snapshot.actions.find((x) => x.caseId === c.id) : undefined;
                  const n = Number(a.id.replace(/\D/g, ''));
                  return (
                    <button
                      key={a.id}
                      type="button"
                      onClick={() => handleQuery(`explain alert ${n}`)}
                      className={`w-full rounded-xl border px-2.5 py-2 text-left transition-colors hover:border-[#C6DCF9] hover:bg-[#F5F9FF] ${focusCase && c?.id === focusCase ? 'border-[#1769E0] bg-[#EFF5FF]' : 'border-[#E2EAF4] bg-white'}`}
                    >
                      <div className="flex items-center gap-1.5">
                        <span className={`rounded px-1 font-mono text-[9.5px] font-semibold ${a.severity === 'CRITICAL' ? 'bg-[#FDECEE] text-[#C62835]' : 'bg-[#FFF4E5] text-[#B45309]'}`}>{a.severity === 'CRITICAL' ? 'P0' : 'P1'}</span>
                        <span className="font-mono text-[11.5px] font-semibold text-[#102B50]">{a.id}</span>
                        <span className="font-mono text-[10.5px] text-[#64748B]">{c?.displayCode}</span>
                        <span className="ml-auto font-mono text-[11px] font-semibold tabular-nums text-[#102B50]">{formatINR(a.windowOutflow)}</span>
                      </div>
                      <div className="mt-1 flex items-center gap-1.5 text-[10.5px] text-[#64748B]">
                        <span className="h-1.5 w-1.5 rounded-full" style={{ background: bankColorOf(a.tenantId) }} />
                        <span className="truncate">{c?.bankName ?? a.tenantId} · {a.maskedAccount.replace(/^[A-Za-z]+\s+/, '')}</span>
                        <span className={`ml-auto shrink-0 font-semibold ${act?.status === 'APPROVAL_REQUIRED' ? 'text-[#B45309]' : 'text-[#1769E0]'}`}>
                          {act ? (act.status === 'APPROVAL_REQUIRED' ? 'Hold awaiting 4-eyes' : human(act.status)) : c ? human(c.status) : 'open'}
                        </span>
                      </div>
                    </button>
                  );
                })}
                {openAlerts.length === 0 && <p className="px-1 text-[12px] text-[#64748B]">No open alerts in this scope.</p>}
              </div>
            </div>
          </div>
          {controls}
        </div>
      </div>,
      document.body
    );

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
          onClick={() => setExpanded(true)}
          data-testid="vyze-expand"
          title="Open the VYZE console"
          aria-label="Open the VYZE console"
          className="grid h-8 w-8 place-items-center rounded-lg border border-[#E2EAF4] text-[#1769E0] hover:bg-[#EFF5FF]"
        >
          <Maximize2 className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={() => {
            setVoiceOn((v) => !v);
            window.speechSynthesis?.cancel();
          }}
          aria-pressed={!voiceOn}
          title={voiceOn ? 'Mute VYZE voice (answers stay as text)' : 'Unmute VYZE voice'}
          aria-label={voiceOn ? 'Mute VYZE voice' : 'Unmute VYZE voice'}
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
        {(showLive || chat.length > 0 || heard) && (
          <div className="mt-2 space-y-1.5 rounded-xl border border-[#D4E3FA] bg-[#F5F9FF] p-2" data-testid="vyze-live-transcript">
            <div className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide text-[#1769E0]">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#1769E0]" />
              {liveActive ? `Gemini Live · ${liveLabel[voice.status] ?? voice.status.toLowerCase()}` : voice.busy ? 'VYZE · thinking…' : listening ? 'Listening for "Alpha"' : voiceOn ? 'VYZE · voice answer' : 'VYZE · typed answer'}
              <button type="button" onClick={() => setExpanded(true)} className="ml-auto normal-case tracking-normal text-[#1769E0] underline-offset-2 hover:underline">
                Open console
              </button>
            </div>
            {heard && <p className="ml-auto max-w-[85%] rounded-lg rounded-br-sm bg-[#1769E0]/70 px-2 py-1 text-[11px] italic text-white">{heard}…</p>}
            {chat.slice(-2).map((m) => (
              <p
                key={m.id}
                className={m.role === 'user' ? 'ml-auto max-w-[85%] rounded-lg rounded-br-sm bg-[#1769E0] px-2 py-1 text-[11px] text-white' : 'line-clamp-3 max-w-[92%] whitespace-pre-line rounded-lg rounded-bl-sm border border-[#E2EAF4] bg-white px-2 py-1 text-[11px] text-[#102B50]'}
              >
                {m.text}
              </p>
            ))}
            {chat.length === 0 && liveActive && voice.input && <p className="ml-auto max-w-[85%] rounded-lg rounded-br-sm bg-[#1769E0] px-2 py-1 text-[11px] text-white">{voice.input}</p>}
            {chat.length === 0 && liveActive && voice.output && !/^Disarmed\./.test(voice.output) && <p className="max-w-[92%] rounded-lg rounded-bl-sm border border-[#E2EAF4] bg-white px-2 py-1 text-[11px] text-[#102B50]">{voice.output}</p>}
          </div>
        )}
      </div>

      {controls}
      {overlay}
    </section>
  );
}
