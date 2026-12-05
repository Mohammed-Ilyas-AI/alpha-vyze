/**
 * ALPHA VYZE — Interim server-issued session (Phase 1 security containment).
 *
 * Replaces the former unauthenticated `x-vyze-actor-id` header / `?actorId=` query identity.
 * Identity now comes ONLY from an HMAC-signed, HttpOnly, SameSite=Strict session cookie that the
 * server issues. Request headers, query parameters and request bodies are never trusted for
 * identity or tenant authority.
 *
 * The only way to obtain a session in Phase 1 is the DEMO sign-in, which:
 *   - is disabled whenever NODE_ENV === 'production' (no override), and
 *   - can also be disabled in development with VYZE_DEMO_AUTH=disabled.
 * Phase 2 (ADR 0002) replaces the demo sign-in with Firebase ID-token verification and
 * Mongo-backed memberships; the cookie verification seam below stays.
 */

import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import type { ActorContext } from '../../src/domain/types.ts';
import { DomainConflictError } from '../../src/domain/stateMachines.ts';
import { DEMO_ACTORS } from '../store.ts';

export const SESSION_COOKIE_NAME = 'vyze_session';
export const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

interface SessionPayload {
  v: 1;
  sub: string; // actorId of a server-known principal
  iat: number;
  exp: number;
  nonce: string;
}

let ephemeralSecret: Buffer | null = null;

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

function getSessionSecret(): Buffer {
  const configured = (process.env.SESSION_SECRET ?? '').trim();
  if (configured.length >= 32) {
    return Buffer.from(configured, 'utf8');
  }
  if (isProduction()) {
    throw new DomainConflictError(
      'SESSION_SECRET_MISSING',
      'SESSION_SECRET (>= 32 chars) must be configured in production.',
      500
    );
  }
  // Development: a random per-process secret (sessions are invalidated on restart).
  if (!ephemeralSecret) {
    ephemeralSecret = crypto.randomBytes(32);
  }
  return ephemeralSecret;
}

export function isDemoSignInEnabled(): boolean {
  if (isProduction()) return false;
  return (process.env.VYZE_DEMO_AUTH ?? '').trim().toLowerCase() !== 'disabled';
}

function sign(data: string): string {
  return crypto.createHmac('sha256', getSessionSecret()).update(data).digest('base64url');
}

export function createSessionToken(actorId: string, nowMs = Date.now()): string {
  const payload: SessionPayload = {
    v: 1,
    sub: actorId,
    iat: nowMs,
    exp: nowMs + SESSION_TTL_MS,
    nonce: crypto.randomBytes(9).toString('base64url'),
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${sign(body)}`;
}

/** Verifies signature + expiry and resolves the principal. Returns null on any failure. */
export function verifySessionToken(token: string | undefined | null, nowMs = Date.now()): ActorContext | null {
  if (!token || token.length > 2048) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = sign(body);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload: SessionPayload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as SessionPayload;
  } catch {
    return null;
  }
  if (payload.v !== 1 || typeof payload.sub !== 'string' || typeof payload.exp !== 'number') return null;
  if (payload.exp <= nowMs) return null;
  // Principal must still exist server-side (no implicit default actor).
  return DEMO_ACTORS[payload.sub] ?? null;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

/** Resolves the authenticated actor from a raw request (HTTP or WebSocket upgrade). */
export function getSessionActor(req: Pick<IncomingMessage, 'headers'>): ActorContext | null {
  const cookies = parseCookies(req.headers.cookie);
  return verifySessionToken(cookies[SESSION_COOKIE_NAME]);
}

/** Like getSessionActor, but throws 401 when unauthenticated. */
export function requireSessionActor(req: Pick<IncomingMessage, 'headers'>): ActorContext {
  const actor = getSessionActor(req);
  if (!actor) {
    throw new DomainConflictError(
      'UNAUTHENTICATED',
      'Authentication required. Sign in to obtain a server-issued session.',
      401
    );
  }
  return actor;
}

export function buildSessionCookie(token: string): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (isProduction()) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearedSessionCookie(): string {
  const parts = [`${SESSION_COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (isProduction()) parts.push('Secure');
  return parts.join('; ');
}
