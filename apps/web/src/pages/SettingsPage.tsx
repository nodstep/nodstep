import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, Navigate, NavLink, useNavigate, useParams } from 'react-router-dom';
import { bestModel, DEFAULT_MODELS, MAX_DESCRIPTION_CHARS, MIN_DESCRIPTION_CHARS, isServerProvider, MODEL_PROVIDERS, MODELS, perProvider, PROVIDERS, providerOfModel, SERVER_PROVIDERS, type ServerProvider, type FetchedModels, type ModelProvider, type ModelTestResults, type SettingsDto, type UpdateStatusDto, UPDATE_GUIDE_URL, NOTIFICATION_EVENTS, NOTIFICATION_TEXT, type NotificationChannel, type NotificationChoices, type NotificationEvent } from '@nodstep/shared';
import { api, errorMessage, formatDate } from '../api';
import { askConfirm } from '../confirm';
import { EmailSettingsPage } from './EmailSettingsPage';
import { ChatSettingsSection } from './ChatSettingsSection';
import { zoneLabel, zoneOptions } from '../timezones';
import { goOnLabel, type InstallerStep } from '../installer';
import { ModelPicker } from '../components';

type Save = (method: 'PUT' | 'DELETE', path: string, body?: unknown) => Promise<SettingsDto>;
interface SectionProps {
  settings: SettingsDto;
  save: Save;
  /** Called after the section's Save worked. In the installer, it goes on to the next step. */
  onSaved?: () => void;
  /** Load the settings again, for what a test found out. */
  reload?: () => Promise<void>;
  /** In the installer, on a step already set up: the section's button goes on, saving only if something changed. */
  setUp?: InstallerStep;
}

const TODO_TEXT: Record<SettingsDto['todo'][number], string> = {
  model: 'Connect an AI model with a working key: without it the AI cannot read requests, run AI steps or write workflows.',
  sending: 'Set up sending email, so people get their invitations, approvals and results.',
  reading: 'Set up reading the AI mailbox, so staff can send their requests by email.',
};

/** Where in Settings each thing still to do is set up. */
const TODO_PAGE: Record<SettingsDto['todo'][number], PageKey> = { model: 'model', sending: 'email', reading: 'email' };

/** The pages of Settings, in the order of the menu on the left. Each has one form and one Save button. */
const PAGES = [
  { key: 'model', title: 'AI model' },
  { key: 'email', title: 'Email' },
  { key: 'chat', title: 'Chat' },
  { key: 'files', title: 'Files' },
  { key: 'workflows', title: 'Workflows' },
  { key: 'notifications', title: 'Notifications' },
  { key: 'general', title: 'Address and time zone' },
  { key: 'updates', title: 'Updates' },
] as const;
type PageKey = (typeof PAGES)[number]['key'];

const STEPS = [
  { key: 'model', title: 'AI model' },
  { key: 'email', title: 'Email' },
  { key: 'general', title: 'Address and time zone' },
] as const;

/**
 * Everything a system admin sets up, in the web UI: one page for each part,
 * chosen from the menu on the left. While the installation is not finished,
 * some of the same pages are shown one at a time as the installer.
 */
export function SettingsPage({ installing = false, onFinished }: { installing?: boolean; onFinished?: () => Promise<void> } = {}) {
  const [settings, setSettings] = useState<SettingsDto | null>(null);
  const [error, setError] = useState('');
  const [step, setStep] = useState<number | null>(installing ? 0 : null);
  const [finishing, setFinishing] = useState(false);
  /** In the installer: which steps were saved or found set up, and which were skipped. */
  const [outcome, setOutcome] = useState<Record<string, 'done' | 'skipped'>>({});
  const navigate = useNavigate();
  const { page } = useParams();

  const load = useCallback(async () => {
    try {
      setSettings(await api<SettingsDto>('GET', '/api/settings'));
      setError('');
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  // Each installer step starts at the top of the page.
  useEffect(() => {
    if (step !== null) window.scrollTo(0, 0);
  }, [step]);

  if (!settings) return error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>;

  // A save answers with the settings as they now are. Errors go to the section that saved.
  const save: Save = async (method, path, body) => {
    const now = await api<SettingsDto>(method, path, body);
    setSettings(now);
    return now;
  };
  // In the installer, a save goes straight on to the next step; the last one finishes.
  const next = async (how: 'done' | 'skipped' = 'done') => {
    if (step === null) return;
    setOutcome((o) => ({ ...o, [STEPS[step]!.key]: how }));
    if (step < STEPS.length - 1) return setStep(step + 1);
    // The last step closes the installer for good.
    setFinishing(true);
    try {
      await api('POST', '/api/setup/finish');
      await load();
      setStep(STEPS.length);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setFinishing(false);
    }
  };
  const onSaved = step === null ? undefined : () => void next();
  const current = step !== null && step < STEPS.length ? STEPS[step]! : null;
  const last = step === STEPS.length - 1;
  // A step saved earlier (after Back, or before the browser was closed) can be gone through; otherwise going on means skipping it.
  const saved = current !== null && (current.key === 'email' ? settings.email.source : settings[current.key].source) === 'saved';
  // A key already given to the server counts as this step done, unless the provider refused it.
  const done =
    current?.key === 'model'
      ? settings.model.provider === 'mock' || ((saved || settings.model.hasKey) && !settings.model.keyRefused)
      : saved;
  // On a step already set up, the section's own button is the only way on, so a change cannot be left behind unsaved.
  const setUp = current !== null && done ? { last } : undefined;
  const sections = {
    model: <ModelSection settings={settings} save={save} onSaved={onSaved} reload={load} checkOnOpen={step !== null} setUp={setUp} />,
    email: (
      <EmailSettingsPage
        setUp={setUp}
        onSaved={(kind) => {
          void load();
          if (kind === 'saved') onSaved?.();
        }}
      />
    ),
    chat: <ChatSettingsSection />,
    files: <FileSettingsSection settings={settings} save={save} />,
    workflows: <CreatorSettingsSection settings={settings} save={save} />,
    notifications: <NotificationSettingsSection settings={settings} save={save} />,
    general: <GeneralSection settings={settings} save={save} onSaved={onSaved} setUp={setUp} />,
    updates: <UpdateSection settings={settings} save={save} />,
  };

  if (step !== null) {
    // The installation is finished: leave the installer for the product itself.
    const leave = async (to: string) => {
      navigate(to, { replace: true });
      await onFinished?.();
    };
    if (step >= STEPS.length) {
      return (
        <>
          <h1>Nodstep is set up</h1>
          {settings.todo.length === 0 ? (
            <p>Everything needed is in place.</p>
          ) : (
            <>
              <p>A few things are still to do. Nodstep works without them, but with less:</p>
              <ul>
                {settings.todo.map((t) => (
                  <li key={t}>{TODO_TEXT[t]}</li>
                ))}
              </ul>
              <p className="muted">You can do these at any time under Settings.</p>
            </>
          )}
          <p>From now on, sign in with your email address and password.</p>
          {settings.todo.includes('model') ? (
            <p>
              Next, connect an AI model under Settings. Until then, asking the AI, writing and testing workflows and starting jobs are turned
              off. Then try Nodstep under Workflows: describe a workflow of your own. You are a business manager
              as well as the system admin, so you can do this yourself.
            </p>
          ) : (
            <p>
              Next, try Nodstep. Under Workflows, describe a workflow of your own, and use Test run to see each
              step. You are a business manager as well as the system admin, so you can do this yourself. Then invite your colleagues.
            </p>
          )}
          <div className="actions">
            {settings.todo.includes('model') ? (
              <>
                <button className="primary" onClick={() => void leave('/settings/model')}>
                  Connect an AI model
                </button>
                <button onClick={() => void leave('/workflows')}>Look at the workflows</button>
              </>
            ) : (
              <>
                <button className="primary" onClick={() => void leave('/workflows')}>
                  Try a workflow
                </button>
                <button onClick={() => void leave('/settings')}>Go to Settings</button>
              </>
            )}
            <button onClick={() => void leave('/users')}>Invite people</button>
          </div>
        </>
      );
    }
    if (!current) return null;
    const goOn = last ? 'Finish' : 'Next';
    const skip = last ? 'Skip and finish' : 'Skip this step';
    return (
      <>
        <h1>Set up Nodstep</h1>
        <ol className="steps">
          {STEPS.map((s, i) => (
            <li key={s.key} className={i === step ? 'current' : outcome[s.key] ?? ''}>
              {i + 1}. {s.title}
              {i !== step && outcome[s.key] === 'done' && ' ✓'}
              {i !== step && outcome[s.key] === 'skipped' && ' (skipped)'}
            </li>
          ))}
        </ol>
        <p className="muted">
          Step {step + 1} of {STEPS.length}.{' '}
          {done
            ? 'This is already set up. Press ' + goOn + ' to go on. If you change something, the button saves it first.'
            : 'Fill this in and press Save to go on' + (last ? ' and finish' : '') + ', or press ' + skip + ' to do it later under Settings.'}{' '}
          {current.key === 'model' && 'Without a working AI model, the features that need the AI are turned off until one is connected. '}
          If you close the browser before the end, open Nodstep again and carry on where you left off.
        </p>
        {sections[current.key]}
        {error && <p className="error">{error}</p>}
        <div className="actions" style={{ marginTop: 24 }}>
          {step > 0 && <button onClick={() => setStep(step - 1)}>Back</button>}
          {done ? (
            finishing && <span className="muted">Finishing…</span>
          ) : (
            <button disabled={finishing} onClick={() => void next('skipped')}>
              {finishing ? 'Finishing…' : skip}
            </button>
          )}
        </div>
      </>
    );
  }

  const shown = PAGES.find((p) => p.key === page);
  // Slack had its own page before any chat app could be connected here.
  if (page === 'slack') return <Navigate to="/settings/chat" replace />;
  if (!shown) return <Navigate to={'/settings/' + PAGES[0].key} replace />;

  return (
    <>
      <h1>Settings</h1>
      <p className="muted">
        Everything here can be changed at any time, and takes effect without restarting anything. Passwords and keys are stored encrypted and are
        never shown again.
      </p>
      {!settings.canStoreSecrets && (
        <p className="error">
          Passwords and keys cannot be saved yet: the server could not create its encryption key. Ask whoever runs the server to make its data folder
          writable.
        </p>
      )}
      {settings.todo.length > 0 && (
        <section className="panel highlight">
          <h2>Still to set up</h2>
          <ul>
            {settings.todo.map((t) => (
              <li key={t}>
                {TODO_TEXT[t]} <Link to={'/settings/' + TODO_PAGE[t]}>Open {PAGES.find((p) => p.key === TODO_PAGE[t])!.title}</Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className="settings">
        <nav className="settings-menu" aria-label="Settings pages">
          {PAGES.map((p) => (
            <NavLink key={p.key} to={'/settings/' + p.key}>
              {p.title}
            </NavLink>
          ))}
        </nav>
        {/* Keyed, so a page starts afresh each time it is opened. */}
        <div className="settings-content" key={shown.key}>
          {sections[shown.key]}
        </div>
      </div>
    </>
  );
}

/* ---------- Updates ---------- */

/** Which version this server runs, whether a newer one has been released, and whether to ask. Not part of the installer. */
function UpdateSection({ settings, save }: SectionProps) {
  const [check, setCheck] = useState(settings.updates.check);
  const [status, setStatus] = useState<UpdateStatusDto | null>(null);
  const [loadError, setLoadError] = useState('');
  const { busy, error, note, run } = useAction();
  const loadStatus = useCallback(async () => {
    try {
      setStatus(await api<UpdateStatusDto>('GET', '/api/updates'));
      setLoadError('');
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, []);
  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  return (
    <>
      <h2 className="section-title">Updates</h2>
      <section className="panel">
        <div className="stack">
          {loadError && <p className="error">{loadError}</p>}
          {status && (
            <>
              <p>
                This server runs Nodstep <strong>{status.current}</strong>.
              </p>
              {status.newer && status.latest ? (
                <p className="callout note">
                  <strong>Nodstep {status.latest.version} is available</strong>
                  {status.latest.publishedAt && ', released ' + formatDate(status.latest.publishedAt)}.{' '}
                  <a href={status.latest.url} target="_blank" rel="noreferrer">
                    What's new
                  </a>{' '}
                  ·{' '}
                  <a href={UPDATE_GUIDE_URL} target="_blank" rel="noreferrer">
                    How to update
                  </a>
                </p>
              ) : (
                status.checkedAt && <p className="muted">This is the latest version.</p>
              )}
              {status.checkedAt && <p className="muted small">Last checked {formatDate(status.checkedAt, true)}.</p>}
              {status.error && <p className="error">{status.error}</p>}
            </>
          )}
          <p className="muted small">
            Updating is done on the server by whoever runs it, with the commands in the{' '}
            <a href={UPDATE_GUIDE_URL} target="_blank" rel="noreferrer">
              upgrade guide
            </a>
            . Take a backup first. Nothing is installed from this page.
          </p>
        </div>
      </section>
      {settings.updates.fixed ? (
        <p className="muted">Several companies are hosted on this server, so whoever runs it is told of new versions and updates it.</p>
      ) : (
        <form
          className="panel"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await save('PUT', '/api/settings/updates', { check });
              await loadStatus();
            });
          }}
        >
          <div className="stack">
            <label className="check">
              <input type="checkbox" checked={check} onChange={(e) => setCheck(e.target.checked)} /> Check for new versions once a day, and tell
              system admins
            </label>
            <p className="muted small">
              The server asks GitHub for the latest release of Nodstep. It sends nothing about this server or its data. System admins see a line
              under the menu bar when a newer version is out.
            </p>
            <Outcome error={error} note={note} />
            <div className="actions">
              <button className="primary" disabled={busy}>
                Save
              </button>
            </div>
          </div>
        </form>
      )}
    </>
  );
}

/* ---------- Files ---------- */

/** How large the files may be that a job keeps from other systems, such as a PDF an ERP action returns. */
function FileSettingsSection({ settings, save }: SectionProps) {
  const [maxFile, setMaxFile] = useState(String(settings.files.maxFileMb));
  const [maxJob, setMaxJob] = useState(String(settings.files.maxJobMb));
  const [keepDays, setKeepDays] = useState(String(settings.files.keepDays));
  const { busy, error, note, run } = useAction();
  return (
    <>
      <h2 className="section-title">Files from other systems</h2>
      <form
        className="panel"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => void (await save('PUT', '/api/settings/files', { maxFileMb: Number(maxFile), maxJobMb: Number(maxJob), keepDays: Number(keepDays) })));
        }}
      >
        <div className="stack">
          <p className="muted small">
            Some actions of other systems return files, such as an invoice or label PDF. A job keeps them so later steps can email them. Larger files are refused, and the step
            stops with a message saying so. An email still carries at most 15 MB.
          </p>
          <label>
            Largest file (MB)
            <input type="number" min={1} max={100} required value={maxFile} onChange={(e) => setMaxFile(e.target.value)} />
          </label>
          <label>
            All files of one job together (MB)
            <input type="number" min={1} max={500} required value={maxJob} onChange={(e) => setMaxJob(e.target.value)} />
          </label>
          <label>
            Remove their contents after (days)
            <input type="number" min={0} max={3650} required value={keepDays} onChange={(e) => setKeepDays(e.target.value)} />
          </label>
          <p className="muted small">
            0 keeps them. Otherwise the contents are removed once the job is finished and the file is older than this. The job still shows each file's name,
            size and where it came from.
          </p>
          <Outcome error={error} note={note} />
          <div className="actions">
            <button className="primary" disabled={busy}>
              Save
            </button>
          </div>
        </div>
      </form>
    </>
  );
}

/* ---------- Workflows ---------- */

/** How much may be written when describing a new workflow or asking for a change to one. */
function CreatorSettingsSection({ settings, save }: SectionProps) {
  const [maxChars, setMaxChars] = useState(String(settings.creator.maxDescriptionChars));
  const { busy, error, note, run } = useAction();
  return (
    <>
      <h2 className="section-title">Writing workflows</h2>
      <form
        className="panel"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => void (await save('PUT', '/api/settings/creator', { maxDescriptionChars: Number(maxChars) })));
        }}
      >
        <div className="stack">
          <p className="muted small">
            A new workflow is written from a description in plain words, and a change from a few words saying what should be different. A longer one is refused,
            with a message saying how long it may be.
          </p>
          <label>
            Longest description (characters)
            <input type="number" min={MIN_DESCRIPTION_CHARS} max={MAX_DESCRIPTION_CHARS} step={1} required value={maxChars} onChange={(e) => setMaxChars(e.target.value)} />
          </label>
          <p className="muted small">
            From {MIN_DESCRIPTION_CHARS.toLocaleString('en')} to {MAX_DESCRIPTION_CHARS.toLocaleString('en')}. A page of text is about 3,000 characters. The whole
            description is sent to the AI model, so a longer one costs a little more each time a workflow is written or changed.
          </p>
          <Outcome error={error} note={note} />
          <div className="actions">
            <button className="primary" disabled={busy}>
              Save
            </button>
          </div>
        </div>
      </form>
    </>
  );
}

/**
 * Which notifications everyone gets, by email and in the company's chat app. Each person may
 * choose otherwise for themselves on their account page.
 */
function NotificationSettingsSection({ settings, save }: SectionProps) {
  const [choices, setChoices] = useState<NotificationChoices>(settings.notifications.choices);
  // The chat app the company has connected. Choices for chat are kept while none is, for when one is.
  const chat = settings.notifications.chat;
  const { busy, error, note, run } = useAction();
  const set = (event: NotificationEvent, channel: NotificationChannel, on: boolean) => setChoices((c) => ({ ...c, [event]: { ...c[event], [channel]: on } }));
  return (
    <>
      <h2 className="section-title">Notifications</h2>
      <form
        className="panel"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => void (await save('PUT', '/api/settings/notifications', choices)));
        }}
      >
        <div className="stack">
          <p className="muted small">
            What Nodstep tells people of on its own, for everyone. Each person can choose otherwise for themselves on their account page, and their choice wins.{' '}
            {chat
              ? 'Where both are ticked, people are told in ' + chat + ' if they have linked it, otherwise by email. Where only one is ticked, only that one is used.'
              : 'Once a chat app is connected, people can be told there instead.'}
          </p>
          <table>
            <thead>
              <tr>
                <th>Notification</th>
                <th>Email</th>
                <th>{chat ?? 'Chat'}</th>
              </tr>
            </thead>
            <tbody>
              {NOTIFICATION_EVENTS.map((event) => (
                <tr key={event}>
                  <td>
                    {NOTIFICATION_TEXT[event].label}
                    <div className="muted small">{NOTIFICATION_TEXT[event].about}</div>
                  </td>
                  {(['email', 'chat'] as const).map((channel) => (
                    <td key={channel}>
                      <input
                        type="checkbox"
                        aria-label={NOTIFICATION_TEXT[event].label + ', ' + (channel === 'email' ? 'email' : (chat ?? 'chat'))}
                        checked={choices[event][channel]}
                        onChange={(e) => set(event, channel, e.target.checked)}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small">
            What a workflow step says to people, and the answer to a request that started nothing, are always sent.
          </p>
          <Outcome error={error} note={note} />
          <div className="actions">
            <button className="primary" disabled={busy}>
              Save
            </button>
          </div>
        </div>
      </form>
    </>
  );
}

/** Runs a save and shows what happened next to the button that started it. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const run = async (action: () => Promise<void>, done = 'Saved.') => {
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
  return { busy, error, note, run };
}

function Outcome({ error, note }: { error: string; note: string }) {
  return (
    <>
      {error && <p className="error">{error}</p>}
      {note && <p className="callout note">{note}</p>}
    </>
  );
}

/** Said only when the server's configuration file sets something that saving here would replace. */
const fromFile = (source: 'saved' | 'environment', setThere: boolean) =>
  source === 'environment' && setThere ? " These settings come from the server's configuration file. Saving here replaces them." : '';

/**
 * Deletes what was saved for a section, after asking. The section then shows
 * its starting values again, and any password or key stored for it is gone.
 */
function ClearButton({ what, loses, disabled, onClear }: { what: string; loses: string; disabled: boolean; onClear: () => void }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={async () => {
        if (await askConfirm('Clear the saved ' + what + ' settings? ' + loses + ' This cannot be undone.', { confirmLabel: 'Clear' })) onClear();
      }}
    >
      Clear the {what} settings
    </button>
  );
}

/* ---------- AI model ---------- */

export { MODELS };

const NO_KEYS: Record<ModelProvider, string> = perProvider(() => '');
const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

function ModelSection({ settings, save, onSaved, reload, setUp, checkOnOpen = false }: SectionProps & { checkOnOpen?: boolean }) {
  const m = settings.model;
  // Keys typed now, per provider. Empty: keep the key already saved.
  const [keys, setKeys] = useState(NO_KEYS);
  // The address of each server, such as Ollama: not a secret, so the saved one is shown and edited. Empty: not used.
  const savedAddress = (p: ServerProvider) => m.addresses[p] ?? '';
  const [addresses, setAddresses] = useState(() => Object.fromEntries(SERVER_PROVIDERS.map((p) => [p, savedAddress(p)])) as Record<ServerProvider, string>);
  // The server chosen from the list: the one at the address saved, else "another server".
  const [servers, setServers] = useState(
    () =>
      Object.fromEntries(
        SERVER_PROVIDERS.map((p) => {
          const presets = PROVIDERS[p].server.presets;
          const address = savedAddress(p);
          return [p, address ? (presets.find((x) => x.address === address) ?? presets.find((x) => !x.address))?.name ?? '' : ''];
        }),
      ) as Record<ServerProvider, string>,
  );
  const [defaultModel, setDefaultModel] = useState(m.defaultModel);
  const [allocatorModel, setAllocatorModel] = useState(m.allocatorModel);
  const [builderModel, setBuilderModel] = useState(m.builderModel);
  const [tierModels, setTierModels] = useState(m.tierModels);
  const [refusalFallback, setRefusalFallback] = useState(m.refusalFallback);
  // The models offered: the list last fetched from the providers, else the built-in one.
  const [models, setModels] = useState(m.models);
  const [fetchedAt, setFetchedAt] = useState(m.modelsFetchedAt);
  // The keys and addresses the list was last fetched with, so that leaving a field does not fetch it again.
  const fetchedWith = useRef<Record<ModelProvider, string>>({ ...NO_KEYS });
  // In the setup, the default model is suggested from the list fetched, until the admin chooses one.
  const [defaultChosen, setDefaultChosen] = useState(m.defaultModelSet || !checkOnOpen);
  const [round, setRound] = useState(0);
  const [tested, setTested] = useState<ModelTestResults | null>(null);
  // Whether the result shown is the check made when the step opened, not one the admin asked for.
  const [onOpen, setOnOpen] = useState(false);
  const { busy, error, note, run } = useAction();
  const addressTyped = (p: ModelProvider) => isServerProvider(p) && addresses[p] !== savedAddress(p);
  // The providers with a key typed now, or a server's address changed.
  const typed = MODEL_PROVIDERS.filter((p) => keys[p] !== '' || addressTyped(p));
  // Whether a provider's models can be chosen: it has its key, saved or typed now; a server, its address.
  const ready = (p: ModelProvider) => (isServerProvider(p) ? addresses[p] !== '' : m.ready[p] || keys[p] !== '');
  const keyed = MODEL_PROVIDERS.filter(ready);
  /** What the models were last fetched with for a provider, to know whether it changed. */
  const given = (p: ModelProvider) => keys[p] + '\n' + (isServerProvider(p) ? addresses[p] : '');
  const providers = keyed.length ? keyed : [...MODEL_PROVIDERS];
  const changed =
    typed.length > 0 ||
    defaultModel !== m.defaultModel ||
    allocatorModel !== m.allocatorModel ||
    builderModel !== m.builderModel ||
    !sameList(tierModels, m.tierModels) ||
    refusalFallback !== m.refusalFallback;
  const apiKeys = () => Object.fromEntries(MODEL_PROVIDERS.filter((p) => keys[p] !== '').map((p) => [p, keys[p]]));
  const typedAddresses = () => Object.fromEntries(SERVER_PROVIDERS.filter(addressTyped).map((p) => [p, addresses[p]]));
  const body = (model = defaultModel) => ({ defaultModel: model, allocatorModel, builderModel, tierModels, refusalFallback, apiKeys: apiKeys(), addresses: typedAddresses() });
  // Without what follows in brackets, such as "(most capable)".
  const nameOf = (id: string) => models.find((x) => x.id === id)?.label.replace(/ \(.*\)$/, '') ?? id;

  /** Try each key as typed (or the one in force) with one small request, and show what happened. */
  const test = async (model?: string): Promise<ModelTestResults> => {
    const result = await api<ModelTestResults>('POST', '/api/settings/model/test', body(model));
    setTested(result);
    // The server now knows whether the keys in force work; show it everywhere.
    if (!typed.length) await reload?.();
    return result;
  };
  // In the installer a key given to the server beforehand is tried at once, so a key that does not work is not taken as set up.
  useEffect(() => {
    // Only a real provider's key is worth trying: the mock one used for development needs none.
    if (checkOnOpen && m.provider !== 'mock' && m.hasKey) {
      setOnOpen(true);
      void run(async () => {
        // The latest models first, so the default suggested is one the provider still offers. If they cannot be fetched, the key test says why.
        const loaded = await loadModels({ apiKeys: {}, addresses: {} }).catch(() => undefined);
        // A server's model is chosen by the admin: until one is, there is nothing to try.
        const model = loaded ? loaded.model : m.defaultModel;
        if (model) await test(model);
      }, '');
    }
    // Only when the step opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const typeKey = (p: ModelProvider, value: string) => {
    setKeys((k) => ({ ...k, [p]: value }));
    setTested(null);
    setOnOpen(false);
    // The first key given: its provider's most capable model becomes the default, if the one shown cannot be called.
    const current = providerOfModel(defaultModel);
    // Until the models are fetched, when the key field is left.
    // A server's models are whatever it runs, some perhaps not on this network (Ollama's cloud ones): the admin chooses one.
    const suggested = isServerProvider(p) ? '' : (bestModel(models, p) ?? DEFAULT_MODELS[p]);
    if (value && suggested && (!current || !ready(current))) setDefaultModel(suggested);
  };
  const typeAddress = (p: ServerProvider, value: string) => {
    setAddresses((a) => ({ ...a, [p]: value }));
    setTested(null);
    setOnOpen(false);
  };
  // A server just chosen from the list: its models are fetched once its address is in place.
  const chosenServer = useRef<ServerProvider | null>(null);
  useEffect(() => {
    const p = chosenServer.current;
    chosenServer.current = null;
    if (p && addresses[p]) keyEntered(p);
    // Only when an address changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addresses]);
  /** Choosing a server from the list fills in its address, and fetches its models; "another server" keeps an address typed before. */
  const chooseServer = (p: ServerProvider, name: string) => {
    chosenServer.current = p;
    const presets = PROVIDERS[p].server.presets;
    const preset = presets.find((x) => x.name === name);
    setServers((s) => ({ ...s, [p]: name }));
    const typedBefore = presets.some((x) => x.address && x.address === addresses[p]) ? '' : addresses[p];
    typeAddress(p, preset ? preset.address || typedBefore : '');
  };

  /**
   * Fetch the latest models with the keys given (and those saved), and offer
   * them. In the setup, or when the default model's provider has no key,
   * the most capable model offered becomes the default. Returns the default
   * model to use now, and which providers could not be asked, and why.
   */
  const loadModels = async (typedNow: { apiKeys: Partial<Record<ModelProvider, string>>; addresses: Partial<Record<ServerProvider, string>> }): Promise<{ model: string; problems: string }> => {
    const result = await api<FetchedModels>('POST', '/api/settings/model/fetch', typedNow);
    fetchedWith.current = perProvider(given);
    const problems = result.errors.map((e) => PROVIDERS[e.provider].name + ': ' + e.error).join(' ');
    if (!result.models.length) throw new Error('No models could be fetched. ' + problems);
    const failed = result.errors.map((e) => e.provider);
    // A provider that could not be asked keeps the models already listed for it.
    const list = [...result.models, ...models.filter((x) => failed.includes(x.provider))];
    setModels(list);
    setFetchedAt(new Date().toISOString());
    setRound((r) => r + 1);
    let next = defaultModel;
    const keyFor = (p: ModelProvider | null) => p !== null && ready(p);
    const current = providerOfModel(defaultModel);
    if (!defaultChosen || !keyFor(current)) {
      const provider = keyFor(current) ? current! : MODEL_PROVIDERS.find((p) => keyFor(p) && list.some((x) => x.provider === p));
      // A server's models are whatever it runs, some perhaps not on this network (Ollama's cloud ones): the admin chooses one.
      if (provider && isServerProvider(provider)) next = keyFor(current) ? defaultModel : '';
      else next = (provider && bestModel(list, provider)) || defaultModel;
      setDefaultModel(next);
    }
    return { model: next, problems };
  };
  const fetchAndSay = async () => {
    const { problems } = await loadModels({ apiKeys: apiKeys(), addresses: typedAddresses() });
    if (problems) throw new Error('Not every provider could be asked for its models. ' + problems);
  };
  const fetchModels = () => run(fetchAndSay, 'Fetched the latest models.');
  /** Leaving a key or address field: fetch the models it gives, once for each key or address typed. */
  const keyEntered = (p: ModelProvider) => {
    if (!(keys[p] || (addressTyped(p) && ready(p))) || fetchedWith.current[p] === given(p)) return;
    void run(fetchAndSay, '');
  };

  const keyProblem = (p: ModelProvider): string => {
    const t = tested?.[p];
    if (t && !t.ok) {
      if (onOpen) {
        return (
          'The ' +
          PROVIDERS[p].name +
          (isServerProvider(p) ? '' : ' key') +
          (m.source === 'saved' ? ' saved here' : " in the server's configuration file") +
          ' was tried when this step opened' +
          (t.keyRefused ? ', and ' + PROVIDERS[p].name + ' refused it. Paste a working key and press Save.' : ', but the test failed: ' + t.error)
        );
      }
      return PROVIDERS[p].name + ': the test failed. ' + t.error;
    }
    if (!t && m.refused[p] && !keys[p]) return PROVIDERS[p].name + ' refused the key saved, so its models cannot be used. Paste a working key and press Save.';
    return '';
  };

  return (
    <>
      <h2 className="section-title">AI model</h2>
      <p className="muted">
        The AI steps of a workflow are done by a model from an AI provider, paid for with your company's own account there. Give a key for each
        provider you want to use, or the address of an AI server of your own, such as Ollama.{fromFile(m.source, m.hasKey)}
      </p>
      <form
        className="panel"
        onSubmit={(e) => {
          e.preventDefault();
          if (setUp && !changed) return onSaved?.();
          setTested(null);
          setOnOpen(false);
          void run(async () => {
            // New keys are tried first: one the provider refuses is not saved.
            if (typed.length) {
              const result = await test();
              const refused = typed.filter((p) => result[p]?.keyRefused);
              if (refused.length) throw new Error('Not saved: ' + refused.map((p) => PROVIDERS[p].name).join(' and ') + ' refused the key. Check that you copied the whole key.');
            }
            await save('PUT', '/api/settings/model', body());
            setKeys(NO_KEYS);
            onSaved?.();
          });
        }}
      >
        <div className="stack">
          {/* In the setup the default is chosen from the latest models anyway. */}
          {m.retired.length > 0 && !checkOnOpen && (
            <div className="error">
              <p>
                {m.retired.length === 1 ? 'A model in use is' : 'Some models in use are'} no longer offered by the provider, so what uses{' '}
                {m.retired.length === 1 ? 'it' : 'them'} will fail. Choose another model below, or on the workflow's page for a step.
              </p>
              <ul>
                {m.retired.map((r) => (
                  <li key={r.model}>
                    {r.model}: {r.usedBy.join(', ')}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {MODEL_PROVIDERS.map((p) =>
            isServerProvider(p) ? (
              <div key={p}>
                <label>
                  {PROVIDERS[p].name}
                  <select value={servers[p]} onChange={(e) => chooseServer(p, e.target.value)}>
                    <option value="">Not used</option>
                    {PROVIDERS[p].server.presets.map((x) => (
                      <option key={x.name} value={x.name}>
                        {x.name}
                      </option>
                    ))}
                  </select>
                </label>
                {servers[p] !== '' && (
                  <>
                    <p className="muted small">{PROVIDERS[p].server.presets.find((x) => x.name === servers[p])?.help}</p>
                    <label>
                      Address of the server
                      <input
                        value={addresses[p]}
                        onChange={(e) => typeAddress(p, e.target.value.trim())}
                        onBlur={() => keyEntered(p)}
                        placeholder="http://…/v1"
                        required
                      />
                    </label>
                    <label>
                      API key
                      <input
                        type="password"
                        autoComplete="new-password"
                        value={keys[p]}
                        onChange={(e) => typeKey(p, e.target.value.trim())}
                        onBlur={() => keyEntered(p)}
                        placeholder={
                          m.keys[p]
                            ? 'A key is saved. Leave empty to keep it'
                            : PROVIDERS[p].server.presets.find((x) => x.name === servers[p])?.needsKey
                              ? 'Paste the key'
                              : 'Not needed for ' + servers[p]
                        }
                      />
                    </label>
                    <p className="muted small">{PROVIDERS[p].keyHelp}</p>
                  </>
                )}
                {tested?.[p]?.ok && (
                  <p className="callout note">
                    {PROVIDERS[p].name}: {onOpen ? 'the server already set was tried, and it works.' : 'it works.'} {tested[p]!.model} answered.
                  </p>
                )}
                {keyProblem(p) && <p className="error">{keyProblem(p)}</p>}
              </div>
            ) : (
              <div key={p}>
                <label>
                  {PROVIDERS[p].name} API key
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={keys[p]}
                    onChange={(e) => typeKey(p, e.target.value.trim())}
                    onBlur={() => keyEntered(p)}
                    placeholder={m.keys[p] ? 'A key is saved. Leave empty to keep it' : PROVIDERS[p].keyPlaceholder + ' (optional)'}
                  />
                </label>
                <p className="muted small">{PROVIDERS[p].keyHelp}</p>
                {tested?.[p]?.ok && (
                  <p className="callout note">
                    {PROVIDERS[p].name}: {onOpen ? 'the key already set was tried, and it works.' : 'it works.'} {tested[p]!.model} answered.
                  </p>
                )}
                {keyProblem(p) && <p className="error">{keyProblem(p)}</p>}
              </div>
            ),
          )}
          {/* The keys above and the model choices below are two groups. */}
          <hr className="divider" />
          <ModelPicker
            key={'default' + round}
            label="Default model for AI steps"
            value={defaultModel}
            onChange={(model) => (setDefaultModel(model), setDefaultChosen(true))}
            providers={providers}
            models={models}
          />
          <p className="muted small">Used by every AI step that names no tier, and by each tier left on the default.</p>
          <ModelPicker
            key={'allocator' + round}
            label="Allocator model"
            value={allocatorModel}
            onChange={setAllocatorModel}
            providers={providers}
            models={models}
            emptyLabel="Same as the default model"
          />
          <p className="muted small">The allocator reads each request and picks the workflow for it. A faster, cheaper model is often enough.</p>
          <ModelPicker
            key={'builder' + round}
            label="Workflow builder model"
            value={builderModel}
            onChange={setBuilderModel}
            providers={providers}
            models={models}
            emptyLabel="Same as the default model"
          />
          <p className="muted small">The workflow builder writes new workflows from a description, and makes the changes asked of them. A more capable model writes better workflows.</p>
          <h3>Model tiers</h3>
          <p className="muted small">
            On a workflow's page, each AI step uses the default model or one of these tiers. Change a tier's model here and every step on that
            tier uses the new one, with no workflow to edit: for example the most capable model for tier 1, and a fast, cheap one for tier 5.
          </p>
          {tierModels.map((tier, i) => (
            <ModelPicker
              key={'tier' + i + '-' + round}
              label={'Tier ' + (i + 1) + ' model'}
              value={tier}
              onChange={(model) => setTierModels((t) => t.map((x, j) => (j === i ? model : x)))}
              providers={providers}
              models={models}
              emptyLabel={'Same as the default model' + (defaultModel ? ' (' + nameOf(defaultModel) + ')' : '')}
            />
          ))}
          {providers.includes('anthropic') && (
            <label className="check">
              <input type="checkbox" checked={refusalFallback} onChange={(e) => setRefusalFallback(e.target.checked)} /> If Claude's safety check declines a
              request, let Anthropic retry it once on another Claude model it chooses
            </label>
          )}
          <p className="muted small">
            {fetchedAt
              ? 'The models listed were fetched from the providers on ' + new Date(fetchedAt).toLocaleString() + '. They are fetched again every day, and when a key is entered.'
              : 'The models are fetched from the providers when a key is entered, and every day after.'}
          </p>
          <Outcome error={error} note={note} />
          <div className="actions">
            <button className="primary" disabled={busy}>
              {setUp ? goOnLabel(setUp, changed) : 'Save'}
            </button>
            <button
              type="button"
              disabled={busy || !keyed.length || !defaultModel}
              onClick={() => {
                setTested(null);
                setOnOpen(false);
                void run(async () => void (await test()), '');
              }}
            >
              Test the keys
            </button>
            <button type="button" disabled={busy || !keyed.length} onClick={() => void fetchModels()}>
              Fetch models
            </button>
            {m.source === 'saved' && (
              <ClearButton
                what="AI model"
                loses="The API keys stored here will be deleted, and AI steps will stop working until a key is entered again."
                disabled={busy}
                onClear={() =>
                  void run(async () => {
                    // Show the starting values again, not the ones just cleared.
                    const now = (await save('DELETE', '/api/settings/model')).model;
                    setDefaultModel(now.defaultModel);
                    setAllocatorModel(now.allocatorModel);
                    setBuilderModel(now.builderModel);
                    setTierModels(now.tierModels);
                    setRefusalFallback(now.refusalFallback);
                    setModels(now.models);
                    setKeys(NO_KEYS);
                    setTested(null);
                    setRound((r) => r + 1);
                  }, 'Cleared.')
                }
              />
            )}
          </div>
        </div>
      </form>
    </>
  );
}

/* ---------- Address and time zone ---------- */

/** The time zone this computer is set to, if the browser says. */
function browserZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

function GeneralSection({ settings, save, onSaved, setUp }: SectionProps) {
  const g = settings.general;
  const here = window.location.origin;
  const [timezone, setTimezone] = useState(g.timezone);
  const changed = timezone !== g.timezone;
  const { busy, error, note, run } = useAction();
  const zones = zoneOptions(g.timezone);
  // The zone in force and this computer's own come first, so most people need not look through the whole list.
  const computerZone = browserZone();
  const suggested = [g.timezone, ...(computerZone && zoneLabel(computerZone) !== zoneLabel(g.timezone) ? [computerZone] : [])];

  return (
    <>
      <h2 className="section-title">Address and time zone</h2>
      <form
        className="panel"
        onSubmit={(e) => {
          e.preventDefault();
          if (setUp && !changed) return onSaved?.();
          void run(async () => {
            await save('PUT', '/api/settings/general', { appUrl: g.appUrl, timezone });
            onSaved?.();
          });
        }}
      >
        <div className="stack">
          <label>
            The address people open Nodstep at
            <input value={g.appUrl} readOnly />
          </label>
          <p className="muted small">
            This address is used in the links inside emails.{' '}
            {g.addressFixed
              ? 'It is set by whoever runs the server.'
              : here === g.appUrl
                ? 'To change it, open Nodstep at the new address and come back to this page.'
                : 'You are at a different address now: ' + here + '.'}
          </p>
          {!g.addressFixed && here !== g.appUrl && (
            <div className="actions">
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(async () => void (await save('PUT', '/api/settings/general', { appUrl: here, timezone })), 'The address is now ' + here + '.')}
              >
                Use {here} from now on
              </button>
            </div>
          )}
          <label>
            Time zone
            <select value={timezone} onChange={(e) => setTimezone(e.target.value)}>
              <optgroup label="Suggested">
                {suggested.map((z) => (
                  <option key={z} value={z}>
                    {zoneLabel(z)}
                    {z === computerZone && z !== g.timezone ? ' (this computer)' : ''}
                  </option>
                ))}
              </optgroup>
              <optgroup label="All time zones">
                {zones
                  .filter((z) => !suggested.some((x) => zoneLabel(x) === zoneLabel(z)))
                  .map((z) => (
                    <option key={z} value={z}>
                      {zoneLabel(z)}
                    </option>
                  ))}
              </optgroup>
            </select>
          </label>
          <p className="muted small">Used for schedules, and to count working days for time limits and reminders.</p>
          <Outcome error={error} note={note} />
          <div className="actions">
            <button className="primary" disabled={busy}>
              {setUp ? goOnLabel(setUp, changed) : 'Save'}
            </button>
          </div>
        </div>
      </form>
    </>
  );
}
