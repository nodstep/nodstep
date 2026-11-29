import { useCallback, useEffect, useState } from 'react';
import type { MailboxDto } from '@nodstep/shared';
import { api, errorMessage, formatDate } from '../api';
import { askConfirm } from '../confirm';

/** Shared mailboxes the platform reads, such as sales@. System administration. */
export function MailboxesPage() {
  const [mailboxes, setMailboxes] = useState<MailboxDto[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setMailboxes(await api<MailboxDto[]>('GET', '/api/mailboxes'));
      setError('');
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <>
      <div className="row">
        <h1>Shared mailboxes</h1>
        <button className="primary" onClick={() => setAdding(true)}>
          Add a shared mailbox
        </button>
      </div>
      <p className="muted">
        A shared mailbox is an address customers or suppliers write to, such as sales@. Nodstep only reads it: it never marks a
        message as read, moves it, deletes it or answers it. Outside mail cannot instruct the AI. A person who edits workflows chooses,
        on the workflow's page under Schedules, events and shared mailboxes, which workflow each new message starts. Each such link
        is called a trigger.
      </p>
      {error && <p className="error">{error}</p>}
      {adding && <NewMailbox onClose={() => setAdding(false)} onSaved={load} />}
      {mailboxes?.length === 0 && !adding && <p className="muted">No shared mailboxes yet.</p>}
      {mailboxes?.map((mailbox) => <Mailbox key={mailbox.id} mailbox={mailbox} onChange={load} />)}
    </>
  );
}

function Mailbox({ mailbox, onChange }: { mailbox: MailboxDto; onChange: () => Promise<void> }) {
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [password, setPassword] = useState<string | null>(null);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    setNote('');
    try {
      await action();
      await onChange();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const test = () =>
    run(async () => {
      const result = await api<{ ok: boolean; messages?: number; error?: string }>('POST', '/api/mailboxes/' + mailbox.id + '/test');
      if (!result.ok) throw new Error('Could not open the mailbox: ' + (result.error ?? 'unknown error'));
      setNote('Connected. The folder holds ' + result.messages + (result.messages === 1 ? ' message.' : ' messages.'));
    });

  return (
    <section className="panel">
      <p className="eyebrow">
        {mailbox.address} · {mailbox.host}:{mailbox.port} · {mailbox.folder}
      </p>
      <div className="row">
        <h2>
          {mailbox.name}{' '}
          <span className={'badge ' + (mailbox.status === 'active' ? 'active' : 'disabled')}>{mailbox.status === 'active' ? 'Active' : 'Disabled'}</span>
        </h2>
        <div className="actions">
          <button disabled={busy} onClick={() => void test()}>
            Test the connection
          </button>
          <button disabled={busy} onClick={() => setPassword('')}>
            Replace password
          </button>
          <button
            disabled={busy}
            onClick={() => void run(() => api('PATCH', '/api/mailboxes/' + mailbox.id, { status: mailbox.status === 'active' ? 'disabled' : 'active' }))}
          >
            {mailbox.status === 'active' ? 'Disable' : 'Enable'}
          </button>
          <button
            disabled={busy}
            onClick={async () => {
              const warning = mailbox.triggers ? ' Its ' + mailbox.triggers + (mailbox.triggers === 1 ? ' trigger' : ' triggers') + ' will be removed too, so no workflow starts from its mail.' : '';
              if (await askConfirm('Remove this shared mailbox?' + warning + ' Jobs already started are kept.', { confirmLabel: 'Remove' })) void run(() => api('DELETE', '/api/mailboxes/' + mailbox.id));
            }}
          >
            Remove
          </button>
        </div>
      </div>
      <p className="muted">
        Signs in as {mailbox.username} (password stored encrypted; never shown again) · starts at most {mailbox.hourlyLimit} jobs an hour ·{' '}
        {mailbox.triggers === 0 ? 'no workflow has a trigger for it yet, so its mail starts nothing' : mailbox.triggers === 1 ? '1 workflow trigger reads it' : mailbox.triggers + ' workflow triggers read it'}
        {mailbox.lastCheckedAt ? ' · last read ' + formatDate(mailbox.lastCheckedAt, true) : ' · not read yet'}
      </p>
      {mailbox.lastError && <p className="error">The last attempt to read it failed: {mailbox.lastError}</p>}
      {error && <p className="error">{error}</p>}
      {note && <p className="callout note">{note}</p>}

      {password !== null && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await api('PATCH', '/api/mailboxes/' + mailbox.id, { password });
              setPassword(null);
            });
          }}
        >
          <label>
            New password
            <input type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </label>
          <div className="actions">
            <button className="primary" disabled={busy}>
              Replace
            </button>
            <button type="button" onClick={() => setPassword(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

function NewMailbox({ onClose, onSaved }: { onClose: () => void; onSaved: () => Promise<void> }) {
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('993');
  const [secure, setSecure] = useState(true);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [folder, setFolder] = useState('INBOX');
  const [hourlyLimit, setHourlyLimit] = useState('60');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await api('POST', '/api/mailboxes', { name, address, host, port: Number(port), secure, username: username || address, password, folder, hourlyLimit: Number(hourlyLimit) });
      await onSaved();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <form className="panel" onSubmit={save}>
      <h2>Add a shared mailbox</h2>
      <div className="grid">
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Sales" required />
        </label>
        <label>
          Address
          <input type="email" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="sales@example.com" required />
        </label>
      </div>
      <div className="grid">
        <label>
          IMAP server
          <input value={host} onChange={(e) => setHost(e.target.value)} placeholder="imap.example.com" required />
        </label>
        <label>
          Port
          <input type="number" min={1} max={65535} value={port} onChange={(e) => setPort(e.target.value)} required />
        </label>
        <label>
          Folder
          <input value={folder} onChange={(e) => setFolder(e.target.value)} required />
        </label>
      </div>
      <div className="grid">
        <label>
          User name (if not the address)
          <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" />
        </label>
        <label>
          Password
          <input type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </label>
        <label>
          Most jobs started in an hour
          <input type="number" min={1} max={10000} value={hourlyLimit} onChange={(e) => setHourlyLimit(e.target.value)} required />
        </label>
      </div>
      <label className="check">
        <input type="checkbox" checked={secure} onChange={(e) => setSecure(e.target.checked)} /> Encrypted connection (TLS). Turn off only for a test server.
      </label>
      <p className="muted">
        The password is stored encrypted and is never shown again. If the mail provider offers one, use an account or app password that
        can only read. Mail already in the folder is left alone: only messages that arrive from now on are read.
      </p>
      {error && <p className="error">{error}</p>}
      <div className="actions">
        <button className="primary" disabled={busy}>
          Add mailbox
        </button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}
