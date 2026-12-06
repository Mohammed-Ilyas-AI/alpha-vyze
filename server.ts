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
 *     the membership store.
 *   In emulator mode the server binds to loopback only and refuses non-local requests
 *   (server/identity/identityMode.ts).
 *
 * Persistence (ADR 0001):
 *   PERSISTENCE=memory (default) — in-process store; data is lost on restart.
 *   PERSISTENCE=mongo — MongoDB (Atlas or a local replica set; transactions need a replica set).
 *     The server connects as the APPLICATION user, runs no DDL and seeds nothing; it refuses to
 *     start until `npm run db -- migrate` (and, for a new database, `seed workspace`) have run.
 *     MONGODB_URI is required, MONGODB_DB defaults to alpha_vyze_dev. Workspace data, audit
 *     chains, outbox, identity, sessions and quotas persist across restarts. Not yet the
 *     default: Phase 5 cut-over needs a separate review.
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
import { ensureHostedDemoAccounts, seedFirebaseEmulator, seedIdentityStore } from './server/identity/devIdentitySeed.ts';
import { MemoryIdentityStore, type IdentityStore } from './server/identity/identityStore.ts';
import type { Database } from './server/persistence/database.ts';
import { redactUri } from './server/persistence/mongo/connection.ts';
import { MongoIdentityStore } from './server/persistence/mongo/identityStore.ts';
import { createMongoDatabase } from './server/persistence/mongo/repositories.ts';
import { FirebaseAdminIdentityVerifier } from './server/identity/identityVerifier.ts';
import { SessionService } from './server/identity/sessionService.ts';
import { createServices } from './server/services/index.ts';
import { withSystemContext } from './server/context/requestContext.ts';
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
  const persistence = (process.env.PERSISTENCE ?? 'memory').toLowerCase();
  // Hosted demo: real Firebase project, in-memory data, seeded demo personas with a shared password.
  const hostedDemo = process.env.VYZE_HOSTED_DEMO === 'true';
  const hostedDemoPassword = hostedDemo ? process.env.VYZE_DEMO_PASSWORD?.trim() : undefined;
  if (hostedDemo) {
    if (identity.mode !== 'firebase') throw new Error('VYZE_HOSTED_DEMO requires VYZE_IDENTITY_MODE=firebase.');
    if (persistence !== 'memory') throw new Error('VYZE_HOSTED_DEMO only runs with PERSISTENCE=memory (demo data).');
    if (!hostedDemoPassword || hostedDemoPassword.length < 12) {
      throw new Error('VYZE_HOSTED_DEMO requires VYZE_DEMO_PASSWORD (at least 12 characters).');
    }
  }
  let database: Database | undefined;
  let identityStore: IdentityStore;
  if (persistence === 'mongo') {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('PERSISTENCE=mongo requires MONGODB_URI.');
    // Phase 5: the application user performs no DDL and seeds nothing. Collections, indexes and
    // first-run data come from the migration user (`npm run db -- migrate`, `seed ...`).
    const mongo = await createMongoDatabase({
      uri,
      dbName: process.env.MONGODB_DB || 'alpha_vyze_dev',
      ensureIndexes: false,
      requireMigrations: true,
    });
    const ready = await mongo.readiness();
    if (!ready.ready) {
      await mongo.close();
      throw new Error(
        `MongoDB is not ready: ${JSON.stringify({ mongo: ready.mongo, schema: ready.schema })}. ` +
          'A replica set is required, and `npm run db -- migrate` must have been run with the migration user.'
      );
    }
    console.log(`[persistence] MongoDB ${redactUri(uri)} db=${mongo.dbName} (schema current, indexes validated).`);
    database = mongo;
    identityStore = new MongoIdentityStore(mongo);
  } else if (persistence === 'memory') {
    identityStore = new MemoryIdentityStore();
    console.log('[persistence] in-memory (PERSISTENCE=memory): data is not persisted across restarts.');
  } else {
    throw new Error(`Unknown PERSISTENCE "${persistence}" (expected memory or mongo).`);
  }
  if ((identity.mode === 'emulator' || hostedDemo) && persistence === 'memory') {
    // In-memory development only. With PERSISTENCE=mongo, identities are provisioned explicitly
    // (`npm run db -- seed demo` or `seed user` / `seed membership`) and never re-seeded at boot.
    await seedIdentityStore(identityStore);
  }
  const sessions = new SessionService(identityStore, verifier);

  const services = createServices({
    objects: new LocalFsObjectStorage(path.resolve(process.cwd(), '.data', 'objects')),
    bootstrapActor: SYSTEM_ACTOR,
    // Multi-tenant view by default: Vaigai, Konkan and Nandi (override with VYZE_INITIAL_SCENARIO).
    initialScenarioId: process.env.VYZE_INITIAL_SCENARIO || 'cross-bank-10k',
    database,
    // Mongo: an uninitialised database is refused (`npm run db -- seed workspace`), never filled
    // automatically; a persisted workspace is never reloaded.
    bootstrapWorkspace: persistence !== 'mongo',
  });
  await services.ready;
  if (persistence !== 'mongo' && process.env.VYZE_HOSTED_DEMO === 'true' && process.env.VYZE_DEMO_ACTIVITY !== 'off') {
    await withSystemContext('demo-activity', () => services.scenarios.seedDemoActivityAsSystem());
  }

  if (hostedDemo && hostedDemoPassword) {
    const r = await ensureHostedDemoAccounts(await verifier.adminAuth(), hostedDemoPassword);
    console.log(`[identity] hosted demo: ${r.created} demo account(s) created, ${r.reset} reset.`);
  }

  const deps = { services, sessions, identity, hostedDemoPassword };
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
    void services
      .shutdown()
      .then(() => services.db.close())
      .finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

startServer().catch((err) => {
  console.error('[ALPHA VYZE] Fatal startup error:', err);
  process.exit(1);
});
