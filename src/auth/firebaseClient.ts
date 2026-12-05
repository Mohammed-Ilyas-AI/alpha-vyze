/**
 * Firebase Web SDK sign-in (ADR 0002 §2.2). Firebase only proves who the human is: the browser
 * signs in, takes a fresh ID token and hands it to POST /api/auth/session once. The server then
 * issues its own HttpOnly session; nothing from Firebase is kept in browser storage
 * (in-memory persistence) and the Firebase user is signed out right after the exchange.
 *
 * The SDK is loaded lazily so it stays out of the main bundle.
 */
export interface FirebaseWebConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
}

type AuthModule = typeof import('firebase/auth');
type AuthInstance = import('firebase/auth').Auth;

let cached: { key: string; auth: AuthInstance; mod: AuthModule } | null = null;

async function getAuthFor(config: FirebaseWebConfig, emulatorHost: string | null) {
  const key = `${config.projectId}|${emulatorHost ?? ''}`;
  if (cached && cached.key === key) return cached;
  const [{ initializeApp, getApps }, mod] = await Promise.all([import('firebase/app'), import('firebase/auth')]);
  const name = `vyze-${config.projectId}`;
  const app = getApps().find((a) => a.name === name) ?? initializeApp(config, name);
  const auth = mod.initializeAuth(app, { persistence: mod.inMemoryPersistence });
  if (emulatorHost) {
    mod.connectAuthEmulator(auth, `http://${emulatorHost}`, { disableWarnings: true });
  }
  cached = { key, auth, mod };
  return cached;
}

/** Email/password sign-in; returns a fresh ID token for the one-time server exchange. */
export async function firebaseIdTokenForPassword(
  config: FirebaseWebConfig,
  emulatorHost: string | null,
  email: string,
  password: string
): Promise<string> {
  const { auth, mod } = await getAuthFor(config, emulatorHost);
  const cred = await mod.signInWithEmailAndPassword(auth, email, password);
  try {
    return await cred.user.getIdToken(true);
  } finally {
    await mod.signOut(auth).catch(() => undefined);
  }
}

/** Maps Firebase Auth error codes to short, user-facing messages. */
export function describeFirebaseError(err: unknown): string {
  const code = (err as { code?: string })?.code ?? '';
  if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
    return 'Email or password is incorrect.';
  }
  if (code === 'auth/too-many-requests') return 'Too many attempts. Wait a moment and try again.';
  if (code === 'auth/network-request-failed') {
    return 'Cannot reach the sign-in service. If you are developing locally, start it with "npm run dev:auth".';
  }
  if (code === 'auth/user-disabled') return 'This account is disabled.';
  return err instanceof Error ? err.message : 'Sign-in failed.';
}
