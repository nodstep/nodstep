import { useCallback, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { describeLogic, fieldName, logicPaths, outcomeLabel, pathLabel, ruleTitle, type ExplainNames, type JobDto, type StepDto } from '@nodstep/shared';
import { api, errorMessage, formatDate } from '../api';
import { askConfirm } from '../confirm';
import { fileSize, isFlat, KeyValues, Status, usePolling, Value } from '../components';

/** Where a piece of evidence came from: "Request", or a file's name exactly as it was sent. */
const sourceName = (source: string): string => (/\.[a-z0-9]{2,5}$/i.test(source) ? source : fieldName(source));

/** Files to download, each with its size and, for a sent file, the email it went out with. */
function FileList({ files, jobId, title }: { files: JobDto['files']; jobId: string; title?: string }) {
  if (files.length === 0) return null;
  return (
    <>
      {title && <h3>{title}</h3>}
      <ul className="plain files">
        {files.map((f) => (
          <li key={f.id}>
            {f.removed ? (
              f.filename
            ) : (
              <a href={'/api/jobs/' + jobId + '/files/' + f.id} download={f.filename}>
                {f.filename}
              </a>
            )}{' '}
            <span className="muted small">
              ({fileSize(f.size)}
              {f.subject ? ', with the email "' + f.subject + '"' : ''}
              {f.origin ? ', from ' + f.origin + (f.mayLeave ? '' : '; may not be emailed outside the company') : ''}
              {f.removed ? '; contents removed after the days set under Settings' : ''})
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

const TYPE_LABEL: Record<StepDto['nodeType'], string> = {
  ai: 'AI',
  action: 'Action',
  approval: 'Person',
  condition: 'Condition',
  wait: 'Wait',
};

function duration(step: StepDto): string {
  if (!step.finishedAt) return '';
  const ms = new Date(step.finishedAt).getTime() - new Date(step.startedAt).getTime();
  if (ms < 1000) return ms + ' ms';
  if (ms < 90_000) return (ms / 1000).toFixed(1) + ' s';
  if (ms < 5_400_000) return Math.round(ms / 60_000) + ' min';
  return (ms / 3_600_000).toFixed(1) + ' h';
}

function approvalLine(approval: NonNullable<StepDto['approval']>, dryRun: boolean): string {
  if (!approval.decision) return 'Waiting for ' + approval.approver;
  // Decided without a person: passed by itself in a test run, or nobody answered in time.
  if (!approval.decidedBy) {
    if (dryRun) return 'Passed automatically (test run)';
    if (approval.decision === 'timed_out') return 'Nobody answered in time';
  }
  const channel = approval.channel ? ' (' + (approval.channel === 'ui' ? 'web UI' : approval.channel === 'slack' ? 'Slack' : 'email') + ')' : '';
  const comment = approval.comment ? ' — “' + approval.comment + '”' : '';
  const DECISIONS: Record<string, string> = {
    approved: 'Approved',
    edited: 'Approved with changes',
    rejected: 'Rejected',
    input_provided: 'Answered',
    timed_out: 'Nobody answered in time',
  };
  return (approval.decidedBy ?? 'Nobody') + ': ' + (DECISIONS[approval.decision] ?? approval.decision) + channel + comment;
}

/** The job timeline: every step run in order, with what went in and what came out. */
export function JobPage() {
  const { id } = useParams();
  const [job, setJob] = useState<JobDto | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setJob(await api<JobDto>('GET', '/api/jobs/' + id));
      setError('');
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [id]);
  // A completed, failed or cancelled job no longer changes by itself: stop asking for it.
  // Retry sets the job running again, and the reload after it turns polling back on.
  const ended = !!job && job.id === id && (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled');
  usePolling(load, 3000, !ended);

  const act = async (action: 'cancel' | 'retry') => {
    try {
      await api('POST', '/api/jobs/' + id + '/' + action);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  if (!job) return error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>;
  // Steps by their names in the workflow, also the ones this job never reached.
  const names: ExplainNames = {
    step: (id) => (job.stepNames[id] ? '"' + job.stepNames[id] + '"' : undefined),
  };
  const trigger = job.trigger as { subject?: string; text?: string; quoted?: string } | null;
  // A failed job that can be retried has stopped, not finished: it can still go on.
  const where =
    job.canRetry && job.finishedAt
      ? ', stopped ' + formatDate(job.finishedAt, true) + (job.currentStep ? ' at: ' + job.currentStep : '')
      : job.finishedAt
        ? ', finished ' + formatDate(job.finishedAt, true) + (job.outcome ? '. ' + job.outcome : '')
        : job.currentStep
          ? '. Now at: ' + job.currentStep
          : '';

  return (
    <>
      <p className="eyebrow">
        <Link to="/jobs">Jobs</Link> · {job.workflowName}
      </p>
      <div className="row">
        <h1>
          JOB-{job.number} <Status status={job.status} /> {job.dryRun && <span className="badge">Test run</span>}
        </h1>
        <div className="actions">
          {job.canRetry && (
            <button className="primary" onClick={() => void act('retry')}>
              Retry the failed step
            </button>
          )}
          {job.canCancel && (
            <button
              onClick={async () => {
                if (job.status !== 'failed' || (await askConfirm('Cancel this job? The failed step will not be tried again, and the job ends as cancelled.', { confirmLabel: 'Cancel the job' }))) void act('cancel');
              }}
            >
              Cancel job
            </button>
          )}
        </div>
      </div>
      {error && <p className="error">{error}</p>}
      <p className="muted">
        Started by {job.requester.name} on {formatDate(job.createdAt, true)}
        {where}.
      </p>
      {job.dryRun && (
        <p className="callout note">This is a test run. Emails and other actions were not carried out, and approvals passed by themselves.</p>
      )}
      {job.error && <p className={job.status === 'failed' ? 'error' : 'muted'}>{job.error}</p>}

      <section className="panel">
        <h2>Request</h2>
        {trigger?.subject && <p className="strong">{trigger.subject}</p>}
        <p className="prewrap">{trigger?.text}</p>
        {trigger?.quoted && (
          <details>
            <summary>Forwarded or quoted with it</summary>
            <p className="prewrap muted">{trigger.quoted}</p>
          </details>
        )}
        <FileList title="Files sent with the request" files={job.files.filter((f) => f.from === 'request')} jobId={job.id} />
      </section>

      {job.files.some((f) => f.from !== 'request') && (
        <section className="panel">
          <h2>Files from this job</h2>
          <FileList title="From other systems" files={job.files.filter((f) => f.from === 'system')} jobId={job.id} />
          <FileList title="Made by this job" files={job.files.filter((f) => f.from === 'made')} jobId={job.id} />
          {job.files.some((f) => f.from === 'sent') && (
            <>
              <h3>Sent with emails</h3>
              <p className="muted small">What the job attached to the emails it sent, such as a spreadsheet or a calendar invite.</p>
              <FileList files={job.files.filter((f) => f.from === 'sent')} jobId={job.id} />
            </>
          )}
        </section>
      )}

      <h2>Timeline</h2>
      {job.steps.length === 0 && <p className="muted">No steps have run yet.</p>}
      <ol className="timeline">
        {job.steps.map((step) => (
          <Step key={step.id} step={step} names={names} dryRun={job.dryRun} ended={job.status === 'completed' || job.status === 'cancelled'} requester={job.requester.name} />
        ))}
      </ol>
    </>
  );
}

function Step({ step, names, dryRun, ended, requester }: { step: StepDto; names: ExplainNames; dryRun: boolean; ended: boolean; requester: string }) {
  // A step still waiting when the job ended, such as the other approval after a rejection on a parallel branch.
  const notNeeded = ended && step.status === 'waiting';
  const facts = [
    formatDate(step.startedAt, true),
    duration(step),
    step.tokens ? step.tokens.toLocaleString() + ' tokens' : '',
    step.cost ? 'US$' + Number(step.cost).toFixed(4) : '',
    step.attempt > 1 ? 'attempt ' + step.attempt : '',
  ].filter(Boolean);
  const hasInput = step.input !== null && step.nodeType !== 'approval';
  // A decided approval already reads as one line: who decided what, and their comment. Only values they gave or changed add to it.
  const given = step.approval ? (step.output as { value?: unknown } | null)?.value : undefined;
  const output = step.approval ? (given === null || given === undefined || (typeof given === 'object' && Object.keys(given).length === 0) ? null : given) : step.output;
  const condition = step.nodeType === 'condition' && !!step.input && typeof step.input === 'object' && 'expression' in step.input;

  return (
    <li className={'step step-' + step.status}>
      <div className="step-head">
        <span className="type">{TYPE_LABEL[step.nodeType]}</span>
        <strong>{step.nodeName}</strong>
        {notNeeded ? <span className="badge">Not needed</span> : <Status status={step.status} />}
        {step.outcome && <span className="badge">{outcomeLabel(step.outcome)}</span>}
        <span className="muted small push">{facts.join(' · ')}</span>
      </div>

      {step.error && <p className="error">{step.error}</p>}
      {step.approval && <p>{notNeeded ? 'Not decided: the job ended before ' + step.approval.approver + ' decided.' : approvalLine(step.approval, dryRun)}</p>}
      {step.approval?.approverWhy && !dryRun && (
        <p className="muted small">
          Asked {step.approval.approver}, because {step.approval.approverWhy}.
        </p>
      )}

      {step.escalation && (
        <div className="callout">
          <p>
            <strong>Question for {step.escalation.assignedTo}:</strong> {step.escalation.question}
          </p>
          {step.escalation.answer ? (
            <p>
              <strong>{step.escalation.decidedBy} decided:</strong> {step.escalation.answer}
            </p>
          ) : (
            <p className="muted">Not answered yet.</p>
          )}
        </div>
      )}

      {condition && <ConditionCheck step={step} names={names} />}

      {!condition && (hasInput || output !== null) && (
        // Nested input or output needs the card's whole width: then Input sits above Output, not beside it.
        <div className={isFlat(hasInput ? step.input : null) && isFlat(output) ? 'io' : 'io io-wide'}>
          {hasInput && (
            <div>
              <h3>Input</h3>
              <KeyValues data={step.input} />
            </div>
          )}
          {output !== null && (
            <div>
              <h3>{step.approval ? 'Values given' : 'Output'}</h3>
              {/* An action that would change or send something is only pretended in a test run: say so, not "Sent: No". */}
              {dryRun && step.nodeType === 'action' && (output as { sent?: unknown }).sent === false ? (
                <p className="muted">Not carried out: this is a test run.</p>
              ) : (
                <KeyValues data={output} />
              )}
            </div>
          )}
        </div>
      )}

      {actedAsNote(step.trace, requester) && <p className="muted small">{actedAsNote(step.trace, requester)}</p>}

      {step.evidence.length > 0 && (
        <>
          <h3>Evidence</h3>
          <ul className="evidence">
            {step.evidence.map((e, i) => (
              <li key={i}>
                {fieldName(e.field)} from {sourceName(e.source)}: “{e.quote}”
              </li>
            ))}
          </ul>
        </>
      )}

      {unreadFiles(step.trace).length > 0 && (
        <>
          <h3>Attachments not read</h3>
          <ul className="evidence">
            {unreadFiles(step.trace).map((u) => (
              <li key={u.filename}>
                <code>{u.filename}</code>: {u.reason}
              </li>
            ))}
          </ul>
        </>
      )}

      {step.rules.length > 0 && (
        <>
          <h3>Rules applied</h3>
          <ul className="evidence">
            {step.rules.map((rule) => (
              <li key={rule.id + ':' + rule.version}>
                {/* A check's summary is the message it stops a step with: on a step that went on, the check passed. */}
                {rule.kind === 'check' && step.status === 'completed' ? (
                  <>
                    Check passed. <span className="muted">Had it failed, the step would have stopped with: “{rule.summary}”</span>
                  </>
                ) : (
                  ruleTitle(rule.summary)
                )}{' '}
                <span className="muted small">(version {rule.version})</span>
              </li>
            ))}
          </ul>
        </>
      )}

      {step.trace !== null && (
        <details>
          <summary>Full trace</summary>
          {/* For technical users: exactly what was recorded. */}
          <pre className="json">{JSON.stringify(step.trace, null, 2)}</pre>
        </details>
      )}
    </li>
  );
}

/** A company value such as "purchase_approval_limit = 1000" reads "Purchase approval limit: 1000". */
/**
 * Whose key an action of another system was called with, as recorded in its
 * trace: the requester's own, or the approver's the step acts as, so that
 * system shows them as the one who acted; or the connector's shared credentials.
 */
function actedAsNote(trace: unknown, requester: string): string | null {
  const record = trace as { actedAs?: unknown; items?: { actedAs?: unknown }[]; actingFor?: { name?: string; approverOf?: string } } | null;
  const used = new Set(
    [record?.actedAs, ...(Array.isArray(record?.items) ? record.items.map((i) => i?.actedAs) : [])].filter((a) => a === 'requester' || a === 'approver' || a === 'shared'),
  );
  if (used.size === 0) return null;
  if (used.has('approver')) {
    const by = record?.actingFor;
    return 'Done with ' + (by?.name ?? 'the approver') + "'s own key (approver of “" + (by?.approverOf ?? 'an earlier step') + '”).';
  }
  if (used.size > 1) return 'Done partly with ' + requester + "'s own key and partly with the shared credentials.";
  return used.has('requester') ? 'Done with ' + requester + "'s own key." : 'Done with the shared credentials.';
}

/** Attachments an AI step was given but could not read, as recorded in its trace. */
function unreadFiles(trace: unknown): { filename: string; reason: string }[] {
  const prompt = (trace as { prompt?: { unreadFiles?: unknown } } | null)?.prompt;
  return Array.isArray(prompt?.unreadFiles) ? (prompt.unreadFiles as { filename: string; reason: string }[]) : [];
}

/** A condition step: the test in words, the values it read, and what came out. */
function ConditionCheck({ step, names }: { step: StepDto; names: ExplainNames }) {
  const input = step.input as { expression: unknown; values?: Record<string, unknown> };
  const result = (step.output as { value?: unknown } | null)?.value;
  return (
    <>
      <dl className="kv">
        <div>
          <dt>Test</dt>
          <dd>{describeLogic(input.expression, names)}</dd>
        </div>
        {/* In the order the test reads them: the stored values do not keep an order. */}
        {logicPaths(input.expression)
          .filter((path) => input.values && path in input.values)
          .map((path) => (
            <div key={path}>
              <dt>{pathLabel(path, names)}</dt>
              <dd>
                {/* A rule's amount as the Rules page shows it: "1,000". */}
                {path.startsWith('rules.') && typeof input.values![path] === 'number' ? (
                  (input.values![path] as number).toLocaleString('en')
                ) : (
                  <Value value={input.values![path]} />
                )}
              </dd>
            </div>
          ))}
        {step.output !== null && (
          <div>
            <dt>Result</dt>
            <dd>
              <strong>
                <Value value={result} />
              </strong>
            </dd>
          </div>
        )}
      </dl>
      <details>
        <summary>Exact test (what the engine ran)</summary>
        <pre className="json">{JSON.stringify(input.expression, null, 2)}</pre>
      </details>
    </>
  );
}
