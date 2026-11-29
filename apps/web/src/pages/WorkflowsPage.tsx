import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { changeWords, clip, mayWorkOnWorkflow, ruleKind, ruleTitle, tierOf, tierRef, WORKFLOW_PERMISSIONS, type Permissions } from '@nodstep/shared';
import type { AiModelsDto, JobSummaryDto, RuleDto, StepDiff, StepLine, WorkflowDefinition, WorkflowDto, WorkflowSummaryDto, WorkflowVersionDto } from '@nodstep/shared';
import { api, errorMessage, formatDate } from '../api';
import { askConfirm } from '../confirm';
import { encodeFiles, FilePicker, filesFit, NoAiNote, StepLines, useAiConnected } from '../components';
import { TriggersPanel } from './TriggersPanel';

const stateOf = (w: WorkflowSummaryDto) =>
  w.proposed ? 'Proposed, not approved yet' : w.retired ? 'Retired' : w.draftVersionId ? 'Active, with a draft waiting' : 'Active';

/** Every workflow, for the people who may draft them or put them into use, and the ways to add one. */
export function WorkflowsPage({ permissions }: { permissions: Permissions }) {
  // A new workflow needs drafting on all workflows.
  const mayWriteNew = mayWorkOnWorkflow(permissions, 'draft');
  const navigate = useNavigate();
  const ai = useAiConnected();
  const [workflows, setWorkflows] = useState<WorkflowSummaryDto[] | null>(null);
  const [error, setError] = useState('');
  const [describing, setDescribing] = useState(false);
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState('');
  const [formError, setFormError] = useState('');

  useEffect(() => {
    api<WorkflowSummaryDto[]>('GET', '/api/workflows')
      // Only the workflows this person may work on: the others they can only start, from Jobs or Inbox.
      .then((list) => setWorkflows(list.filter((w) => w.canDraft || w.canPublish)))
      .catch((err: unknown) => setError(errorMessage(err)));
  }, []);

  const describe = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy('describe');
    setFormError('');
    try {
      const { id } = await api<{ id: string }>('POST', '/api/workflows/describe', { description });
      navigate('/workflows/' + id);
    } catch (err) {
      setFormError(errorMessage(err));
      setBusy('');
    }
  };
  const empty = workflows?.length === 0;

  return (
    <>
      <div className="row">
        <h1>Workflows</h1>
        {!describing && mayWriteNew && (
          <button className="primary" disabled={!ai} onClick={() => setDescribing(true)}>
            New workflow
          </button>
        )}
      </div>
      <p className="muted">
        A workflow is a way of handling one kind of request, step by step: what the AI reads or drafts, who approves, and what is sent. The
        AI writes it from your description; you check the steps and try it with a test run, and someone who may put it into use approves
        it. Only then can people use it.
      </p>
      {!ai && <NoAiNote what="Writing a workflow" />}
      {error && <p className="error">{error}</p>}

      {describing && (
        <form className="panel" onSubmit={describe}>
          <h2>Describe the new workflow</h2>
          <p className="muted">
            Say in your own words what kind of request it handles and what should happen, for example: "When someone asks to buy something,
            read the item and price, ask their manager to approve anything over USD 1,000, and email them the outcome."
          </p>
          <label>
            What should it do?
            <textarea rows={5} value={description} onChange={(e) => setDescription(e.target.value)} required minLength={10} autoFocus />
          </label>
          <p className="muted small">The AI writes a draft. Nothing is used until you approve it.</p>
          {formError && <p className="error">{formError}</p>}
          <div className="actions">
            <button className="primary" disabled={busy !== ''}>
              {busy === 'describe' ? 'Writing the workflow… this can take a minute' : 'Write the workflow'}
            </button>
            <button type="button" onClick={() => setDescribing(false)} disabled={busy !== ''}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {empty && <p className="muted">{mayWriteNew ? 'No workflows yet. Describe one with New workflow.' : 'No workflows you may work on yet.'}</p>}
      {workflows && workflows.length > 0 && (
        <>
          <h2>Your workflows</h2>
          <table>
            <thead>
              <tr>
                <th>Workflow</th>
                <th>What it is for</th>
                <th>Version</th>
                <th>State</th>
              </tr>
            </thead>
            <tbody>
              {workflows.map((w) => (
                <tr key={w.id}>
                  <td className="nowrap">
                    <Link to={'/workflows/' + w.id}>{w.name}</Link>
                  </td>
                  <td>{w.description}</td>
                  <td>{w.version ?? ''}</td>
                  <td>{stateOf(w)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

    </>
  );
}

const CHANGE_LABEL = { added: 'Added', removed: 'Removed', changed: 'Changed', unchanged: 'Unchanged' } as const;

/** One workflow: its steps, its draft with a diff, change requests, test runs and versions. */
export function WorkflowPage({ canApproveRules, isAdmin }: { canApproveRules: boolean; isAdmin: boolean }) {
  const { id } = useParams();
  const navigate = useNavigate();
  const ai = useAiConnected();
  const [workflow, setWorkflow] = useState<WorkflowDto | null>(null);
  const [versions, setVersions] = useState<WorkflowVersionDto[]>([]);
  const [diff, setDiff] = useState<StepDiff[]>([]);
  const [pastJobs, setPastJobs] = useState<JobSummaryDto[]>([]);
  const [rules, setRules] = useState<RuleDto[]>([]);
  const [request, setRequest] = useState('');
  const [testText, setTestText] = useState('');
  const [testFiles, setTestFiles] = useState<File[]>([]);
  const [testJob, setTestJob] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [deleteError, setDeleteError] = useState('');

  const load = useCallback(async () => {
    try {
      const [w, v] = await Promise.all([
        api<WorkflowDto>('GET', '/api/workflows/' + id),
        api<WorkflowVersionDto[]>('GET', '/api/workflows/' + id + '/versions'),
      ]);
      setWorkflow(w);
      setVersions(v);
      setDiff(w.draftVersionId ? await api<StepDiff[]>('GET', '/api/workflows/' + id + '/diff?to=' + w.draftVersionId) : []);
      setError('');
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [id]);

  useEffect(() => {
    void load();
    api<JobSummaryDto[]>('GET', '/api/jobs')
      .then(setPastJobs)
      .catch(() => setPastJobs([]));
    api<RuleDto[]>('GET', '/api/rules')
      .then(setRules)
      .catch(() => setRules([]));
  }, [load]);

  if (!workflow) return error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>;

  const draft = versions.find((v) => v.id === workflow.draftVersionId) ?? null;
  const active = versions.find((v) => v.status === 'active') ?? null;
  // A retired workflow keeps the version it had, ready to be put back into use.
  const retired = workflow.retired ? (versions.find((v) => v.version === workflow.version) ?? null) : null;
  // Tests run against the draft when there is one: that is the version waiting for a decision.
  const testable = draft ?? active;
  // Never in use, and its last draft was discarded: a change starts again from that draft.
  const discarded = !draft && !active && !retired ? (versions.find((v) => v.status === 'discarded') ?? null) : null;
  // The current values of the value rules this workflow can read, shown next to where steps use them.
  const ruleValues = Object.fromEntries(
    rules
      .filter((r) => r.status === 'active' && r.constraint?.type === 'value' && (r.scopeType === 'global' || r.scopeRef === workflow.id))
      .sort((a, b) => (a.scopeType === 'global' ? -1 : 1) - (b.scopeType === 'global' ? -1 : 1))
      .map((r) => [(r.constraint as { name: string }).name, (r.constraint as { value: unknown }).value]),
  );

  const run = async (label: string, action: () => Promise<void>) => {
    setBusy(label);
    setError('');
    try {
      await action();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy('');
    }
  };

  const askForChange = (e: React.FormEvent) => {
    e.preventDefault();
    void run('change', async () => {
      await api('POST', '/api/workflows/' + id + '/change-request', { request });
      setRequest('');
      await load();
    });
  };

  const decide = (action: 'activate' | 'discard') =>
    run(action, async () => {
      await api('POST', '/api/workflows/' + id + '/versions/' + draft!.id + '/' + action);
      await load();
    });

  const retire = async () => {
    if (
      !(await askConfirm(
        'Retire ' + workflow.name + '? Nobody can start it until it is put back into use, and its schedules, events and shared mailboxes are paused. Jobs already running finish. Nothing is deleted.',
        { confirmLabel: 'Retire' },
      ))
    ) {
      return;
    }
    void run('retire', async () => {
      await api('POST', '/api/workflows/' + id + '/retire');
      await load();
    });
  };
  const remove = async () => {
    if (
      !(await askConfirm(
        'Delete ' + workflow.name + '? Its versions, its triggers and its test runs are removed for good, and rules written for this workflow alone are retired. This cannot be undone.',
        { confirmLabel: 'Delete the workflow' },
      ))
    ) {
      return;
    }
    // Its own message, next to the button: the page's other errors show at the top, out of sight from here.
    setBusy('delete');
    setDeleteError('');
    try {
      await api('DELETE', '/api/workflows/' + id);
      navigate('/workflows');
    } catch (err) {
      setDeleteError(errorMessage(err));
      setBusy('');
    }
  };
  const reuse = () =>
    void run('reuse', async () => {
      await api('POST', '/api/workflows/' + id + '/reuse');
      await load();
    });

  const test = (e: React.FormEvent) => {
    e.preventDefault();
    void run('test', async () => {
      const job = await api<{ id: string }>(
        'POST',
        '/api/workflows/' + id + '/versions/' + testable!.id + '/test-run',
        testJob ? { jobId: testJob } : { text: testText, files: await encodeFiles(testFiles) },
      );
      navigate('/jobs/' + job.id);
    });
  };

  return (
    <>
      <p className="eyebrow">
        <Link to="/workflows">Workflows</Link>
      </p>
      <h1>{workflow.name}</h1>
      <p className="muted">{workflow.description}</p>
      {error && <p className="error">{error}</p>}

      {discarded && (
        <p className="callout note">
          This workflow is not in use: its draft, version {discarded.version}, was discarded before it was ever approved, so nobody can start it.
          {workflow.canDraft && ' To bring it back, ask for a change or change the definition by hand below. Either writes a new draft from the discarded one, for approval.'}
        </p>
      )}

      {draft && (
        <section className="panel highlight">
          <p className="eyebrow">
            Version {draft.version} · draft · {formatDate(draft.createdAt, true)}
            {draft.createdBy ? ' · by ' + draft.createdBy : ' · proposed by the AI'}
          </p>
          <h2>{workflow.proposed ? 'A proposed workflow, waiting for approval' : 'A change is waiting for approval'}</h2>
          {draft.note && <p>{draft.note}</p>}
          {!workflow.proposed && (
            <>
              <h3 className="sub">What changes</h3>
              {draft.description && draft.description !== workflow.description && (
                <p className="small">
                  What it is for, once approved: <span className="muted">{draft.description}</span>
                </p>
              )}
              <ul className="diff">
                {diff
                  .filter((d) => d.change !== 'unchanged')
                  .map((d) => (
                    <li key={d.id} className={'diff-' + d.change}>
                      <strong>{CHANGE_LABEL[d.change]}:</strong> {d.name}
                      {d.changes.length > 0 && <span className="muted"> ({changeWords(d.changes)})</span>}
                    </li>
                  ))}
                {diff.every((d) => d.change === 'unchanged') && <li className="muted">No steps change.</li>}
              </ul>
            </>
          )}
          <h3 className="sub">Steps of the draft</h3>
          <StepLines steps={draft.steps} ruleValues={ruleValues} />
          {draft.downloadsFrom.length > 0 && (
            <>
              <h3 className="sub">Where it downloads files from</h3>
              <ul className="plain">
                {draft.downloadsFrom.map((d) => (
                  <li key={d.connector}>
                    {d.hosts.length ? d.hosts.join(', ') : 'nowhere: there is no such connector'} <span className="muted small">(allowed for {d.connector})</span>
                  </li>
                ))}
              </ul>
            </>
          )}
          <p className="muted">
            {workflow.canPublish
              ? 'Nothing uses this version until it is approved. You can test it first, below.'
              : 'Nothing uses this version until someone who may put this workflow into use approves it. You can test it first, below.'}
            {workflow.canPublish && !workflow.mayApproveDraft && ' You wrote this version, and your company asks for someone else to approve it.'}
          </p>
          <div className="actions">
            {workflow.canPublish && (
              <button className="primary" disabled={busy !== '' || !workflow.mayApproveDraft} onClick={() => void decide('activate')}>
                Approve version {draft.version}
              </button>
            )}
            <button className="danger" disabled={busy !== ''} onClick={() => void decide('discard')}>
              Discard
            </button>
          </div>
        </section>
      )}

      {active && (
        <>
          <h2>Steps (version {active.version}, active)</h2>
          <StepLines steps={active.steps} ruleValues={ruleValues} />
        </>
      )}

      {retired && (
        <section className="panel">
          <h2>Retired (version {retired.version})</h2>
          <p className="muted">
            Nobody can start this workflow, and its schedules, events and shared mailboxes are paused. Its jobs and history are kept.
            {workflow.canPublish ? ' Put it back into use to let people start it again; turn its triggers back on below.' : ''}
          </p>
          <StepLines steps={retired.steps} ruleValues={ruleValues} />
          {workflow.canPublish && (
            <div className="actions">
              <button className="primary" disabled={busy !== ''} onClick={reuse}>
                Put back into use
              </button>
            </div>
          )}
        </section>
      )}

      {workflow.canDraft && (
        <form className="panel" onSubmit={askForChange}>
          <h2>Ask for a change</h2>
          <label>
            Say what should be different, in your own words
            <textarea
              rows={3}
              value={request}
              onChange={(e) => setRequest(e.target.value)}
              placeholder="Have a manager confirm the reply before it is sent."
              required
            />
          </label>
          <p className="muted">The AI writes a new draft and shows you what changed. Nothing changes until you approve it.</p>
          {!ai && <NoAiNote what="Changing a workflow" />}
          <div className="actions">
            <button className="primary" disabled={busy !== '' || !ai}>
              {busy === 'change' ? 'Drafting…' : 'Draft the change'}
            </button>
          </div>
        </form>
      )}

      <WhoMay workflow={workflow} isAdmin={isAdmin} />

      <WorkflowRules workflowId={workflow.id} rules={rules} steps={(draft ?? active)?.steps ?? []} canApproveRules={canApproveRules} />

      {(testable ?? discarded) && workflow.canDraft && (
        <StepModels key={'models-' + (testable ?? discarded)!.id} workflowId={workflow.id} base={(testable ?? discarded)!.definition} isDraft={!!draft} onSaved={load} />
      )}
      {(testable ?? discarded) && workflow.canDraft && (
        <EditDefinition key={(testable ?? discarded)!.id} workflowId={workflow.id} base={(testable ?? discarded)!.definition} isDraft={!!draft} onSaved={load} />
      )}

      {testable && (
        <form className="panel" onSubmit={test}>
          <h2>Test run of version {testable.version}</h2>
          <p className="muted">
            Runs the workflow and shows each step's result. Actions that change or send something are not carried out; actions that only
            read still run. Every approval passes as approved, so the steps after a rejection are not tried. If the AI would need to ask a
            person, or a rule would stop an action, the test run stops there and says why.
          </p>
          <div className="grid">
            <label>
              Use the request of a past job
              <select value={testJob} onChange={(e) => setTestJob(e.target.value)}>
                <option value="">None: type a request instead</option>
                {/* This workflow's own jobs first; others are named by their workflow. */}
                {[...pastJobs.filter((j) => j.workflowName === workflow.name), ...pastJobs.filter((j) => j.workflowName !== workflow.name)]
                  .filter((j) => !j.dryRun)
                  .map((j) => (
                    <option key={j.id} value={j.id}>
                      JOB-{j.number}
                      {j.workflowName === workflow.name ? '' : ' (' + j.workflowName + ')'}: {clip(j.request, 60)}
                    </option>
                  ))}
              </select>
            </label>
          </div>
          {!testJob && (
            <label>
              Request to test with
              <textarea rows={3} value={testText} onChange={(e) => setTestText(e.target.value)} required />
            </label>
          )}
          {!testJob && <FilePicker files={testFiles} onChange={setTestFiles} disabled={busy !== ''} />}
          {!ai && <NoAiNote what="A test run" />}
          <div className="actions">
            <button disabled={busy !== '' || !ai || !filesFit(testFiles)}>{busy === 'test' ? 'Starting…' : 'Start test run'}</button>
          </div>
        </form>
      )}

      {(active || retired) && workflow.canPublish && <TriggersPanel workflowId={workflow.id} />}

      <h2>Versions</h2>
      <table>
        <thead>
          <tr>
            <th>Version</th>
            <th>State</th>
            <th>What it changed</th>
            <th>By</th>
            <th>Created</th>
          </tr>
        </thead>
        <tbody>
          {versions.map((v) => (
            <tr key={v.id}>
              <td>{v.version}</td>
              <td>{/* An earlier version was replaced; "Retired" is for a whole workflow no longer in use. */}
                {{ active: 'Active', draft: 'Draft', retired: workflow.retired && v.version === workflow.version ? 'Retired' : 'Replaced', discarded: 'Discarded' }[v.status]}</td>
              <td>{v.note ?? ''}</td>
              <td>{v.createdBy ?? ''}</td>
              <td className="nowrap">{formatDate(v.createdAt, true)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {active && workflow.canPublish && (
        <section className="panel">
          <h2>Retire this workflow</h2>
          <p className="muted">
            Nobody can start it any more, and its schedules, events and shared mailboxes are paused. Its jobs and history are kept, and
            you can put it back into use later.
          </p>
          <div className="actions">
            <button className="danger" disabled={busy !== ''} onClick={retire}>
              Retire this workflow
            </button>
          </div>
        </section>
      )}

      {workflow.canPublish && (
        <section className="panel">
          <h2>Delete this workflow</h2>
          {workflow.jobs > 0 ? (
            <p className="muted">
              This workflow cannot be deleted: {workflow.jobs === 1 ? '1 job was run with it, and its record is kept.' : workflow.jobs + ' jobs were run with it, and their records are kept.'}
              {retired ? ' It is retired, so nobody can start it.' : ' Retire it instead, so nobody can start it.'}
            </p>
          ) : (
            <p className="muted">No job has been run with this workflow, so it can be deleted. Its versions, its triggers and its test runs go with it.</p>
          )}
          {deleteError && <p className="error">{deleteError}</p>}
          <div className="actions">
            <button className="danger" disabled={busy !== '' || workflow.jobs > 0} onClick={() => void remove()}>
              {busy === 'delete' ? 'Deleting…' : 'Delete this workflow'}
            </button>
          </div>
        </section>
      )}
    </>
  );
}

/** Where a rule applies, as seen from this workflow's page. */
function ruleScope(rule: RuleDto, steps: StepLine[]): string {
  if (rule.scopeType === 'global') return 'Every workflow';
  if (rule.scopeType === 'workflow') return 'Whole workflow';
  const nodeId = (rule.scopeRef ?? '').split('/')[1];
  const step = steps.find((s) => s.id === nodeId);
  return step ? 'Step ' + step.number + ', “' + step.name + '”' : 'A step that no longer exists';
}

/** The rules that apply to this workflow: its own, its steps', and the company-wide ones. */
function WorkflowRules({ workflowId, rules, steps, canApproveRules }: { workflowId: string; rules: RuleDto[]; steps: StepLine[]; canApproveRules: boolean }) {
  const applies = (r: RuleDto) => r.scopeType === 'global' || r.scopeRef === workflowId || (r.scopeRef ?? '').startsWith(workflowId + '/');
  const order = { workflow: 0, node: 1, global: 2, action: 3 } as const;
  const shown = rules
    .filter((r) => (r.status === 'active' || r.status === 'proposed') && applies(r))
    .sort((a, b) => order[a.scopeType] - order[b.scopeType]);
  return (
    <>
      <h2>Rules</h2>
      {shown.length === 0 ? (
        <p className="muted">No rules apply to this workflow.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Rule</th>
              <th>Applies to</th>
              <th>Kind</th>
              <th>State</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.id}>
                <td>{ruleTitle(r.summary)}</td>
                <td>{ruleScope(r, steps)}</td>
                <td>{ruleKind(r.type, r.constraint)}</td>
                <td>{r.status === 'active' ? 'Active' : 'Waiting for approval, not in force yet'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="muted">
        {canApproveRules ? (
          <>
            To change an amount or add a rule, go to <Link to="/rules">Rules</Link>.
          </>
        ) : (
          'Rules are changed on the Rules page, by people whose group may approve rules.'
        )}
      </p>
    </>
  );
}

/** Keys in reading order: what a step is first, then its settings. The stored definition does not keep the order. */
function readable(def: WorkflowDefinition): unknown {
  const first = (o: Record<string, unknown>, keys: string[]) =>
    Object.fromEntries([...keys.filter((k) => k in o).map((k) => [k, o[k]]), ...Object.entries(o).filter(([k]) => !keys.includes(k))]);
  return {
    schemaVersion: def.schemaVersion,
    start: def.start,
    nodes: def.nodes.map((n) => first(n as Record<string, unknown>, ['id', 'type', 'name'])),
    edges: def.edges.map((e) => first(e as Record<string, unknown>, ['from', 'to', 'when'])),
  };
}

/** The model each AI step uses. Saving makes a draft, approved like any other change. */
function StepModels({ workflowId, base, isDraft, onSaved }: { workflowId: string; base: WorkflowDefinition; isDraft: boolean; onSaved: () => Promise<void> }) {
  const steps = base.nodes.flatMap((n) => (n.type === 'ai' ? [n] : []));
  const original = Object.fromEntries(steps.map((n) => [n.id, n.model ?? '']));
  const [models, setModels] = useState<Record<string, string>>(original);
  // Bumped by "Undo my changes", so the pickers start again from the saved models.
  const [round, setRound] = useState(0);
  const [available, setAvailable] = useState<AiModelsDto | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<AiModelsDto>('GET', '/api/ai-models')
      .then(setAvailable)
      .catch(() => setAvailable({ defaultModel: '', defaultLabel: '', available: [], tiers: [] }));
  }, []);
  if (!steps.length || !available) return null;
  const changed = steps.filter((n) => models[n.id] !== original[n.id]);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const definition = {
      ...base,
      nodes: base.nodes.map((n) => {
        if (n.type !== 'ai') return n;
        const { model: _old, ...rest } = n;
        return models[n.id] ? { ...rest, model: models[n.id] } : rest;
      }),
    };
    setBusy(true);
    setError('');
    try {
      await api('POST', '/api/workflows/' + workflowId + '/edit', { definition, note: 'Changed the AI model of: ' + changed.map((n) => n.name).join(', ') + '.' });
      await onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="panel">
      <summary>AI models of the steps</summary>
      <form onSubmit={save}>
        <p className="muted">
          Each AI step uses the default model or one of the five model tiers. Which model each tier is, is set under Settings, in AI model: a
          step that needs care can be put on a tier with the most capable model, and a simple one on a tier with a faster, cheaper model. Saving makes a draft{isDraft ? ' from the draft above' : ''}, to be approved like any other change.
        </p>
        <div className="stack">
          {steps.map((n) => (
            <label key={n.id + round}>
              {n.name}
              <select value={models[n.id] ?? ''} onChange={(e) => setModels((m) => ({ ...m, [n.id]: e.target.value }))}>
                <option value="">Default model{available.defaultLabel ? ' (' + available.defaultLabel + ')' : ''}</option>
                {available.tiers.map((t) => (
                  <option key={t.tier} value={tierRef(t.tier)}>
                    Tier {t.tier} ({t.label})
                  </option>
                ))}
                {/* A model named before tiers existed is kept until another choice is made. */}
                {original[n.id] && tierOf(original[n.id]) === null && <option value={original[n.id]}>{original[n.id]} (named in the workflow)</option>}
              </select>
            </label>
          ))}
        </div>
        {error && <p className="error prewrap">{error}</p>}
        <div className="actions">
          <button className="primary" disabled={busy || !changed.length}>
            {busy ? 'Checking…' : 'Save as draft'}
          </button>
          <button type="button" disabled={busy || !changed.length} onClick={() => (setModels(original), setRound((r) => r + 1))}>
            Undo my changes
          </button>
        </div>
      </form>
    </details>
  );
}

/** The workflow's definition, edited by hand. Saving makes a draft, checked like any other. */
function EditDefinition({ workflowId, base, isDraft, onSaved }: { workflowId: string; base: WorkflowDefinition; isDraft: boolean; onSaved: () => Promise<void> }) {
  const original = JSON.stringify(readable(base), null, 2);
  const [text, setText] = useState(original);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    let definition: unknown;
    try {
      definition = JSON.parse(text);
    } catch (err) {
      setError('This is not valid JSON: ' + errorMessage(err));
      return;
    }
    setBusy(true);
    setError('');
    try {
      await api('POST', '/api/workflows/' + workflowId + '/edit', { definition, note });
      setNote('');
      await onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="panel">
      <summary>Edit the definition (for technical users)</summary>
      <form onSubmit={save}>
        <p className="muted">
          The workflow exactly as the engine runs it{isDraft ? ', starting from the draft above' : ''}. Saving checks it the same way as a change
          drafted by the AI, then saves it as a draft: nothing uses it until it is approved, and it can be tested first. Amounts and limits
          belong in rules, which are changed under Rules.
        </p>
        <label>
          Definition (JSON)
          <textarea className="code" rows={24} spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} />
        </label>
        <label>
          What did you change?
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Ask for the supplier's quote before the manager decides." required />
        </label>
        {error && <p className="error prewrap">{error}</p>}
        <div className="actions">
          <button className="primary" disabled={busy || text === original}>
            {busy ? 'Checking…' : 'Check and save as draft'}
          </button>
          <button type="button" disabled={busy || text === original} onClick={() => setText(original)}>
            Undo my edits
          </button>
        </div>
      </form>
    </details>
  );
}

/** Which groups may do what with this workflow, worked out from the groups each time the page opens. */
function WhoMay({ workflow, isAdmin }: { workflow: WorkflowDto; isAdmin: boolean }) {
  return (
    <section className="panel">
      <h2>Who may do what</h2>
      <table>
        <thead>
          <tr>
            <th>Permission</th>
            <th>Groups</th>
          </tr>
        </thead>
        <tbody>
          {WORKFLOW_PERMISSIONS.map((row) => (
            <tr key={row.key}>
              <td>
                <strong>{row.label}</strong>
                <div className="muted small">{row.means}</div>
              </td>
              <td>{workflow.access[row.key].join(', ') || <span className="muted">No group</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">
        System admins may do all of these. Rights add up: a person may do what any of their groups may.{' '}
        {isAdmin ? (
          <>
            Change this under <Link to="/groups">Groups</Link>.
          </>
        ) : (
          'A system admin changes this under Groups.'
        )}
      </p>
      {workflow.checks.length > 0 && (
        <div className="callout">
          <p className="strong">Check who its steps ask</p>
          <ul>
            {workflow.checks.map((check) => (
              <li key={check}>{check}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
