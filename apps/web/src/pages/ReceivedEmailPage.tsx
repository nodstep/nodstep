import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { AiMailboxStatusDto, ReceivedEmailDto, ReceivedEmailOutcome } from '@nodstep/shared';
import { api, errorMessage, formatDate } from '../api';

/** What handling an email led to, in words, and how it is shown: good, nothing started, or a problem. */
const OUTCOMES: Record<ReceivedEmailOutcome, { label: string; tone: 'completed' | 'cancelled' | 'waiting' | 'failed' }> = {
  job_started: { label: 'Started a job', tone: 'completed' },
  clarifying: { label: 'Asked the sender a question', tone: 'waiting' },
  planning: { label: 'Sent the sender a plan to approve', tone: 'waiting' },
  no_workflow: { label: 'No workflow fits; nothing started', tone: 'cancelled' },
  not_a_job: { label: 'Not a request; nothing started', tone: 'cancelled' },
  plan_cancelled: { label: 'Plan cancelled by the sender; nothing run', tone: 'cancelled' },
  approval_decided: { label: 'Approval decided by reply', tone: 'completed' },
  approval_unclear: { label: 'Reply could not be read as a decision', tone: 'waiting' },
  escalation_answered: { label: 'Question answered by reply', tone: 'completed' },
  event_delivered: { label: 'Reply passed to the job', tone: 'completed' },
  recorded: { label: 'Reply added to the job, which was not waiting for one', tone: 'completed' },
  ignored: { label: 'Ignored: sent automatically', tone: 'cancelled' },
  awaiting_confirmation: { label: 'Waiting for the sender to confirm it', tone: 'waiting' },
  unconfirmed: { label: 'Not confirmed by the sender; nothing done', tone: 'cancelled' },
  quarantined: { label: 'Quarantined', tone: 'failed' },
  failed: { label: 'Could not be handled', tone: 'failed' },
};

/** A certificate the mail server's connection could not be checked against: usually something in between, not the server. */
const CERTIFICATE = /certificate|self[- ]signed|CERT_|SELF_SIGNED/i;

/** Whether the AI mailbox is being read, and if the latest check failed, why. */
function MailboxStatus() {
  const [status, setStatus] = useState<AiMailboxStatusDto | null>(null);
  useEffect(() => {
    const load = () =>
      api<AiMailboxStatusDto>('GET', '/api/received-email/status')
        .then(setStatus)
        .catch(() => undefined);
    void load();
    // The worker checks the mailbox about every 30 seconds.
    const timer = window.setInterval(load, 30_000);
    return () => window.clearInterval(timer);
  }, []);
  if (!status) return null;
  if (!status.reading) {
    return (
      <p className="callout note">
        Nodstep is not reading the AI mailbox: no incoming mail server is set. Set one up under <Link to="/settings/email">Settings</Link>, in
        Email, under Reading the mailbox.
      </p>
    );
  }
  if (status.error) {
    return (
      <div className="callout error">
        <p>
          <strong>Nodstep could not read the AI mailbox</strong>
          {status.checkedAt && <> (last tried {formatDate(status.checkedAt, true)})</>}. Email sent to it waits there and is read once this
          is fixed.
        </p>
        <p>The mail server said: {status.error}</p>
        {CERTIFICATE.test(status.error) ? (
          <p className="small">
            The connection to the mail server did not show that server's own certificate. Usually something between this server and the
            mail server replaces it, such as antivirus software that scans email (for example AVG or Avast "Mail Shield") or a company
            firewall. Turn off its scanning of secure email connections on the computer that runs Nodstep, or ask whoever runs the
            network. Nodstep does not skip this check: it is what stops someone pretending to be your mail server.
          </p>
        ) : (
          <p className="small">
            Check the incoming mail server, the account and its password under <Link to="/settings/email">Settings</Link>, in Email, and use its
            Test button.
          </p>
        )}
      </div>
    );
  }
  if (!status.checkedAt) {
    return (
      <p className="muted small">
        The AI mailbox has not been checked yet. It is checked about every 30 seconds. The first check only notes where the mailbox ends:
        email already in it is left alone, and email sent after that is read.
      </p>
    );
  }
  return <p className="muted small">The AI mailbox was last checked {formatDate(status.checkedAt, true)}. It is checked about every 30 seconds.</p>;
}

/** Mail to the AI address, and what each email led to. */
export function ReceivedEmailPage() {
  const [params, setParams] = useSearchParams();
  const quarantinedOnly = params.get('show') === 'quarantined';
  const [items, setItems] = useState<ReceivedEmailDto[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    // An answer for the filter as it was before a quick change is not shown.
    let current = true;
    setItems(null);
    setError('');
    api<ReceivedEmailDto[]>('GET', '/api/received-email' + (quarantinedOnly ? '?show=quarantined' : ''))
      .then((list) => current && setItems(list))
      .catch((err: unknown) => current && setError(errorMessage(err)));
    return () => {
      current = false;
    };
  }, [quarantinedOnly]);

  return (
    <>
      <h1>Received email</h1>
      <p className="muted">
        Email sent to the AI address, newest first, and what each one led to. Only the sender, subject, what happened and why are shown, not the email's text. Quarantined
        email did not come from a verified user: it started nothing and the sender was not answered.
      </p>
      <MailboxStatus />
      <label className="check">
        <input type="checkbox" checked={quarantinedOnly} onChange={(e) => setParams(e.target.checked ? { show: 'quarantined' } : {})} /> Show
        only quarantined email
      </label>
      {error && <p className="error">{error}</p>}
      {!items && !error && <p className="muted">Loading…</p>}
      {items?.length === 0 && (
        <p className="muted">
          {quarantinedOnly
            ? 'Nothing has been quarantined.'
            : 'No email has been received yet. Only email that arrives after the AI mailbox is connected is read.'}
        </p>
      )}
      {items && items.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Received</th>
              <th>From</th>
              <th>Subject</th>
              <th>What happened</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => {
              const outcome = item.outcome ? OUTCOMES[item.outcome] : null;
              return (
                <tr key={item.id}>
                  <td className="nowrap">{formatDate(item.receivedAt, true)}</td>
                  <td>{item.from || <span className="muted">None</span>}</td>
                  <td>{item.subject || <span className="muted">No subject</span>}</td>
                  <td>
                    {outcome ? (
                      <span className={'badge status-' + outcome.tone}>{outcome.label}</span>
                    ) : (
                      <span className="badge status-pending">Being handled</span>
                    )}
                    {item.jobId && item.jobNumber !== null && (
                      <>
                        {' '}
                        <Link to={'/jobs/' + item.jobId}>JOB-{item.jobNumber}</Link>
                      </>
                    )}
                    {item.reason && <div className="muted small">{item.reason}</div>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </>
  );
}
