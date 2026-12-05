/**
 * ALPHA VYZE — server bootstrap (Express + Vite + Gemini Live WebSocket, port 3000).
 *
 * Routes, authentication decisions and the Live wiring live in server/app.ts. This file only
 * selects the identity mode, builds the services, seeds development identities and starts HTTP.
 *
 * Identity modes (ADR 0002):
 *   emulator (default outside production) — Firebase Auth EMULATOR at 127.0.0.1:9099, project
 *     demo-alpha-vyze; demo accounts are seeded there and in the membership store.
 *     Start it with `npm run dev:auth`.
 *   firebase — a real Firebase project: FIREBASE_PROJECT_ID, FIREBASE_WEB_API_KEY and
 *     FIREBASE_AUTH_DOMAIN are required; the emulator is refused. Users must be provisioned in
 *     the membership store (Phase 4 adds the MongoDB-backed provisioning path).
 */

import dotenv from 'dotenv';
import express from 'express';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { createServer as createViteServer } from 'vite';

// Load .env.local first (matching README instructions), then fallback to .env
if (fs.existsSync(path.resolve(process.cwd(), '.env.local'))) {
  dotenv.config({ path: path.resolve(process.cwd(), '.env.local') });
}
dotenv.config();

import { attachLive, createApp, mountErrorHandler } from './server/app.ts';
import { resolveIdentityConfig, resolveListenHost } from './server/identity/identityMode.ts';
import { SYSTEM_ACTOR } from './server/context/requestContext.ts';
import { seedFirebaseEmulator, seedIdentityStore } from './server/identity/devIdentitySeed.ts';
import { MemoryIdentityStore } from './server/identity/identityStore.ts';
import { FirebaseAdminIdentityVerifier } from './server/identity/identityVerifier.ts';
import { SessionService } from './server/identity/sessionService.ts';
import { createServices } from './server/services/index.ts';
import { LocalFsObjectStorage } from './server/storage/objectStorage.ts';

const PORT = Number.parseInt(process.env.PORT ?? '', 10) || 3000;
const isProduction = process.env.NODE_ENV === 'production';

async function seedEmulatorWithRetry(verifier: FirebaseAdminIdentityVerifier, host: string): Promise<void> {
  const attempts = 10;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      const created = await seedFirebaseEmulator(await verifier.adminAuth(), host);
      console.log(`[identity] Auth emulator ready at ${host} (${created} demo account(s) created).`);
      return;
    } catch (err) {
      if (i === attempts) {
        console.warn(
          `[identity] Auth emulator not reachable at ${host}: sign-in will fail until it runs. Start it with "npm run dev:auth".`,
          err instanceof Error ? err.message : err
        );
        return;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}

async function startServer() {
  const identity = resolveIdentityConfig();
  const listenHost = resolveListenHost(identity);
  const verifier = new FirebaseAdminIdentityVerifier({
    projectId: identity.firebase.projectId,
    emulatorHost: identity.emulatorHost ?? undefined,
  });
  const identityStore = new MemoryIdentityStore();
  if (identity.mode === 'emulator') {
    await seedIdentityStore(identityStore);
  }
  const sessions = new SessionService(identityStore, verifier);

  const services = createServices({
    objects: new LocalFsObjectStorage(path.resolve(process.cwd(), '.data', 'objects')),
    bootstrapActor: SYSTEM_ACTOR,
  });
  await services.ready;

  const deps = { services, sessions, identity };
  const { app } = createApp(deps);
  const httpServer = http.createServer(app);
  attachLive(httpServer, deps);

  if (isProduction) {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    // Express 5 (path-to-regexp v8) requires a named wildcard; bare '*' throws at startup.
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }
  mountErrorHandler(app);

  httpServer.listen(PORT, listenHost, () => {
    console.log(`[ALPHA VYZE] VYZE Command listening on http://${listenHost}:${PORT} (identity: ${identity.mode})`);
  });

  if (identity.mode === 'emulator' && identity.emulatorHost) {
    void seedEmulatorWithRetry(verifier, identity.emulatorHost);
  }

  // Graceful stop: the outbox sweep stops taking new work and in-flight bank calls get a few
  // seconds to settle. Anything left LEASED is reconciled by lookup on the next start.
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    httpServer.close();
    void services.shutdown().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

startServer().catch((err) => {
  console.error('[ALPHA VYZE] Fatal startup error:', err);
  process.exit(1);
});
