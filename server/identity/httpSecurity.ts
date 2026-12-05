/**
 * Cookie, CSRF and Origin helpers (ADR 0002 §2.2, §2.6).
 *
 * - Session cookie `vyze_session`: opaque random value; HttpOnly; Secure; SameSite=Strict; Path=/.
 * - CSRF double-submit: a readable `vyze_csrf` cookie and an `x-vyze-csrf` header must match on
 *   every unsafe request. Once signed in, the value must also equal the token stored in the
 *   server session (so a cookie planted by a sibling subdomain cannot satisfy it).
 * - Origin: unsafe requests and the /ws/live upgrade must come from an allowed origin
 *   (same host as the request, or VYZE_ALLOWED_ORIGINS). Requests without Origin and Referer
 *   are refused on unsafe methods.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import { DomainConflictError } from '../../src/domain/stateMachines.ts';

export const SESSION_COOKIE = 'vyze_session';
export const CSRF_COOKIE = 'vyze_csrf';
export const CSRF_HEADER = 'x-vyze-csrf';

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!name || name in out) continue;
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

export function sessionCookie(token: string, maxAgeSec: number): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSec}`;
}
export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}
/** Readable by the page (double-submit); still Secure + SameSite=Strict. */
export function csrfCookie(token: string): string {
  return `${CSRF_COOKIE}=${token}; Path=/; Secure; SameSite=Strict`;
}
export function newCsrfToken(): string {
  return randomBytes(24).toString('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function allowedOriginsFromEnv(): string[] {
  return (process.env.VYZE_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean);
}

/** True when the request's Origin (or Referer origin) is the request host or explicitly allowed. */
export function isAllowedOrigin(req: IncomingMessage, allowList: string[] = allowedOriginsFromEnv()): boolean {
  const originHeader = req.headers.origin;
  let origin: string | undefined = typeof originHeader === 'string' ? originHeader : undefined;
  if (!origin && typeof req.headers.referer === 'string') {
    try {
      origin = new URL(req.headers.referer).origin;
    } catch {
      origin = undefined;
    }
  }
  if (!origin || origin === 'null') return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (allowList.includes(parsed.origin)) return true;
  const host = req.headers.host;
  return typeof host === 'string' && parsed.host === host && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
}

export function assertAllowedOrigin(req: IncomingMessage): void {
  if (!isAllowedOrigin(req)) {
    throw new DomainConflictError('ORIGIN_FORBIDDEN', 'Request origin is not allowed.', 403);
  }
}

/**
 * Double-submit check. `expected` is the session's CSRF token when signed in; before sign-in
 * only the cookie/header pair is compared.
 */
export function assertCsrf(req: IncomingMessage, expected?: string): void {
  const cookies = parseCookies(req.headers.cookie);
  const cookie = cookies[CSRF_COOKIE];
  const header = req.headers[CSRF_HEADER];
  const headerValue = Array.isArray(header) ? header[0] : header;
  const ok =
    typeof cookie === 'string' &&
    typeof headerValue === 'string' &&
    cookie.length >= 16 &&
    safeEqual(cookie, headerValue) &&
    (expected === undefined || safeEqual(headerValue, expected));
  if (!ok) {
    throw new DomainConflictError('CSRF_REJECTED', 'Missing or invalid CSRF token. Reload the page and try again.', 403);
  }
}
