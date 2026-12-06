/**
 * Test harness: the real HTTP app (createApp + Live proxy) over in-memory services and the real
 * SessionService, with a deterministic FakeIdentityVerifier standing in for firebase-admin.
 * Sign-in goes through the real HTTP flow: pre-session CSRF cookie -> POST /api/auth/session.
 */
import http from 'node:http';

import { attachLive, createApp, mountErrorHandler, type AppDeps, type RouteDecision } from '../../server/app.ts';
import { SYSTEM_ACTOR } from '../../server/context/requestContext.ts';
import { DEMO_PERSONAS, seedIdentityStore } from '../../server/identity/devIdentitySeed.ts';
import { MemoryIdentityStore, type IdentityStore } from '../../server/identity/identityStore.ts';
import { FakeIdentityVerifier } from '../../server/identity/identityVerifier.ts';
import { SessionService, type SessionOptions } from '../../server/identity/sessionService.ts';
import { createServices, type CreateServicesOptions, type VyzeServices } from '../../server/services/index.ts';

export interface Jar {
  session: string;
  csrf: string;
  sessionId: string;
  userId: string;
}

export interface ReqOptions {
  jar?: Jar | null;
  body?: unknown;
  /** Origin header; default the server's own origin; null omits it. */
  origin?: string | null;
  /** CSRF header; default the jar's CSRF token; null omits it. */
  csrf?: string | null;
  /** Extra Cookie header pairs. */
  cookies?: Record<string, string>;
  headers?: Record<string, string>;
}

export interface TestStack {
  services: VyzeServices;
  sessions: SessionService;
  verifier: FakeIdentityVerifier;
  identityStore: IdentityStore;
  routeDecisions: RouteDecision[];
  app: ReturnType<typeof createApp>['app'];
  server: http.Server;
  port: number;
  base: string;
  signIn(userId: string, opts?: { authTimeSec?: number; membershipId?: string; role?: string }): Promise<Jar>;
  req(method: string, path: string, opts?: ReqOptions): Promise<Response>;
  json<T = Record<string, unknown>>(method: string, path: string, opts?: ReqOptions): Promise<{ status: number; body: T }>;
  close(): Promise<void>;
}

let tokenCounter = 0;

export function cookieFrom(res: Response, name: string): string | undefined {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(';');
    const idx = pair.indexOf('=');
    if (pair.slice(0, idx) === name) return pair.slice(idx + 1);
  }
  return undefined;
}

export async function createTestStack(
  opts: {
    services?: CreateServicesOptions;
    sessions?: SessionOptions;
    /** Identity store (Phase 5: MongoIdentityStore for HTTP tests on MongoDB). Default: memory. */
    identityStore?: IdentityStore;
  } = {}
): Promise<TestStack> {
  const identityStore = opts.identityStore ?? new MemoryIdentityStore();
  await seedIdentityStore(identityStore);
  const verifier = new FakeIdentityVerifier();
  const sessions = new SessionService(identityStore, verifier, opts.sessions);
  const services = createServices({ bootstrapActor: SYSTEM_ACTOR, ...opts.services });
  await services.ready;

  const deps: AppDeps = {
    services,
    sessions,
    identity: {
      mode: 'emulator',
      firebase: { apiKey: 'demo-emulator-api-key', authDomain: 'demo-alpha-vyze.firebaseapp.com', projectId: 'demo-alpha-vyze' },
      emulatorHost: '127.0.0.1:9099',
    },
  };
  const { app, routeDecisions } = createApp(deps);
  mountErrorHandler(app);
  const server = http.createServer(app);
  attachLive(server, deps);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;

  const req = async (method: string, path: string, o: ReqOptions = {}): Promise<Response> => {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    const cookies: Record<string, string> = { ...(o.cookies ?? {}) };
    if (o.jar) {
      cookies.vyze_session = o.jar.session;
      cookies.vyze_csrf = o.jar.csrf;
    }
    const cookieHeader = Object.entries(cookies)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    if (cookieHeader) headers.cookie = cookieHeader;
    const origin = o.origin === undefined ? base : o.origin;
    if (origin !== null) headers.origin = origin;
    const csrf = o.csrf === undefined ? o.jar?.csrf : o.csrf;
    if (csrf) headers['x-vyze-csrf'] = csrf;
    let body: string | undefined;
    if (o.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(o.body);
    }
    return fetch(`${base}${path}`, { method, headers, body, redirect: 'manual' });
  };

  const json = async <T,>(method: string, path: string, o?: ReqOptions) => {
    const res = await req(method, path, o);
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
  };

  const signIn = async (userId: string, so: { authTimeSec?: number; membershipId?: string; role?: string } = {}): Promise<Jar> => {
    const persona = DEMO_PERSONAS.find((p) => p.userId === userId);
    if (!persona) throw new Error(`unknown persona ${userId}`);
    const cfg = await req('GET', '/api/auth/config');
    const preCsrf = cookieFrom(cfg, 'vyze_csrf');
    if (!preCsrf) throw new Error('no pre-session CSRF cookie');
    tokenCounter += 1;
    const idToken = verifier.issue(`fake-id-token-${persona.firebaseUid}-${tokenCounter}`, {
      firebaseUid: persona.firebaseUid,
      email: persona.email,
      authTimeSec: so.authTimeSec,
    });
    const res = await req('POST', '/api/auth/session', {
      cookies: { vyze_csrf: preCsrf },
      csrf: preCsrf,
      body: { idToken },
    });
    if (res.status !== 201) throw new Error(`sign-in failed ${res.status}: ${await res.text()}`);
    const body = (await res.json()) as { sessionId: string };
    let jar: Jar = {
      session: cookieFrom(res, 'vyze_session') as string,
      csrf: cookieFrom(res, 'vyze_csrf') as string,
      sessionId: body.sessionId,
      userId,
    };
    if (so.membershipId || so.role) {
      const membershipId = so.membershipId ?? persona.memberships[0].membershipId;
      const body = so.role ? { membershipId, role: so.role } : { membershipId };
      const sw = await req('POST', '/api/auth/active-membership', { jar, body });
      if (sw.status !== 200) throw new Error(`membership switch failed ${sw.status}: ${await sw.text()}`);
      jar = { ...jar, csrf: cookieFrom(sw, 'vyze_csrf') as string };
    }
    return jar;
  };

  return {
    services,
    sessions,
    verifier,
    identityStore,
    routeDecisions,
    app,
    server,
    port,
    base,
    signIn,
    req,
    json,
    async close() {
      await services.shutdown();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
