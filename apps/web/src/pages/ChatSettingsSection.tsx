import { useEffect, useState } from 'react';
import type { ChannelSettingsDto, ChannelSummaryDto, ChannelTestResult } from '@nodstep/shared';
import { api, errorMessage } from '../api';
import { askConfirm } from '../confirm';

/**
 * Connect the company's chat app, so people can message Nodstep there as
 * well as by email. Part of Settings; system admins only. What each chat app
 * asks for comes from its channel, as plain text.
 */
export function ChatSettingsSection() {
  const [channels, setChannels] = useState<ChannelSummaryDto[] | null>(null);
  const [id, setId] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    api<ChannelSummaryDto[]>('GET', '/api/channels')
      .then((list) => {
        setChannels(list);
        setId((list.find((c) => c.connected) ?? list[0])?.id ?? '');
      })
      .catch((err) => setError(errorMessage(err)));
  }, []);

  if (!channels) return error ? <p className="error">{error}</p> : null;
  return (
    <>
      <h2 className="section-title">Chat</h2>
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
      {id && <ChannelForm key={id} id={id} onChange={(saved) => setChannels((list) => list?.map((c) => (c.id === saved.id ? { ...c, connected: saved.connected } : c)) ?? null)} />}
    </>
  );
}

function ChannelForm({ id, onChange }: { id: string; onChange: (saved: ChannelSettingsDto) => void }) {
  const [saved, setSavedState] = useState<ChannelSettingsDto | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [tested, setTested] = useState<ChannelTestResult | null>(null);
  const [copied, setCopied] = useState('');

  const setSaved = (dto: ChannelSettingsDto) => {
    setSavedState(dto);
    onChange(dto);
  };

  useEffect(() => {
    api<ChannelSettingsDto>('GET', '/api/channel-settings/' + id)
      .then(setSavedState)
      .catch((err) => setError(errorMessage(err)));
  }, [id]);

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
              Nodstep is connected to {saved.otherConnected}. A company uses one chat app at a time: disconnect {saved.otherConnected} first.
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
                  void run(async () => setSaved(await api<ChannelSettingsDto>('DELETE', '/api/channel-settings/' + id)), 'Disconnected.');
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
