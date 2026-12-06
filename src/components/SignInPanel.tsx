/**
 * Minimal sign-in panel (Phase 2). Uses the existing card, input and button styles; it is shown in
 * place of the workspace only when there is no server session.
 *
 * Email/password goes to Firebase Authentication; the resulting ID token is exchanged once for
 * the server session. In local emulator mode the seeded demo personas are offered as shortcuts.
 */
import { useEffect, useState, type FormEvent } from 'react';

import { vyzeApi, type AuthConfig, type SessionSummary } from '../api/client';

interface SignInPanelProps {
  onSignedIn: (summary: SessionSummary) => void;
}

export function SignInPanel({ onSignedIn }: SignInPanelProps) {
  const [config, setConfig] = useState<AuthConfig | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void vyzeApi
      .getAuthConfig()
      .then(setConfig)
      .catch(() => setError('Unable to reach VYZE Command server.'));
  }, []);

  const signIn = async (e: string, p: string) => {
    setBusy(true);
    setError(null);
    try {
      onSignedIn(await vyzeApi.signInWithPassword(e, p));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setBusy(false);
    }
  };

  const onSubmit = (ev: FormEvent) => {
    ev.preventDefault();
    void signIn(email.trim(), password);
  };

  return (
    <div className="max-w-md mx-auto mt-10 vyze-card bg-white p-6" data-testid="sign-in-panel">
      <h1 className="text-[15px] font-semibold text-[#102B50]">Sign in to VYZE Command</h1>
      <p className="text-xs text-[#64748B] mt-1">
        Access is granted per bank membership. Your session is held by the server and ends when you sign out.
      </p>

      <form className="mt-4 space-y-2.5" onSubmit={onSubmit}>
        <label className="block text-[11px] font-medium text-[#64748B]" htmlFor="vyze-email">
          Work email
        </label>
        <input
          id="vyze-email"
          type="email"
          autoComplete="username"
          required
          value={email}
          onChange={(ev) => setEmail(ev.target.value)}
          className="w-full bg-[#F4F7FC] border border-[#DCE6F5] rounded-xl px-3.5 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#2563EB]"
        />
        <label className="block text-[11px] font-medium text-[#64748B]" htmlFor="vyze-password">
          Password
        </label>
        <input
          id="vyze-password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(ev) => setPassword(ev.target.value)}
          className="w-full bg-[#F4F7FC] border border-[#DCE6F5] rounded-xl px-3.5 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#2563EB]"
        />
        {error && (
          <p role="alert" className="text-xs text-[#B42318]">
            {error}
          </p>
        )}
        <button
          type="submit"
          disabled={busy || !config}
          className="w-full inline-flex justify-center items-center px-3 py-2 rounded-lg bg-[#102B50] hover:bg-[#1769E0] text-white text-xs font-medium disabled:opacity-60"
        >
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>

      {config && config.demoAccounts.length > 0 && (
        <div className="mt-5 pt-4 border-t border-[#EDF2F9]">
          <div className="text-[10px] font-semibold tracking-wider text-[#94A3B8]">
            {config.mode === 'emulator' ? 'LOCAL DEMO ACCOUNTS · AUTH EMULATOR ONLY' : 'DEMO ACCOUNTS · SAMPLE BANK DATA'}
          </div>
          <div className="mt-2 grid grid-cols-1 gap-1">
            {config.demoAccounts.map((a) => (
              <button
                key={a.actorId}
                type="button"
                disabled={busy}
                data-testid={`demo-sign-in-${a.actorId}`}
                onClick={() => void signIn(a.email, a.password)}
                className="w-full text-left px-3 py-1.5 text-xs rounded-lg text-[#102B50] hover:bg-[#F4F7FC]"
              >
                {a.email}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
