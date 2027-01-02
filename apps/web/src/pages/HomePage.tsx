import { useEffect, useState } from 'react';
import {
  PASSWORD_MIN_LENGTH,
  permissionLines,
  roleLabel,
  NOTIFICATION_TEXT,
  notificationChannels,
  type MeDto,
  type MyNotificationsDto,
  type NotificationChannel,
  type NotificationEvent,
  type PersonalNotifications,
  type MyConnectorDto,
  type ChatLinkOwnerDto,
  type MyChatDto,
  type WorkflowSummaryDto,
} from '@nodstep/shared';
import { api, errorMessage, formatDate } from '../api';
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
        {' '}Direct manager: {me.managerName ?? 'none'}.
      </p>
      <EmailSection me={me} />
      <ChatLinkSection />
      <NotificationsSection />
      <SystemSignInsSection />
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

/**
 * Other systems you sign in to yourself, where a system admin allows it. Jobs
 * you request then act there as you, with your own permissions, instead of
 * with the shared account. The server's sign-in page sends you back here.
 */
function SystemSignInsSection() {
  const [systems, setSystems] = useState<MyConnectorDto[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [result] = useState(() => {
    const query = new URLSearchParams(window.location.search);
    const answer = { ok: query.get('signed_in'), failed: query.get('sign_in_failed') };
    if (answer.ok || answer.failed) window.history.replaceState(null, '', window.location.pathname + window.location.hash);
    return answer;
  });
  const load = () =>
    api<MyConnectorDto[]>('GET', '/api/me/connectors')
      .then(setSystems)
      .catch((err: unknown) => setError(errorMessage(err)));
  useEffect(() => {
    void load();
  }, []);

  if (!systems || (systems.length === 0 && !result.ok && !result.failed && !error)) return null;

  const signIn = async (system: MyConnectorDto) => {
    setBusy(true);
    setError('');
    try {
      // Leaves this page for the server's sign-in page; the server sends the browser back here when it is done.
      window.location.href = (await api<{ url: string }>('POST', '/api/me/connectors/' + system.connectorId + '/sign-in')).url;
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };
  const signOut = async (system: MyConnectorDto) => {
    const after = system.own?.kind === 'sign-in' && system.maySignIn ? ' You can sign in again at any time.' : '';
    if (!(await askConfirm('Sign out of ' + system.name + '? Jobs you request then stop acting there as you.' + after, { confirmLabel: 'Sign out' }))) return;
    setBusy(true);
    setError('');
    try {
      await api('DELETE', '/api/me/connectors/' + system.connectorId + '/sign-in');
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={'panel' + (result.ok || result.failed ? ' highlight' : '')}>
      <h2>Other systems</h2>
      <p className="muted small">
        Sign in to a system here, and the jobs you request act there as you, with what you may do there. Nodstep's rules and approvals still
        come first. You sign in on that system's own page: Nodstep never sees your password there.
      </p>
      {result.ok && <p className="callout note">Signed in to {result.ok}. Jobs you request now act there as you.</p>}
      {result.failed && <p className="error">{result.failed}</p>}
      {error && <p className="error">{error}</p>}
      {systems.length > 0 && (
        <table>
          <tbody>
            {systems.map((system) => (
              <tr key={system.connectorId}>
                <th scope="row">
                  {system.name} <span className="muted small">{system.url}</span>
                </th>
                <td>
                  {system.own === null
                    ? 'Not signed in.'
                    : system.own.kind === 'key'
                      ? 'A system admin gave you a key of your own here on ' + formatDate(system.own.at) + '. Signing in replaces it.'
                      : system.own.ended
                        ? 'Your sign-in has ended. Jobs that act here as you stop until you sign in again.'
                        : 'Signed in on ' + formatDate(system.own.at) + '.' + (system.own.renewsItself ? ' Nodstep keeps it renewed.' : ' It ends when the system says so; then sign in again.')}
                </td>
                <td className="actions">
                  {system.maySignIn && (
                    <button className={system.own?.kind === 'sign-in' && !system.own.ended ? '' : 'primary'} disabled={busy} onClick={() => void signIn(system)}>
                      {system.own?.kind === 'sign-in' ? 'Sign in again' : 'Sign in'}
                    </button>
                  )}
                  {system.own?.kind === 'sign-in' && (
                    <button disabled={busy} onClick={() => void signOut(system)}>
                      Sign out
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** The single-use token in a link from the bot in a chat app: /account#<channel id>=<token>, such as #slack=… */
const chatTokenInAddress = (channel: string): string => new URLSearchParams(window.location.hash.slice(1)).get(channel) ?? '';

/**
 * Which notifications you get, by email and in the company's chat app. Each starts as a system
 * admin set it for everyone; what you choose here wins, and "Default" follows
 * the company's choice, also when it changes later.
 */
function NotificationsSection() {
  const [data, setData] = useState<MyNotificationsDto | null>(null);
  const [mine, setMine] = useState<PersonalNotifications>({});
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<MyNotificationsDto>('GET', '/api/me/notifications')
      .then((got) => {
        setData(got);
        setMine(got.mine);
      })
      .catch((err: unknown) => setError(errorMessage(err)));
  }, []);
  if (!data) return error ? <p className="error">{error}</p> : null;

  // The chat app is offered only once Nodstep is connected to one.
  const chat = data.chat;
  const channels: NotificationChannel[] = chat ? ['email', 'chat'] : ['email'];
  const label = (channel: NotificationChannel): string => (channel === 'email' ? 'Email' : (chat?.name ?? 'Chat'));
  const choose = (event: NotificationEvent, channel: NotificationChannel, value: string) => {
    setNote('');
    setMine((m) => {
      const own = { ...m[event] };
      if (value === '') delete own[channel];
      else own[channel] = value === 'on';
      return { ...m, [event]: own };
    });
  };
  const save = async (next: PersonalNotifications) => {
    setBusy(true);
    setError('');
    setNote('');
    try {
      const saved = await api<MyNotificationsDto>('PUT', '/api/me/notifications', next);
      setData(saved);
      setMine(saved.mine);
      setNote('Saved.');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  const own = data.events.some((e) => Object.keys(mine[e] ?? {}).length > 0);
  const nowhere = data.events.filter((e) => {
    const where = notificationChannels(data.company, mine, e);
    return !where.email && !(where.chat && chat?.linked);
  });

  return (
    <section className="panel">
      <h2>Notifications</h2>
      <p className="muted small">
        What Nodstep tells you of on its own. "Default" is what a system admin set for everyone, and follows it if they change it.{' '}
        {chat
          ? chat.linked
            ? 'Where both are on, you are told in ' + chat.name + '; where only one is, only that one is used.'
            : 'You have not linked ' + chat.name + ', so you are told by email only.'
          : ''}
      </p>
      <table>
        <thead>
          <tr>
            <th>Notification</th>
            {channels.map((c) => (
              <th key={c}>{label(c)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.events.map((event) => (
            <tr key={event}>
              <td>
                {NOTIFICATION_TEXT[event].label}
                <div className="muted small">{NOTIFICATION_TEXT[event].about}</div>
              </td>
              {channels.map((channel) => {
                const chosen = mine[event]?.[channel];
                return (
                  <td key={channel}>
                    <select
                      aria-label={NOTIFICATION_TEXT[event].label + ', ' + label(channel)}
                      value={chosen === undefined ? '' : chosen ? 'on' : 'off'}
                      onChange={(e) => choose(event, channel, e.target.value)}
                    >
                      <option value="">Default ({data.company[event][channel] ? 'on' : 'off'})</option>
                      <option value="on">On</option>
                      <option value="off">Off</option>
                    </select>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {nowhere.length > 0 && (
        <p className="muted small">
          You will not be told of: {nowhere.map((e) => NOTIFICATION_TEXT[e].label.toLowerCase()).join(', ')}.
          {nowhere.includes('waiting') && ' Anything waiting for you is still in your Inbox in Nodstep.'}
        </p>
      )}
      {error && <p className="error">{error}</p>}
      {note && <p className="callout note">{note}</p>}
      <div className="actions">
        <button className="primary" disabled={busy} onClick={() => void save(mine)}>
          Save
        </button>
        {own && (
          <button disabled={busy} onClick={() => void save({})}>
            Use the defaults
          </button>
        )}
      </div>
    </section>
  );
}

/**
 * Your account in the company's chat app, as Nodstep knows it. Arriving from
 * the bot's link shows whose account it is and asks before linking it: the
 * link alone links nothing.
 */
function ChatLinkSection() {
  const [mine, setMine] = useState<MyChatDto | null>(null);
  const [token, setToken] = useState('');
  const [owner, setOwner] = useState<ChatLinkOwnerDto | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<MyChatDto>('GET', '/api/me/chat')
      .then((got) => {
        setMine(got);
        const given = got.channel ? chatTokenInAddress(got.channel.id) : '';
        if (!given) return;
        // Out of the address bar, so it is not left in the browser's history or copied along with the address.
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
        setToken(given);
      })
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    if (!token) return;
    api<ChatLinkOwnerDto>('POST', '/api/me/chat/link/check', { token })
      .then(setOwner)
      .catch((err) => {
        setError(errorMessage(err));
        setToken('');
      });
  }, [token]);

  if (!mine?.channel) return null;
  const name = mine.channel.name;
  const workspace = mine.workspace ? ' (' + mine.workspace + ')' : '';

  return (
    <section className={'panel' + (owner ? ' highlight' : '')}>
      <h2>{name}</h2>
      {owner ? (
        <>
          <p>
            Link the {name} account <strong>{owner.name}</strong>
            {owner.workspace ? ' in ' + owner.workspace : ''} to your Nodstep account?
          </p>
          <p className="muted small">
            Messages from that {name} account will then count as yours: it can start jobs and answer approvals as you. Go on only if you asked
            the Nodstep bot for this link yourself, just now.{mine.linkedAs ? ' It replaces the ' + name + ' account linked now, ' + mine.linkedAs + '.' : ''}
          </p>
        </>
      ) : mine.linkedAs ? (
        <p>
          Linked to the {name} account <strong>{mine.linkedAs}</strong>
          {workspace}. Send the Nodstep bot a direct message there.
        </p>
      ) : (
        <p>
          Not linked. To link your {name} account, send the Nodstep bot a direct message in {name}
          {workspace}. It answers with a link to open here.
        </p>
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
                  setMine(await api<MyChatDto>('POST', '/api/me/chat/link', { token }));
                  setNote('Linked. The bot says so in ' + name + ' too.');
                } catch (err) {
                  setError(errorMessage(err));
                } finally {
                  setOwner(null);
                  setToken('');
                  setBusy(false);
                }
              }}
            >
              {busy ? 'Linking…' : 'Link this ' + name + ' account'}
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
              if (!(await askConfirm('Unlink your ' + name + ' account? Nodstep stops acting on messages from it until you link it again.', { confirmLabel: 'Unlink' }))) return;
              setError('');
              setNote('');
              try {
                setMine(await api<MyChatDto>('DELETE', '/api/me/chat'));
                setNote('Unlinked.');
              } catch (err) {
                setError(errorMessage(err));
              }
            }}
          >
            Unlink {name}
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
