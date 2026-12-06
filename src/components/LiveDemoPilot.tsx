import { useEffect, useRef, useState } from 'react';
import { Pause, Play, SkipForward, Square, Volume2, VolumeX } from 'lucide-react';
import type { BankScope, WorkspaceSnapshot } from '../domain/types';

/**
 * Live Demo autopilot: drives the real application (navigation, scenarios, role switch, approval,
 * VYZE console) through two scripted scenarios with spoken narration and on-screen captions.
 * Everything it does is an ordinary UI action on synthetic demo data.
 */

export interface DemoControls {
  navigate: (surface: 'observe' | 'investigate' | 'respond' | 'admin', navId: string) => void;
  runScenario: (scenarioId: string) => Promise<void>;
  switchActor: (actorId: string) => void;
  openCase: (caseId: string) => void;
  selectBankScope: (scope: BankScope) => void;
  getSnapshot: () => WorkspaceSnapshot | null;
}

interface Step {
  scene: 1 | 2;
  caption: string;
  say: string;
  highlight?: string;
  run?: (c: DemoControls) => Promise<void> | void;
  /** Ask the VYZE console and wait for its spoken answer. */
  ask?: string;
  minMs?: number;
}

const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));
const waitFor = async (fn: () => boolean, timeout = 8000) => {
  const t0 = Date.now();
  while (!fn() && Date.now() - t0 < timeout) await sleep(150);
};
const clickButtonText = (text: string) => {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text) && !(b as HTMLButtonElement).disabled);
  btn?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  (btn as HTMLButtonElement | undefined)?.click();
  return !!btn;
};

const STEPS: Step[] = [
  {
    scene: 1,
    caption: 'Scenario 1 · Single bank — Vaigai Bank',
    say: 'Welcome to Alpha Vyze, a real-time fraud command center for Indian banks. Scenario one: a single bank. A Vaigai Bank customer is being drained through rapid transfers right after a new device login.',
    run: async (c) => {
      await c.runScenario('velora-p0-flagship');
      c.navigate('observe', 'command-center');
    },
    minMs: 4000,
  },
  {
    scene: 1,
    caption: 'Live KPIs: transactions, alerts, cases, pending actions, banks',
    say: 'The top cards update live: total transactions, active alerts, open cases, pending actions, and connected banks. Hover any chart for the details.',
    highlight: '[data-testid="command-metric-cards"]',
  },
  {
    scene: 1,
    caption: 'VYZE main agent announces the alert once, then works silently',
    say: 'When the rules trigger, VYZE, the main agent, announces the alert once and starts its specialist agents silently: velocity, device, beneficiary, and a mandatory counter-evidence check.',
    highlight: '[data-testid="vyze-agent-card"]',
    minMs: 5000,
  },
  {
    scene: 1,
    caption: '3D map: branches, money flows, the hotspot that fired',
    say: 'The live map shows the bank’s branches, its money flows, and the risk hotspot where the alert fired.',
    highlight: '[data-testid="india-live-map"]',
  },
  {
    scene: 1,
    caption: 'Transaction Explorer: every payment scored in milliseconds',
    say: 'In the Transaction Explorer, every payment is scored by deterministic rules in milliseconds. Flagged payments are marked hold or review.',
    run: (c) => c.navigate('observe', 'transactions'),
    minMs: 4500,
  },
  {
    scene: 1,
    caption: 'Investigation Room: evidence, agent findings, truth chain',
    say: 'The Investigation Room opens the case: evidence, agent findings, the fund trail, and a truth chain that separates observed facts from inferences. Gemini explains; it never approves or executes.',
    run: (c) => {
      const s = c.getSnapshot();
      const id = s?.cases[0]?.id;
      if (id) c.openCase(id);
      else c.navigate('investigate', 'investigation-room');
    },
    minMs: 5000,
  },
  {
    scene: 2,
    caption: 'Scenario 2 · Multiple scams across three banks',
    say: 'Scenario two: several scams at once, across three banks, Vaigai, Konkan and Nandi. A cross-bank mule chain, escrow layering, and wallet collection.',
    run: async (c) => {
      await c.runScenario('cross-bank-10k');
      c.selectBankScope('ALL_AUTHORIZED');
      c.navigate('observe', 'command-center');
    },
    minMs: 4500,
  },
  {
    scene: 2,
    caption: 'One multi-tenant map — each bank’s data stays isolated',
    say: 'All three banks appear on one multi-tenant map. Each bank’s data stays isolated, and only authorised roles can see it. VYZE works every alert in parallel.',
    highlight: '[data-testid="india-live-map"]',
  },
  {
    scene: 2,
    caption: 'Analyst: “Alpha, show triggered alerts”',
    say: 'The analyst talks to VYZE.',
    ask: 'Alpha, show triggered alerts',
  },
  {
    scene: 2,
    caption: 'Analyst: “Explain alert 4”',
    say: 'And asks about one alert.',
    ask: 'explain alert 4',
  },
  {
    scene: 2,
    caption: 'Alert & Event Queue: every alert tracked by alert and case ID',
    say: 'The alert and event queue lists every alert with its alert and case number, so each one is tracked to closure.',
    run: (c) => {
      window.dispatchEvent(new CustomEvent('vyze:console-close'));
      c.navigate('observe', 'alerts-events');
    },
    minMs: 4000,
  },
  {
    scene: 2,
    caption: 'Action Desk: VYZE proposed protective holds',
    say: 'VYZE has proposed protective holds. Neither the AI nor the analyst can execute them. A hold needs an independent four-eyes approver.',
    run: (c) => c.navigate('respond', 'action-desk'),
    minMs: 4500,
  },
  {
    scene: 2,
    caption: 'Role switch → Vikram Menon, four-eyes approver',
    say: 'We switch role to Vikram, the four-eyes approver at Vaigai Bank.',
    run: async (c) => {
      c.switchActor('usr_vikram');
      await waitFor(() => c.getSnapshot()?.actor.actorId === 'usr_vikram', 10000);
      c.navigate('respond', 'action-desk');
      await sleep(1200);
    },
    minMs: 3500,
  },
  {
    scene: 2,
    caption: 'Approve (4-Eyes) → simulated bank connector executes, receipt logged',
    say: 'He approves the hold. The simulated bank connector executes it and returns a receipt, and every step is written to the audit trail.',
    run: async () => {
      await waitFor(() => [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Approve (4-Eyes)')), 6000);
      clickButtonText('Approve (4-Eyes)');
    },
    minMs: 5000,
  },
  {
    scene: 2,
    caption: 'Customer Assurance: verified only through bank-app step-up',
    say: 'Customer Assurance contacts the customer. SMS and WhatsApp replies stay unverified until the bank app step-up confirms.',
    run: (c) => c.navigate('respond', 'customer-assurance'),
    minMs: 4000,
  },
  {
    scene: 2,
    caption: 'Alpha Vyze — real-time, multi-bank, explainable, human-approved',
    say: 'Back on the Command Center, the counts have updated. That is Alpha Vyze: real time, multi-bank, explainable, and always human approved.',
    run: async (c) => {
      c.switchActor('usr_asha');
      await waitFor(() => c.getSnapshot()?.actor.actorId === 'usr_asha', 10000);
      c.navigate('observe', 'command-center');
    },
    minMs: 5000,
  },
];

export function LiveDemoPilot({ controls, onClose }: { controls: DemoControls; onClose: () => void }) {
  const [i, setI] = useState(0);
  const [paused, setPaused] = useState(false);
  const [muted, setMuted] = useState(false);
  const [busy, setBusy] = useState(true);
  const ctrl = useRef(controls);
  ctrl.current = controls;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const skip = useRef<() => void>(() => undefined);
  const lit = useRef<HTMLElement | null>(null);

  const speak = (text: string) =>
    new Promise<void>((resolve) => {
      const words = text.split(/\s+/).length;
      const fallback = window.setTimeout(resolve, Math.max(2500, words * 400));
      skip.current = () => {
        window.clearTimeout(fallback);
        window.speechSynthesis?.cancel();
        resolve();
      };
      if (mutedRef.current || !('speechSynthesis' in window)) return;
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'en-IN';
      u.rate = 1.03;
      const v = window.speechSynthesis.getVoices().find((x) => x.lang === 'en-IN') ?? window.speechSynthesis.getVoices().find((x) => x.lang.startsWith('en'));
      if (v) u.voice = v;
      u.onend = () => {
        window.clearTimeout(fallback);
        resolve();
      };
      window.speechSynthesis.speak(u);
    });

  // Global flag: the agent card skips its own trigger announcement while the demo narrates.
  useEffect(() => {
    (window as unknown as { __vyzeDemo?: boolean }).__vyzeDemo = true;
    return () => {
      (window as unknown as { __vyzeDemo?: boolean }).__vyzeDemo = false;
      window.speechSynthesis?.cancel();
      if (lit.current) {
        lit.current.style.outline = '';
        lit.current.style.outlineOffset = '';
      }
    };
  }, []);

  useEffect(() => {
    if (paused) return;
    if (i >= STEPS.length) {
      onClose();
      return;
    }
    let cancelled = false;
    const step = STEPS[i];
    (async () => {
      setBusy(true);
      const t0 = Date.now();
      try {
        await step.run?.(ctrl.current);
      } catch {
        /* keep the demo moving */
      }
      if (cancelled) return;
      await sleep(400);
      if (lit.current) {
        lit.current.style.outline = '';
        lit.current.style.outlineOffset = '';
        lit.current = null;
      }
      if (step.highlight) {
        const el = document.querySelector<HTMLElement>(step.highlight);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          el.style.outline = '3px solid #38BDF8';
          el.style.outlineOffset = '4px';
          lit.current = el;
        }
      }
      setBusy(false);
      await speak(step.say);
      if (cancelled) return;
      if (step.ask) {
        window.dispatchEvent(new CustomEvent('vyze:console-ask', { detail: step.ask }));
        await sleep(900);
        await waitFor(() => !window.speechSynthesis?.speaking, 45000);
        await sleep(600);
      }
      const rest = (step.minMs ?? 2500) - (Date.now() - t0);
      if (rest > 0) await sleep(rest);
      if (!cancelled) setI((n) => n + 1);
    })();
    return () => {
      cancelled = true;
    };
  }, [i, paused]);

  const stop = () => {
    window.speechSynthesis?.cancel();
    window.dispatchEvent(new CustomEvent('vyze:console-close'));
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    onClose();
  };
  const step = STEPS[Math.min(i, STEPS.length - 1)];
  const pct = ((i + (busy ? 0.2 : 0.6)) / STEPS.length) * 100;

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-5 z-[90] flex justify-center px-4" data-testid="live-demo-pilot">
      <div className="pointer-events-auto w-[min(920px,100%)] overflow-hidden rounded-2xl border border-[#1E3A5F] bg-[#0B1B33]/95 text-white shadow-[0_24px_60px_-20px_rgba(0,0,0,0.7)] backdrop-blur-md">
        <div className="flex items-center gap-3 px-4 py-3">
          <span className="relative flex h-3 w-3 shrink-0">
            <span className="absolute inset-0 animate-ping rounded-full bg-[#E53945]/70" />
            <span className="relative h-3 w-3 rounded-full bg-[#E53945]" />
          </span>
          <span className={`shrink-0 rounded-md px-2 py-0.5 text-[11px] font-semibold ${step.scene === 1 ? 'bg-[#1769E0]' : 'bg-[#8064D8]'}`}>
            LIVE DEMO · Scenario {step.scene}
          </span>
          <p className="min-w-0 flex-1 truncate text-[13.5px] font-semibold" aria-live="polite">
            {step.caption}
          </p>
          <span className="shrink-0 font-mono text-[11px] text-[#94A3B8]">
            {Math.min(i + 1, STEPS.length)}/{STEPS.length}
          </span>
          <button type="button" onClick={() => { setMuted((m) => !m); window.speechSynthesis?.cancel(); }} aria-label={muted ? 'Unmute narration' : 'Mute narration'} className="grid h-8 w-8 place-items-center rounded-lg hover:bg-white/10">
            {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
          </button>
          <button
            type="button"
            onClick={() => {
              if (!paused) window.speechSynthesis?.cancel();
              setPaused((p) => !p);
            }}
            aria-label={paused ? 'Resume demo' : 'Pause demo'}
            className="grid h-8 w-8 place-items-center rounded-lg hover:bg-white/10"
          >
            {paused ? <Play className="h-4 w-4" /> : <Pause className="h-4 w-4" />}
          </button>
          <button type="button" onClick={() => skip.current()} aria-label="Next step" className="grid h-8 w-8 place-items-center rounded-lg hover:bg-white/10">
            <SkipForward className="h-4 w-4" />
          </button>
          <button type="button" onClick={stop} aria-label="Stop demo" data-testid="live-demo-stop" className="grid h-8 w-8 place-items-center rounded-lg bg-white/10 hover:bg-[#E53945]">
            <Square className="h-3.5 w-3.5 fill-current" />
          </button>
        </div>
        <p className="px-4 pb-2.5 text-[12px] leading-snug text-[#CBD5E1]">{step.say}</p>
        <div className="h-1 bg-white/10">
          <div className="h-full bg-gradient-to-r from-[#1769E0] to-[#38BDF8] transition-[width] duration-700" style={{ width: `${pct}%` }} />
        </div>
      </div>
    </div>
  );
}
