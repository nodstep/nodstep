import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { PASSWORD_MIN_LENGTH, type LinkOwnerDto } from '@nodstep/shared';
import { api, errorMessage } from '../api';
import { Centered } from '../App';

/**
 * Where an emailed link leads: an invitation, or "Forgot your password?".
 * The person chooses a password and is signed in. The token is in the
 * address's fragment, which the browser never sends to a server.
 */
export function VerifyPage({ onDone }: { onDone: () => Promise<void> }) {
  const navigate = useNavigate();
  const token = new URLSearchParams(window.location.hash.slice(1)).get('token');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState(token ? '' : 'This link is incomplete. Copy the whole link from the email.');
  const [busy, setBusy] = useState(false);
  // Whose link this is, so the page says whose password is being chosen; an expired link is said at once.
  const [owner, setOwner] = useState<LinkOwnerDto | null>(null);
  useEffect(() => {
    if (!token) return;
    api<LinkOwnerDto>('POST', '/api/auth/verify/check', { token })
      .then(setOwner)
      .catch((err) => setError(errorMessage(err)));
  }, [token]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password !== again) return setError('The two passwords are not the same.');
    setBusy(true);
    setError('');
    try {
      await api('POST', '/api/auth/verify', { token, password });
      navigate('/', { replace: true });
      await onDone();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Centered>
      <h2>{owner?.joining ? 'Welcome, ' + owner.name : owner ? 'Choose a new password' : 'Choose your password'}</h2>
      {owner && (
        <p>
          {owner.joining ? 'Choose a password for your account, ' + owner.email + '.' : 'For ' + owner.name + ', ' + owner.email + '.'}
        </p>
      )}
      {token && owner && (
        <form onSubmit={submit}>
          <label>
            New password
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={PASSWORD_MIN_LENGTH} autoComplete="new-password" required autoFocus />
          </label>
          <label>
            The same password again
            <input type="password" value={again} onChange={(e) => setAgain(e.target.value)} minLength={PASSWORD_MIN_LENGTH} autoComplete="new-password" required />
          </label>
          <p className="muted small">At least {PASSWORD_MIN_LENGTH} characters. From now on, sign in with your email address and this password.</p>
          {error && <p className="error">{error}</p>}
          <button className="primary" disabled={busy}>
            {busy ? 'Saving…' : 'Save and sign in'}
          </button>
        </form>
      )}
      {token && !owner && !error && <p className="muted">Checking the link…</p>}
      {(!token || !owner) && error && <p className="error">{error}</p>}
      <p>
        <a href="/">Back to sign in</a>
      </p>
    </Centered>
  );
}
