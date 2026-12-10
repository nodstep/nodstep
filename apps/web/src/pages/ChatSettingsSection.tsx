import { useEffect, useState } from 'react';
import type { ChannelSettingsDto, ChannelsDto, ChannelTestResult } from '@nodstep/shared';
import { api, errorMessage } from '../api';
import { askConfirm } from '../confirm';

/**
 * Connect the company's chat app, so people can message Nodstep there as
 * well as by email. Part of Settings; system admins only. What each chat app
 * asks for comes from its channel, as plain text.
 */
export function ChatSettingsSection() {
  const [data, setData] = useState<ChannelsDto | null>(null);
  const [id, setId] = useState('');
  const [error, setError] = useState('');
  // Counted up on each load, so the form below reads its settings again too.
  const [loads, setLoads] = useState(0);

  const load = () =>
    api<ChannelsDto>('GET', '/api/channels')
      .then((got) => {
        setData(got);
        setLoads((n) => n + 1);
        setId((current) => current || ((got.channels.find((c) => c.connected) ?? got.channels[0])?.id ?? ''));
      })
      .catch((err) => setError(errorMessage(err)));
  useEffect(() => void load(), []);

  if (!data) return error ? <p className="error">{error}</p> : null;
  const { channels } = data;
  const chosen = channels.find((c) => c.id === id);
  return (
    <>
      <h2 className="section-title">Chat</h2>
      {data.problems.map((p) => (
        <p key={p.folder} className="error">
          {p.folder ? 'Chat channel package "' + p.folder + '" not loaded. ' : 'Chat channel packages: '}
          {p.reason}
        </p>
      ))}
      {data.notInstalled.map((missing) => (
        <div key={missing} className="callout note">
          <p>
            Settings are saved for the chat channel "{missing}", which this installation no longer has: its package was taken out of the server, so
            it is not used. Put the package back to use it again, or remove its settings to connect another chat app.
          </p>
          <div className="actions">
            <button
              type="button"
              onClick={async () => {
                if (!(await askConfirm('Remove the saved settings of "' + missing + '"? Its secrets are deleted. This cannot be undone.', { confirmLabel: 'Remove' }))) return;
                await api('DELETE', '/api/channel-settings/' + missing).catch((err) => setError(errorMessage(err)));
                void load();
              }}
            >
              Remove its settings
            </button>
          </div>
        </div>
      ))}
      {error && <p className="error">{error}</p>}
      {channels.length === 0 && <p className="muted">This installation has no chat apps to connect.</p>}
      {channels.length > 1 && (
        <label className="stack">
          Chat app
          <select value={id} onChange={(e) => setId(e.target.value)}>
            {channels.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
                {c.connected ? ' (connected)' : ''}
              </option>
            ))}
          </select>
        </label>
      )}
      {chosen?.package && (
        <p className="muted small">
          {chosen.name} {chosen.version} is a package added to this server, built for Nodstep {chosen.package.nodstep}. It runs with the server's own
          rights. SHA-256 of its code: <code>{chosen.package.sha256}</code>
        </p>
      )}
      {id && <ChannelForm key={id} id={id} loads={loads} onChange={() => void load()} />}
    </>
  );
}

function ChannelForm({ id, loads, onChange }: { id: string; loads: number; onChange: () => void }) {
  const [saved, setSavedState] = useState<ChannelSettingsDto | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [tested, setTested] = useState<ChannelTestResult | null>(null);
  const [copied, setCopied] = useState('');

  const setSaved = (dto: ChannelSettingsDto | null) => {
    if (dto) setSavedState(dto);
    onChange();
  };

  useEffect(() => {
    api<ChannelSettingsDto>('GET', '/api/channel-settings/' + id)
      .then(setSavedState)
      .catch((err) => setError(errorMessage(err)));
  }, [id, loads]);

  if (!saved) return error ? <p className="error">{error}</p> : null;

  const { name, setup } = saved;
  const typed = Object.fromEntries(Object.entries(values).filter(([, v]) => v.trim()));
  const run = async (action: () => Promise<void>, done: string) => {
    setBusy(true);
    setError('');
    setNote('');
    try {
      await action();
      setNote(done);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <p className="muted">
        Optional. {setup.about}
        {saved.source === 'environment' ? " These settings come from the server's configuration file. Saving here replaces them." : ''}
      </p>
      <form
        className="panel"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            setSaved(await api<ChannelSettingsDto>('PUT', '/api/channel-settings/' + id, typed));
            setValues({});
            setTested(null);
          }, 'Saved. Now finish any steps above that come after saving, then send the bot a message in ' + name + '.');
        }}
      >
        <div className="stack">
          <p>
            {name}: <strong>{saved.connected ? 'connected' + (saved.workspace ? ' to ' + saved.workspace : '') : 'not connected'}</strong>
            {saved.connected && '. People who have linked their ' + name + ' account: ' + saved.linkedPeople + '.'}
          </p>
          {saved.otherConnected && (
            <p className="callout note">
              {saved.otherConnected.installed
                ? 'Nodstep is connected to ' + saved.otherConnected.name + '. A company uses one chat app at a time: disconnect ' + saved.otherConnected.name + ' first.'
                : 'A company uses one chat app at a time: remove the saved settings of "' + saved.otherConnected.name + '" above first.'}
            </p>
          )}
          {setup.notes.map((text) => (
            <p key={text} className="muted small">
              {text}
            </p>
          ))}
          {setup.needsPublicAddress && !saved.publicAddress && (
            <p className="error">
              {name} cannot reach Nodstep at this address. {name} delivers messages over the internet, so Nodstep needs a public https address. Set that up
              and save it under "Address and time zone" first; what is shown here then carries the right address.
            </p>
          )}
          {setup.steps.length > 0 && (
            <ol className="muted small">
              {setup.steps.map((step) => (
                <li key={step.text}>
                  {step.text}
                  {step.copy && (
                    <div className="actions">
                      <button
                        type="button"
                        onClick={async () => {
                          await navigator.clipboard.writeText(step.copy!.value);
                          setCopied(step.text);
                        }}
                      >
                        {copied === step.text ? 'Copied' : step.copy.label}
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ol>
          )}
          <div className="grid">
            {setup.fields.map((field) => (
              <label key={field.key}>
                {field.label}
                <input
                  type={field.secret ? 'password' : 'text'}
                  autoComplete={field.secret ? 'new-password' : 'off'}
                  value={values[field.key] ?? ''}
                  onChange={(e) => setValues((v) => ({ ...v, [field.key]: e.target.value }))}
                  placeholder={field.value || (field.hasValue ? 'Leave empty to keep the current one' : (field.placeholder ?? ''))}
                  required={field.required && !field.hasValue}
                />
              </label>
            ))}
          </div>
          {setup.details.length > 0 && (
            <details>
              <summary>Where {name} sends to</summary>
              {setup.details.map((d) => (
                <div key={d.label}>
                  <p className="muted small">{d.label}:</p>
                  <div className="copyable">{d.value}</div>
                </div>
              ))}
            </details>
          )}
          {error && <p className="error">{error}</p>}
          {note && <p className="callout note">{note}</p>}
          {tested && (tested.ok ? <p className="callout note">{name} accepts these settings: {tested.detail}.</p> : <p className="error">{tested.error}</p>)}
          <div className="actions">
            <button className="primary" disabled={busy || !saved.canStoreSecrets || Boolean(saved.otherConnected)}>
              {busy ? 'Saving…' : 'Save'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setTested(null);
                setTested(await api<ChannelTestResult>('POST', '/api/channel-settings/' + id + '/test', typed).catch((err) => ({ ok: false as const, error: errorMessage(err) })));
              }}
            >
              Test
            </button>
            {saved.source === 'saved' && (
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  if (!(await askConfirm('Disconnect ' + name + '? Nodstep stops reading and sending ' + name + ' messages, and its saved settings are deleted. This cannot be undone.', { confirmLabel: 'Disconnect' }))) return;
                  void run(async () => setSaved(await api<ChannelSettingsDto | null>('DELETE', '/api/channel-settings/' + id)), 'Disconnected.');
                }}
              >
                Disconnect {name}
              </button>
            )}
          </div>
        </div>
      </form>
    </>
  );
}
