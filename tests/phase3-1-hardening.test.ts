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
