/**
 * Identity proof (ADR 0002 §2.2): verifies Firebase ID tokens with firebase-admin.
 *
 * - verifyIdToken(token, checkRevoked=true) checks signature, audience, issuer, expiry and
 *   refresh-token revocation.
 * - isUserActive() backs the sensitive-operation re-check (disabled user, or refresh tokens revoked
 *   after the session was created), cached for 60 seconds per user.
 * - The emulator is used ONLY when FIREBASE_AUTH_EMULATOR_HOST is set and NODE_ENV is not
 *   production: the emulator issues unsigned tokens, so production refuses to start with it.
 * Custom claims are ignored: authorization comes from the membership store.
 */
import { DomainConflictError } from '../../src/domain/stateMachines.ts';

export interface VerifiedIdentity {
  firebaseUid: string;
  email?: string;
  /** Seconds since epoch of the user's last real sign-in (token claim auth_time). */
  authTimeSec: number;
  issuedAtSec: number;
  signInProvider?: string;
}

export interface IdentityVerifier {
  verifyIdToken(idToken: string): Promise<VerifiedIdentity>;
  isUserActive(firebaseUid: string, sessionCreatedAtMs: number): Promise<boolean>;
  revokeRefreshTokens(firebaseUid: string): Promise<void>;
}

export class IdentityTokenRejectedError extends DomainConflictError {
  constructor(reason: string) {
    super('ID_TOKEN_REJECTED', `Sign-in token rejected: ${reason}`, 401);
  }
}

export interface FirebaseIdentityConfig {
  projectId: string;
  emulatorHost?: string;
}

const ACTIVE_CACHE_MS = 60_000;

export class FirebaseAdminIdentityVerifier implements IdentityVerifier {
  private authPromise: Promise<import('firebase-admin/auth').Auth> | null = null;
  private activeCache = new Map<string, { at: number; active: boolean; validAfterMs: number }>();

  constructor(private readonly config: FirebaseIdentityConfig) {
    if (config.emulatorHost && process.env.NODE_ENV === 'production') {
      throw new Error('Refusing to use the Firebase Auth emulator in production (it accepts unsigned tokens).');
    }
  }

  private auth() {
    if (!this.authPromise) {
      this.authPromise = (async () => {
        if (this.config.emulatorHost) process.env.FIREBASE_AUTH_EMULATOR_HOST = this.config.emulatorHost;
        const { initializeApp, getApps } = await import('firebase-admin/app');
        const { getAuth } = await import('firebase-admin/auth');
        const name = `vyze-${this.config.projectId}`;
        const app = getApps().find((a) => a.name === name) ?? initializeApp({ projectId: this.config.projectId }, name);
        return getAuth(app);
      })();
    }
    return this.authPromise;
  }

  /** Admin handle for the development seed (emulator only). */
  async adminAuth() {
    return this.auth();
  }

  async verifyIdToken(idToken: string): Promise<VerifiedIdentity> {
    const auth = await this.auth();
    try {
      const decoded = await auth.verifyIdToken(idToken, true);
      return {
        firebaseUid: decoded.uid,
        email: decoded.email,
        authTimeSec: decoded.auth_time,
        issuedAtSec: decoded.iat,
        signInProvider: decoded.firebase?.sign_in_provider,
      };
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'auth/invalid-id-token';
      throw new IdentityTokenRejectedError(code);
    }
  }

  async isUserActive(firebaseUid: string, sessionCreatedAtMs: number): Promise<boolean> {
    const cached = this.activeCache.get(firebaseUid);
    const now = Date.now();
    let entry = cached && now - cached.at < ACTIVE_CACHE_MS ? cached : null;
    if (!entry) {
      try {
        const user = await (await this.auth()).getUser(firebaseUid);
        entry = {
          at: now,
          active: !user.disabled,
          validAfterMs: user.tokensValidAfterTime ? new Date(user.tokensValidAfterTime).getTime() : 0,
        };
      } catch {
        entry = { at: now, active: false, validAfterMs: Number.MAX_SAFE_INTEGER };
      }
      this.activeCache.set(firebaseUid, entry);
    }
    // tokensValidAfterTime has 1-second resolution; a session created in the same second stays valid.
    return entry.active && entry.validAfterMs <= Math.floor(sessionCreatedAtMs / 1000) * 1000;
  }

  async revokeRefreshTokens(firebaseUid: string): Promise<void> {
    await (await this.auth()).revokeRefreshTokens(firebaseUid);
    this.activeCache.delete(firebaseUid);
  }
}

/** Deterministic verifier for tests: tokens are registered explicitly. */
export class FakeIdentityVerifier implements IdentityVerifier {
  private tokens = new Map<string, VerifiedIdentity>();
  private disabled = new Set<string>();
  private revokedAfter = new Map<string, number>();

  issue(token: string, identity: Omit<VerifiedIdentity, 'issuedAtSec' | 'authTimeSec'> & { authTimeSec?: number }): string {
    const nowSec = Math.floor(Date.now() / 1000);
    this.tokens.set(token, { issuedAtSec: nowSec, authTimeSec: identity.authTimeSec ?? nowSec, ...identity });
    return token;
  }
  disable(uid: string): void {
    this.disabled.add(uid);
  }
  async verifyIdToken(idToken: string): Promise<VerifiedIdentity> {
    const identity = this.tokens.get(idToken);
    if (!identity) throw new IdentityTokenRejectedError('auth/argument-error');
    if (this.disabled.has(identity.firebaseUid)) throw new IdentityTokenRejectedError('auth/user-disabled');
    const revokedAt = this.revokedAfter.get(identity.firebaseUid);
    if (revokedAt !== undefined && identity.issuedAtSec * 1000 < revokedAt) {
      throw new IdentityTokenRejectedError('auth/id-token-revoked');
    }
    return { ...identity };
  }
  async isUserActive(firebaseUid: string, sessionCreatedAtMs: number): Promise<boolean> {
    if (this.disabled.has(firebaseUid)) return false;
    const revokedAt = this.revokedAfter.get(firebaseUid);
    return revokedAt === undefined || sessionCreatedAtMs >= revokedAt;
  }
  async revokeRefreshTokens(firebaseUid: string): Promise<void> {
    this.revokedAfter.set(firebaseUid, Date.now() + 1);
  }
}
