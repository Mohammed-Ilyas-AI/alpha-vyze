/**
 * Reviewed system infrastructure: readiness probe. See README.md.
 */
import type { Connection } from 'mongoose';

import { connectionState, type ConnectionState } from '../connection.ts';

export interface MongoHealth {
  state: ConnectionState;
  ping: boolean;
  pingMs: number | null;
  replicaSet: boolean;
  error?: string;
}

export async function mongoHealth(conn: Connection, timeoutMs = 2000): Promise<MongoHealth> {
  const state = connectionState(conn);
  if (state !== 'connected' || !conn.db) return { state, ping: false, pingMs: null, replicaSet: false };
  const started = Date.now();
  try {
    const admin = conn.db.admin();
    await Promise.race([
      admin.ping(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('ping timeout')), timeoutMs).unref()),
    ]);
    const hello = (await admin.command({ hello: 1 })) as { setName?: string };
    return { state, ping: true, pingMs: Date.now() - started, replicaSet: Boolean(hello.setName) };
  } catch (err) {
    return { state, ping: false, pingMs: null, replicaSet: false, error: err instanceof Error ? err.message : String(err) };
  }
}
