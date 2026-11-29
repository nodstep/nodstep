import { useEffect, useState } from 'react';
import type { SlackSettingsDto, SlackTestResult } from '@nodstep/shared';
import { api, errorMessage } from '../api';
import { askConfirm } from '../confirm';

/**
 * Connect the company's Slack workspace, so people can message Nodstep
 * there as well as by email. Part of Settings; system admins only.
 */
export function SlackSettingsSection() {
  const [saved, setSaved] = useState<SlackSettingsDto | null>(null);
  const [botToken, setBotToken] = useState('');
  const [signingSecret, setSigningSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [tested, setTested] = useState<SlackTestResult | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    api<SlackSettingsDto>('GET', '/api/slack-settings')
      .then(setSaved)
      .catch((err) => setError(errorMessage(err)));
  }, []);

  if (!saved) return error ? <p className="error">{error}</p> : null;

  const typed = { ...(botToken ? { botToken } : {}), ...(signingSecret ? { signingSecret } : {}) };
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
  const keep = (has: boolean) => (has ? 'Leave empty to keep the current one' : '');

  return (
    <>
      <h2 className="section-title">Slack</h2>
      <p className="muted">
        Optional. Once connected, people can send Nodstep a direct message in Slack to start a job, as they do by email. Each person first links
        their own Slack account from a link the bot gives them, signed in here. Nodstep reads only direct messages sent to it, never channels.
        {saved.source === 'environment' && saved.connected ? " These settings come from the server's configuration file. Saving here replaces them." : ''}
      </p>
      <form
        className="panel"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            setSaved(await api<SlackSettingsDto>('PUT', '/api/slack-settings', typed));
            setBotToken('');
            setSigningSecret('');
            setTested(null);
          }, 'Saved. Now finish step 4 below, then send the bot a message in Slack.');
        }}
      >
        <div className="stack">
          <p>
            Slack: <strong>{saved.connected ? 'connected to ' + (saved.teamName ?? 'a workspace') : 'not connected'}</strong>
            {saved.connected && '. People who have linked their Slack account: ' + saved.linkedPeople + '.'}
          </p>
          {saved.connected && (
            <p className="muted small">
              Connected before Nodstep could send files in Slack? In the Slack app, open OAuth &amp; Permissions, add the bot permission files:write,
              and reinstall the app. Until then, people get files by email instead.
            </p>
          )}
          {!saved.publicAddress && (
            <p className="error">
              Slack cannot reach Nodstep at this address. Slack delivers messages over the internet, so Nodstep needs a public https address.
              Set that up and save it under "Address and time zone" first; the description below then carries the right address.
            </p>
          )}
          <ol className="muted small">
            <li>
              At api.slack.com/apps, choose Create New App, then "Paste a manifest". Pick your workspace and paste this description. It asks for
              the least Slack allows: direct messages with the bot, and sharing a job's files in them.
              <div className="actions">
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(saved.manifest);
                    setCopied(true);
                  }}
                >
                  {copied ? 'Copied' : 'Copy the app description'}
                </button>
              </div>
            </li>
            <li>In the new app, open Install App and install it to your workspace. Copy the Bot User OAuth Token it shows into the first box below.</li>
            <li>Open Basic Information, show the Signing Secret and copy it into the second box. Save.</li>
            <li>
              Back in Slack, open Event Subscriptions and press Retry next to the address, so Slack checks it can reach Nodstep. It can only do
              that after you have saved here.
            </li>
          </ol>
          <div className="grid">
            <label>
              Bot User OAuth Token
              <input type="password" autoComplete="new-password" value={botToken} onChange={(e) => setBotToken(e.target.value)} placeholder={keep(saved.hasBotToken) || 'xoxb-…'} required={!saved.hasBotToken} />
            </label>
            <label>
              Signing Secret
              <input type="password" autoComplete="new-password" value={signingSecret} onChange={(e) => setSigningSecret(e.target.value)} placeholder={keep(saved.hasSigningSecret)} required={!saved.hasSigningSecret} />
            </label>
          </div>
          {saved.connected && (
            <details>
              <summary>Where Slack sends to</summary>
              <p className="muted small">Messages:</p>
              <div className="copyable">{saved.eventsUrl}</div>
              <p className="muted small">Button clicks:</p>
              <div className="copyable">{saved.interactionsUrl}</div>
            </details>
          )}
          {error && <p className="error">{error}</p>}
          {note && <p className="callout note">{note}</p>}
          {tested && (tested.ok ? <p className="callout note">Slack accepts this token: the bot "{tested.bot}" in {tested.team}.</p> : <p className="error">{tested.error}</p>)}
          <div className="actions">
            <button className="primary" disabled={busy || !saved.canStoreSecrets}>
              {busy ? 'Saving…' : 'Save'}
            </button>
            <button
              type="button"
              disabled={busy || (!botToken && !saved.hasBotToken)}
              onClick={async () => {
                setTested(null);
                setTested(await api<SlackTestResult>('POST', '/api/slack-settings/test', typed).catch((err) => ({ ok: false, error: errorMessage(err) })));
              }}
            >
              Test the token
            </button>
            {saved.source === 'saved' && (
              <button
                type="button"
                disabled={busy}
                onClick={async () => {
                  if (!(await askConfirm('Disconnect Slack? Nodstep stops reading and sending Slack messages, and the token and signing secret are deleted. This cannot be undone.', { confirmLabel: 'Disconnect' }))) return;
                  void run(async () => setSaved(await api<SlackSettingsDto>('DELETE', '/api/slack-settings')), 'Disconnected.');
                }}
              >
                Disconnect Slack
              </button>
            )}
          </div>
        </div>
      </form>
    </>
  );
}
