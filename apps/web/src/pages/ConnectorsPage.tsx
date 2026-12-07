import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { ConnectorDto, ConnectorUserKeyDto, UserDto } from '@nodstep/shared';
import { api, errorMessage, formatDate } from '../api';
import { askConfirm } from '../confirm';

const HTTP_EXAMPLE = JSON.stringify(
  [
    {
      name: 'get_order',
      description: 'Look up an order by its number.',
      method: 'GET',
      path: '/orders/{order_id}',
      paramSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] },
    },
  ],
  null,
  2,
);

/** For system admins: the connections to other systems. What their actions do, and their read or write class, is on the Actions page. */
export function ConnectorsPage() {
  const [connectors, setConnectors] = useState<ConnectorDto[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');
  // How a sign-in at an MCP server went: the server sends the browser back here with the answer in the address.
  const [signIn] = useState(() => {
    const query = new URLSearchParams(window.location.search);
    const result = { ok: query.get('signed_in'), failed: query.get('sign_in_failed') };
    if (result.ok || result.failed) window.history.replaceState(null, '', window.location.pathname);
    return result;
  });

  const load = useCallback(async () => {
    try {
      setConnectors(await api<ConnectorDto[]>('GET', '/api/connectors'));
      setError('');
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="stack">
      <div className="row">
        <h1>Connectors</h1>
        <button className="primary" onClick={() => setAdding(true)}>
          Add a connector
        </button>
      </div>
      <p className="muted">
        A connector links Nodstep to another system, such as your ERP, and adds that system's actions. What each action does, and whether it
        reads or writes, is on the <Link to={{ pathname: '/actions', hash: '#connectors' }}>Actions page</Link>.
      </p>
      {error && <p className="error">{error}</p>}
      {signIn.ok && <p className="callout note">Signed in for {signIn.ok}. Nodstep now acts there as the person who signed in.</p>}
      {signIn.failed && <p className="error">{signIn.failed}</p>}
      {adding && <NewConnector onClose={() => setAdding(false)} onSaved={load} onError={setError} />}
      {!connectors && !error && <p className="muted">Loading…</p>}
      {connectors?.length === 0 && !adding && <p className="muted">No connectors yet. The actions built into Nodstep need none.</p>}
      {connectors?.map((connector) => <Connector key={connector.id} connector={connector} onChange={load} />)}
    </div>
  );
}

function Connector({ connector, onChange }: { connector: ConnectorDto; onChange: () => Promise<void> }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const address = String(connector.settings.url ?? connector.settings.baseUrl ?? '');
  // The actions the system offers now; one it has withdrawn is still listed on the Actions page.
  const offered = connector.actions.filter((t) => t.active);
  const count = (c: 'read' | 'write' | null) => offered.filter((t) => t.class === c).length;
  const waiting = count(null);
  // What still calls its actions. While anything does, the connector stays.
  const inUse = [
    ...connector.usedBy.workflows.map((name) => 'the workflow "' + name + '"'),
    ...connector.usedBy.jobs.map((number) => 'the unfinished job JOB-' + number),
  ];

  /** Whether it worked: the error is shown on the card. */
  const run = async (action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError('');
    try {
      await action();
      await onChange();
      return true;
    } catch (err) {
      setError(errorMessage(err));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    const total = connector.actions.length;
    const sure = await askConfirm(
      'Delete "' + connector.name + '"? Its ' + total + (total === 1 ? ' action' : ' actions') + ' and its stored ' + (connector.signIn ? 'sign-in' : 'credentials') + ' are removed for good. This cannot be undone.',
      { confirmLabel: 'Delete the connector' },
    );
    if (sure) await run(() => api('DELETE', '/api/connectors/' + connector.id));
  };

  const sync = () =>
    run(async () => {
      const result = await api<{ ok: boolean; error?: string }>('POST', '/api/connectors/' + connector.id + '/sync');
      if (!result.ok) throw new Error('Could not read the actions: ' + (result.error ?? 'unknown error'));
    });

  return (
    <section className="panel">
      <p className="eyebrow">
        {connector.type === 'mcp' ? 'MCP server' : 'REST API'} · {address}
      </p>
      <div className="row">
        <h2>
          {connector.name} <span className={'badge ' + (connector.status === 'active' ? 'active' : 'disabled')}>{connector.status === 'active' ? 'Active' : 'Disabled'}</span>
        </h2>
        {!editing && (
          <div className="actions">
            <button disabled={busy} onClick={() => setEditing(true)}>
              Edit
            </button>
            {/* A REST connector's actions are described by hand, under Edit; there is nothing to read. */}
            {connector.type === 'mcp' && (
              <button disabled={busy} onClick={() => void sync()}>
                Read actions again
              </button>
            )}
            <button
              disabled={busy}
              onClick={() => void run(() => api('PATCH', '/api/connectors/' + connector.id, { status: connector.status === 'active' ? 'disabled' : 'active' }))}
            >
              {connector.status === 'active' ? 'Disable' : 'Enable'}
            </button>
            <button className="danger" disabled={busy || inUse.length > 0} onClick={() => void remove()}>
              Delete
            </button>
          </div>
        )}
      </div>
      {/* The form takes the place of the card's details, right under the name, so it opens where Edit was pressed. */}
      {editing ? (
        <EditConnector connector={connector} onClose={() => setEditing(false)} onSaved={onChange} />
      ) : (
        <>
        <p className="muted">
          {connector.signIn
            ? 'Signed in at the server' +
              (connector.signIn.by ? ' by ' + connector.signIn.by : '') +
              (connector.signIn.at ? ' on ' + formatDate(connector.signIn.at, true) : '') +
              (connector.signIn.renewsItself ? '; Nodstep renews the sign-in by itself' : '; when the server ends the sign-in, sign in again under Edit')
            : (connector.oauthClient ? 'Not signed in yet; registered at the sign-in service as client ' + connector.oauthClient.clientId + '. ' : '') +
              'Credentials: ' + (connector.secretHeaders.length ? connector.secretHeaders.join(', ') + ' (stored encrypted; never shown again)' : 'none')}
          {connector.lastSyncedAt ? (connector.type === 'mcp' ? ' · actions last read ' : ' · actions last changed ') + formatDate(connector.lastSyncedAt, true) : ''}
        </p>
        {connector.lastError && <p className="error">The last attempt to read its actions failed: {connector.lastError}</p>}
        {inUse.length > 0 && (
          <p className="muted small">
            Cannot be deleted while {inUse.length > 1 ? inUse.slice(0, -1).join(', ') + ' and ' + inUse.at(-1) : inUse[0]} still {inUse.length > 1 ? 'use' : 'uses'} its actions. Retire or change
            the workflow, and let its jobs finish, first.
          </p>
        )}
        {error && <p className="error">{error}</p>}
        <p>
          {offered.length === 0
            ? 'No actions yet.'
            : offered.length + (offered.length === 1 ? ' action: ' : ' actions: ') + count('read') + ' read, ' + count('write') + ' write' + (waiting > 0 ? ', ' + waiting + ' not classified' : '') + '.'}{' '}
          {connector.actions.length > 0 && <Link to={{ pathname: '/actions', hash: '#connector-' + connector.name }}>See its actions</Link>}
        </p>
        <CheckSetting
          saved={connector.filesMayLeave}
          busy={busy}
          save={(filesMayLeave) => run(() => api('PATCH', '/api/connectors/' + connector.id, { filesMayLeave }))}
          label="Files from this system may go to other systems and to people outside the company"
        >
          <p className="muted small">
            Some actions return files, such as a PDF. Workflows can always email them to people inside the company and give them back to this system. Tick this
            only if they may also be uploaded to your other systems, or emailed to customers and suppliers after an approval. Leave it off for systems with
            private files, such as payroll or HR.
          </p>
        </CheckSetting>
        <CheckSetting
          saved={connector.takesRequestFiles}
          busy={busy}
          save={(takesRequestFiles) => run(() => api('PATCH', '/api/connectors/' + connector.id, { takesRequestFiles }))}
          label="Files that came with a request may be sent to this system"
        >
          <p className="muted small">
            A request can come with files: an email's attachments, or files attached in Nodstep. So can the requester's reply when a workflow waits for one. Tick this only if a workflow may hand them to this system, for
            example to file an invoice a supplier sent. Each file is checked first: only documents, pictures and text are sent. Leave it off for a system
            outside the company that should not get what people send in.
          </p>
        </CheckSetting>
        <DownloadHosts connector={connector} busy={busy} save={(downloadHosts) => run(() => api('PATCH', '/api/connectors/' + connector.id, { downloadHosts }))} />
        <PeopleKeys connector={connector} busy={busy} run={run} />
        {waiting > 0 && (
          <p className="callout note">
            {waiting} {waiting === 1 ? 'action is' : 'actions are'} waiting to be classified on the Actions page. Until then no workflow can call {waiting === 1 ? 'it' : 'them'}.
          </p>
        )}
        </>
      )}
    </section>
  );
}

/** One checkbox setting of a connector, kept until Save is pressed, like the settings on the other pages. */
function CheckSetting({
  saved,
  busy,
  save,
  label,
  children,
}: {
  saved: boolean;
  busy: boolean;
  save: (value: boolean) => Promise<boolean>;
  label: string;
  children?: React.ReactNode;
}) {
  const [value, setValue] = useState(saved);
  // Follows what is stored once it is saved, or changed elsewhere.
  useEffect(() => setValue(saved), [saved]);
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        void save(value);
      }}
    >
      <label className="check">
        <input type="checkbox" checked={value} disabled={busy} onChange={(e) => setValue(e.target.checked)} /> {label}
      </label>
      {children}
      <div className="actions">
        <button className="primary" disabled={busy || value === saved}>
          Save
        </button>
      </div>
    </form>
  );
}

/**
 * The hosts "Download a file" may fetch from for this connector, besides its
 * own. One per line; "(http)" after a host allows plain http for it.
 */
function DownloadHosts({ connector, busy, save }: { connector: ConnectorDto; busy: boolean; save: (hosts: { host: string; allowHttp: boolean }[]) => Promise<boolean> }) {
  const shown = connector.downloadHosts.map((h) => h.host + (h.allowHttp ? ' (http)' : '')).join('\n');
  const [text, setText] = useState(shown);
  const [editing, setEditing] = useState(false);
  let own = '';
  try {
    own = new URL(String(connector.settings.url ?? connector.settings.baseUrl ?? '')).host;
  } catch {
    // No usable address.
  }
  if (!editing) {
    return (
      <p className="muted small">
        Files are downloaded from: {[own, ...connector.downloadHosts.map((h) => h.host + (h.allowHttp ? ' (plain http allowed)' : ''))].filter(Boolean).join(', ') || 'nowhere'}.{' '}
        <button className="link" disabled={busy} onClick={() => setEditing(true)}>
          Change
        </button>
      </p>
    );
  }
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        const hosts = text
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => ({ host: line.replace(/\s*\(http\)$/i, '').trim(), allowHttp: /\(http\)$/i.test(line) }));
        void save(hosts).then((ok) => ok && setEditing(false));
      }}
    >
      <label>
        Other hosts files may be downloaded from, one per line
        <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder={'files.example.com\n*.storage.example.com'} />
      </label>
      <p className="muted small">
        The "Download a file" step fetches only from {own || 'this connector\'s own host'} and the hosts listed here, for example where this system's download links point. *.example.com
        allows every name under example.com. Addresses inside the company network are reached only for a host named exactly; add "(http)" after such a host to allow plain http.
      </p>
      <div className="actions">
        <button className="primary" disabled={busy}>
          Save hosts
        </button>
        <button type="button" disabled={busy} onClick={() => (setText(shown), setEditing(false))}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/**
 * People's own keys for this system. A job a person requests calls the
 * system with their own key, where they have one, so the system records them
 * as the one who acted and applies their permissions there.
 */
function PeopleKeys({ connector, busy, run }: { connector: ConnectorDto; busy: boolean; run: (action: () => Promise<unknown>) => Promise<boolean> }) {
  // Adding a key for someone new, or replacing the key of the person named.
  const [form, setForm] = useState<{ replacing: ConnectorUserKeyDto | null } | null>(null);
  const remove = async (key: ConnectorUserKeyDto) => {
    const sure = await askConfirm(
      'Remove ' + key.name + "'s own " + (key.signIn ? 'sign-in' : 'key') + ' for ' + connector.name + '? ' +
        (connector.userCredentials === 'required'
          ? 'Their jobs then stop at any step that uses ' + connector.name + ' until they have a key again.'
          : 'Their jobs then use the shared credentials.'),
      { confirmLabel: 'Remove the key' },
    );
    if (sure) await run(() => api('DELETE', '/api/connectors/' + connector.id + '/user-keys/' + key.userId));
  };
  const how = (key: ConnectorUserKeyDto): string =>
    !key.signIn
      ? 'Key in ' + key.headerNames.join(', ')
      : key.signIn.ended
        ? 'Their sign-in has ended: they sign in again'
        : 'Signed in themselves' + (key.signIn.renewsItself ? '' : " (can't be renewed)");
  return (
    <div className="stack">
      <h3 className="sub">People's own keys</h3>
      <p className="muted small">
        When a person has their own key here, the jobs they request use it to call {connector.name}, so {connector.name} records them as the one who acted and applies their own
        permissions there. Nodstep's groups, rules and approvals still come first. Each value is stored encrypted and is never shown again.
      </p>
      {connector.type === 'mcp' && (
        <CheckSetting
          saved={connector.peopleSignIn}
          busy={busy}
          save={(peopleSignIn) => run(() => api('PATCH', '/api/connectors/' + connector.id, { peopleSignIn }))}
          label="Each person may sign in at the server's sign-in page themselves, on their account page"
        >
          <p className="muted small">
            {connector.peopleSignIn
              ? 'A sign-in is made by the person it is for, so nobody needs their password. Nodstep renews it by itself, so it does not run out like a key. Sign-ins already made stay if you turn this off; remove them below.'
              : 'For a server with its own sign-in page: each person signs in as themselves, and Nodstep renews the sign-in by itself, so it does not run out like a key.'}
          </p>
        </CheckSetting>
      )}
      {connector.userKeys.length === 0 ? (
        <p className="muted small">Nobody has a key of their own yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Person</th>
              <th>How</th>
              <th>Given</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {connector.userKeys.map((key) => (
              <tr key={key.userId}>
                <td>
                  {key.name} <span className="muted small">{key.email}</span>
                </td>
                <td className={key.signIn?.ended ? 'error' : undefined}>{how(key)}</td>
                <td className="muted small">
                  {key.signIn ? '' : 'by ' + key.setBy + ' '}on {formatDate(key.setAt, true)}
                </td>
                <td className="actions">
                  {!key.signIn && (
                    <button className="link" disabled={busy} onClick={() => setForm({ replacing: key })}>
                      Replace
                    </button>
                  )}
                  <button className="link" disabled={busy} onClick={() => void remove(key)}>
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {form ? (
        <UserKeyForm connector={connector} replacing={form.replacing} onClose={() => setForm(null)} run={run} />
      ) : (
        <p>
          <button disabled={busy} onClick={() => setForm({ replacing: null })}>
            Give a person their own key
          </button>
        </p>
      )}
      <NoKeySetting connector={connector} busy={busy} run={run} />
    </div>
  );
}

/** What a job does for a person with no key of their own, kept until Save is pressed. */
function NoKeySetting({ connector, busy, run }: { connector: ConnectorDto; busy: boolean; run: (action: () => Promise<unknown>) => Promise<boolean> }) {
  const saved = connector.userCredentials;
  const [value, setValue] = useState(saved);
  // Follows what is stored once it is saved, or changed elsewhere.
  useEffect(() => setValue(saved), [saved]);
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => api('PATCH', '/api/connectors/' + connector.id, { userCredentials: value }));
      }}
    >
      <label>
        When the person who asked has no key of their own here
        <select value={value} disabled={busy} onChange={(e) => setValue(e.target.value as typeof saved)}>
          <option value="fallback">Use the shared credentials above</option>
          <option value="required">Stop the step, and say a key is needed</option>
        </select>
      </label>
      <div className="actions">
        <button className="primary" disabled={busy || value === saved}>
          Save
        </button>
      </div>
    </form>
  );
}

function UserKeyForm({
  connector,
  replacing,
  onClose,
  run,
}: {
  connector: ConnectorDto;
  replacing: ConnectorUserKeyDto | null;
  onClose: () => void;
  run: (action: () => Promise<unknown>) => Promise<boolean>;
}) {
  const [people, setPeople] = useState<UserDto[] | null>(null);
  const [userId, setUserId] = useState(replacing?.userId ?? '');
  // Most systems take each person's key in the same header as the shared one.
  const [header, setHeader] = useState(replacing?.headerNames[0] ?? connector.secretHeaders[0] ?? 'Authorization');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    if (replacing) return;
    api<UserDto[]>('GET', '/api/users')
      .then((all) => setPeople(all.filter((u) => u.status === 'active' && !connector.userKeys.some((k) => k.userId === u.id))))
      .catch((err: unknown) => setError(errorMessage(err)));
  }, [replacing, connector.userKeys]);

  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => api('PUT', '/api/connectors/' + connector.id + '/user-keys/' + userId, { headers: { [header.trim()]: value } })).then((ok) => ok && onClose());
      }}
    >
      {replacing ? (
        <p>
          New key for <strong>{replacing.name}</strong>
        </p>
      ) : (
        <label>
          Person
          <select value={userId} onChange={(e) => setUserId(e.target.value)} required>
            <option value="">{people ? 'Choose a person' : 'Loading…'}</option>
            {people?.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name} ({u.email})
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="grid">
        <label>
          Credential header
          <input value={header} onChange={(e) => setHeader(e.target.value)} required />
        </label>
        <label>
          Their key
          <input type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} placeholder={/^authorization$/i.test(header.trim()) ? 'Bearer …' : ''} required />
        </label>
      </div>
      <p className="muted small">
        The key of their own user in {connector.name}, made there for them. Only this key is sent for their jobs: the shared credentials are not added, and are not tried if{' '}
        {connector.name} refuses it.
      </p>
      {connector.type === 'mcp' && (
        <p className="muted small">
          {connector.peopleSignIn
            ? "To use the server's sign-in page instead, the person signs in themselves on their account page. Nobody can sign in for someone else."
            : "To use the server's sign-in page instead, turn on \"Each person may sign in\" above: the person then signs in themselves on their account page. Nobody can sign in for someone else."}
        </p>
      )}
      {error && <p className="error">{error}</p>}
      <div className="actions">
        <button className="primary" disabled={!userId || !value}>
          Save the key
        </button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}

interface ClientFields {
  /** Nodstep is registered at the sign-in service by hand. */
  byHand: boolean;
  clientId: string;
  clientSecret: string;
}

/**
 * For sign-in services that do not let Nodstep register itself, such as
 * Google, Microsoft and Salesforce: the client ID and secret of the
 * application an admin registered there by hand.
 */
function RegisteredClient({ fields, onChange, stored }: { fields: ClientFields; onChange: (fields: ClientFields) => void; stored: ConnectorDto['oauthClient'] }) {
  const [returnAddress, setReturnAddress] = useState('');
  useEffect(() => {
    if (!fields.byHand || returnAddress) return;
    api<{ url: string }>('GET', '/api/connectors/oauth/return-address')
      .then((r) => setReturnAddress(r.url))
      .catch(() => setReturnAddress(window.location.origin + '/api/connectors/oauth/callback'));
  }, [fields.byHand, returnAddress]);
  const keepSecret = stored?.hasSecret && stored.clientId === fields.clientId.trim();
  return (
    <>
      <label className="check">
        <input type="checkbox" checked={fields.byHand} onChange={(e) => onChange({ ...fields, byHand: e.target.checked })} /> Nodstep is registered at the sign-in service by hand
        (needed for Google, Microsoft and Salesforce)
      </label>
      {fields.byHand && (
        <>
          <p className="muted small">
            Register an application for Nodstep in that system's admin console, of the web application kind, and give it this address to return to:{' '}
            <code>{returnAddress || '…'}</code>. Then enter the client ID and secret it shows you.
          </p>
          <div className="grid">
            <label>
              Client ID
              <input value={fields.clientId} onChange={(e) => onChange({ ...fields, clientId: e.target.value })} autoComplete="off" required />
            </label>
            <label>
              Client secret
              <input
                type="password"
                autoComplete="off"
                value={fields.clientSecret}
                onChange={(e) => onChange({ ...fields, clientSecret: e.target.value })}
                placeholder={keepSecret ? 'Leave empty to keep the stored one' : 'None, if the system gave none'}
              />
            </label>
          </div>
          <p className="muted small">The secret is stored encrypted and is never shown again.</p>
        </>
      )}
    </>
  );
}

/** What to send for the application registered by hand: undefined to leave it as it is, null to remove it. */
function clientChange(fields: ClientFields, stored: ConnectorDto['oauthClient']): { clientId: string; clientSecret?: string } | null | undefined {
  if (!fields.byHand) return stored ? null : undefined;
  const clientId = fields.clientId.trim();
  const clientSecret = fields.clientSecret.trim();
  if (stored && stored.clientId === clientId && !clientSecret) return undefined;
  return { clientId, ...(clientSecret ? { clientSecret } : {}) };
}

/** Everything about a connector that can be changed, in one form: its address, how it signs in, and a REST connector's actions. */
function EditConnector({ connector, onClose, onSaved }: { connector: ConnectorDto; onClose: () => void; onSaved: () => Promise<void> }) {
  const mcp = connector.type === 'mcp';
  const was = String(connector.settings.url ?? connector.settings.baseUrl ?? '');
  const [url, setUrl] = useState(was);
  // Signed in, or nothing stored yet: the server's own sign-in page. A stored key: keep using a key.
  const [how, setHow] = useState<'sign-in' | 'header'>(mcp && (connector.signIn || connector.secretHeaders.length === 0) ? 'sign-in' : 'header');
  const [header, setHeader] = useState(connector.secretHeaders[0] ?? 'Authorization');
  const [value, setValue] = useState('');
  const [client, setClient] = useState<ClientFields>({ byHand: connector.oauthClient !== null, clientId: connector.oauthClient?.clientId ?? '', clientSecret: '' });
  const wasActions = JSON.stringify(connector.settings.actions ?? [], null, 2);
  const [actions, setActions] = useState(wasActions);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const withSignIn = mcp && how === 'sign-in';
  const hasKey = connector.secretHeaders.length > 0;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const change: { settings?: unknown; secrets?: { headers: Record<string, string> }; oauthClient?: { clientId: string; clientSecret?: string } | null } = {};
      if (mcp) {
        if (url !== was) change.settings = { ...connector.settings, url };
      } else if (url !== was || actions !== wasActions) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(actions);
        } catch {
          throw new Error('The actions are not valid JSON.');
        }
        change.settings = { ...connector.settings, baseUrl: url, actions: parsed };
      }
      if (!withSignIn) {
        // A new value replaces what is stored. Leaving it empty keeps the stored key; with only a sign-in stored, it ends the sign-in.
        if (value) change.secrets = { headers: { [header]: value } };
        else if (connector.signIn) change.secrets = { headers: {} };
      } else {
        const oauthClient = clientChange(client, connector.oauthClient);
        if (oauthClient !== undefined) change.oauthClient = oauthClient;
      }
      if (change.settings !== undefined || change.secrets !== undefined || change.oauthClient !== undefined) await api('PATCH', '/api/connectors/' + connector.id, change);
      if (withSignIn) {
        // Leaves this page for the server's sign-in page; the server sends the browser back when it is done.
        const { url: signInPage } = await api<{ url: string }>('POST', '/api/connectors/' + connector.id + '/sign-in');
        window.location.assign(signInPage);
        return;
      }
      await onSaved();
      onClose();
    } catch (err) {
      // What was saved before the failure shows on the card.
      await onSaved();
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <form className="stack" onSubmit={save}>
      <h3 className="sub">Edit {connector.name}</h3>
      <label>
        {mcp ? 'Server address' : 'Base address'}
        <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder={mcp ? 'https://erp.example.com/mcp' : 'https://erp.example.com/api'} required autoFocus />
      </label>
      <p className="muted small">The name cannot be changed: workflows use it to name the actions. The actions keep their class where the address still offers the same ones.</p>
      {mcp && (
        <label>
          How Nodstep signs in
          <select value={how} onChange={(e) => setHow(e.target.value as 'sign-in' | 'header')}>
            <option value="sign-in">On the server's sign-in page</option>
            <option value="header">With a key or token you paste here, or none</option>
          </select>
        </label>
      )}
      {withSignIn ? (
        <>
          <RegisteredClient fields={client} onChange={setClient} stored={connector.oauthClient} />
          <p className="muted">
            After you press Save and sign in, the server's sign-in page opens. Sign in as the user Nodstep should act as: it can then do there what that user can. You come back here when
            it is done.{hasKey ? ' The stored key is then replaced by the sign-in.' : ''}
          </p>
        </>
      ) : (
        <>
          <div className="grid">
            <label>
              Credential header
              <input value={header} onChange={(e) => setHeader(e.target.value)} required={value !== ''} />
            </label>
            <label>
              {hasKey ? 'New value' : 'Its value'}
              <input type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} placeholder={hasKey ? 'Leave empty to keep the stored one' : 'Bearer …'} />
            </label>
          </div>
          <p className="muted">
            The value is stored encrypted and is never shown again. It can only be replaced.
            {hasKey ? ' If you move the connector to another server, the stored value is not sent there: enter the one for that server.' : ''}
            {connector.signIn ? ' Saving ends the sign-in at the server.' : ''}
          </p>
        </>
      )}
      {!mcp && (
        <label>
          Actions, as JSON
          <span className="muted small">A new action waits to be classified. An action you remove can no longer be called; workflows that use it stop at that step.</span>
          <textarea className="code" rows={14} value={actions} onChange={(e) => setActions(e.target.value)} spellCheck={false} />
        </label>
      )}
      {error && <p className="error">{error}</p>}
      <div className="actions">
        <button className="primary" disabled={busy}>
          {busy ? 'Saving…' : withSignIn ? 'Save and sign in' : 'Save'}
        </button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function NewConnector({ onClose, onSaved, onError }: { onClose: () => void; onSaved: () => Promise<void>; onError: (message: string) => void }) {
  const [type, setType] = useState<'mcp' | 'http'>('mcp');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  // An MCP server usually has its own sign-in page; a key in a header is for the ones that do not.
  const [how, setHow] = useState<'sign-in' | 'header'>('sign-in');
  const [header, setHeader] = useState('Authorization');
  const [value, setValue] = useState('');
  const [client, setClient] = useState<ClientFields>({ byHand: false, clientId: '', clientSecret: '' });
  const [actions, setActions] = useState(HTTP_EXAMPLE);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      let settings: unknown = { url };
      if (type === 'http') {
        let parsed: unknown;
        try {
          parsed = JSON.parse(actions);
        } catch {
          throw new Error('The actions are not valid JSON.');
        }
        settings = { baseUrl: url, actions: parsed };
      }
      const withSignIn = type === 'mcp' && how === 'sign-in';
      const oauthClient = withSignIn ? clientChange(client, null) : undefined;
      const { id } = await api<{ id: string }>('POST', '/api/connectors', {
        type,
        name,
        settings,
        ...(value && !withSignIn ? { secrets: { headers: { [header]: value } } } : {}),
        ...(oauthClient ? { oauthClient } : {}),
      });
      if (withSignIn) {
        try {
          const { url: signInPage } = await api<{ url: string }>('POST', '/api/connectors/' + id + '/sign-in');
          window.location.assign(signInPage);
          return;
        } catch (err) {
          // The connector is added; only the sign-in did not start. Say why next to it.
          onError(errorMessage(err));
        }
      }
      await onSaved();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <form className="panel" onSubmit={save}>
      <h2>Add a connector</h2>
      <div className="grid">
        <label>
          Kind
          <select value={type} onChange={(e) => setType(e.target.value as 'mcp' | 'http')}>
            <option value="mcp">MCP server: its actions are read from it</option>
            <option value="http">REST API: you describe each action</option>
          </select>
        </label>
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="erp" pattern="[a-z][a-z0-9_]*" required />
        </label>
        <label>
          {type === 'mcp' ? 'Server address' : 'Base address'}
          <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder={type === 'mcp' ? 'https://erp.example.com/mcp' : 'https://erp.example.com/api'} required />
        </label>
      </div>
      <p className="muted">Workflows name an action as {name || 'erp'}.action_name. Use lower-case letters, digits and underscores.</p>
      {type === 'mcp' && (
        <label>
          How Nodstep signs in
          <select value={how} onChange={(e) => setHow(e.target.value as 'sign-in' | 'header')}>
            <option value="sign-in">On the server's sign-in page</option>
            <option value="header">With a key or token you paste here, or none</option>
          </select>
        </label>
      )}
      {type === 'mcp' && how === 'sign-in' ? (
        <>
          <RegisteredClient fields={client} onChange={setClient} stored={null} />
          <p className="muted">
            After you press Add connector, the server's sign-in page opens. Sign in as the user Nodstep should act as: it can then do there what that user can. You come back here when it is done.
          </p>
        </>
      ) : (
        <>
          <div className="grid">
            <label>
              Credential header (optional)
              <input value={header} onChange={(e) => setHeader(e.target.value)} />
            </label>
            <label>
              Its value
              <input type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} placeholder="Bearer …" />
            </label>
          </div>
          <p className="muted">The value is stored encrypted and is never shown again. It can only be replaced.</p>
        </>
      )}
      {type === 'http' && (
        <label>
          Actions, as JSON
          <span className="muted small">
            One entry per action: its name, what it does, the method and path, and the details a step fills in. Replace the example.
          </span>
          <textarea rows={12} className="code" value={actions} onChange={(e) => setActions(e.target.value)} spellCheck={false} />
        </label>
      )}
      {error && <p className="error">{error}</p>}
      <div className="actions">
        <button className="primary" disabled={busy}>
          {busy ? 'Connecting…' : 'Add connector'}
        </button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}
