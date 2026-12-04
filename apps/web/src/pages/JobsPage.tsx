import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { JobStatus, JobSummaryDto, WorkflowSummaryDto } from '@nodstep/shared';
import { api, errorMessage, formatDate } from '../api';
import { encodeFiles, FilePicker, filesFit, NoAiNote, Status, STATUS_LABEL, useAiConnected, usePolling } from '../components';

/** The statuses offered by the Status filter, in the order a job moves through them. */
const STATUSES: JobStatus[] = ['pending', 'running', 'waiting', 'completed', 'failed', 'cancelled'];

/** `showTests`: test runs are only for system admins, who write workflows and test them. */
export function JobsPage({ showTests, mayStart }: { showTests: boolean; mayStart: boolean }) {
  const navigate = useNavigate();
  const ai = useAiConnected();
  const [jobs, setJobs] = useState<JobSummaryDto[] | null>(null);
  const [workflows, setWorkflows] = useState<WorkflowSummaryDto[]>([]);
  const [draft, setDraft] = useState<{ workflowId: string; subject: string; text: string } | null>(null);
  const [error, setError] = useState('');
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [tests, setTests] = useState(false);
  const [status, setStatus] = useState<JobStatus | ''>('');

  const load = useCallback(async () => {
    try {
      const query = new URLSearchParams();
      if (tests) query.set('tests', '1');
      if (status) query.set('status', status);
      setJobs(await api<JobSummaryDto[]>('GET', '/api/jobs' + (query.size ? '?' + query : '')));
      setError('');
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [tests, status]);
  usePolling(load);

  useEffect(() => {
    api<WorkflowSummaryDto[]>('GET', '/api/workflows')
      .then((all) => setWorkflows(all.filter((w) => w.canStart)))
      .catch(() => setWorkflows([]));
  }, []);

  const start = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    setBusy(true);
    setFormError('');
    try {
      const job = await api<JobSummaryDto>('POST', '/api/jobs', {
        workflowId: draft.workflowId,
        subject: draft.subject || undefined,
        text: draft.text,
        files: await encodeFiles(files),
      });
      navigate('/jobs/' + job.id);
    } catch (err) {
      setFormError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <>
      <div className="row">
        <h1>Jobs</h1>
        {workflows.length > 0 && (
          <button className="primary" disabled={!ai} onClick={() => setDraft({ workflowId: workflows[0]!.id, subject: '', text: '' })}>
            New job
          </button>
        )}
      </div>
      {!ai && workflows.length > 0 && <NoAiNote what="Starting a job" />}
      {error && <p className="error">{error}</p>}

      {draft && (
        <form className="panel" onSubmit={start}>
          <h2>Start a job</h2>
          <label>
            Workflow
            <select value={draft.workflowId} onChange={(e) => setDraft({ ...draft, workflowId: e.target.value })}>
              {workflows.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
          </label>
          <p className="muted">{workflows.find((w) => w.id === draft.workflowId)?.description}</p>
          <label>
            Subject (optional)
            <input value={draft.subject} onChange={(e) => setDraft({ ...draft, subject: e.target.value })} />
          </label>
          <label>
            Your request
            <textarea rows={5} value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} required autoFocus />
          </label>
          <FilePicker files={files} onChange={setFiles} disabled={busy} />
          {formError && <p className="error">{formError}</p>}
          <div className="actions">
            <button className="primary" disabled={busy || !filesFit(files)}>
              Start
            </button>
            <button
              type="button"
              onClick={() => {
                setDraft(null);
                setFiles([]);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      <div className="row filters">
        <label className="class-filter">
          Status
          <select value={status} onChange={(e) => setStatus(e.target.value as JobStatus | '')}>
            <option value="">All statuses</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABEL[s]}
              </option>
            ))}
          </select>
        </label>
        {showTests && (
          <label className="check">
            <input type="checkbox" checked={tests} onChange={(e) => setTests(e.target.checked)} />
            Show test runs instead
          </label>
        )}
      </div>
      {jobs?.length === 0 && (
        <p className="muted">
          {status
            ? 'No ' + (tests ? 'test runs' : 'jobs') + ' are ' + STATUS_LABEL[status].toLowerCase() + '.'
            : tests
            ? 'No test runs yet.'
            : !ai
              ? 'No jobs yet.'
              : !mayStart
                ? 'No jobs yet. You do not start jobs; the jobs you are asked to decide appear here.'
                : workflows.length === 0
                ? 'No jobs yet, and no workflow can be started yet. A business manager adds workflows under Workflows. You can also ask the AI from your Inbox.'
                : 'No jobs yet. Start one with New job, or ask the AI from your Inbox.'}
        </p>
      )}
      {jobs && jobs.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Job</th>
              <th>Request</th>
              <th>From</th>
              <th>Status</th>
              <th>Now at, or outcome</th>
              <th>Started</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((job) => (
              <tr key={job.id}>
                <td className="nowrap">
                  <Link to={'/jobs/' + job.id}>JOB-{job.number}</Link>
                  <div className="muted small">{job.workflowName}</div>
                </td>
                <td>{job.request}</td>
                <td>{job.requester.name}</td>
                <td>
                  <Status status={job.status} />
                </td>
                <td>{job.currentStep ?? job.outcome ?? ''}</td>
                <td className="nowrap">{formatDate(job.createdAt, true)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
