import { useCallback, useEffect, useState } from 'react';
import type { EmailSettingsDto, MailTestResult } from '@nodstep/shared';
import { api, errorMessage } from '../api';
import { askConfirm } from '../confirm';
import { goOnLabel, type InstallerStep } from '../installer';

type Security = 'tls' | 'starttls' | 'auto' | 'none';

/**
 * For mail providers we know: the name their receiving server writes into
 * each message, by incoming server. It depends only on where the AI mailbox
 * lives, so it can be filled in for the admin.
 */
const CHECKING_SERVER: Record<string, string> = {
  'imap.gmail.com': 'mx.google.com',
  'imap.googlemail.com': 'mx.google.com',
};

/** What the form holds. Numbers stay text while they are being typed. */
interface Form {
  address: string;
  displayName: string;
  domains: string;
  addresses: string;
  authservId: string;
  senderCheck: 'nodstep' | 'server';
  outsideEmail: boolean;
  reads: boolean;
  inHost: string;
  inPort: string;
  inSecure: boolean;
  inUser: string;
  inPassword: string;
  inFolder: string;
  sends: boolean;
  outHost: string;
  outPort: string;
  outSecurity: Security;
  outUser: string;
  outPassword: string;
}

const toForm = (s: EmailSettingsDto): Form => ({
  // A new installation has a placeholder address. Show an empty field instead of something to delete.
  address: s.source === 'environment' && s.address.endsWith('@localhost') ? '' : s.address,
  displayName: s.displayName,
  domains: s.domains.join(', '),
  addresses: s.addresses.join(', '),
  authservId: s.authservId,
  senderCheck: s.senderCheck,
  outsideEmail: s.outsideEmail,
  reads: s.incoming !== null,
  inHost: s.incoming?.host ?? '',
  inPort: String(s.incoming?.port ?? 993),
  inSecure: s.incoming?.secure ?? true,
  inUser: s.incoming?.username ?? '',
  inPassword: '',
  inFolder: s.incoming?.folder ?? 'INBOX',
  sends: s.outgoing !== null,
  outHost: s.outgoing?.host ?? '',
  outPort: String(s.outgoing?.port ?? 587),
  outSecurity: s.outgoing?.security ?? 'starttls',
  outUser: s.outgoing?.username ?? '',
  outPassword: '',
});

const incomingOf = (f: Form) => ({
  host: f.inHost,
  port: Number(f.inPort),
  secure: f.inSecure,
  username: f.inUser || f.address,
  folder: f.inFolder,
  ...(f.inPassword ? { password: f.inPassword } : {}),
});
const outgoingOf = (f: Form) => ({
  host: f.outHost,
  port: Number(f.outPort),
  security: f.outSecurity,
  username: f.outUser,
  ...(f.outPassword ? { password: f.outPassword } : {}),
});

/** The AI mailbox: its address, how it is read and sent from, and who may write to it. System administration. */
export function EmailSettingsPage({
  onSaved,
  setUp,
}: {
  onSaved?: (kind: 'saved' | 'cleared') => void;
  /** In the installer, on a step already set up: the button goes on, saving only if something changed. */
  setUp?: InstallerStep;
} = {}) {
  const [saved, setSaved] = useState<EmailSettingsDto | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [tested, setTested] = useState<{ incoming?: MailTestResult; outgoing?: MailTestResult }>({});

  const show = useCallback((settings: EmailSettingsDto) => {
    setSaved(settings);
    setForm(toForm(settings));
    setTested({});
  }, []);
  useEffect(() => {
    api<EmailSettingsDto>('GET', '/api/email-settings')
      .then(show)
      .catch((err) => setError(errorMessage(err)));
  }, [show]);

  // Leaving with unsaved changes loses them, passwords included. The browser asks first.
  const dirty = form !== null && saved !== null && JSON.stringify(form) !== JSON.stringify(toForm(saved));
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  if (!form || !saved) return error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>;
  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm({ ...form, [key]: value });
  const text = (key: keyof Form) => ({ value: form[key] as string, onChange: (e: React.ChangeEvent<HTMLInputElement>) => set(key, e.target.value as never) });

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError('');
    setNote('');
    try {
      await action();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    if (setUp && !dirty) return onSaved?.('saved');
    void run(async () => {
      // Changed mail servers are tried first, so a mistyped name is caught here rather than when a job sends its first email.
      const before = toForm(saved);
      const changed = (part: (f: Form) => unknown) => JSON.stringify(part(form)) !== JSON.stringify(part(before));
      const now: typeof tested = {};
      if (form.reads && changed(incomingOf)) now.incoming = await tryIt('/api/email-settings/test-incoming', incomingOf(form));
      if (form.sends && changed(outgoingOf)) {
        now.outgoing = await tryIt('/api/email-settings/test-outgoing', { address: form.address, displayName: form.displayName, outgoing: outgoingOf(form) });
      }
      setTested(now);
      const failed = [now.incoming?.ok === false && 'Reading the mailbox: ' + now.incoming.error, now.outgoing?.ok === false && 'Sending email: ' + now.outgoing.error].filter(Boolean);
      if (failed.length && !(await askConfirm('These settings did not work when tried:\n\n' + failed.join('\n\n') + '\n\nSave them anyway?', { confirmLabel: 'Save anyway' }))) {
        setError('Not saved. ' + failed.join(' '));
        return;
      }
      show(
        await api<EmailSettingsDto>('PUT', '/api/email-settings', {
          address: form.address,
          displayName: form.displayName,
          domains: form.domains.split(/[\s,;]+/).filter(Boolean),
          addresses: form.addresses.split(/[\s,;]+/).filter(Boolean),
          senderCheck: form.senderCheck,
          authservId: form.senderCheck === 'server' ? form.authservId : '',
          outsideEmail: form.outsideEmail,
          incoming: form.reads ? incomingOf(form) : null,
          outgoing: form.sends ? outgoingOf(form) : null,
        }),
      );
      setNote('Saved. These settings apply on this page straight away, and to incoming mail and running jobs within a minute.');
      onSaved?.('saved');
    });
  };
  // A test's result, a refusal of what was typed included, is shown next to its own button.
  const tryIt = (path: string, body: unknown) => api<MailTestResult>('POST', path, body).catch((err): MailTestResult => ({ ok: false, error: errorMessage(err) }));
  const testIncoming = () =>
    run(async () => setTested({ ...tested, incoming: await tryIt('/api/email-settings/test-incoming', incomingOf(form)) }));
  const testOutgoing = () =>
    run(async () =>
      setTested({
        ...tested,
        // Without an AI mailbox address yet, the server sends from its default sender.
        outgoing: await tryIt('/api/email-settings/test-outgoing', { address: form.address, displayName: form.displayName, outgoing: outgoingOf(form) }),
      }),
    );
  const catcher = saved.mailCatcher;
  const isCatcher = form.sends && catcher !== null && form.outHost.trim().toLowerCase() === catcher.host.toLowerCase() && Number(form.outPort) === catcher.port;
  const reset = async () => {
    if (!(await askConfirm('Clear the saved email settings? The mailbox passwords stored here will be deleted, and email goes back to how it was before this was set up. This cannot be undone.', { confirmLabel: 'Clear' }))) return;
    void run(async () => {
      show(await api<EmailSettingsDto>('DELETE', '/api/email-settings'));
      setNote('Cleared.');
      onSaved?.('cleared');
    });
  };

  const keep = (has: boolean | undefined) => (has ? 'Leave empty to keep the current password' : '');
  const expected = CHECKING_SERVER[form.inHost.trim().toLowerCase()];

  return (
    <form onSubmit={save}>
      <h2 className="section-title">Email</h2>
      <p className="muted">
        Staff send their requests to one address, the AI mailbox, and Nodstep answers from it. Set that mailbox up here.{' '}
        {saved.source === 'environment' && (saved.incoming || saved.outgoing) ? "These settings come from the server's configuration file. Saving here replaces them." : ''}
      </p>
      {!saved.canStorePasswords && (
        <p className="error">
          Passwords cannot be saved yet: the server could not create its encryption key. Ask whoever runs the server to make its data folder writable.
        </p>
      )}

      <section className="panel">
        <h2>The AI mailbox</h2>
        <div className="grid">
          <label>
            Address
            <input type="email" placeholder="ai@example.com" required {...text('address')} />
          </label>
          <label>
            Name shown to recipients
            <input placeholder="Nodstep" required {...text('displayName')} />
          </label>
        </div>
      </section>

      <section className="panel">
        <h2>Who may write to it</h2>
        <div className="stack">
          <p className="muted small">
            Only people you have added under Users can give the AI instructions by email, and only from an address allowed here. Mail from
            anyone else is quarantined: it starts nothing, and you can see it under Received email.
          </p>
          <label>
            Your company's email domains
            <input placeholder="example.com, example.com.hk" {...text('domains')} />
          </label>
          <p className="muted small">
            If your company has its own email domain, give it here: everyone in it who is also a user may write to the AI, and addresses in it
            count as inside the company. Leave empty if your company uses addresses from a public service such as Gmail. Never put gmail.com
            here: it would make every Gmail address in the world count as inside your company.
          </p>
          <label>
            Other addresses that may write to the AI
            <input placeholder="mei.lee@gmail.com, sam.work@outlook.com" {...text('addresses')} />
          </label>
          <p className="muted small">
            Single addresses outside those domains, for example a Gmail address a colleague uses for work. Each must also be a user. Separate
            several with commas. If Nodstep reads this mailbox, fill in at least one of these two fields.
          </p>
        </div>
      </section>

      <section className="panel">
        <h2>Reading the mailbox</h2>
        <label className="check">
          <input type="checkbox" checked={form.reads} onChange={(e) => set('reads', e.target.checked)} /> Read requests that arrive in this mailbox
        </label>
        {form.reads && (
          <div className="stack">
            <p className="muted small">
              Only email that arrives after the mailbox is first connected is read. Email already in it is left alone, and nothing in the
              mailbox is marked as read, moved or deleted.
            </p>
            <div className="grid">
              <label>
                Incoming mail server (IMAP)
                <input
                  placeholder="imap.example.com"
                  required
                  value={form.inHost}
                  onChange={(e) => {
                    // For a provider we know, the checking server's name is filled in, unless one was typed already.
                    const known = CHECKING_SERVER[e.target.value.trim().toLowerCase()];
                    setForm({ ...form, inHost: e.target.value, authservId: known && !form.authservId ? known : form.authservId });
                  }}
                />
              </label>
              <label>
                Port
                <input type="number" min={1} max={65535} required {...text('inPort')} />
              </label>
              <label>
                Folder
                <input required {...text('inFolder')} />
              </label>
            </div>
            <div className="grid">
              <label>
                User name (if not the address)
                <input autoComplete="off" {...text('inUser')} />
              </label>
              <label>
                Password
                <input type="password" autoComplete="new-password" placeholder={keep(saved.incoming?.hasPassword)} required={!saved.incoming?.hasPassword} {...text('inPassword')} />
              </label>
            </div>
            <label className="check">
              <input type="checkbox" checked={form.inSecure} onChange={(e) => set('inSecure', e.target.checked)} /> Encrypted connection (TLS). Turn off only for a
              test server.
            </label>
            <label>
              Who checks that a sender is genuine?
              <select value={form.senderCheck} onChange={(e) => set('senderCheck', e.target.value as Form['senderCheck'])}>
                <option value="nodstep">Nodstep checks</option>
                <option value="server">My mail server checks</option>
              </select>
            </label>
            {form.senderCheck === 'nodstep' ? (
              <>
                <p className="muted small">
                  Anyone can write a colleague's address on an email, so each email must be shown to be genuine before Nodstep acts on it.
                  Nodstep checks the signature that the sender's own mail system puts on every email (DKIM). This works with any mailbox. An
                  email without a valid signature from the sender's own domain is quarantined, so your company's mail system must sign its
                  email, as Google Workspace and Microsoft 365 do once DKIM is turned on for your domain.
                </p>
                <p className="muted small">
                  Some mail services sign who an email is from but not who it was sent to, or not its subject. Such an email could be one
                  written to someone else and passed on to the AI, or an old one sent again, so Nodstep first emails the sender a link to
                  confirm it, and acts on it only once they do.
                </p>
              </>
            ) : (
              <>
                <label>
                  Name of the mail server that checks this mailbox's incoming mail
                  <input placeholder="mx.google.com" required {...text('authservId')} />
                </label>
                {expected && form.authservId.trim() !== expected && (
                  <p className="error">
                    For a Gmail mailbox this is {expected}.{' '}
                    <button type="button" className="link" onClick={() => set('authservId', expected)}>
                      Use {expected}
                    </button>
                  </p>
                )}
                <p className="muted small">
                  This is about the AI mailbox itself, not about the people who write to it. The mail service that receives this mailbox's mail
                  checks who really sent each message and notes the result in the message. Nodstep trusts that note only from the server named
                  here, so a forged sender cannot get through. For Gmail and Google Workspace it is mx.google.com. For another service, open a
                  message this mailbox received, view its full headers ("Show original" in Gmail, "View source" elsewhere), and copy the first
                  word after "Authentication-Results:". If the messages have no such line, choose "Nodstep checks" instead.
                </p>
                <p className="muted small">
                  A genuine email that someone else sends on to this mailbox is not a request. So an email that did not come straight from
                  the sender's own mail system, and whose signature does not cover who it was sent to, is first confirmed by its sender, by a
                  link Nodstep emails them.
                </p>
              </>
            )}
            <p className="muted small">
              Give the AI its mailbox outside the mail organisation of the people who write to it: at another mail service, under another
              domain. Many mail services neither sign nor check an email between two mailboxes of one organisation, so such an email
              cannot be shown to be genuine. An email that travels from one mail service to another is signed and checked on the way. With
              "My mail server checks", it is then acted on at once, without asking its sender to confirm it.
            </p>
            <div className="actions">
              <button type="button" disabled={busy} onClick={() => void testIncoming()}>
                Test reading
              </button>
            </div>
            {tested.incoming &&
              (tested.incoming.ok ? (
                <p className="callout note">Connected. The folder holds {tested.incoming.messages} {tested.incoming.messages === 1 ? 'message' : 'messages'}.</p>
              ) : (
                <p className="error">Could not open the mailbox: {tested.incoming.error}</p>
              ))}
          </div>
        )}
        {!form.reads && <p className="muted small">While this is off, people can only start requests in Nodstep itself (Ask the AI, or New job under Jobs), or through a trigger.</p>}
      </section>

      <section className="panel">
        <h2>Sending email</h2>
        <label className="check">
          <input type="checkbox" checked={form.sends} onChange={(e) => set('sends', e.target.checked)} /> Send email through a mail server
        </label>
        {form.sends && (
          <div className="stack">
            <div className="grid">
              <label>
                Outgoing mail server (SMTP)
                <input placeholder="smtp.example.com" required {...text('outHost')} />
              </label>
              <label>
                Port
                <input type="number" min={1} max={65535} required {...text('outPort')} />
              </label>
              <label>
                Encryption
                <select value={form.outSecurity} onChange={(e) => set('outSecurity', e.target.value as Security)}>
                  <option value="starttls">STARTTLS (usually port 587)</option>
                  <option value="tls">TLS from the start (usually port 465)</option>
                  <option value="auto">Encrypted if the server offers it</option>
                  <option value="none">None (test servers only)</option>
                </select>
              </label>
            </div>
            <div className="grid">
              <label>
                User name (empty if the server needs none)
                <input autoComplete="off" {...text('outUser')} />
              </label>
              <label>
                Password
                <input type="password" autoComplete="new-password" placeholder={keep(saved.outgoing?.hasPassword)} {...text('outPassword')} />
              </label>
            </div>
            {isCatcher && (
              <p className="callout note small">
                This is the built-in mail catcher, for trying Nodstep. It keeps every email instead of delivering it, so you can read invitations,
                approvals and results{' '}
                {catcher.url ? (
                  <>
                    at{' '}
                    <a href={catcher.url} target="_blank" rel="noreferrer">
                      {catcher.url}
                    </a>
                  </>
                ) : (
                  'in it'
                )}
                . To reach people's real mailboxes, enter your company's mail server here instead.
              </p>
            )}
            <div className="actions">
              <button type="button" disabled={busy} onClick={() => void testOutgoing()}>
                Send me a test message
              </button>
            </div>
            {tested.outgoing &&
              (tested.outgoing.ok ? (
                <p className="callout note">Sent a test message to {tested.outgoing.sentTo}. {isCatcher ? 'Look for it in the mail catcher.' : 'Check that it arrives.'}</p>
              ) : (
                <p className="error">Could not send: {tested.outgoing.error}</p>
              ))}
          </div>
        )}
        {!form.sends && (
          <p className="muted small">While this is off, nothing is sent: invitations, password links, approvals and replies are only written to the server's log.</p>
        )}
        <label className="check spaced">
          <input type="checkbox" checked={form.outsideEmail} onChange={(e) => set('outsideEmail', e.target.checked)} /> Allow Nodstep to email people
          outside the company, such as customers and suppliers
        </label>
        {form.outsideEmail ? (
          <p className="callout note small">
            Workflows can now email customers and suppliers from the AI address, after a person approves the step before each email, unless a rule on the Rules page lets it run on its own. Turn this on only if your
            company wants the AI address to write to them directly.
          </p>
        ) : (
          <p className="muted small">
            Recommended: leave this off. Nodstep then emails only users and your company's addresses, whatever a workflow says. A step that tries to email anyone
            else stops with a note, and staff send such emails from their own mailbox.
          </p>
        )}
      </section>

      {error && <p className="error">{error}</p>}
      {note && <p className="callout note">{note}</p>}
      <div className="actions">
        <button className="primary" disabled={busy}>
          {busy ? 'Working…' : setUp ? goOnLabel(setUp, dirty) : 'Save email settings'}
        </button>
        {dirty && !busy && <span className="muted small">You have changes that are not saved yet.</span>}
        {saved.source === 'saved' && (
          <button type="button" disabled={busy} onClick={reset}>
            Clear the email settings
          </button>
        )}
      </div>
    </form>
  );
}
