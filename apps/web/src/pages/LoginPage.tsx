import { useEffect, useState } from 'react';
import type { SignInMethodsDto } from '@nodstep/shared';
import { api, errorMessage } from '../api';
import { Centered } from '../App';

export function LoginPage({ onSignedIn }: { onSignedIn: () => Promise<void> }) {
  const [methods, setMethods] = useState<SignInMethodsDto | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // "Forgot your password?": the form asks for the address only, then says where the link went.
  const [forgot, setForgot] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // If the server cannot say where emailed links go, assume a real inbox.
    api<SignInMethodsDto>('GET', '/api/auth/methods')
      .then(setMethods)
      .catch(() => setMethods({ delivery: { kind: 'inbox' } }));
  }, []);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (sent) {
    const delivery = methods?.delivery ?? { kind: 'inbox' as const };
    return (
      <Centered>
        <h2>{delivery.kind === 'inbox' ? 'Check your email' : 'Your link to choose a password'}</h2>
        {delivery.kind === 'inbox' && (
          <p>
            If <strong>{email}</strong> has an account, a link to choose a new password is on its way. It works once and expires soon.
          </p>
        )}
        {delivery.kind !== 'inbox' && (
          <>
            <p>
              If <strong>{email}</strong> has an account, a link to choose a new password was made for it. It works once and expires soon.
            </p>
            <p className="error">
              Email is not set up on this installation yet, so the link was <strong>not sent to your inbox</strong>.
            </p>
            {delivery.kind === 'catcher' ? (
              <p>
                It was put in the built-in mail catcher. Open{' '}
                {delivery.catcherUrl ? (
                  <a href={delivery.catcherUrl} target="_blank" rel="noreferrer">
                    {delivery.catcherUrl}
                  </a>
                ) : (
                  'the mail catcher'
                )}{' '}
                on the computer that runs Nodstep, open the newest message, and click the link in it.
              </p>
            ) : (
              <p>It was written to the server's log. Whoever runs the server can copy the link from there.</p>
            )}
            <p className="muted small">
              Whoever runs the server can also make a new link with this command: <code>docker compose exec app node dist/scripts/reset-password.js {email}</code>
            </p>
          </>
        )}
        <button
          className="link"
          onClick={() => {
            setSent(false);
            setForgot(false);
          }}
        >
          Back to sign in
        </button>
      </Centered>
    );
  }

  if (!methods) return <Centered>Loading…</Centered>;

  return (
    <Centered>
      <h2>{forgot ? 'Forgot your password?' : 'Sign in'}</h2>
      {error && <p className="error">{error}</p>}
      {!forgot && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await api('POST', '/api/auth/password', { email, password });
              await onSignedIn();
            });
          }}
        >
          <label>
            Email
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required autoFocus />
          </label>
          <label>
            Password
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
          </label>
          <button className="primary" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
          <button
            type="button"
            className="link"
            onClick={() => {
              setError('');
              setForgot(true);
            }}
          >
            Forgot your password?
          </button>
        </form>
      )}
      {forgot && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await api('POST', '/api/auth/forgot-password', { email });
              setSent(true);
            });
          }}
        >
          <p>Give your email address, and we will send you a link to choose a new password.</p>
          <label>
            Email
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required autoFocus />
          </label>
          <button className="primary" disabled={busy}>
            {busy ? 'Sending…' : 'Send me a link'}
          </button>
          <button type="button" className="link" onClick={() => setForgot(false)}>
            Back to sign in
          </button>
        </form>
      )}
    </Centered>
  );
}
