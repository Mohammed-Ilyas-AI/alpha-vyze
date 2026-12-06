import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AudioLines,
    Mic,
  MicOff,
  Send,
  Square,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { vyzeApi } from '../api/client';
import {
  base64ToArrayBuffer,
  computeRms,
  createPcmWorkletBlobUrl,
  decodePcm16Base64ToFloat32,
  encodePcm16Base64,
  GEMINI_INPUT_SAMPLE_RATE,
  GEMINI_OUTPUT_SAMPLE_RATE,
  resampleFloat32,
} from '../audio/voiceAudioEngine';
import type { VoiceGatewayStatus, VoiceSessionStatus } from '../domain/types';

export interface VoiceCommandResult {
  intent: string;
  spokenReply: string;
  focusTransactionId?: string;
  focusCaseId?: string;
  proposalCreatedId?: string;
  audioWavBase64?: string | null;
}

interface VoiceCommandDockProps {
  actorId: string;
  /** Case the analyst currently has focused; voice tools act on this case. */
  activeCaseId?: string | null;
  language: 'en' | 'ta';
  onLanguageChange: (lang: 'en' | 'ta') => void;
  voiceStatus?: VoiceGatewayStatus;
  proactiveAnnouncement: string | null;
  onConsumeAnnouncement: () => void;
  onSubmitCommand: (utterance: string, speakReply: boolean) => Promise<VoiceCommandResult>;
  onLiveIntentAction?: (payload: {
    intent?: string;
    focusTransactionId?: string;
    focusCaseId?: string;
    refreshSnapshot?: boolean;
  }) => void;
  aiKillSwitch: boolean;
  /** Render no UI; the Command Center agent card drives the session through window events. */
  headless?: boolean;
}

const QUICK_PROMPTS_EN = [
  'Summarize shift',
  'Case summary',
  'Lookup TXN-V-0191',
  'Trace funds',
  'Explain risk',
  'Propose hold',
];

const QUICK_PROMPTS_TA = [
  'ஷிப்ட் சுருக்கம்',
  'வழக்கு சுருக்கம்',
  'பரிவர்த்தனை தேடு',
  'பணம் வழித்தடம்',
  'ஆபத்து விளக்கு',
  'ஹோல்ட் பரிந்துரை',
];

type DiagnosticCode =
  | null
  | 'NOT_CONFIGURED'
  | 'MIC_DENIED'
  | 'CONNECTION_ERROR'
  | 'AI_KILL_SWITCH';

const SPEECH_RMS_THRESHOLD = 0.015;
const SILENCE_TO_THINKING_MS = 900;

function statusBadgeStyle(status: VoiceSessionStatus, diagnostic: DiagnosticCode): string {
  if (diagnostic === 'NOT_CONFIGURED' || diagnostic === 'CONNECTION_ERROR' || diagnostic === 'MIC_DENIED') {
    return 'bg-[#FEF2F3] text-[#E53945] border-[#FAD1D5]';
  }
  switch (status) {
    case 'READY':
      return 'bg-[#ECFDF5] text-[#10A66A] border-[#B7EBCD]';
    case 'LISTENING':
      return 'bg-[#EFF5FF] text-[#1769E0] border-[#C6DCF9]';
    case 'THINKING':
      return 'bg-[#ECFEFF] text-[#0E7490] border-[#A5F3FC]';
    case 'SPEAKING':
      return 'bg-[#FEF2F3] text-[#E53945] border-[#FAD1D5]';
    case 'ARMING':
    case 'INTERRUPTED':
    case 'MUTED':
      return 'bg-[#FFF8EB] text-[#B45309] border-[#F5DAA6]';
    case 'DEGRADED_TEXT_ONLY':
      return 'bg-[#FFF8EB] text-[#B45309] border-[#F5DAA6]';
    default:
      return 'bg-[#F4F7FC] text-[#64748B] border-[#E2EAF4]';
  }
}

export function VoiceCommandDock({
  actorId,
  activeCaseId = null,
  language,
  onLanguageChange,
  voiceStatus,
  proactiveAnnouncement,
  onConsumeAnnouncement,
  onSubmitCommand,
  onLiveIntentAction,
  aiKillSwitch,
  headless = false,
}: VoiceCommandDockProps) {
  const [status, setStatus] = useState<VoiceSessionStatus>('DISARMED');
  const [diagnostic, setDiagnostic] = useState<DiagnosticCode>(null);
  const [missingEnvVars, setMissingEnvVars] = useState<string[]>([]);
  const [commandDrawerOpen, setCommandDrawerOpen] = useState(false);
  const [commandInput, setCommandInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [inputCaption, setInputCaption] = useState('');
  const [outputCaption, setOutputCaption] = useState(
    'Disarmed. Click Arm Voice to connect Gemini Live, or open typed commands.'
  );
  const [activeModel, setActiveModel] = useState<string>(voiceStatus?.liveModel ?? 'gemini-3.1-flash-live-preview');

  useEffect(() => {
    const open = () => setCommandDrawerOpen(true);
    window.addEventListener('vyze:open-voice', open);
    return () => window.removeEventListener('vyze:open-voice', open);
  }, []);

  const statusRef = useRef<VoiceSessionStatus>('DISARMED');
  const mutedRef = useRef<boolean>(false);
  const wsRef = useRef<WebSocket | null>(null);
  const inputAudioCtxRef = useRef<AudioContext | null>(null);
  const outputAudioCtxRef = useRef<AudioContext | null>(null);
  const inputAnalyserRef = useRef<AnalyserNode | null>(null);
  const outputAnalyserRef = useRef<AnalyserNode | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const captureNodeRef = useRef<AudioNode | null>(null);
  const workletUrlRef = useRef<string | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const activeSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const speechActiveRef = useRef<boolean>(false);
  const lastSpeechMsRef = useRef<number>(0);
  const interruptedUntilRef = useRef<number>(0);
  // True after a manual interrupt: drop stale audio frames of the interrupted model turn until the
  // server signals the turn boundary (turnComplete / model-side interruption) or we send new input.
  const dropModelTurnAudioRef = useRef<boolean>(false);
  const activeCaseIdRef = useRef<string | null>(activeCaseId);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    activeCaseIdRef.current = activeCaseId;
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'focus', caseId: activeCaseId ?? undefined }));
    }
  }, [activeCaseId]);

  const updateStatus = useCallback((next: VoiceSessionStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  // Sync truthful initial capability notice when server reports missing configuration
  useEffect(() => {
    if (!voiceStatus) return;
    setActiveModel(voiceStatus.liveModel);
    if (statusRef.current === 'DISARMED') {
      if (voiceStatus.availability === 'NOT_CONFIGURED') {
        setMissingEnvVars(voiceStatus.missingEnvVars);
        setDiagnostic('NOT_CONFIGURED');
        setOutputCaption(
          `Not configured: missing ${voiceStatus.missingEnvVars.join(', ')}. Typed deterministic commands remain usable.`
        );
      } else if (voiceStatus.availability === 'AI_KILL_SWITCH') {
        setDiagnostic('AI_KILL_SWITCH');
        setOutputCaption('AI Kill Switch active — deterministic text-only command mode.');
      } else {
        setMissingEnvVars([]);
        setDiagnostic(null);
        setOutputCaption(
          `Disarmed (${voiceStatus.liveModel}). Click Arm Voice to request microphone access.`
        );
      }
    }
  }, [voiceStatus]);

  const stopScheduledAudio = useCallback(() => {
    for (const src of activeSourcesRef.current) {
      try {
        src.onended = null;
        src.stop();
      } catch {
        // already stopped
      }
    }
    activeSourcesRef.current = [];
    if (outputAudioCtxRef.current) {
      nextStartTimeRef.current = outputAudioCtxRef.current.currentTime;
    }
  }, []);

  const teardownLiveVoice = useCallback(
    (finalStatus: VoiceSessionStatus = 'CLOSED') => {
      stopScheduledAudio();
      mutedRef.current = false;
      speechActiveRef.current = false;

      if (wsRef.current) {
        try {
          if (wsRef.current.readyState === WebSocket.OPEN) {
            wsRef.current.send(JSON.stringify({ type: 'close' }));
          }
          wsRef.current.onopen = null;
          wsRef.current.onmessage = null;
          wsRef.current.onerror = null;
          wsRef.current.onclose = null;
          wsRef.current.close(1000, 'Disarmed');
        } catch {
          // ignore
        }
        wsRef.current = null;
      }

      if (captureNodeRef.current) {
        try {
          captureNodeRef.current.disconnect();
        } catch {
          // ignore
        }
        captureNodeRef.current = null;
      }

      if (mediaStreamRef.current) {
        mediaStreamRef.current.getTracks().forEach((t) => t.stop());
        mediaStreamRef.current = null;
      }

      inputAnalyserRef.current = null;
      outputAnalyserRef.current = null;

      if (inputAudioCtxRef.current) {
        void inputAudioCtxRef.current.close().catch(() => {});
        inputAudioCtxRef.current = null;
      }
      if (outputAudioCtxRef.current) {
        void outputAudioCtxRef.current.close().catch(() => {});
        outputAudioCtxRef.current = null;
      }
      if (workletUrlRef.current) {
        URL.revokeObjectURL(workletUrlRef.current);
        workletUrlRef.current = null;
      }

      updateStatus(finalStatus);
    },
    [stopScheduledAudio, updateStatus]
  );

  // Cleanly tear down voice session on unmount or actor/tenant switch
  useEffect(() => {
    return () => {
      teardownLiveVoice('CLOSED');
    };
  }, [actorId, teardownLiveVoice]);

  // Real audio-driven waveform renderer — ZERO simulated motion when inactive!
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const bars = 40;
    const barW = 2.5;
    const w = canvas.width;
    const h = canvas.height;
    const gap = (w - bars * barW) / (bars - 1);

    const drawStaticBaseline = () => {
      ctx.clearRect(0, 0, w, h);
      const midY = h / 2;
      ctx.fillStyle =
        status === 'READY'
          ? '#93C5FD'
          : status === 'THINKING'
            ? '#11A6C7'
            : '#CBD5E1';
      for (let i = 0; i < bars; i++) {
        const x = i * (barW + gap);
        ctx.beginPath();
        ctx.roundRect(x, midY - 1.5, barW, 3, 1.5);
        ctx.fill();
      }
    };

    const isActivelyMetering = status === 'LISTENING' || status === 'SPEAKING';
    if (!isActivelyMetering) {
      drawStaticBaseline();
      return;
    }

    let rafId = 0;
    const freqData = new Uint8Array(64);

    const drawLiveMeter = () => {
      const analyser =
        statusRef.current === 'SPEAKING'
          ? outputAnalyserRef.current
          : inputAnalyserRef.current;

      if (!analyser) {
        drawStaticBaseline();
        return;
      }

      analyser.getByteFrequencyData(freqData);
      ctx.clearRect(0, 0, w, h);

      const activeColor = statusRef.current === 'SPEAKING' ? '#E53945' : '#1769E0';
      const softColor = statusRef.current === 'SPEAKING' ? '#F8A5AC' : '#93C5FD';

      for (let i = 0; i < bars; i++) {
        const bin = Math.min(freqData.length - 1, Math.floor((i / bars) * (freqData.length * 0.75)));
        const norm = freqData[bin] / 255;
        const barH = Math.max(3, Math.round(3 + norm * (h - 6)));
        const x = i * (barW + gap);
        const y = (h - barH) / 2;
        ctx.fillStyle = norm > 0.28 ? activeColor : softColor;
        ctx.beginPath();
        ctx.roundRect(x, y, barW, barH, 1.5);
        ctx.fill();
      }

      rafId = requestAnimationFrame(drawLiveMeter);
    };

    rafId = requestAnimationFrame(drawLiveMeter);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [status]);

  const ensureOutputAudioContext = useCallback(async () => {
    if (!outputAudioCtxRef.current || outputAudioCtxRef.current.state === 'closed') {
      const outCtx = new AudioContext();
      const analyser = outCtx.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0.72;
      analyser.connect(outCtx.destination);
      outputAudioCtxRef.current = outCtx;
      outputAnalyserRef.current = analyser;
      nextStartTimeRef.current = outCtx.currentTime;
    }
    if (outputAudioCtxRef.current.state === 'suspended') {
      await Promise.race([
        outputAudioCtxRef.current.resume().catch(() => {}),
        new Promise((r) => setTimeout(r, 350)),
      ]);
    }
    return {
      ctx: outputAudioCtxRef.current,
      analyser: outputAnalyserRef.current!,
    };
  }, []);

  const playScheduledPcm24k = useCallback(
    async (base64Pcm: string, sampleRate = GEMINI_OUTPUT_SAMPLE_RATE) => {
      const { ctx: outCtx, analyser } = await ensureOutputAudioContext();
      const samples = decodePcm16Base64ToFloat32(base64Pcm);
      if (samples.length === 0) return;

      const buffer = outCtx.createBuffer(1, samples.length, sampleRate);
      buffer.copyToChannel(samples, 0);

      const source = outCtx.createBufferSource();
      source.buffer = buffer;
      source.connect(analyser);

      const now = outCtx.currentTime;
      const startAt = Math.max(now + 0.02, nextStartTimeRef.current);
      source.start(startAt);
      nextStartTimeRef.current = startAt + buffer.duration;
      activeSourcesRef.current.push(source);
      updateStatus('SPEAKING');

      source.onended = () => {
        activeSourcesRef.current = activeSourcesRef.current.filter((s) => s !== source);
        if (activeSourcesRef.current.length === 0 && statusRef.current === 'SPEAKING') {
          updateStatus(mutedRef.current ? 'MUTED' : 'READY');
        }
      };
    },
    [ensureOutputAudioContext, updateStatus]
  );

  const playWavBase64 = useCallback(
    async (wavBase64: string) => {
      try {
        const { ctx: outCtx, analyser } = await ensureOutputAudioContext();
        const arrayBuf = base64ToArrayBuffer(wavBase64);
        const decoded = await outCtx.decodeAudioData(arrayBuf.slice(0));
        stopScheduledAudio();

        const source = outCtx.createBufferSource();
        source.buffer = decoded;
        source.connect(analyser);
        activeSourcesRef.current.push(source);
        updateStatus('SPEAKING');
        source.start(outCtx.currentTime + 0.01);

        source.onended = () => {
          activeSourcesRef.current = activeSourcesRef.current.filter((s) => s !== source);
          if (activeSourcesRef.current.length === 0 && statusRef.current === 'SPEAKING') {
            updateStatus(wsRef.current?.readyState === WebSocket.OPEN ? (mutedRef.current ? 'MUTED' : 'READY') : 'DISARMED');
          }
        };
      } catch {
        // Fallback silently to captions if browser rejects decode
      }
    },
    [ensureOutputAudioContext, stopScheduledAudio, updateStatus]
  );

  // Short spoken alert briefing when armed and a new high-severity incident arrives
  useEffect(() => {
    if (!proactiveAnnouncement) return;
    setCommandDrawerOpen(true);
    onConsumeAnnouncement();

    if (
      wsRef.current &&
      wsRef.current.readyState === WebSocket.OPEN &&
      !mutedRef.current &&
      !aiKillSwitch &&
      (statusRef.current === 'READY' || statusRef.current === 'LISTENING')
    ) {
      setOutputCaption(`Alert briefing: ${proactiveAnnouncement}`);
      dropModelTurnAudioRef.current = false;
      wsRef.current.send(
        JSON.stringify({
          type: 'proactiveAlert',
          text: `Deliver a crisp 2-sentence spoken fraud alert briefing in ${
            language === 'ta' ? 'Tamil' : 'English'
          } without claiming any payment hold was executed: ${proactiveAnnouncement}`,
        })
      );
    } else if (statusRef.current !== 'DISARMED' && statusRef.current !== 'CLOSED') {
      setOutputCaption(`Alert observed: ${proactiveAnnouncement}`);
    }
  }, [proactiveAnnouncement, onConsumeAnnouncement, language, aiKillSwitch]);

  const handleArmOrDisarm = async () => {
    const currentlyActive =
      status === 'ARMING' ||
      status === 'READY' ||
      status === 'LISTENING' ||
      status === 'THINKING' ||
      status === 'SPEAKING' ||
      status === 'INTERRUPTED' ||
      status === 'MUTED';

    if (currentlyActive) {
      teardownLiveVoice('CLOSED');
      setOutputCaption('Voice session closed cleanly. Microphone released.');
      window.setTimeout(() => {
        if (statusRef.current === 'CLOSED') {
          updateStatus('DISARMED');
        }
      }, 350);
      return;
    }

    if (aiKillSwitch) {
      setDiagnostic('AI_KILL_SWITCH');
      updateStatus('DEGRADED_TEXT_ONLY');
      setCommandDrawerOpen(true);
      setOutputCaption('AI Kill Switch active — operating in deterministic text-only command mode.');
      return;
    }

    updateStatus('ARMING');
    setDiagnostic(null);
    setInputCaption('');
    setOutputCaption('Authenticating voice gateway session...');

    // Step 1: Request authenticated scoped session ticket from server
    let sessionInfo: Awaited<ReturnType<typeof vyzeApi.createVoiceSession>>;
    try {
      sessionInfo = await vyzeApi.createVoiceSession(
        language,
        actorId,
        activeCaseIdRef.current ?? undefined
      );
      setActiveModel(sessionInfo.liveModel);
    } catch (err) {
      const apiErr = err as { code?: string; message?: string };
      const isNotConfigured =
        apiErr.code === 'NOT_CONFIGURED' ||
        (apiErr.message && apiErr.message.includes('GEMINI_API_KEY'));
      const isKillSwitch = apiErr.code === 'AI_KILL_SWITCH';

      setDiagnostic(isKillSwitch ? 'AI_KILL_SWITCH' : isNotConfigured ? 'NOT_CONFIGURED' : 'CONNECTION_ERROR');
      if (isNotConfigured) {
        setMissingEnvVars(['GEMINI_API_KEY']);
      }
      updateStatus('DEGRADED_TEXT_ONLY');
      setCommandDrawerOpen(true);
      setOutputCaption(
        apiErr.message ||
          'Voice gateway not configured. Set GEMINI_API_KEY server-side; typed commands remain active.'
      );
      return;
    }

    // Step 2: Explicit browser microphone permission request
    if (!navigator.mediaDevices?.getUserMedia) {
      setDiagnostic('MIC_DENIED');
      updateStatus('DEGRADED_TEXT_ONLY');
      setCommandDrawerOpen(true);
      setOutputCaption(
        'Browser microphone API unavailable (requires HTTPS or localhost). Switched to text-only command mode.'
      );
      return;
    }

    setOutputCaption('Requesting microphone permission...');
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      mediaStreamRef.current = stream;
    } catch (micErr) {
      const errName = micErr instanceof Error ? micErr.name : '';
      const deniedMsg =
        errName === 'NotAllowedError' || errName === 'PermissionDeniedError'
          ? 'Microphone permission denied by browser. Allow microphone access or use typed commands.'
          : errName === 'NotFoundError'
            ? 'No microphone hardware detected. Switched cleanly to text-only command mode.'
            : `Unable to capture microphone (${errName || 'audio error'}). Switched to text-only command mode.`;
      setDiagnostic('MIC_DENIED');
      updateStatus('DEGRADED_TEXT_ONLY');
      setCommandDrawerOpen(true);
      setOutputCaption(deniedMsg);
      return;
    }

    // Step 3: Initialize & resume real Web Audio input + output pipelines
    try {
      await ensureOutputAudioContext();
      const inCtx = new AudioContext();
      if (inCtx.state === 'suspended') {
        await Promise.race([
          inCtx.resume().catch(() => {}),
          new Promise((r) => setTimeout(r, 350)),
        ]);
      }
      inputAudioCtxRef.current = inCtx;

      const source = inCtx.createMediaStreamSource(stream);
      const analyser = inCtx.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0.72;
      inputAnalyserRef.current = analyser;
      source.connect(analyser);

      // Zero-gain sink keeps graph active without routing mic back to speakers
      const zeroGain = inCtx.createGain();
      zeroGain.gain.value = 0;
      zeroGain.connect(inCtx.destination);

      const handleCapturedFloatChunk = (chunk: Float32Array) => {
        if (mutedRef.current || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
          return;
        }
        // Only send audio once session is genuinely READY / LISTENING / THINKING / SPEAKING / INTERRUPTED
        if (statusRef.current === 'ARMING' || statusRef.current === 'DEGRADED_TEXT_ONLY' || statusRef.current === 'CLOSED') {
          return;
        }

        const rms = computeRms(chunk);
        const now = performance.now();
        if (rms >= SPEECH_RMS_THRESHOLD) {
          speechActiveRef.current = true;
          lastSpeechMsRef.current = now;
          if (
            statusRef.current === 'READY' ||
            (statusRef.current === 'INTERRUPTED' && now >= interruptedUntilRef.current)
          ) {
            updateStatus('LISTENING');
          }
        } else if (
          speechActiveRef.current &&
          now - lastSpeechMsRef.current > SILENCE_TO_THINKING_MS &&
          statusRef.current === 'LISTENING'
        ) {
          speechActiveRef.current = false;
          updateStatus('THINKING');
        }

        // Resample hardware sample rate -> 16kHz 16-bit LE mono PCM and stream continuously for accurate server VAD
        const resampled = resampleFloat32(chunk, inCtx.sampleRate, GEMINI_INPUT_SAMPLE_RATE);
        const base64 = encodePcm16Base64(resampled);
        wsRef.current.send(JSON.stringify({ type: 'audio', audio: base64 }));
      };

      if (inCtx.audioWorklet) {
        const workletUrl = createPcmWorkletBlobUrl();
        workletUrlRef.current = workletUrl;
        await inCtx.audioWorklet.addModule(workletUrl);
        const workletNode = new AudioWorkletNode(inCtx, 'vyze-pcm-capture');
        workletNode.port.onmessage = (ev: MessageEvent<Float32Array>) => {
          handleCapturedFloatChunk(ev.data);
        };
        source.connect(workletNode);
        workletNode.connect(zeroGain);
        captureNodeRef.current = workletNode;
      } else {
        const scriptNode = inCtx.createScriptProcessor(4096, 1, 1);
        scriptNode.onaudioprocess = (ev) => {
          handleCapturedFloatChunk(new Float32Array(ev.inputBuffer.getChannelData(0)));
        };
        source.connect(scriptNode);
        scriptNode.connect(zeroGain);
        captureNodeRef.current = scriptNode;
      }
    } catch (audioErr) {
      teardownLiveVoice('DEGRADED_TEXT_ONLY');
      setDiagnostic('CONNECTION_ERROR');
      setCommandDrawerOpen(true);
      setOutputCaption(
        `Audio pipeline initialization failed (${audioErr instanceof Error ? audioErr.message : 'Web Audio error'}). Operating in text-only mode.`
      );
      return;
    }

    // Step 4: Connect authenticated WebSocket to server-side Gemini Live gateway
    setOutputCaption(`Connecting to Gemini Live (${sessionInfo.liveModel})...`);
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(
      `${proto}//${window.location.host}${sessionInfo.wsPath}?token=${encodeURIComponent(sessionInfo.token)}`
    );
    wsRef.current = ws;
    dropModelTurnAudioRef.current = false;

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data as string) as {
          type?: string;
          status?: VoiceSessionStatus;
          errorCode?: string;
          missingEnvVars?: string[];
          model?: string;
          message?: string;
          audio?: string;
          sampleRate?: number;
          text?: string;
          intent?: string;
          focusTransactionId?: string;
          focusCaseId?: string;
          refreshSnapshot?: boolean;
        };

        if (msg.type === 'status' && msg.status) {
          if (msg.model) setActiveModel(msg.model);
          if (msg.message) setOutputCaption(msg.message);

          if (msg.status === 'DEGRADED_TEXT_ONLY') {
            if (msg.errorCode === 'NOT_CONFIGURED') {
              setDiagnostic('NOT_CONFIGURED');
              setMissingEnvVars(msg.missingEnvVars ?? ['GEMINI_API_KEY']);
            } else if (msg.errorCode === 'AI_KILL_SWITCH') {
              setDiagnostic('AI_KILL_SWITCH');
            } else {
              setDiagnostic('CONNECTION_ERROR');
            }
            teardownLiveVoice('DEGRADED_TEXT_ONLY');
            setCommandDrawerOpen(true);
            return;
          }

          if (msg.status === 'CLOSED') {
            teardownLiveVoice('CLOSED');
            return;
          }

          updateStatus(msg.status);
        } else if (msg.type === 'audio' && msg.audio && !mutedRef.current && !dropModelTurnAudioRef.current) {
          speechActiveRef.current = false;
          void playScheduledPcm24k(msg.audio, msg.sampleRate ?? GEMINI_OUTPUT_SAMPLE_RATE);
        } else if (msg.type === 'inputTranscript' && msg.text) {
          setInputCaption((prev) => `${prev ? `${prev} ` : ''}${msg.text}`.trim().slice(-200));
        } else if (msg.type === 'outputTranscript' && msg.text) {
          setOutputCaption((prev) =>
            prev.startsWith('Gemini Live') ||
            prev.startsWith('Connecting') ||
            prev.startsWith('Disarmed') ||
            prev.startsWith('Alert briefing')
              ? msg.text || ''
              : `${prev} ${msg.text}`.trim().slice(-280)
          );
        } else if (msg.type === 'interrupted') {
          // A model-side interruption (user spoke over Gemini) ends the old turn; the next audio
          // belongs to the new turn. A manual-interrupt echo keeps dropping stale audio.
          if ((msg as { source?: string }).source === 'model') {
            dropModelTurnAudioRef.current = false;
          }
          stopScheduledAudio();
          interruptedUntilRef.current = performance.now() + 650;
          updateStatus('INTERRUPTED');
          setOutputCaption('Playback interrupted by analyst barge-in.');
        } else if (msg.type === 'turnComplete') {
          dropModelTurnAudioRef.current = false;
          if (activeSourcesRef.current.length === 0 && statusRef.current !== 'MUTED') {
            updateStatus('READY');
          }
        } else if (msg.type === 'intentAction') {
          onLiveIntentAction?.({
            intent: msg.intent,
            focusTransactionId: msg.focusTransactionId,
            focusCaseId: msg.focusCaseId,
            refreshSnapshot: msg.refreshSnapshot,
          });
        }
      } catch {
        // ignore malformed frames
      }
    };

    ws.onerror = () => {
      setDiagnostic('CONNECTION_ERROR');
      teardownLiveVoice('DEGRADED_TEXT_ONLY');
      setCommandDrawerOpen(true);
      setOutputCaption('Voice WebSocket connection error — switched cleanly to text-only mode.');
    };

    ws.onclose = () => {
      if (
        statusRef.current !== 'DISARMED' &&
        statusRef.current !== 'CLOSED' &&
        statusRef.current !== 'DEGRADED_TEXT_ONLY'
      ) {
        teardownLiveVoice('CLOSED');
        setOutputCaption('Voice gateway disconnected. Click Arm Voice to reconnect.');
      }
    };
  };

  const handleToggleMute = () => {
    const canMute =
      status === 'READY' ||
      status === 'LISTENING' ||
      status === 'THINKING' ||
      status === 'SPEAKING' ||
      status === 'INTERRUPTED' ||
      status === 'MUTED';
    if (!canMute) return;

    const nextMuted = !mutedRef.current;
    mutedRef.current = nextMuted;

    if (mediaStreamRef.current) {
      mediaStreamRef.current.getAudioTracks().forEach((t) => {
        t.enabled = !nextMuted;
      });
    }

    if (nextMuted) {
      stopScheduledAudio();
      speechActiveRef.current = false;
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'audioStreamEnd' }));
      }
      updateStatus('MUTED');
      setOutputCaption('Microphone muted and playback silenced.');
    } else {
      updateStatus('READY');
      setOutputCaption('Microphone unmuted. Listening ready.');
    }
  };

  const handleInterrupt = () => {
    dropModelTurnAudioRef.current = true;
    stopScheduledAudio();
    interruptedUntilRef.current = performance.now() + 650;
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'interrupt' }));
    }
    updateStatus('INTERRUPTED');
    setOutputCaption('Speech interrupted by analyst barge-in. Ready for next command.');
  };

  const submitTypedCommand = async (utterance: string) => {
    const trimmed = utterance.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setInputCaption(trimmed);
    setCommandInput('');
    const prevStatus = statusRef.current;
    if (prevStatus === 'READY' || prevStatus === 'LISTENING' || prevStatus === 'INTERRUPTED') {
      updateStatus('THINKING');
    }

    try {
      const shouldSpeakTts =
        !mutedRef.current &&
        !aiKillSwitch &&
        (prevStatus === 'READY' || prevStatus === 'LISTENING' || prevStatus === 'INTERRUPTED');
      const result = await onSubmitCommand(trimmed, shouldSpeakTts);
      setOutputCaption(result.spokenReply);

      if (result.audioWavBase64 && !mutedRef.current) {
        await playWavBase64(result.audioWavBase64);
      } else if (statusRef.current === 'THINKING') {
        updateStatus(wsRef.current?.readyState === WebSocket.OPEN ? 'READY' : prevStatus);
      }
    } catch (err) {
      setOutputCaption(err instanceof Error ? err.message : 'Unable to process command.');
      if (statusRef.current === 'THINKING') {
        updateStatus(prevStatus);
      }
    } finally {
      setBusy(false);
    }
  };

  const isSessionActive =
    status === 'ARMING' ||
    status === 'READY' ||
    status === 'LISTENING' ||
    status === 'THINKING' ||
    status === 'SPEAKING' ||
    status === 'INTERRUPTED' ||
    status === 'MUTED';

  const quickPrompts = language === 'ta' ? QUICK_PROMPTS_TA : QUICK_PROMPTS_EN;

  const diagnosticLabel =
    diagnostic === 'NOT_CONFIGURED'
      ? `NOT CONFIGURED (${missingEnvVars.join(', ') || 'GEMINI_API_KEY'})`
      : diagnostic === 'MIC_DENIED'
        ? 'MIC DENIED'
        : diagnostic === 'CONNECTION_ERROR'
          ? 'CONNECTION ERROR'
          : diagnostic === 'AI_KILL_SWITCH'
            ? 'KILL SWITCH'
            : null;

  const isActive = status === 'LISTENING' || status === 'SPEAKING' || status === 'THINKING';
  const orbTone =
    diagnostic === 'NOT_CONFIGURED' || diagnostic === 'CONNECTION_ERROR' || diagnostic === 'MIC_DENIED'
      ? 'from-[#FF6B7A] via-[#E53945] to-[#7A1020]'
      : status === 'SPEAKING'
        ? 'from-[#C4B5FD] via-[#7C5CFF] to-[#1E3A8A]'
        : status === 'LISTENING'
          ? 'from-[#7AF3FF] via-[#22D3EE] to-[#1769E0]'
          : status === 'THINKING'
            ? 'from-[#FDE68A] via-[#38E1FF] to-[#1769E0]'
            : 'from-[#9DD9FF] via-[#3B82F6] to-[#1E3A8A]';
  const statusLine =
    status === 'LISTENING'
      ? language === 'ta' ? 'கேட்கிறேன்…' : 'Listening…'
      : status === 'SPEAKING'
        ? language === 'ta' ? 'பேசுகிறேன்…' : 'Speaking…'
        : status === 'THINKING'
          ? language === 'ta' ? 'யோசிக்கிறேன்…' : 'Thinking…'
          : isSessionActive
            ? language === 'ta' ? 'தயார்' : 'Ready'
            : language === 'ta' ? 'குரல் அணைக்கப்பட்டுள்ளது' : 'Voice is off';

  // Bridge for the in-card controls (Command Center agent card).
  const bridgeRef = useRef({ armOrDisarm: handleArmOrDisarm, submit: submitTypedCommand, interrupt: handleInterrupt });
  bridgeRef.current = { armOrDisarm: handleArmOrDisarm, submit: submitTypedCommand, interrupt: handleInterrupt };
  useEffect(() => {
    const toggle = () => void bridgeRef.current.armOrDisarm();
    const stop = () => {
      if (statusRef.current === 'SPEAKING' || statusRef.current === 'THINKING') bridgeRef.current.interrupt();
      if (statusRef.current !== 'DISARMED' && statusRef.current !== 'CLOSED') void bridgeRef.current.armOrDisarm();
    };
    const ask = (e: Event) => void bridgeRef.current.submit(String((e as CustomEvent<string>).detail ?? ''));
    window.addEventListener('vyze:voice-toggle', toggle);
    window.addEventListener('vyze:voice-stop', stop);
    window.addEventListener('vyze:voice-ask', ask);
    return () => {
      window.removeEventListener('vyze:voice-toggle', toggle);
      window.removeEventListener('vyze:voice-stop', stop);
      window.removeEventListener('vyze:voice-ask', ask);
    };
  }, []);
  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent('vyze:voice-state', { detail: { status, diagnostic, input: inputCaption, output: outputCaption, model: activeModel, busy } })
    );
  }, [status, diagnostic, inputCaption, outputCaption, activeModel, busy]);
  useEffect(() => {
    const ping = () =>
      window.dispatchEvent(
        new CustomEvent('vyze:voice-state', { detail: { status: statusRef.current, diagnostic, input: inputCaption, output: outputCaption, model: activeModel, busy } })
      );
    window.addEventListener('vyze:voice-ping', ping);
    return () => window.removeEventListener('vyze:voice-ping', ping);
  }, [diagnostic, inputCaption, outputCaption, activeModel, busy]);

  if (headless) return null;

  return (
    <div role="region" aria-label="VYZE Voice Command Dock">
      {/* Floating AI launcher orb */}
      <button
        type="button"
        data-testid="voice-launcher"
        onClick={() => setCommandDrawerOpen((o) => !o)}
        aria-expanded={commandDrawerOpen}
        aria-controls="vyze-voice-panel"
        aria-label={commandDrawerOpen ? 'Close VYZE assistant' : 'Open VYZE assistant'}
        className={`fixed z-40 bottom-4 right-4 sm:bottom-6 sm:right-6 lg:right-auto lg:left-[176px] lg:bottom-5 w-14 h-14 rounded-full p-[2px] bg-gradient-to-br ${orbTone} shadow-[0_10px_32px_rgba(23,105,224,0.35)] transition-transform hover:scale-105 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#1769E0] ${
          commandDrawerOpen ? 'max-sm:hidden' : ''
        }`}
      >
        <span className="relative w-full h-full rounded-full bg-white inline-flex items-center justify-center overflow-hidden">
          <span className={`vyze-orb-core absolute inset-1.5 rounded-full bg-gradient-to-br ${orbTone} ${isActive ? 'vyze-orb-live' : ''}`} />
          <AudioLines className="relative w-5 h-5 text-white drop-shadow" aria-hidden="true" />
        </span>
        {(isActive || proactiveAnnouncement) && (
          <span className="vyze-orb-ring absolute -inset-1 rounded-full border-2 border-[#1769E0]/50" aria-hidden="true" />
        )}
      </button>

      {/* Side assistant panel (kept mounted so the live waveform canvas keeps its context) */}
      <aside
        id="vyze-voice-panel"
        aria-label="VYZE AI assistant"
        aria-hidden={!commandDrawerOpen}
        className={`fixed z-50 inset-x-2 bottom-2 top-auto max-h-[78vh] sm:inset-x-auto sm:right-6 sm:bottom-24 sm:w-[384px] sm:max-h-[min(640px,calc(100vh-140px))] flex flex-col rounded-2xl border border-[#E2EAF4] bg-white/95 backdrop-blur-md text-[#102B50] shadow-[0_24px_80px_rgba(16,43,80,0.18)] transition-all duration-300 ${
          commandDrawerOpen ? 'opacity-100 translate-y-0 pointer-events-auto' : 'opacity-0 translate-y-4 pointer-events-none invisible'
        }`}
      >
        {/* Header: orb + identity + status */}
        <div className="flex items-center gap-3 px-4 pt-4 pb-3 border-b border-[#E2EAF4]">
          <span className="relative w-11 h-11 shrink-0">
            <span className={`absolute inset-0 rounded-full bg-gradient-to-br ${orbTone} ${isActive ? 'vyze-orb-live' : ''} shadow-[0_0_18px_rgba(23,105,224,0.30)]`} />
            <span className="absolute inset-[3px] rounded-full bg-white/25" />
            <AudioLines className="absolute inset-0 m-auto w-5 h-5 text-white" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold">VYZE</span>
              <span
                data-testid="voice-status-badge"
                className="font-mono text-[9.5px] font-medium px-1.5 py-0.5 rounded-full border border-[#D4E3FA] bg-[#EFF5FF] text-[#1769E0]"
              >
                {status}
              </span>
            </div>
            <p className="text-[11.5px] text-[#64748B] truncate" aria-live="polite">{statusLine}</p>
          </div>
          <button
            type="button"
            onClick={() => setCommandDrawerOpen(false)}
            aria-label="Close VYZE assistant"
            className="p-1.5 rounded-lg text-[#64748B] hover:text-[#102B50] hover:bg-[#F4F7FC]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {diagnosticLabel && (
          <div
            data-testid="voice-diagnostic-badge"
            className="mx-4 mt-3 inline-flex items-center gap-1.5 font-mono text-[10.5px] px-2 py-1 rounded-lg bg-[#FDECEE] text-[#B4232F] border border-[#F7C6CB]"
          >
            <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            {diagnosticLabel}
          </div>
        )}

        {voiceStatus?.textModelNote?.fellBack && (
          <div
            data-testid="voice-model-fallback-note"
            className="mx-4 mt-3 font-mono text-[10.5px] px-2 py-1 rounded-lg bg-[#FDF6E3] text-[#A16207] border border-[#F3DFA8]"
          >
            {voiceStatus.textModelNote.used === 'none'
              ? `${voiceStatus.textModelNote.primary} busy and fallbacks failed — using built-in rules`
              : `${voiceStatus.textModelNote.primary} is in ${voiceStatus.textModelNote.reason ?? 'high demand'} — answered by ${voiceStatus.textModelNote.used}`}
          </div>
        )}

        {/* Live waveform */}
        <div className="px-4 pt-3">
          <canvas ref={canvasRef} width={210} height={28} aria-hidden="true" className="w-full h-[28px]" />
        </div>

        {/* Conversation */}
        <div className="flex-1 min-h-[96px] overflow-y-auto px-4 py-3 space-y-2" data-testid="voice-caption-line">
          {inputCaption && (
            <div className="ml-auto max-w-[85%] w-fit rounded-2xl rounded-br-md bg-[#1769E0] text-white px-3 py-2 text-[12px] leading-snug">
              {inputCaption}
            </div>
          )}
          <div className="max-w-[92%] w-fit rounded-2xl rounded-bl-md bg-[#F4F7FC] border border-[#E2EAF4] px-3 py-2 text-[12px] leading-snug text-[#102B50]">
            {outputCaption}
          </div>
        </div>

        {/* Quick prompts */}
        <div className="px-4 pb-2 flex gap-1.5 overflow-x-auto">
          {quickPrompts.map((prompt) => (
            <button
              key={prompt}
              type="button"
              disabled={busy}
              onClick={() => void submitTypedCommand(prompt)}
              className="px-2.5 py-1 text-[11px] font-medium text-[#1769E0] bg-[#EFF5FF] hover:bg-[#E1ECFF] border border-[#D4E3FA] rounded-full whitespace-nowrap transition-colors disabled:opacity-50"
            >
              {prompt}
            </button>
          ))}
        </div>

        {/* Typed command */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitTypedCommand(commandInput);
          }}
          className="px-4 pb-3 flex items-center gap-2"
        >
          <input
            type="text"
            value={commandInput}
            onChange={(e) => setCommandInput(e.target.value)}
            aria-label="Type a VYZE command"
            placeholder={language === 'ta' ? 'கட்டளை இடுங்கள்…' : 'Ask VYZE — "Trace funds", "Explain risk"…'}
            className="flex-1 min-w-0 bg-white border border-[#E2EAF4] focus:border-[#1769E0] rounded-xl px-3 py-2 text-xs text-[#102B50] placeholder:text-[#94A3B8] focus:outline-none"
          />
          <button
            type="submit"
            disabled={busy || !commandInput.trim()}
            aria-label="Send command"
            className="p-2 rounded-xl bg-[#1769E0] hover:bg-[#1358BF] text-white disabled:opacity-40"
          >
            <Send className="w-4 h-4" aria-hidden="true" />
          </button>
        </form>

        {/* Controls */}
        <div className="px-4 py-3 border-t border-[#E2EAF4] flex items-center gap-2">
          <div role="group" aria-label="Voice language selector" className="flex items-center p-0.5 bg-[#F4F7FC] border border-[#E2EAF4] rounded-lg">
            {(['en', 'ta'] as const).map((lng) => (
              <button
                key={lng}
                type="button"
                onClick={() => onLanguageChange(lng)}
                aria-pressed={language === lng}
                className={`px-2 py-1 text-[11px] font-medium rounded-md ${
                  language === lng ? 'bg-white text-[#1769E0] shadow-xs' : 'text-[#64748B] hover:text-[#102B50]'
                }`}
              >
                {lng === 'en' ? 'EN' : 'தமிழ்'}
              </button>
            ))}
          </div>
          <span className="flex-1" />
          {isSessionActive && (
            <>
              <button
                type="button"
                onClick={handleToggleMute}
                aria-label={status === 'MUTED' ? 'Unmute microphone' : 'Mute microphone'}
                className="p-2 rounded-lg border border-[#E2EAF4] bg-white text-[#475569] hover:text-[#102B50]"
              >
                {status === 'MUTED' ? <VolumeX className="w-4 h-4" aria-hidden="true" /> : <Volume2 className="w-4 h-4" aria-hidden="true" />}
              </button>
              <button
                type="button"
                onClick={handleInterrupt}
                disabled={status !== 'SPEAKING'}
                aria-label="Interrupt voice response"
                className="p-2 rounded-lg border border-[#E2EAF4] bg-white text-[#475569] hover:text-[#102B50] disabled:opacity-40"
              >
                <Square className="w-4 h-4" aria-hidden="true" />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => void handleArmOrDisarm()}
            data-testid="arm-voice-button"
            aria-label={isSessionActive ? 'Disarm Voice' : 'Arm Voice'}
            className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold transition-colors ${
              isSessionActive ? 'bg-[#E53945] hover:bg-[#CC2E39] text-white' : 'bg-[#1769E0] hover:bg-[#1358BF] text-white'
            }`}
          >
            {isSessionActive ? <MicOff className="w-4 h-4" aria-hidden="true" /> : <Mic className="w-4 h-4" aria-hidden="true" />}
            {isSessionActive ? 'Stop voice' : 'Talk to VYZE'}
          </button>
        </div>
      </aside>
    </div>
  );
}
