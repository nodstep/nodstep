import { useEffect, useState } from 'react';
import {
  PASSWORD_MIN_LENGTH,
  permissionLines,
  roleLabel,
  type MeDto,
  type MySlackDto,
  type SlackLinkOwnerDto,
  type WorkflowSummaryDto,
} from '@nodstep/shared';
import { api, errorMessage } from '../api';
import { askConfirm } from '../confirm';

export function HomePage({ me }: { me: MeDto }) {
  const [names, setNames] = useState<Record<string, string>>({});
  useEffect(() => {
    api<WorkflowSummaryDto[]>('GET', '/api/workflows')
      .then((list) => setNames(Object.fromEntries(list.map((w) => [w.id, w.name]))))
      .catch(() => undefined);
  }, []);
  const rows = permissionLines(me.permissions, 'you', names);
  return (
    <>
      <h1>{me.user.name}</h1>
      <p className="muted">
        Signed in as {me.user.email}. {me.user.isAdmin ? 'System admin. ' : ''}Groups: {me.user.roles.map((r) => roleLabel(r.name)).join(', ') || 'none'}.
        {' '}Manager: {me.managerName ?? 'none'}.
      </p>
      <EmailSection me={me} />
      <SlackLinkSection />
      <PasswordSection hasPassword={me.hasPassword} />
      <h2>What you can do</h2>
      <table>
        <tbody>
          {rows.map(([label, value]) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td>{value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

/** The single-use token in a link from the Slack bot: /account#slack=<token>. */
const slackTokenInAddress = (): string => new URLSearchParams(window.location.hash.slice(1)).get('slack') ?? '';

/**
 * Your Slack account, as Nodstep knows it. Arriving from the bot's link
 * shows whose Slack account it is and asks before linking it: the link alone
 * links nothing.
 */
function SlackLinkSection() {
  const [mine, setMine] = useState<MySlackDto | null>(null);
  const [token, setToken] = useState(slackTokenInAddress);
  const [owner, setOwner] = useState<SlackLinkOwnerDto | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<MySlackDto>('GET', '/api/me/slack')
      .then(setMine)
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    if (!token) return;
    // Out of the address bar, so it is not left in the browser's history or copied along with the address.
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    api<SlackLinkOwnerDto>('POST', '/api/me/slack/link/check', { token })
      .then(setOwner)
      .catch((err) => {
        setError(errorMessage(err));
        setToken('');
      });
  }, [token]);

  if (!mine || (!mine.available && !mine.linkedAs && !token && !error)) return null;
  const workspace = mine.teamName ? ' (' + mine.teamName + ')' : '';

  return (
    <section className={'panel' + (owner ? ' highlight' : '')}>
      <h2>Slack</h2>
      {owner ? (
        <>
          <p>
            Link the Slack account <strong>{owner.slackName}</strong>
            {owner.teamName ? ' in ' + owner.teamName : ''} to your Nodstep account?
          </p>
          <p className="muted small">
            Messages from that Slack account will then count as yours: it can start jobs and answer approvals as you. Go on only if you asked
            the Nodstep bot for this link yourself, just now.{mine.linkedAs ? ' It replaces the Slack account linked now, ' + mine.linkedAs + '.' : ''}
          </p>
        </>
      ) : mine.linkedAs ? (
        <p>
          Linked to the Slack account <strong>{mine.linkedAs}</strong>
          {workspace}. Send the Nodstep bot a direct message there.
        </p>
      ) : (
        <p>Not linked. To link your Slack account, send the Nodstep bot a direct message in Slack{workspace}. It answers with a link to open here.</p>
      )}
      {error && <p className="error">{error}</p>}
      {note && <p className="callout note">{note}</p>}
      <div className="actions">
        {owner && (
          <>
            <button
              className="primary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError('');
                try {
                  setMine(await api<MySlackDto>('POST', '/api/me/slack/link', { token }));
                  setNote('Linked. The bot says so in Slack too.');
                } catch (err) {
                  setError(errorMessage(err));
                } finally {
                  setOwner(null);
                  setToken('');
                  setBusy(false);
                }
              }}
            >
              {busy ? 'Linking…' : 'Link this Slack account'}
            </button>
            <button
              disabled={busy}
              onClick={() => {
                setOwner(null);
                setToken('');
              }}
            >
              Not now
            </button>
          </>
        )}
        {!owner && mine.linkedAs && (
          <button
            disabled={busy}
            onClick={async () => {
              if (!(await askConfirm('Unlink your Slack account? Nodstep stops acting on messages from it until you link it again.', { confirmLabel: 'Unlink' }))) return;
              setError('');
              setNote('');
              try {
                setMine(await api<MySlackDto>('DELETE', '/api/me/slack'));
                setNote('Unlinked.');
              } catch (err) {
                setError(errorMessage(err));
              }
            }}
          >
            Unlink Slack
          </button>
        )}
      </div>
    </section>
  );
}

/**
 * Change your own email address. The new address gets a link, and the
 * address changes only once it is opened there.
 */
function EmailSection({ me }: { me: MeDto }) {
  const [pending, setPending] = useState(me.pendingEmail);
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [current, setCurrent] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  return (
    <form
      className="panel"
      onSubmit={async (e) => {
        e.preventDefault();
        setError('');
        setBusy(true);
        try {
          const res = await api<{ pendingEmail: string }>('POST', '/api/me/email', { email, ...(me.hasPassword ? { current } : {}) });
          setPending(res.pendingEmail);
          setOpen(false);
          setEmail('');
          setCurrent('');
        } catch (err) {
          setError(errorMessage(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2>Email address</h2>
      <p>
        <strong>{me.user.email}</strong>. You sign in with it, and emails to the AI count as yours when they come from it.
      </p>
      {pending && (
        <p className="callout note">
          Waiting for you to confirm <strong>{pending}</strong>: open the link we emailed to it. Until then your address stays {me.user.email}.
        </p>
      )}
      {open && (
        <div className="grid">
          <label>
            New email address
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" required autoFocus />
          </label>
          {me.hasPassword && (
            <label>
              Current password
              <input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required />
            </label>
          )}
        </div>
      )}
      {error && <p className="error">{error}</p>}
      <div className="actions">
        {open ? (
          <>
            <button className="primary" disabled={busy}>
              {busy ? 'Sending…' : 'Send a link to confirm it'}
            </button>
            <button type="button" disabled={busy} onClick={() => (setOpen(false), setError(''))}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <button type="button" onClick={() => setOpen(true)}>
              Change email address
            </button>
            {pending && (
              <button
                type="button"
                onClick={async () => {
                  setError('');
                  try {
                    await api('DELETE', '/api/me/email');
                    setPending(null);
                  } catch (err) {
                    setError(errorMessage(err));
                  }
                }}
              >
                Cancel this change
              </button>
            )}
          </>
        )}
      </div>
    </form>
  );
}

/** Change your own password. Other places you are signed in are signed out. */
function PasswordSection({ hasPassword }: { hasPassword: boolean }) {
  const [current, setCurrent] = useState('');
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [has, setHas] = useState(hasPassword);

  return (
    <form
      className="panel"
      onSubmit={async (e) => {
        e.preventDefault();
        setError('');
        setNote('');
        if (password !== again) return setError('The two new passwords are not the same.');
        setBusy(true);
        try {
          await api('PUT', '/api/me/password', { password, ...(has ? { current } : {}) });
          setHas(true);
          setCurrent('');
          setPassword('');
          setAgain('');
          setNote('Your password is changed. Anywhere else you were signed in, you are now signed out.');
        } catch (err) {
          setError(errorMessage(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2>{has ? 'Change your password' : 'Choose a password'}</h2>
      <div className="grid">
        {has && (
          <label>
            Current password
            <input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required />
          </label>
        )}
        <label>
          New password
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={PASSWORD_MIN_LENGTH} autoComplete="new-password" required />
        </label>
        <label>
          The same password again
          <input type="password" value={again} onChange={(e) => setAgain(e.target.value)} minLength={PASSWORD_MIN_LENGTH} autoComplete="new-password" required />
        </label>
      </div>
      <p className="muted small">At least {PASSWORD_MIN_LENGTH} characters.</p>
      {error && <p className="error">{error}</p>}
      {note && <p className="callout note">{note}</p>}
      <div className="actions">
        <button className="primary" disabled={busy}>
          {busy ? 'Saving…' : 'Save password'}
        </button>
      </div>
    </form>
  );
}
