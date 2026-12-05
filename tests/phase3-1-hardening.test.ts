/**
 * Phase 3.1 hardening: Firebase Auth emulator lockdown, outbox recovery, oversight auditing and
 * persona accountability. Runs on the in-memory adapter (PERSISTENCE=memory).
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import {
  EmulatorLockdownError,
  hostPart,
  isLoopbackAddress,
  isLoopbackHostname,
  resolveIdentityConfig,
  resolveListenHost,
} from '../server/identity/identityMode.ts';
import { createTestStack } from './helpers/stack.ts';

// ------------------------------------------------------------------ emulator lockdown (startup)

test('Emulator lockdown: startup refuses production, hosted runtimes, non-loopback hosts and real project ids', () => {
  assert.equal(resolveIdentityConfig({}).mode, 'emulator', 'local development defaults to the emulator');
  assert.equal(resolveIdentityConfig({}).emulatorHost, '127.0.0.1:9099');

  assert.throws(() => resolveIdentityConfig({ NODE_ENV: 'production', VYZE_IDENTITY_MODE: 'emulator' }), EmulatorLockdownError);
  for (const marker of ['K_SERVICE', 'GAE_SERVICE', 'KUBERNETES_SERVICE_HOST', 'VERCEL']) {
    assert.throws(() => resolveIdentityConfig({ [marker]: 'x' }), EmulatorLockdownError, `hosted marker ${marker}`);
  }
  assert.throws(() => resolveIdentityConfig({ FIREBASE_AUTH_EMULATOR_HOST: '0.0.0.0:9099' }), EmulatorLockdownError);
  assert.throws(() => resolveIdentityConfig({ FIREBASE_AUTH_EMULATOR_HOST: '10.0.0.5:9099' }), EmulatorLockdownError);
  assert.throws(() => resolveIdentityConfig({ FIREBASE_PROJECT_ID: 'alpha-vyze-prod' }), EmulatorLockdownError);
  assert.equal(resolveIdentityConfig({ FIREBASE_AUTH_EMULATOR_HOST: 'localhost:9099' }).emulatorHost, 'localhost:9099');

  // Production defaults to real Firebase and needs its config; it refuses an emulator host.
  assert.throws(() => resolveIdentityConfig({ NODE_ENV: 'production' }), /requires FIREBASE_PROJECT_ID/);
  const prodEnv = {
    NODE_ENV: 'production',
    FIREBASE_PROJECT_ID: 'alpha-vyze-prod',
    FIREBASE_WEB_API_KEY: 'public-web-key',
    FIREBASE_AUTH_DOMAIN: 'alpha-vyze-prod.firebaseapp.com',
  };
  assert.equal(resolveIdentityConfig(prodEnv).mode, 'firebase');
  assert.throws(() => resolveIdentityConfig({ ...prodEnv, FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099' }), /must not be set/);
  assert.throws(() => resolveIdentityConfig({ ...prodEnv, FIREBASE_PROJECT_ID: 'demo-alpha-vyze' }), /real project id/);
});

test('Emulator lockdown: an emulator-mode server binds loopback only', () => {
  const emu = resolveIdentityConfig({});
  assert.equal(resolveListenHost(emu, {}), '127.0.0.1');
  assert.equal(resolveListenHost(emu, { HOST: 'localhost' }), 'localhost');
  assert.throws(() => resolveListenHost(emu, { HOST: '0.0.0.0' }), EmulatorLockdownError);
  assert.throws(() => resolveListenHost(emu, { HOST: '192.168.1.20' }), EmulatorLockdownError);
  const fb = resolveIdentityConfig({
    FIREBASE_PROJECT_ID: 'alpha-vyze-prod',
    FIREBASE_WEB_API_KEY: 'k',
    FIREBASE_AUTH_DOMAIN: 'd',
    VYZE_IDENTITY_MODE: 'firebase',
  });
  assert.equal(resolveListenHost(fb, {}), '0.0.0.0');

  for (const ok of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '127.5.6.7']) assert.ok(isLoopbackAddress(ok), ok);
  for (const bad of ['10.0.0.1', '::ffff:10.0.0.1', '0.0.0.0', undefined]) assert.ok(!isLoopbackAddress(bad), String(bad));
  assert.ok(isLoopbackHostname(hostPart('localhost:3000')));
  assert.ok(isLoopbackHostname(hostPart('[::1]:3000')));
  assert.ok(!isLoopbackHostname(hostPart('vyze.example.com:3000')));
  assert.ok(!isLoopbackHostname(hostPart('127.0.0.1.attacker.example')));
});

test('Emulator lockdown (integration): requests naming a non-loopback Host are refused, including sign-in', async () => {
  const stack = await createTestStack();
  try {
    // DNS rebinding: a page on attacker.example resolving to 127.0.0.1 sends Host: attacker.example.
    const rebinding = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: stack.port, path: '/api/auth/config', headers: { host: `attacker.example:${stack.port}` } },
        (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(rebinding.status, 403);
    assert.match(rebinding.body, /EMULATOR_LOCAL_ONLY/);

    // The same request with a loopback Host succeeds, and normal sign-in still works.
    assert.equal((await stack.req('GET', '/api/auth/config')).status, 200);
    const jar = await stack.signIn('usr_asha');
    assert.equal((await stack.req('GET', '/api/snapshot', { jar })).status, 200);
  } finally {
    await stack.close();
  }
});

// ------------------------------------------------------------------ outbox recovery

import { MockBankConnector, type BankInstruction, type BankLedgerView, type BankOutcome } from '../server/connectors/mockBankConnector.ts';
import { runWithContext, withSystemContext } from '../server/context/requestContext.ts';
import { createMemoryDatabase } from '../server/persistence/memory/memoryRepositories.ts';
import type { Database } from '../server/persistence/database.ts';
import { createServices, type CreateServicesOptions, type VyzeServices } from '../server/services/index.ts';
import { SYSTEM_ACTOR } from '../server/context/requestContext.ts';
import { DEMO_ACTORS, fixtureContextFor } from '../server/store.ts';
import type { ActorContext } from '../src/domain/types.ts';

/** A bank whose next call hangs forever, either after applying the instruction or before. */
class CrashingBank extends MockBankConnector {
  hang: 'AFTER_APPLY' | 'BEFORE_APPLY' | null = null;
  override async submit(instruction: BankInstruction, ledger: BankLedgerView): Promise<BankOutcome> {
    const mode = this.hang;
    this.hang = null;
    if (mode === 'BEFORE_APPLY') {
      this.submissions.push(instruction.key);
      return new Promise<BankOutcome>(() => undefined);
    }
    const out = await super.submit(instruction, ledger);
    if (mode === 'AFTER_APPLY') return new Promise<BankOutcome>(() => undefined);
    return out;
  }
}

const ashaA = DEMO_ACTORS['actor-asha'];
const vikramA = DEMO_ACTORS['actor-vikram'];
const as = <T,>(actor: ActorContext, fn: () => Promise<T>) => runWithContext(fixtureContextFor(actor), fn);

async function boot(database: Database, connector: MockBankConnector, dispatcher: CreateServicesOptions['dispatcher']) {
  const s = createServices({ bootstrapActor: SYSTEM_ACTOR, database, connector, dispatcher });
  await s.ready;
  return s;
}

async function approveHold(s: VyzeServices) {
  const caseId = (await as(ashaA, () => s.readModel.getSnapshot())).cases[0].id;
  const p = await as(ashaA, () => s.actions.propose({ caseId, actionType: 'HOLD_PAYMENT', rationale: 'Outbox recovery probe.' }));
  return as(vikramA, () => s.actions.approve(p.id, p.revision));
}

const requestOf = (s: VyzeServices, key: string) =>
  withSystemContext('test', () => s.deps.repos.executionRequests.get(key));

async function waitFor(cond: () => boolean | Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('Outbox recovery: a dispatcher crash after the bank applied is reconciled by lookup on restart, never re-sent', async () => {
  const db = createMemoryDatabase();
  const bank = new CrashingBank();
  const a = await boot(db, bank, { autoDispatch: false, leaseMs: 40 });
  const approved = await approveHold(a);
  bank.hang = 'AFTER_APPLY';
  void a.dispatcher.dispatchKey(approved.actionExecutionKey); // "process dies" mid-call
  await waitFor(() => bank.applications.length === 1);
  await a.dispatcher.stop(10);
  assert.equal((await requestOf(a, approved.actionExecutionKey))?.status, 'DISPATCHING');

  await new Promise((r) => setTimeout(r, 60)); // lease expires
  const b = await boot(db, bank, { autoDispatch: false, backoffMs: () => 0 });
  await b.dispatcher.drain();
  const req = await requestOf(b, approved.actionExecutionKey);
  assert.equal(req?.status, 'ACKNOWLEDGED');
  assert.equal(bank.applications.length, 1, 'applied exactly once');
  assert.equal(bank.submissions.length, 1, 'no re-send: the restart only looked the key up');
  const snap = await as(ashaA, () => b.readModel.getSnapshot());
  assert.equal(snap.receipts.filter((r) => r.actionExecutionKey === approved.actionExecutionKey).length, 1);
  assert.ok(snap.auditLogs.some((e) => e.eventType === 'ACTION_DISPATCH_LEASE_EXPIRED'));
  await b.shutdown();
});

test('Outbox recovery: a crash before the bank received the key re-sends with the SAME key after lookup', async () => {
  const db = createMemoryDatabase();
  const bank = new CrashingBank();
  const a = await boot(db, bank, { autoDispatch: false, leaseMs: 40 });
  const approved = await approveHold(a);
  bank.hang = 'BEFORE_APPLY';
  void a.dispatcher.dispatchKey(approved.actionExecutionKey);
  await waitFor(() => bank.submissions.length === 1);
  await a.dispatcher.stop(10);
  await new Promise((r) => setTimeout(r, 60));

  const b = await boot(db, bank, { autoDispatch: false, backoffMs: () => 0 });
  await b.dispatcher.drain();
  assert.equal((await requestOf(b, approved.actionExecutionKey))?.status, 'ACKNOWLEDGED');
  assert.deepEqual(bank.submissions, [approved.actionExecutionKey, approved.actionExecutionKey], 'same key re-sent');
  assert.equal(bank.applications.length, 1);
  await b.shutdown();
});

test('Outbox recovery: attempts are bounded; an exhausted lease goes to MANUAL_REVIEW without a re-send', async () => {
  const db = createMemoryDatabase();
  const bank = new CrashingBank();
  const a = await boot(db, bank, { autoDispatch: false, leaseMs: 40 });
  const approved = await approveHold(a);
  bank.hang = 'BEFORE_APPLY';
  void a.dispatcher.dispatchKey(approved.actionExecutionKey);
  await waitFor(() => bank.submissions.length === 1);
  await a.dispatcher.stop(10);
  await new Promise((r) => setTimeout(r, 60));

  const b = await boot(db, bank, { autoDispatch: false, backoffMs: () => 0, maxAttempts: 1 });
  await b.dispatcher.drain();
  assert.equal((await requestOf(b, approved.actionExecutionKey))?.status, 'MANUAL_REVIEW');
  assert.equal(bank.submissions.length, 1, 'no automatic re-send after the attempt budget');
  assert.equal(bank.applications.length, 0);
  const audit = (await as(ashaA, () => b.readModel.getSnapshot())).auditLogs;
  assert.ok(audit.some((e) => e.eventType === 'ACTION_EXECUTION_MANUAL_REVIEW'));
  await b.shutdown();
});

test('Outbox recovery: the background sweep processes pending work after a restart with no new approval', async () => {
  const db = createMemoryDatabase();
  const bank = new MockBankConnector();
  const a = await boot(db, bank, { autoDispatch: false });
  const approved = await approveHold(a);
  await a.shutdown();
  assert.equal((await requestOf(a, approved.actionExecutionKey))?.status, 'PENDING');

  const b = await boot(db, bank, { sweepIntervalMs: 20, backoffMs: () => 0 });
  assert.ok(b.dispatcher.running);
  await waitFor(async () => (await requestOf(b, approved.actionExecutionKey))?.status === 'ACKNOWLEDGED');
  assert.equal(bank.applications.length, 1);
  await b.shutdown();
  assert.equal(b.dispatcher.running, false, 'shutdown stops the sweep');
});

test('Outbox recovery: two dispatchers racing on the same outbox apply the instruction once', async () => {
  const db = createMemoryDatabase();
  const bank = new MockBankConnector();
  const a = await boot(db, bank, { autoDispatch: false });
  const b = await boot(db, bank, { autoDispatch: false });
  const approved = await approveHold(a);
  await Promise.all([a.dispatcher.drain(), b.dispatcher.drain(), a.dispatcher.dispatchKey(approved.actionExecutionKey)]);
  assert.equal((await requestOf(a, approved.actionExecutionKey))?.status, 'ACKNOWLEDGED');
  assert.equal(bank.applications.length, 1);
  assert.equal(bank.submissions.length, 1);
  await a.shutdown();
  await b.shutdown();
});

test('Outbox recovery: a stopped dispatcher ignores kicks; work stays PENDING for the next worker', async () => {
  const db = createMemoryDatabase();
  const bank = new MockBankConnector();
  const a = await boot(db, bank, { sweepIntervalMs: 20 });
  await a.dispatcher.stop();
  const approved = await approveHold(a); // approval kicks the (stopped) dispatcher
  await new Promise((r) => setTimeout(r, 80));
  assert.equal((await requestOf(a, approved.actionExecutionKey))?.status, 'PENDING');
  assert.equal(bank.submissions.length, 0);
  await a.shutdown();
});
