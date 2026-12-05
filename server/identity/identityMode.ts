/**
 * Identity mode selection and the Firebase Auth emulator lockdown (Phase 3.1).
 *
 * The emulator issues UNSIGNED ID tokens, so a server in emulator mode accepts sign-ins that
 * prove nothing. That is acceptable only on a developer's own machine. The lockdown:
 *   1. Emulator mode is refused when NODE_ENV=production or when a hosted runtime is detected
 *      (Cloud Run / App Engine / Cloud Functions / Kubernetes / Vercel / Render / Fly / Railway).
 *   2. The emulator host itself must be a loopback address (127.0.0.1, ::1, localhost).
 *   3. The HTTP server binds to loopback only (HOST must be loopback if set).
 *   4. Every request is refused unless it arrives on a loopback socket AND its Host header names
 *      a loopback host (blocks LAN access and DNS-rebinding from a browser).
 *   5. The Firebase project id must be a demo-* id, which the emulator suite never routes to
 *      real Google services.
 * Firebase mode refuses FIREBASE_AUTH_EMULATOR_HOST outright.
 */
import type { IncomingMessage } from 'node:http';

import { DomainConflictError } from '../../src/domain/stateMachines.ts';

export interface IdentityPublicConfig {
  /** emulator: local Firebase Auth emulator + seeded demo accounts; firebase: a real project. */
  mode: 'emulator' | 'firebase';
  firebase: { apiKey: string; authDomain: string; projectId: string };
  emulatorHost: string | null;
}

type Env = Record<string, string | undefined>;

/** Environment markers of hosted runtimes where an emulator-mode server must never run. */
const HOSTED_RUNTIME_MARKERS = [
  'K_SERVICE', // Cloud Run / Cloud Functions gen2
  'GAE_SERVICE', // App Engine
  'FUNCTION_TARGET', // Cloud Functions
  'KUBERNETES_SERVICE_HOST',
  'VERCEL',
  'RENDER',
  'FLY_APP_NAME',
  'RAILWAY_ENVIRONMENT',
];

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export class EmulatorLockdownError extends Error {
  constructor(message: string) {
    super(`Firebase Auth emulator lockdown: ${message}`);
    this.name = 'EmulatorLockdownError';
  }
}

export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  return LOOPBACK_HOSTNAMES.has(h) || /^127(?:\.\d{1,3}){3}$/.test(h);
}

/** Socket address check (IPv4, IPv6 and IPv4-mapped IPv6). */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const a = address.toLowerCase();
  if (a === '::1') return true;
  const v4 = a.startsWith('::ffff:') ? a.slice(7) : a;
  return /^127(?:\.\d{1,3}){3}$/.test(v4);
}

/** Splits "host:port", "[v6]:port" or "host" and returns the host part. */
export function hostPart(hostHeader: string): string {
  const h = hostHeader.trim();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  const idx = h.lastIndexOf(':');
  return idx > 0 && h.indexOf(':') === idx ? h.slice(0, idx) : h;
}

export function resolveIdentityConfig(env: Env = process.env): IdentityPublicConfig {
  const isProduction = env.NODE_ENV === 'production';
  const mode = (env.VYZE_IDENTITY_MODE ?? (isProduction ? 'firebase' : 'emulator')).trim();

  if (mode === 'emulator') {
    if (isProduction) throw new EmulatorLockdownError('emulator mode is not allowed when NODE_ENV=production.');
    const hosted = HOSTED_RUNTIME_MARKERS.filter((k) => env[k]);
    if (hosted.length > 0) {
      throw new EmulatorLockdownError(`emulator mode is local-only; hosted runtime detected (${hosted.join(', ')}).`);
    }
    const projectId = env.FIREBASE_PROJECT_ID?.trim() || 'demo-alpha-vyze';
    if (!projectId.startsWith('demo-')) {
      throw new EmulatorLockdownError('emulator mode requires a demo-* FIREBASE_PROJECT_ID (default demo-alpha-vyze).');
    }
    const emulatorHost = env.FIREBASE_AUTH_EMULATOR_HOST?.trim() || '127.0.0.1:9099';
    if (!isLoopbackHostname(hostPart(emulatorHost))) {
      throw new EmulatorLockdownError(`the Auth emulator must run on loopback, not "${emulatorHost}".`);
    }
    return {
      mode: 'emulator',
      firebase: { apiKey: 'demo-emulator-api-key', authDomain: `${projectId}.firebaseapp.com`, projectId },
      emulatorHost,
    };
  }

  if (mode === 'firebase') {
    if (env.FIREBASE_AUTH_EMULATOR_HOST) {
      throw new Error('FIREBASE_AUTH_EMULATOR_HOST must not be set when VYZE_IDENTITY_MODE=firebase.');
    }
    const projectId = env.FIREBASE_PROJECT_ID?.trim();
    const apiKey = env.FIREBASE_WEB_API_KEY?.trim();
    const authDomain = env.FIREBASE_AUTH_DOMAIN?.trim();
    if (!projectId || !apiKey || !authDomain) {
      throw new Error('Firebase mode requires FIREBASE_PROJECT_ID, FIREBASE_WEB_API_KEY and FIREBASE_AUTH_DOMAIN.');
    }
    if (projectId.startsWith('demo-')) {
      throw new Error('Firebase mode needs a real project id; demo-* ids only exist in the emulator.');
    }
    return { mode: 'firebase', firebase: { apiKey, authDomain, projectId }, emulatorHost: null };
  }
  throw new Error(`Unknown VYZE_IDENTITY_MODE "${mode}" (expected emulator or firebase).`);
}

/** Address the HTTP server listens on. Emulator mode is loopback-only. */
export function resolveListenHost(identity: IdentityPublicConfig, env: Env = process.env): string {
  const requested = env.HOST?.trim();
  if (identity.mode === 'emulator') {
    if (requested && !isLoopbackHostname(requested)) {
      throw new EmulatorLockdownError(`HOST=${requested} would expose an emulator-mode server to the network; use 127.0.0.1.`);
    }
    return requested || '127.0.0.1';
  }
  return requested || '0.0.0.0';
}

/** True when the request is local in both socket address and Host header (emulator mode). */
export function isLocalRequest(req: IncomingMessage): boolean {
  const host = typeof req.headers.host === 'string' ? req.headers.host : '';
  return isLoopbackAddress(req.socket?.remoteAddress) && host !== '' && isLoopbackHostname(hostPart(host));
}

export function assertLocalRequest(req: IncomingMessage): void {
  if (!isLocalRequest(req)) {
    throw new DomainConflictError(
      'EMULATOR_LOCAL_ONLY',
      'This server runs with the local Firebase Auth emulator and only accepts requests from this machine.',
      403
    );
  }
}
