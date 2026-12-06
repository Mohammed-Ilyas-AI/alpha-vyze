/**
 * MongoDB connection lifecycle (Phase 4, ADR 0001).
 *
 * One dedicated Mongoose connection per Database (never the global `mongoose.connection`), so
 * tests can open several isolated databases and a restart is a real close + reconnect.
 *
 * - `ignoreUndefined`: undefined fields are omitted, exactly as the memory adapter and the
 *   oracle canonicaliser treat them.
 * - `autoIndex` / `autoCreate` are off: collections and indexes are created explicitly by
 *   system/indexes.ts at open (transactions cannot create collections concurrently).
 * - The URI is never logged; `redactUri` strips credentials for diagnostics.
 */
import mongoose, { type Connection } from 'mongoose';

export interface MongoConnectionOptions {
  uri: string;
  dbName: string;
  appName?: string;
  serverSelectionTimeoutMS?: number;
  maxPoolSize?: number;
}

export type ConnectionState = 'disconnected' | 'connected' | 'connecting' | 'disconnecting' | 'uninitialized';

const STATES: Record<number, ConnectionState> = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting',
  99: 'uninitialized',
};

export function redactUri(uri: string): string {
  return uri.replace(/\/\/[^@/]*@/, '//***@');
}

export async function openConnection(opts: MongoConnectionOptions): Promise<Connection> {
  if (!/^mongodb(\+srv)?:\/\//.test(opts.uri)) {
    throw new Error('MONGODB_URI must be a mongodb:// or mongodb+srv:// URI.');
  }
  const conn = mongoose.createConnection(opts.uri, {
    dbName: opts.dbName,
    appName: opts.appName ?? 'alpha-vyze',
    autoIndex: false,
    autoCreate: false,
    ignoreUndefined: true,
    serverSelectionTimeoutMS: opts.serverSelectionTimeoutMS ?? 10_000,
    maxPoolSize: opts.maxPoolSize ?? 20,
    retryWrites: true,
    w: 'majority',
  });
  await conn.asPromise();
  return conn;
}

export function connectionState(conn: Connection): ConnectionState {
  return STATES[conn.readyState] ?? 'uninitialized';
}

export async function closeConnection(conn: Connection): Promise<void> {
  if (conn.readyState !== 0) await conn.close();
}
