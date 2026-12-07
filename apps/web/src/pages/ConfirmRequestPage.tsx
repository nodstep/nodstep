import { useEffect, useState } from 'react';
import type { EmailConfirmationDto } from '@nodstep/shared';
import { api, errorMessage } from '../api';
import { Centered } from '../App';

/**
 * Where the link in a request to confirm an email to the AI leads. Some mail
 * services sign who an email is from but not who it was sent to, so Nodstep
 * asks the sender whether they really wrote it to the AI. The page shows the
 * email and confirms only when the button is pressed: opening the link alone,
 * as a mail scanner might, does nothing. The token is in the address's
 * fragment, which the browser never sends to a server.
 */
export function ConfirmRequestPage() {
  const token = new URLSearchParams(window.location.hash.slice(1)).get('token');
  const [email, setEmail] = useState<EmailConfirmationDto | null>(null);
  const [error, setError] = useState(token ? '' : 'This link is incomplete. Copy the whole link from the email.');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!token) return;
    api<EmailConfirmationDto>('POST', '/api/auth/confirm-request/check', { token })
      .then(setEmail)
      .catch((err) => setError(errorMessage(err)));
  }, [token]);

  const confirm = async () => {
    setBusy(true);
    setError('');
    try {
      setEmail(await api<EmailConfirmationDto>('POST', '/api/auth/confirm-request', { token }));
      // Out of the address bar, so the used link is not left in the browser's history.
      window.history.replaceState(null, '', window.location.pathname);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const done = email?.status === 'confirmed';
  return (
    <Centered>
      <h2>{done ? 'Your email is confirmed' : 'Did you send this email to the AI?'}</h2>
      {email && (
        <div className="stack">
          <dl className="kv">
            <div>
              <dt>From</dt>
              <dd>{email.from}</dd>
            </div>
            <div>
              <dt>Subject</dt>
              <dd>{email.subject || '(no subject)'}</dd>
            </div>
            <div>
              <dt>Received</dt>
              <dd>{new Date(email.receivedAt).toLocaleString()}</dd>
            </div>
          </dl>
          {email.excerpt && <p className="prewrap muted">{email.excerpt}</p>}
          {done ? (
            <p>The AI is handling it now and will answer you by email, as it does with any request.</p>
          ) : (
            <>
              <p className="muted small">
                Your email service signs who an email is from, but not everything else Nodstep goes by: who it was sent to, its subject
                and its Message-ID. So Nodstep has not acted on this email yet: it could be one you wrote to someone else, who then passed
                it on to the AI, or an old one sent again. If you did not send it to the AI, close this page and nothing will happen.
              </p>
              <button className="primary" disabled={busy} onClick={() => void confirm()}>
                {busy ? 'Confirming…' : 'Yes, I sent it to the AI'}
              </button>
            </>
          )}
        </div>
      )}
      {token && !email && !error && <p className="muted">Checking the link…</p>}
      {error && <p className="error">{error}</p>}
      <p>
        <a href="/">Go to Nodstep</a>
      </p>
    </Centered>
  );
}
