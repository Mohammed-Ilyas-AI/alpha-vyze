import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';

import {
  attachGeminiLiveProxy,
  getVoiceGatewayStatus,
  issueVoiceSessionToken,
  parseCommandIntent,
  validateVoiceSessionToken,
  wrapPcmAsWavBase64,
} from '../server/geminiService.ts';
import { AlphaVyzeStore, DEMO_ACTORS } from '../server/store.ts';
import {
  computeRms,
  decodePcm16Base64ToFloat32,
  encodePcm16Base64,
  GEMINI_INPUT_SAMPLE_RATE,
  resampleFloat32,
} from '../src/audio/voiceAudioEngine.ts';
import { buildSortedTriggeredAlerts } from '../src/components/TransactionIntelligencePanel.tsx';
import {
  MAP_VIEW_BOUNDS,
  projectLngLat,
  SYNTHETIC_BANK_LOCATIONS,
} from '../src/domain/mapGeoData.ts';
import { assertVoiceTransition, DomainConflictError } from '../src/domain/stateMachines.ts';

test('Voice session state machine supports all 10 required lifecycle states including THINKING', () => {
  assert.doesNotThrow(() => assertVoiceTransition('DISARMED', 'ARMING'));
  assert.doesNotThrow(() => assertVoiceTransition('ARMING', 'READY'));
  assert.doesNotThrow(() => assertVoiceTransition('READY', 'LISTENING'));
  assert.doesNotThrow(() => assertVoiceTransition('LISTENING', 'THINKING'));
  assert.doesNotThrow(() => assertVoiceTransition('THINKING', 'SPEAKING'));
  assert.doesNotThrow(() => assertVoiceTransition('SPEAKING', 'INTERRUPTED'));
  assert.doesNotThrow(() => assertVoiceTransition('INTERRUPTED', 'READY'));
  assert.doesNotThrow(() => assertVoiceTransition('READY', 'MUTED'));
  assert.doesNotThrow(() => assertVoiceTransition('MUTED', 'CLOSED'));
  assert.doesNotThrow(() => assertVoiceTransition('ARMING', 'DEGRADED_TEXT_ONLY'));
  assert.doesNotThrow(() => assertVoiceTransition('CLOSED', 'DISARMED'));
});

test('Audio engine accurately resamples 48kHz and 44.1kHz mic input to 16kHz PCM and round-trips Int16 base64', () => {
  const src48k = new Float32Array(4800);
  for (let i = 0; i < src48k.length; i++) {
    src48k[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 48000);
  }
  const down16k = resampleFloat32(src48k, 48000, GEMINI_INPUT_SAMPLE_RATE);
  assert.equal(down16k.length, 1600);
  assert.ok(computeRms(down16k) > 0.3 && computeRms(down16k) < 0.42);

  const src44k = new Float32Array(4410);
  src44k.fill(0.25);
  const from44k = resampleFloat32(src44k, 44100, GEMINI_INPUT_SAMPLE_RATE);
  assert.equal(from44k.length, 1600);
  assert.ok(Math.abs(from44k[100] - 0.25) < 0.001);

  const b64 = encodePcm16Base64(down16k);
  const decoded = decodePcm16Base64ToFloat32(b64);
  assert.equal(decoded.length, down16k.length);
  for (let i = 0; i < 20; i++) {
    assert.ok(Math.abs(decoded[i] - down16k[i]) < 0.001);
  }
});

test('TTS PCM-to-WAV wrapper adds valid RIFF/WAVE 44-byte header and preserves existing WAV', () => {
  const rawPcm = Buffer.alloc(480);
  const wrapped = wrapPcmAsWavBase64(rawPcm.toString('base64'), 'audio/L16;codec=pcm;rate=24000');
  const buf = Buffer.from(wrapped, 'base64');
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
  assert.equal(buf.readUInt32LE(24), 24000);
  assert.equal(buf.length, 44 + rawPcm.length);
  assert.equal(wrapPcmAsWavBase64(wrapped), wrapped);
});

test('Voice gateway status never fakes availability when GEMINI_API_KEY is missing or placeholder', () => {
  const prev = process.env.GEMINI_API_KEY;
  try {
    delete process.env.GEMINI_API_KEY;
    const missingStatus = getVoiceGatewayStatus(false);
    assert.equal(missingStatus.configured, false);
    assert.equal(missingStatus.availability, 'NOT_CONFIGURED');
    assert.deepEqual(missingStatus.missingEnvVars, ['GEMINI_API_KEY']);

    process.env.GEMINI_API_KEY = 'MY_GEMINI_API_KEY';
    const placeholderStatus = getVoiceGatewayStatus(false);
    assert.equal(placeholderStatus.configured, false);
    assert.equal(placeholderStatus.availability, 'NOT_CONFIGURED');

    const killStatus = getVoiceGatewayStatus(true);
    assert.equal(killStatus.availability, 'AI_KILL_SWITCH');
  } finally {
    if (prev === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prev;
  }
});

test('Voice session tokens are single-use and /ws/live rejects unauthenticated or unconfigured requests cleanly', async () => {
  const actor = DEMO_ACTORS['actor-asha'];
  const ticket = issueVoiceSessionToken(actor, 'en');
  assert.ok(ticket.token.length >= 20);
  const firstUse = validateVoiceSessionToken(ticket.token);
  assert.equal(firstUse?.actor.actorId, 'actor-asha');
  assert.equal(validateVoiceSessionToken(ticket.token), null);

  const server = http.createServer();
  const wss = attachGeminiLiveProxy(
    server,
    () => ({ systemPrompt: 'test', aiKillSwitch: false }),
    () => {},
    async () => ({ summary: 'ok' })
  );

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  try {
    const unauthMsg = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/live`);
      ws.on('message', (data) => resolve(JSON.parse(data.toString())));
      ws.on('error', reject);
    });
    assert.equal(unauthMsg.status, 'DEGRADED_TEXT_ONLY');
    assert.equal(unauthMsg.errorCode, 'UNAUTHORIZED_SESSION');

    const prevKey = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      const validTicket = issueVoiceSessionToken(actor, 'ta');
      const uncfgMsg = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws/live?token=${encodeURIComponent(validTicket.token)}`
        );
        ws.on('message', (data) => resolve(JSON.parse(data.toString())));
        ws.on('error', reject);
      });
      assert.equal(uncfgMsg.status, 'DEGRADED_TEXT_ONLY');
      assert.equal(uncfgMsg.errorCode, 'NOT_CONFIGURED');
      assert.deepEqual(uncfgMsg.missingEnvVars, ['GEMINI_API_KEY']);
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  } finally {
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Bilingual English and Tamil voice command intent parser covers all required operational intents', async () => {
  const cases: Array<{ utterance: string; lang: 'en' | 'ta'; expected: string }> = [
    { utterance: 'Summarize shift', lang: 'en', expected: 'summarize_shift' },
    { utterance: 'Give me case summary', lang: 'en', expected: 'case_summary' },
    { utterance: 'Lookup TXN-V-0191', lang: 'en', expected: 'lookup_transaction' },
    { utterance: 'Trace funds', lang: 'en', expected: 'trace_funds' },
    { utterance: 'Explain risk rules', lang: 'en', expected: 'explain_risk' },
    { utterance: 'Propose hold on payment', lang: 'en', expected: 'propose_protective_action' },
    { utterance: 'வழக்கு சுருக்கம் சொல்', lang: 'ta', expected: 'case_summary' },
    { utterance: 'பணம் வழித்தடம் காட்டு', lang: 'ta', expected: 'trace_funds' },
    { utterance: 'ஹோல்ட் பரிந்துரை செய்', lang: 'ta', expected: 'propose_protective_action' },
  ];

  for (const tc of cases) {
    const res = await parseCommandIntent({
      utterance: tc.utterance,
      language: tc.lang,
      contextSummary: 'Observed 200 unique financial transactions. Executed holds: 0.',
      aiKillSwitch: true,
    });
    assert.equal(res.intent, tc.expected, `Utterance "${tc.utterance}" should map to ${tc.expected}`);
    if (tc.expected === 'propose_protective_action') {
      assert.ok(
        /4-eyes|approval|ஒப்புதல்/i.test(res.spokenReply),
        'Hold proposal reply must clearly state 4-eyes approval is required'
      );
    }
  }
});

test('Backend bankScope enforces strict P0 single-bank isolation, P1 per-bank scoping, and 403 unauthorized rejection', async () => {
  const store = new AlphaVyzeStore();
  const asha = DEMO_ACTORS['actor-asha'];
  const orbis = DEMO_ACTORS['actor-orbis'];
  const northstar = DEMO_ACTORS['actor-northstar'];

  // 1. P0 verification: Velora-only (never shows Northstar or Orbis)
  const p0 = await store.getSnapshot(asha, 'ALL_AUTHORIZED');
  assert.equal(p0.scenarioTier, 'P0');
  assert.equal(p0.financialTransactionCount, 200);
  assert.equal(p0.auxiliaryEventCount, 16);
  assert.equal(p0.connectedBanks.length, 1);
  assert.equal(p0.connectedBanks[0].id, 'tenant-velora-demo');
  assert.ok(p0.riskHotspots.every((h) => h.bankId === 'tenant-velora-demo'));

  // Requesting Northstar or Orbis in P0 must fail with HTTP 403
  await assert.rejects(
    () => store.getSnapshot(asha, 'tenant-northstar-demo'),
    (err: unknown) => err instanceof DomainConflictError && err.statusCode === 403
  );
  await assert.rejects(
    () => store.getSnapshot(asha, 'tenant-orbis-demo'),
    (err: unknown) => err instanceof DomainConflictError && err.statusCode === 403
  );

  // 2. P1 verification: 3-bank intelligence + per-bank backend isolation
  const p1All = await store.loadScenario('cross-bank-10k', asha);
  assert.equal(p1All.scenarioTier, 'P1');
  assert.equal(p1All.financialTransactionCount, 10_000);
  assert.equal(p1All.connectedBanks.length, 3);
  assert.equal(p1All.alerts.length, 3);
  assert.equal(p1All.cases.length, 3);
  assert.equal(p1All.riskHotspots.length, 4);

  // Triggered alerts sorted strictly CRITICAL -> HIGH -> MEDIUM -> LOW, with separate Case IDs vs Txn IDs
  const uiAlerts = buildSortedTriggeredAlerts(p1All);
  const rank = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
  for (let i = 1; i < uiAlerts.length; i++) {
    assert.ok(rank[uiAlerts[i - 1].severity] <= rank[uiAlerts[i].severity]);
  }
  for (const a of uiAlerts) {
    if (a.caseId) assert.match(a.caseId, /^CASE-/);
    if (a.relatedTransactionId) assert.match(a.relatedTransactionId, /^TXN-/);
  }

  // Isolating Northstar via backend bankScope
  const p1Northstar = await store.getSnapshot(asha, 'tenant-northstar-demo');
  assert.equal(p1Northstar.financialTransactionCount, 2100);
  assert.equal(p1Northstar.connectedBanks.length, 1);
  assert.equal(p1Northstar.connectedBanks[0].shortName, 'Northstar');
  assert.equal(p1Northstar.alerts.length, 1);
  assert.equal(p1Northstar.cases.length, 1);
  assert.match(p1Northstar.cases[0].id, /^CASE-N-/);
  assert.ok(p1Northstar.riskHotspots.every((h) => h.bankId === 'tenant-northstar-demo'));

  // Isolating Orbis via backend bankScope
  const p1Orbis = await store.getSnapshot(asha, 'tenant-orbis-demo');
  assert.equal(p1Orbis.financialTransactionCount, 1700);
  assert.equal(p1Orbis.connectedBanks.length, 1);
  assert.equal(p1Orbis.connectedBanks[0].shortName, 'Orbis');
  assert.equal(p1Orbis.cases.length, 1);
  assert.match(p1Orbis.cases[0].id, /^CASE-O-/);

  // 3. Single-tenant operators attempting unauthorized cross-bank scope receive 403
  await assert.rejects(
    () => store.getSnapshot(orbis, 'tenant-velora-demo'),
    (err: unknown) => err instanceof DomainConflictError && err.statusCode === 403
  );
  await assert.rejects(
    () => store.getSnapshot(northstar, 'tenant-velora-demo'),
    (err: unknown) => err instanceof DomainConflictError && err.statusCode === 403
  );
  await assert.rejects(
    () => store.getCaseOrThrow('CASE-V-001', orbis),
    (err: unknown) => err instanceof DomainConflictError && err.statusCode === 403
  );

  // Orbis operator ALL_AUTHORIZED only returns Orbis
  const orbisOwn = await store.getSnapshot(orbis, 'ALL_AUTHORIZED');
  assert.equal(orbisOwn.connectedBanks.length, 1);
  assert.equal(orbisOwn.connectedBanks[0].id, 'tenant-orbis-demo');
  store.shutdown();
});

test('Natural Earth 50m South Asia GeoJSON and synthetic hub coordinates are valid for 3D WebGL extrusion', () => {
  const geoPath = path.resolve(process.cwd(), 'src/domain/southAsia50m.json');
  const raw = JSON.parse(fs.readFileSync(geoPath, 'utf8')) as {
    type: string;
    features: Array<{ id: string; properties?: { name?: string }; geometry: { coordinates: unknown[] } }>;
  };
  assert.equal(raw.type, 'FeatureCollection');
  const india = raw.features.find((f) => String(f.id) === '356' || f.properties?.name === 'India');
  assert.ok(india, 'Natural Earth 50m India feature must exist');
  assert.ok(india.geometry.coordinates.length > 0, 'India polygon coordinates must be non-empty');

  const indiaBounds = MAP_VIEW_BOUNDS.india;
  for (const hub of Object.values(SYNTHETIC_BANK_LOCATIONS)) {
    const pt = projectLngLat(hub.coords, indiaBounds, 860, 480);
    assert.ok(pt.x > 24 && pt.x < 836, `${hub.label} x=${pt.x} must lie inside bounds`);
    assert.ok(pt.y > 24 && pt.y < 456, `${hub.label} y=${pt.y} must lie inside bounds`);
  }
});
