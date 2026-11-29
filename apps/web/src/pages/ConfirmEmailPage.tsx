import { useEffect, useState } from 'react';
import type { EmailChangeDto } from '@nodstep/shared';
import { api, errorMessage } from '../api';
import { Centered } from '../App';

/**
 * Where the link sent to a new email address leads. It says whose address
 * changes to what, and changes it only when the person presses the button:
 * opening the link alone, as a mail scanner might, changes nothing. The
 * token is in the address's fragment, which the browser never sends to a
 * server.
 */
export function ConfirmEmailPage() {
  const token = new URLSearchParams(window.location.hash.slice(1)).get('token');
  const [change, setChange] = useState<EmailChangeDto | null>(null);
  const [done, setDone] = useState(false);
  const [error, setError] = useState(token ? '' : 'This link is incomplete. Copy the whole link from the email.');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!token) return;
    api<EmailChangeDto>('POST', '/api/auth/confirm-email/check', { token })
      .then(setChange)
      .catch((err) => setError(errorMessage(err)));
  }, [token]);

  const confirm = async () => {
    setBusy(true);
    setError('');
    try {
      await api('POST', '/api/auth/confirm-email', { token });
      // Out of the address bar, so the used link is not left in the browser's history.
      window.history.replaceState(null, '', window.location.pathname);
      setDone(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Centered>
      <h2>{done ? 'Your email address is changed' : 'Confirm your new email address'}</h2>
      {change && !done && (
        <>
          <p>
            Change the email address of {change.name}'s Nodstep account from {change.from} to <strong>{change.to}</strong>?
          </p>
          <p className="muted small">From then on, sign in with {change.to}. Your password stays the same.</p>
          <button className="primary" disabled={busy} onClick={() => void confirm()}>
            {busy ? 'Changing…' : 'Use ' + change.to}
          </button>
        </>
      )}
      {done && change && <p>From now on, sign in with {change.to}. We told {change.from} about the change.</p>}
      {token && !change && !error && <p className="muted">Checking the link…</p>}
      {error && <p className="error">{error}</p>}
      <p>
        <a href="/">Go to Nodstep</a>
      </p>
    </Centered>
  );
}
