import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { actsAsYouText, type AskResultDto, type InboxItemDto } from '@nodstep/shared';
import { api, errorMessage, formatDate } from '../api';
import { askConfirm } from '../confirm';
import { encodeFiles, FilePicker, Fields, fileSize, filesFit, NoAiNote, useAiConnected, usePolling, Value } from '../components';

/** The AI's words without a closing full stop, so a sentence around them does not get two. */
const bare = (text: string): string => text.trim().replace(/[.\s]+$/, '');
const sentence = (text: string): string => bare(text) + '.';

/** Everything waiting for the signed-in user. */
/** What was just done with an item, said once it has left the inbox: "Approved. JOB-1011 carries on." */
interface Done {
  what: string;
  jobId: string;
  jobNumber: number;
}

/** `mayStart`: whether this person may start any workflow, and so ask the AI for work. */
export function InboxPage({ mayStart }: { mayStart: boolean }) {
  const [items, setItems] = useState<InboxItemDto[] | null>(null);
  const [error, setError] = useState('');
  const [done, setDone] = useState<Done | null>(null);

  const load = useCallback(async () => {
    try {
      setItems(await api<InboxItemDto[]>('GET', '/api/inbox'));
      setError('');
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);
  usePolling(load);

  // A link from an approval email names one item and carries a signature.
  const [params] = useSearchParams();
  const linked = params.get('item');
  const sig = params.get('sig');
  const [linkValid, setLinkValid] = useState<boolean | null>(null);
  useEffect(() => {
    if (!linked || !sig) return;
    api<{ valid: boolean }>('GET', '/api/inbox/link?item=' + encodeURIComponent(linked) + '&sig=' + encodeURIComponent(sig))
      .then((res) => setLinkValid(res.valid))
      .catch(() => setLinkValid(false));
  }, [linked, sig]);
  const found = linkValid && items?.some((item) => item.id === linked);

  return (
    <>
      <h1>Inbox</h1>
      {mayStart && <AskPanel />}
      {error && <p className="error">{error}</p>}
      {linked && linkValid === false && <p className="error">This link is not valid. Your inbox is shown below.</p>}
      {linked && linkValid && items && !found && <p className="muted">The item in your link is no longer waiting for you.</p>}
      {done && (
        <p className="callout note" role="status">
          {done.what}. <Link to={'/jobs/' + done.jobId}>JOB-{done.jobNumber}</Link> {done.what === 'Cancelled' ? 'has ended.' : 'carries on.'}
        </p>
      )}
      {items?.length === 0 && <p className="muted">Nothing is waiting for you.</p>}
      {items?.map((item) => (
        <Item
          key={item.id}
          item={item}
          onDone={async (what) => {
            setDone(what ? { what, jobId: item.jobId, jobNumber: item.jobNumber } : null);
            await load();
          }}
          highlight={Boolean(found) && item.id === linked}
        />
      ))}
    </>
  );
}

/**
 * "Ask the AI": the same as emailing the AI mailbox. The AI starts the
 * workflow that fits, asks a question, or says that no workflow fits.
 */
function AskPanel() {
  const ai = useAiConnected();
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<AskResultDto | null>(null);
  const [error, setError] = useState('');

  const ask = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const answer = await api<AskResultDto>('POST', '/api/requests', { text, files: await encodeFiles(files) });
      setResult(answer);
      // After a question, the request and its files stay, to add to and ask again.
      if (answer.outcome === 'job_started' || answer.outcome === 'not_a_job') {
        setText('');
        setFiles([]);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (!ai) {
    return (
      <section className="panel">
        <h2>Ask the AI</h2>
        <NoAiNote what="Asking the AI" />
      </section>
    );
  }

  return (
    <form className="panel" onSubmit={ask}>
      <h2>Ask the AI</h2>
      <p className="muted small">
        Say what you need, as you would in an email to the AI. It starts the workflow that fits, or tells you when no workflow fits yet. Anything
        that changes something or is sent outside the company waits for approval, unless a rule allows it.
      </p>
      <textarea
        aria-label="Your request"
        rows={3}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="For example: I need a new office chair. The quote is attached."
        required
        minLength={3}
      />
      <FilePicker files={files} onChange={setFiles} disabled={busy} />
      {error && <p className="error">{error}</p>}
      {result?.outcome === 'job_started' && (
        <p className="callout note">
          Started <Link to={'/jobs/' + result.jobId}>JOB-{result.jobNumber}</Link>, using the {result.workflowName} workflow
          {result.interpretation ? '. The AI read it as: ' + sentence(result.interpretation) : '.'} Anything that needs you will appear in this inbox.
        </p>
      )}
      {result?.outcome === 'question' && (
        <p className="callout note">
          {result.question} Add the answer to your request above and ask again.
        </p>
      )}
      {result?.outcome === 'no_workflow' && (
        <p className="callout note">
          The AI understood {result.interpretation ? 'it as: ' + bare(result.interpretation) : 'your request'},{' '}
          {result.limited
            ? 'but none of the workflows you may start handles it, so nothing was started. If you should be able to, ask a system admin.'
            : 'but there is no workflow for it yet, so nothing was started. A business manager can add one under Workflows.'}
        </p>
      )}
      {result?.outcome === 'not_a_job' && <p className="callout note">That does not look like a request for work, so nothing was started.</p>}
      <div className="actions">
        <button className="primary" disabled={busy || !filesFit(files)}>
          {busy ? 'Reading your request…' : 'Ask'}
        </button>
      </div>
    </form>
  );
}

function Item({ item, onDone, highlight }: { item: InboxItemDto; onDone: (what?: string) => Promise<void>; highlight: boolean }) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (highlight) ref.current?.scrollIntoView({ block: 'center' });
  }, [highlight]);
  // Approve: the values to check. Information: the answers already known, so only what is missing needs filling in.
  const [form, setForm] = useState<Record<string, unknown>>(item.editable ?? {});
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const send = async (path: string, body: unknown, what?: string) => {
    setBusy(true);
    setError('');
    try {
      await api('POST', path, body);
      await onDone(what);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  const decide = (decision: 'approved' | 'rejected') => {
    // Send only the fields the approver changed.
    const edits = Object.fromEntries(Object.entries(form).filter(([k, v]) => item.editable && v !== item.editable[k]));
    return send('/api/approvals/' + item.id + '/decide', {
      decision,
      comment: text || undefined,
      ...(decision === 'approved' && Object.keys(edits).length ? { edits } : {}),
    }, decision === 'approved' ? 'Approved' : 'Rejected');
  };

  const kind =
    item.kind === 'failed'
      ? 'A job stopped'
      : item.kind === 'escalation'
        ? 'The AI needs a decision'
        : item.mode === 'approve'
          ? 'Approval'
          : 'Information needed';

  return (
    <section className={highlight ? 'panel highlight' : 'panel'} ref={ref}>
      <p className="eyebrow">
        {kind} · <Link to={'/jobs/' + item.jobId}>JOB-{item.jobNumber}</Link> · {item.workflowName} · from {item.requester.name} ·{' '}
        {formatDate(item.createdAt, true)}
      </p>
      <h2>{item.title}</h2>

      {item.show && item.show.length > 0 && (
        <dl className="kv">
          {item.show.map((row) => (
            <div key={row.label}>
              <dt>{row.label}</dt>
              <dd>{row.value === null || row.value === '' ? <span className="muted">Not given</span> : <Value value={row.value} />}</dd>
            </div>
          ))}
        </dl>
      )}

      {item.next && item.next.length > 0 && (
        <>
          <h3 className="sub">If you approve</h3>
          {item.next.map((step, i) => (
            <div key={i}>
              <p className="small">
                <strong>{step.step}</strong> <span className="muted">({step.action}{step.items !== undefined ? ', once for each of ' + step.items + ' items' : ''})</span>
              </p>
              {step.params.length > 0 && (
                <dl className="kv">
                  {step.params.map((p) => (
                    <div key={p.label}>
                      <dt>{p.label}</dt>
                      <dd>{p.later ? <span className="muted">{p.later}</span> : p.value === null || p.value === '' ? <span className="muted">Not given</span> : <Value value={p.value} />}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          ))}
        </>
      )}

      {/* Before deciding, the approver knows which steps will be done in another system as them. */}
      {item.actsAsYou?.map((s) => (
        <p key={s.step} className="callout note">
          {actsAsYouText(s)}
        </p>
      ))}

      {item.files && item.files.length > 0 && (
        <>
          <h3 className="sub">Files of this job</h3>
          <p className="muted small">Open them before deciding: a later step may email them.</p>
          <ul className="plain files">
            {item.files.map((f) => (
              <li key={f.id}>
                <a href={'/api/jobs/' + item.jobId + '/files/' + f.id} download={f.filename}>
                  {f.filename}
                </a>{' '}
                <span className="muted small">
                  ({fileSize(f.size)}, {f.origin ? 'from ' + f.origin + (f.mayLeave ? '' : '; may not be emailed outside the company') : f.from === 'made' ? 'made by this job' : 'sent with the request'})
                </span>
              </li>
            ))}
          </ul>
        </>
      )}

      {item.kind === 'failed' && (
        <>
          {item.error && <p className="error">{item.error}</p>}
          <p className="muted">
            {item.blockedByRule
              ? item.mayRetry
                ? `A company rule stopped this job at "${item.stepName}", so nothing more was done. Trying again only helps once the rule is changed under Rules. Otherwise cancel the job.`
                : `A company rule stopped this job at "${item.stepName}", so nothing more was done. If the rule should allow it, ask a system admin to change it. If not, cancel the job.`
              : 'Fix the cause, then try the step again. Steps before it are not repeated. If the job is no longer needed, cancel it.'}
          </p>
          {error && <p className="error">{error}</p>}
          <div className="actions">
            {item.mayRetry !== false && (
              <button type="button" className="primary" disabled={busy} onClick={() => void send('/api/jobs/' + item.jobId + '/retry', {})}>
                Retry the failed step
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                if (await askConfirm('Cancel JOB-' + item.jobNumber + '? The stopped step will not be tried again, and the job ends as cancelled.', { confirmLabel: 'Cancel the job' })) {
                  void send('/api/jobs/' + item.jobId + '/cancel', {}, 'Cancelled');
                }
              }}
            >
              Cancel the job
            </button>
            <Link to={'/jobs/' + item.jobId}>Open the job</Link>
          </div>
        </>
      )}

      {item.kind === 'escalation' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void send('/api/escalations/' + item.id + '/answer', { answer: text }, 'Answered');
          }}
        >
          {item.missing && <p className="muted">What is missing: {item.missing}</p>}
          <label>
            Your decision
            <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} required />
          </label>
          <p className="muted">The step runs again with your decision. It is recorded on the job.</p>
          {error && <p className="error">{error}</p>}
          <div className="actions">
            <button className="primary" disabled={busy}>
              Send decision
            </button>
          </div>
        </form>
      )}

      {item.kind === 'approval' && item.mode === 'provide_input' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void send('/api/approvals/' + item.id + '/decide', { decision: 'input_provided', value: form }, 'Sent');
          }}
        >
          <Fields schema={item.inputSchema} value={form} onChange={setForm} />
          {error && <p className="error">{error}</p>}
          <div className="actions">
            <button className="primary" disabled={busy}>
              Send
            </button>
          </div>
        </form>
      )}

      {item.kind === 'approval' && item.mode === 'approve' && (
        <form onSubmit={(e) => e.preventDefault()}>
          {item.editable && (
            <fieldset className="stack">
              <legend>You can edit this before approving</legend>
              <Fields value={form} onChange={setForm} />
            </fieldset>
          )}
          <label>
            Comment (optional)
            <textarea rows={1} value={text} onChange={(e) => setText(e.target.value)} />
          </label>
          {error && <p className="error">{error}</p>}
          <div className="actions">
            <button className="primary" disabled={busy} onClick={() => void decide('approved')}>
              Approve
            </button>
            <button className="danger" disabled={busy} onClick={() => void decide('rejected')}>
              Reject
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
