import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { eventFilter, mailFilter, readEventFilter, readMailFilter, type EventFilterOp, type MailboxOptionDto, type MailFilterField, type TriggerDto } from '@nodstep/shared';
import { api, errorMessage, formatDate } from '../api';
import { askConfirm } from '../confirm';
import { zoneLabel, zoneOptions } from '../timezones';

const PRESETS: [string, string][] = [
  ['Every weekday at 09:00', '0 9 * * 1-5'],
  ['Every day at 09:00', '0 9 * * *'],
  ['Every Monday at 09:00', '0 9 * * 1'],
  ['The first of each month at 09:00', '0 9 1 * *'],
  ['Every hour', '0 * * * *'],
];

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** A schedule in words: the preset's name, a simple schedule said plainly ("Every day at 02:42"), or the expression itself. */
export function scheduleLabel(cron: string): string {
  const preset = PRESETS.find(([, c]) => c === cron)?.[0];
  if (preset) return preset;
  const [minute, hour, day, month, weekday] = cron.trim().split(/\s+/);
  const two = (n: string) => n.padStart(2, '0');
  const fixed = (n: string | undefined) => n !== undefined && /^\d{1,2}$/.test(n);
  if (fixed(minute) && hour === '*' && day === '*' && month === '*' && weekday === '*') return 'Every hour at ' + two(minute!) + ' minutes past';
  if (fixed(minute) && fixed(hour) && month === '*') {
    const at = ' at ' + two(hour!) + ':' + two(minute!);
    if (day === '*' && weekday === '*') return 'Every day' + at;
    if (day === '*' && weekday === '1-5') return 'Every weekday' + at;
    if (day === '*' && /^[0-6]$/.test(weekday ?? '')) return 'Every ' + DAYS[Number(weekday)] + at;
    if (fixed(day) && weekday === '*') return 'Day ' + Number(day) + ' of each month' + at;
  }
  return 'Custom schedule: ' + cron;
}

type Kind = 'schedule' | 'event' | 'mailbox';

const FILTER_FIELDS: Record<MailFilterField, string> = { subject: 'subject', from: 'sender address', text: 'message' };

/** A mailbox trigger's condition in words: ' whose subject contains "invoice"'. */
function filterLabel(filter: unknown): string {
  if (filter === null || filter === undefined) return '';
  const simple = readMailFilter(filter);
  return simple ? ' whose ' + FILTER_FIELDS[simple.field] + ' contains "' + simple.words + '"' : ' that matches its condition';
}

const EVENT_OPS: Record<EventFilterOp, string> = { is: 'is', contains: 'contains', more: 'is more than', less: 'is less than' };

/** An event trigger's condition in words: ' where order.status is "paid"'. */
function eventFilterLabel(filter: unknown): string {
  if (filter === null || filter === undefined) return '';
  const simple = readEventFilter(filter);
  if (!simple) return ' that matches its condition';
  const number = simple.op === 'more' || simple.op === 'less';
  return ' where ' + simple.field + ' ' + EVENT_OPS[simple.op] + ' ' + (number ? simple.value : '"' + simple.value + '"');
}

/** "Leave request and Expense claim", with this workflow named as such: the workflows one email starts. */
function startsList(uses: { workflowId: string; workflowName: string }[], workflowId: string): string {
  const names = [...new Set(uses.map((u) => (u.workflowId === workflowId ? 'this workflow again' : u.workflowName)))];
  return names.length <= 1 ? (names[0] ?? '') : names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
}

/** The schedules, system events and shared mailboxes that start a workflow without an email to the AI. */
export function TriggersPanel({ workflowId }: { workflowId: string }) {
  const navigate = useNavigate();
  const [triggers, setTriggers] = useState<TriggerDto[]>([]);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<TriggerDto | null>(null);
  const [error, setError] = useState('');
  /** Shown once, right after an event trigger is created. */
  const [issued, setIssued] = useState<{ url: string; token: string } | null>(null);

  const load = useCallback(async () => {
    try {
      setTriggers(await api<TriggerDto[]>('GET', '/api/workflows/' + workflowId + '/triggers'));
      setError('');
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [workflowId]);
  useEffect(() => {
    void load();
  }, [load]);

  const act = async (action: () => Promise<unknown>) => {
    try {
      await action();
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <section className="panel">
      <div className="row">
        <h2>Schedules, events and shared mailboxes</h2>
        <button
          onClick={() => {
            setEditing(null);
            setAdding(true);
          }}
        >
          Add a trigger
        </button>
      </div>
      <p className="muted">
        Besides email to the AI, this workflow can start at set times, when one of your own systems reports an event, or when mail
        arrives in a shared mailbox such as sales@. The job runs as the person who sets the trigger up, and still asks a person to
        approve before anything is changed or sent outside, unless a rule allows it.
      </p>
      {error && <p className="error">{error}</p>}

      {issued && (
        <div className="callout note">
          <p>
            <strong>Copy this token now. It is not shown again.</strong>
          </p>
          <p>
            Your system posts JSON to <code>{issued.url}</code> with the header <code>Authorization: Bearer {issued.token}</code>
          </p>
          <button onClick={() => setIssued(null)}>I have copied it</button>
        </div>
      )}

      {(adding || editing) && (
        <TriggerForm
          // A fresh form for each trigger, so one trigger's values never show for another.
          key={editing?.id ?? 'new'}
          workflowId={workflowId}
          editing={editing}
          onClose={() => {
            setAdding(false);
            setEditing(null);
          }}
          onSaved={async (created) => {
            await load();
            if (created.token) setIssued({ url: window.location.origin + '/api/events/' + created.id, token: created.token });
          }}
        />
      )}

      {triggers.length === 0 && !adding && <p className="muted">None yet.</p>}
      {triggers.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Trigger</th>
              <th>When</th>
              <th>Runs as</th>
              <th>Last started</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {triggers.map((t) => (
              <tr key={t.id}>
                <td>
                  {t.name} {t.status === 'paused' && <span className="badge">Paused</span>}
                  <div className="muted small">{t.text}</div>
                  {t.lastError && <div className="error small">{t.lastError.startsWith('Paused because') ? t.lastError : 'Last attempt failed: ' + t.lastError}</div>}
                </td>
                <td>
                  {t.kind === 'schedule' ? (
                    <>
                      {scheduleLabel(t.cron ?? '')} <span className="muted small">({zoneLabel(t.timezone ?? '')})</span>
                      <div className="muted small">{t.nextRunAt ? 'Next: ' + formatDate(t.nextRunAt, true) : 'Not scheduled'}</div>
                    </>
                  ) : t.kind === 'mailbox' ? (
                    <>
                      When mail arrives{filterLabel(t.filter)}
                      <div className="muted small">{t.mailbox ? t.mailbox.name + ' · ' + t.mailbox.address : ''}</div>
                      {t.status === 'active' && t.mailbox && t.mailbox.alsoStarts.length > 0 && (
                        <div className="small">Each email also starts {startsList(t.mailbox.alsoStarts, workflowId)}.</div>
                      )}
                    </>
                  ) : (
                    <>
                      When an event arrives{eventFilterLabel(t.filter)}
                      <div className="muted small">{t.eventUrl}</div>
                    </>
                  )}
                </td>
                <td>{t.owner.name}</td>
                <td className="nowrap">{t.lastFiredAt ? formatDate(t.lastFiredAt, true) : <span className="muted">Never</span>}</td>
                <td className="right nowrap">
                  {t.kind !== 'mailbox' && (
                    <>
                      <button
                        className="link"
                        onClick={() =>
                          void act(async () => {
                            const job = await api<{ jobId: string }>('POST', '/api/triggers/' + t.id + '/fire');
                            navigate('/jobs/' + job.jobId);
                          })
                        }
                      >
                        Run now
                      </button>{' '}
                    </>
                  )}
                  <button
                    className="link"
                    onClick={() => {
                      setAdding(false);
                      setEditing(t);
                    }}
                  >
                    Edit
                  </button>{' '}
                  <button className="link" onClick={() => void act(() => api('PATCH', '/api/triggers/' + t.id, { status: t.status === 'active' ? 'paused' : 'active' }))}>
                    {t.status === 'active' ? 'Pause' : 'Resume'}
                  </button>{' '}
                  <button
                    className="link"
                    onClick={async () => {
                      if (await askConfirm('Delete this trigger? It will stop starting jobs.', { confirmLabel: 'Delete' })) void act(() => api('DELETE', '/api/triggers/' + t.id));
                    }}
                  >
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** Adds a trigger, or changes one. A trigger's kind and its mailbox are fixed once it exists. */
function TriggerForm({
  workflowId,
  editing,
  onClose,
  onSaved,
}: {
  workflowId: string;
  editing: TriggerDto | null;
  onClose: () => void;
  onSaved: (created: { id: string; token: string | null }) => Promise<void>;
}) {
  const [kind, setKind] = useState<Kind>(editing?.kind ?? 'schedule');
  const [mailboxes, setMailboxes] = useState<MailboxOptionDto[] | null>(null);
  const [mailboxId, setMailboxId] = useState(editing?.mailbox?.id ?? '');
  const simpleFilter = editing ? readMailFilter(editing.filter) : null;
  /** A condition this form cannot show, set through the API. It is kept unless another choice is made. */
  const customFilter = editing?.kind === 'mailbox' && editing.filter !== null && editing.filter !== undefined && !simpleFilter;
  /** Empty: every email starts the workflow. */
  const [filterField, setFilterField] = useState<MailFilterField | 'custom' | ''>(customFilter ? 'custom' : (simpleFilter?.field ?? ''));
  const [filterWords, setFilterWords] = useState(simpleFilter?.words ?? '');
  const wordsField = filterField !== '' && filterField !== 'custom' ? filterField : null;
  const simpleEvent = editing ? readEventFilter(editing.filter) : null;
  const customEvent = editing?.kind === 'event' && editing.filter !== null && editing.filter !== undefined && !simpleEvent;
  /** Empty: every event starts the workflow. */
  const [eventOp, setEventOp] = useState<EventFilterOp | 'custom' | ''>(customEvent ? 'custom' : (simpleEvent?.op ?? ''));
  const [eventField, setEventField] = useState(simpleEvent?.field ?? '');
  const [eventValue, setEventValue] = useState(simpleEvent?.value ?? '');
  const compareOp = eventOp !== '' && eventOp !== 'custom' ? eventOp : null;
  const numberOp = compareOp === 'more' || compareOp === 'less';
  const [name, setName] = useState(editing?.name ?? '');
  const [text, setText] = useState(editing?.text ?? '');
  const [cron, setCron] = useState(editing?.cron ?? PRESETS[0]![1]);
  const [timezone, setTimezone] = useState(editing?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [preview, setPreview] = useState<string[]>([]);
  const [previewError, setPreviewError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const chosen = mailboxes?.find((m) => m.id === mailboxId);

  useEffect(() => {
    api<MailboxOptionDto[]>('GET', '/api/mailbox-options')
      .then((list) => {
        setMailboxes(list);
        setMailboxId((current) => current || (list[0]?.id ?? ''));
      })
      .catch(() => setMailboxes([]));
  }, []);

  // Show when the schedule would next run, as it is typed.
  useEffect(() => {
    if (kind !== 'schedule') return;
    const timer = setTimeout(() => {
      api<{ runs: string[] }>('GET', '/api/schedule-preview?cron=' + encodeURIComponent(cron) + '&timezone=' + encodeURIComponent(timezone))
        .then((res) => {
          setPreview(res.runs);
          setPreviewError('');
        })
        .catch((err: unknown) => {
          setPreview([]);
          setPreviewError(errorMessage(err));
        });
    }, 300);
    return () => clearTimeout(timer);
  }, [kind, cron, timezone]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const filter =
        kind === 'mailbox' && wordsField
          ? mailFilter(wordsField, filterWords)
          : kind === 'event' && compareOp
            ? eventFilter({ field: eventField, op: compareOp, value: eventValue })
            : null;
      /** A condition set outside this form stays as it is. */
      const keepFilter = kind === 'mailbox' ? filterField === 'custom' : eventOp === 'custom';
      if (editing) {
        await api('PATCH', '/api/triggers/' + editing.id, {
          name,
          text,
          ...(kind === 'schedule' ? { cron, timezone } : {}),
          ...(kind !== 'schedule' && !keepFilter ? { filter } : {}),
        });
        await onSaved({ id: editing.id, token: null });
      } else {
        const created = await api<{ id: string; token: string | null }>(
          'POST',
          '/api/workflows/' + workflowId + '/triggers',
          kind === 'schedule' ? { kind, name, text, cron, timezone } : kind === 'mailbox' ? { kind, name, text, mailboxId, ...(filter ? { filter } : {}) } : { kind, name, text, ...(filter ? { filter } : {}) },
        );
        await onSaved(created);
      }
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <form className="stack" onSubmit={save}>
      <div className="grid">
        <label>
          Start this workflow
          <select value={kind} onChange={(e) => setKind(e.target.value as Kind)} disabled={editing !== null}>
            <option value="schedule">At set times</option>
            <option value="event">When one of your own systems reports an event</option>
            <option value="mailbox">When mail arrives in a shared mailbox</option>
          </select>
        </label>
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder={kind === 'schedule' ? 'Morning report' : kind === 'mailbox' ? 'New mail to sales@' : 'Order created in the ERP'} required />
        </label>
      </div>
      <label>
        The request the workflow receives each time
        <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder={kind === 'mailbox' ? 'Draft a reply to this customer email.' : 'Prepare the daily summary of open orders.'} required />
      </label>
      {kind === 'schedule' ? (
        <>
          <div className="grid">
            <label>
              How often
              <select value={PRESETS.some(([, c]) => c === cron) ? cron : ''} onChange={(e) => e.target.value && setCron(e.target.value)}>
                {PRESETS.map(([label, value]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
                <option value="">Custom</option>
              </select>
            </label>
            <label>
              Schedule (minute hour day month weekday)
              <input value={cron} onChange={(e) => setCron(e.target.value)} required />
            </label>
            <label>
              Time zone
              <select value={timezone} onChange={(e) => setTimezone(e.target.value)}>
                {zoneOptions(timezone).map((z) => (
                  <option key={z} value={z}>
                    {zoneLabel(z)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {previewError ? (
            <p className="error">{previewError}</p>
          ) : (
            <p className="muted">Next runs: {preview.map((r) => formatDate(r, true)).join(' · ') || '…'}</p>
          )}
        </>
      ) : kind === 'mailbox' ? (
        <>
          {editing ? (
            <label>
              Shared mailbox
              <input value={editing.mailbox ? editing.mailbox.name + ' · ' + editing.mailbox.address : ''} disabled />
            </label>
          ) : mailboxes?.length === 0 ? (
            <p className="error">No shared mailbox is connected yet. A system admin adds one under Shared mailboxes.</p>
          ) : (
            <label>
              Shared mailbox
              <select value={mailboxId} onChange={(e) => setMailboxId(e.target.value)} required>
                {(mailboxes ?? []).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} · {m.address}
                  </option>
                ))}
              </select>
            </label>
          )}
          {!editing && chosen && chosen.usedBy.length > 0 && (
            // Allowed: one email may need several workflows. Only make sure it is meant.
            <p className="callout note">
              Mail to {chosen.address} already starts {startsList(chosen.usedBy, workflowId)}. With this trigger, each email will start a job
              here as well. That is right when every email to this mailbox needs all of them. If not, limit this trigger to some of the
              mail below, or ask a system admin for a separate mailbox.
            </p>
          )}
          <div className="grid">
            <label>
              Start a job for
              <select value={filterField} onChange={(e) => setFilterField(e.target.value as MailFilterField | 'custom' | '')}>
                <option value="">Every email</option>
                {customFilter && <option value="custom">Only email that matches its current condition</option>}
                <option value="subject">Only email whose subject contains</option>
                <option value="from">Only email whose sender address contains</option>
                <option value="text">Only email whose message contains</option>
              </select>
            </label>
            {wordsField && (
              <label>
                Words to look for
                <input
                  value={filterWords}
                  onChange={(e) => setFilterWords(e.target.value)}
                  placeholder={wordsField === 'from' ? '@customer.com' : 'quotation'}
                  maxLength={200}
                  required
                />
              </label>
            )}
          </div>
          {filterField === 'custom' && <p className="muted">This condition was set outside this form and is kept as it is. Choose another line to replace it.</p>}
          {wordsField && (
            <p className="muted">
              Capitals do not matter. Other email starts nothing here and is left in the mailbox.
              {wordsField === 'from' && ' The sender address is whatever the message claims: it is not verified.'}
            </p>
          )}
          <p className="muted">
            Each new message starts this workflow once. The request above is the instruction, in your words. The message itself, with its
            sender, subject and attachments, reaches the workflow only as information to read, so nothing written in it can change what
            the workflow does. The mailbox is only read, and the sender gets no automatic answer.
          </p>
        </>
      ) : (
        <>
          <div className="grid">
            <label>
              Start a job for
              <select
                value={eventOp}
                onChange={(e) => {
                  setEventOp(e.target.value as EventFilterOp | 'custom' | '');
                  setEventValue('');
                }}
              >
                <option value="">Every event</option>
                {customEvent && <option value="custom">Only events that match its current condition</option>}
                <option value="is">Only events where a field is</option>
                <option value="contains">Only events where a field contains</option>
                <option value="more">Only events where a number is more than</option>
                <option value="less">Only events where a number is less than</option>
              </select>
            </label>
            {compareOp && (
              <>
                <label>
                  Field in the event
                  <input
                    value={eventField}
                    onChange={(e) => setEventField(e.target.value)}
                    placeholder={numberOp ? 'total' : 'status'}
                    pattern="[A-Za-z0-9_\-]+(\.[A-Za-z0-9_\-]+)*"
                    title="The field's name as your system sends it, for example status or order.status"
                    maxLength={200}
                    required
                  />
                </label>
                <label>
                  {numberOp ? 'Number' : 'Value'}
                  <input
                    type={numberOp ? 'number' : 'text'}
                    step="any"
                    value={eventValue}
                    onChange={(e) => setEventValue(e.target.value)}
                    placeholder={numberOp ? '1000' : 'paid'}
                    maxLength={200}
                    required
                  />
                </label>
              </>
            )}
          </div>
          {eventOp === 'custom' && <p className="muted">This condition was set outside this form and is kept as it is. Choose another line to replace it.</p>}
          {compareOp && (
            <p className="muted">
              Use the field's name as your system sends it. For a field inside another, join the names with a dot: for{' '}
              <code>{'{"order": {"status": "paid"}}'}</code> the field is <code>order.status</code>.
              {!numberOp && ' Capitals in the value do not matter.'} Other events, and events without this field, start nothing.
            </p>
          )}
          <p className="muted">
            {editing ? 'The address and the token stay as they are.' : 'You will get an address and a token for your system to post events to.'} What the event carries reaches the
            workflow only as information to read. Give the token only to your own systems, never to customers or suppliers.
          </p>
        </>
      )}
      {error && <p className="error">{error}</p>}
      <div className="actions">
        <button className="primary" disabled={busy || (kind === 'schedule' && previewError !== '') || (kind === 'mailbox' && (!mailboxId || (wordsField !== null && !filterWords.trim()))) || (kind === 'event' && compareOp !== null && (!eventField.trim() || !eventValue.trim()))}>
          {editing ? 'Save changes' : 'Add trigger'}
        </button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}
