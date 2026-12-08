import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  fieldName,
  ruleKind,
  ruleTitle,
  describeLogic,
  type BuiltinActionDto,
  type ConnectorActionSummaryDto,
  type HardConstraint,
  type RuleDto,
  type WorkflowDto,
  type WorkflowSummaryDto,
} from '@nodstep/shared';
import { api, errorMessage, formatDate } from '../api';
import { askConfirm } from '../confirm';
import { useActionTitle, usePolling } from '../components';

type Scope = 'global' | 'workflow' | 'node';
const SCOPE_LABEL: Record<Scope, string> = { node: 'This step only', workflow: 'The whole workflow', global: 'Whole company' };

/** Proposed rules awaiting approval, and the active and retired rules. */
export function RulesPage() {
  const [rules, setRules] = useState<RuleDto[] | null>(null);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    try {
      setRules(await api<RuleDto[]>('GET', '/api/rules'));
      setError('');
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);
  usePolling(load, 8000);

  const proposed = rules?.filter((r) => r.status === 'proposed') ?? [];
  const active = rules?.filter((r) => r.status === 'active') ?? [];
  const past = rules?.filter((r) => r.status === 'retired' || r.status === 'rejected') ?? [];
  // Current values, so a check reads "the purchase maximum (now 20000)".
  const ruleValue = (name: string): unknown => {
    const found = active.find((r) => r.constraint?.type === 'value' && r.constraint.name === name);
    return found?.constraint?.type === 'value' ? found.constraint.value : undefined;
  };

  return (
    <>
      <div className="row">
        <h1>Rules</h1>
        <button className="primary" onClick={() => setAdding(true)}>
          Add a rule
        </button>
      </div>
      <p className="muted">
        Rules say how your company works. There are four kinds: guidance, which the AI is given at each step; limits and values,
        such as an approval limit, which workflows read; checks, which code runs before an action and which stop the action if they
        fail; and permission for an action to run without a person approving it first.
      </p>
      {error && <p className="error">{error}</p>}
      {adding && <NewRule onClose={() => setAdding(false)} onSaved={load} />}

      <h2>Waiting for approval</h2>
      {proposed.length === 0 && <p className="muted">Nothing is waiting for approval.</p>}
      {proposed.map((rule) => (
        <Proposal key={rule.id} rule={rule} onDone={load} />
      ))}

      <h2>Active</h2>
      {active.length === 0 && <p className="muted">No active rules yet. Add one with Add a rule, or let them build up as people answer the questions the AI asks.</p>}
      {active.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Rule</th>
              <th>Kind</th>
              <th>Applies to</th>
              <th>Approved by</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {active.map((rule) => (
              <ActiveRow key={rule.id} rule={rule} onDone={load} ruleValue={ruleValue} />
            ))}
          </tbody>
        </table>
      )}

      {past.length > 0 && (
        <details>
          <summary>Retired and rejected rules ({past.length})</summary>
          <table>
            <thead>
              <tr>
                <th>Rule</th>
                <th>Applies to</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {past.map((rule) => (
                <tr key={rule.id}>
                  <td>{ruleTitle(rule.summary)}</td>
                  <td>{rule.scopeLabel}</td>
                  <td>{rule.status === 'retired' ? 'Retired' : 'Rejected'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
    </>
  );
}

function Proposal({ rule, onDone }: { rule: RuleDto; onDone: () => Promise<void> }) {
  const [text, setText] = useState(rule.text ?? '');
  const [scope, setScope] = useState<Scope>(rule.scopeType as Scope);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const origin = rule.origin;

  const send = async (action: 'approve' | 'reject') => {
    setBusy(true);
    setError('');
    try {
      await api('POST', '/api/rules/' + rule.id + '/' + action, action === 'approve' ? { text, scope } : undefined);
      await onDone();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <section className="panel">
      {origin && (
        <>
          <p className="eyebrow">
            From <Link to={'/jobs/' + origin.jobId}>JOB-{origin.jobNumber}</Link> · {origin.workflowName} · step “{origin.nodeName}” ·{' '}
            {formatDate(rule.createdAt, true)}
          </p>
          <dl className="kv">
            <div>
              <dt>The AI asked</dt>
              <dd>{origin.question}</dd>
            </div>
            <div>
              <dt>{origin.decidedBy} decided</dt>
              <dd className="prewrap">{origin.decision}</dd>
            </div>
          </dl>
          {origin.conflicts.length > 0 && (
            <div className="callout">
              <p>
                <strong>This may contradict {origin.conflicts.length === 1 ? 'an existing rule' : 'existing rules'}:</strong>
              </p>
              <ul className="evidence">
                {origin.conflicts.map((c) => (
                  <li key={c.ruleId}>
                    “{ruleTitle(c.summary)}” <span className="muted">{c.explanation}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      <form onSubmit={(e) => e.preventDefault()}>
        <label>
          Proposed rule (you can edit it)
          <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} required />
        </label>
        <label>
          Applies to
          <select value={scope} onChange={(e) => setScope(e.target.value as Scope)}>
            {(Object.keys(SCOPE_LABEL) as Scope[]).map((s) => (
              <option key={s} value={s}>
                {SCOPE_LABEL[s]}
              </option>
            ))}
          </select>
        </label>
        <p className="muted">Nothing changes until you approve. Once approved, the AI follows this rule and stops asking about such cases.</p>
        {error && <p className="error">{error}</p>}
        <div className="actions">
          <button className="primary" disabled={busy || text.trim().length < 3} onClick={() => void send('approve')}>
            Approve rule
          </button>
          <button className="danger" disabled={busy} onClick={() => void send('reject')}>
            Reject
          </button>
        </div>
      </form>
    </section>
  );
}

function ActiveRow({ rule, onDone, ruleValue }: { rule: RuleDto; onDone: () => Promise<void>; ruleValue: (name: string) => unknown }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  // An action allowed to run without approval has nothing to change: retire it and add another.
  const editable = rule.type === 'soft' || rule.constraint?.type === 'value' || rule.constraint?.type === 'check';
  const check = rule.constraint?.type === 'check' ? rule.constraint : null;

  const start = () => {
    setValue(
      rule.type === 'soft'
        ? (rule.text ?? '')
        : check
          ? JSON.stringify({ message: check.message, expression: check.expression }, null, 2)
          : String(rule.constraint?.type === 'value' ? rule.constraint.value : ''),
    );
    setError('');
    setEditing(true);
  };

  const run = async (path: string, body?: unknown) => {
    try {
      await api('POST', '/api/rules/' + rule.id + path, body);
      setEditing(false);
      await onDone();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const save = () => {
    setError('');
    if (rule.type === 'soft') return run('/versions', { text: value });
    if (check) {
      let edited: unknown;
      try {
        edited = JSON.parse(value);
      } catch {
        setError('This is not valid JSON. Check the brackets, quotes and commas.');
        return;
      }
      return run('/versions', { constraint: { type: 'check', ...(edited as object) } });
    }
    if (rule.constraint?.type !== 'value') return;
    // Keep the kind of value the rule had: a number stays a number.
    const typed = typeof rule.constraint.value === 'number' ? Number(value) : typeof rule.constraint.value === 'boolean' ? value === 'true' : value;
    return run('/versions', { constraint: { ...rule.constraint, value: typed } });
  };

  return (
    <tr>
      <td>
        {editing ? (
          <>
            {rule.constraint?.type === 'value' && <span className="label">{fieldName(rule.constraint.name)}</span>}
            {check && <span className="label">The message, and the test in JSONLogic (for technical users)</span>}
            <textarea
              rows={rule.type === 'soft' ? 3 : check ? 10 : 1}
              className={check ? 'code' : undefined}
              spellCheck={!check}
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
            {error && <p className="error">{error}</p>}
            <div className="actions">
              <button className="primary" onClick={() => void save()}>
                Save as version {rule.version + 1}
              </button>
              <button onClick={() => setEditing(false)}>Cancel</button>
            </div>
          </>
        ) : (
          <>
            {ruleTitle(rule.summary)} <span className="muted small">(version {rule.version})</span>
            {rule.constraint && <RuleDetails rule={rule} constraint={rule.constraint} ruleValue={ruleValue} />}
            {error && <p className="error">{error}</p>}
          </>
        )}
      </td>
      <td className="nowrap">{ruleKind(rule.type, rule.constraint)}</td>
      <td>{rule.scopeLabel}</td>
      <td>{rule.approvedBy ?? <span className="muted">Added at setup</span>}</td>
      <td className="right nowrap">
        {editable && !editing && (
          <button className="link" onClick={start}>
            Edit
          </button>
        )}{' '}
        {!editing && (
          <button
            className="link"
            onClick={async () => {
              if (await askConfirm(retireWarning(rule), { confirmLabel: 'Retire' })) void run('/retire');
            }}
          >
            Retire
          </button>
        )}
      </td>
    </tr>
  );
}

/** What retiring a rule changes. Rules are read each time a step runs, so it counts from the next step on. */
function retireWarning(rule: RuleDto): string {
  const base = 'Retire this rule? From the next step on it no longer applies, also in jobs already under way. You can add it again later.';
  if (rule.constraint?.type !== 'value') return base;
  return (
    base +
    '\n\nWorkflows that read rules.' +
    rule.constraint.name +
    ' will find it missing, so a comparison with it may go the wrong way or stop the job.'
  );
}

/** What an enforced rule does, in plain words, with the exact definition the code uses. */
function RuleDetails({ rule, constraint, ruleValue }: { rule: RuleDto; constraint: HardConstraint; ruleValue: (name: string) => unknown }) {
  const actionTitle = useActionTitle();
  const step = (id: string) => (rule.stepNames[id] ? '“' + rule.stepNames[id] + '”' : undefined);
  const names = { step, rule: ruleValue };
  const workflow = rule.workflowName ?? 'a workflow that no longer exists';
  const stepId = (rule.scopeRef ?? '').split('/')[1] ?? '';
  const when =
    rule.scopeType === 'global'
      ? 'every time any action is about to run, in every workflow'
      : rule.scopeType === 'action'
        ? 'every time the action “' + actionTitle(rule.scopeRef ?? '') + '” is about to run, in any workflow'
        : rule.scopeType === 'node'
          ? 'every time the action at step ' + (step(stepId) ?? 'that no longer exists') + ' of ' + workflow + ' is about to run'
          : 'every time an action is about to run in ' + workflow;
  return (
    <details className="step-details">
      <summary>Details</summary>
      <dl className="kv">
        {constraint.type === 'value' && (
          <>
            <div>
              <dt>What it is</dt>
              <dd>A value that workflows read, so it can be changed here without changing any workflow.</dd>
            </div>
            <div>
              <dt>Workflows read it as</dt>
              <dd>
                <code>rules.{constraint.name}</code>
              </dd>
            </div>
          </>
        )}
        {constraint.type === 'check' && (
          <>
            <div>
              <dt>Checked</dt>
              <dd>By code, {when}.</dd>
            </div>
            <div>
              <dt>Must be true</dt>
              <dd>{describeLogic(constraint.expression, names)}</dd>
            </div>
            <div>
              <dt>If not</dt>
              <dd>The action does not run, and the job stops with: “{constraint.message}”</dd>
            </div>
          </>
        )}
        {constraint.type === 'auto_execute' && (
          <div>
            <dt>What it allows</dt>
            <dd>
              The action “{actionTitle(constraint.action)}” runs without a person approving it first, only in the workflow {workflow}. Every
              time it runs is still recorded on the job.
            </dd>
          </div>
        )}
      </dl>
      <details>
        <summary>Exact definition (what the code uses)</summary>
        <pre className="json">{JSON.stringify(constraint, null, 2)}</pre>
      </details>
    </details>
  );
}

type NewKind = 'soft' | 'value' | 'check' | 'auto_execute';
type NewScope = Scope | 'action';

const CHECK_EXAMPLE = JSON.stringify({ '<=': [{ var: 'params.amount' }, { var: 'rules.manager_limit' }] }, null, 2);

function NewRule({ onClose, onSaved }: { onClose: () => void; onSaved: () => Promise<void> }) {
  const [kind, setKind] = useState<NewKind>('soft');
  const [scope, setScope] = useState<NewScope>('global');
  const [workflows, setWorkflows] = useState<WorkflowSummaryDto[]>([]);
  const [workflowId, setWorkflowId] = useState('');
  const [workflow, setWorkflow] = useState<WorkflowDto | null>(null);
  const [nodeId, setNodeId] = useState('');
  const [writes, setWrites] = useState<Set<string> | null>(null);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [allActions, setAllActions] = useState<{ name: string; title: string }[]>([]);
  const [actionName, setActionName] = useState('');
  const [text, setText] = useState('');
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [message, setMessage] = useState('');
  const [expression, setExpression] = useState(CHECK_EXAMPLE);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<WorkflowSummaryDto[]>('GET', '/api/workflows')
      .then((all) => {
        // A rule is written for a workflow in use, not for a proposed, retired or discarded one.
        const active = all.filter((w) => w.active);
        setWorkflows(active);
        setWorkflowId(active[0]?.id ?? '');
      })
      .catch(() => setWorkflows([]));
    // Which actions are writes. Without permission to see them, every action is offered.
    Promise.all([
      api<BuiltinActionDto[]>('GET', '/api/builtin-actions'),
      api<ConnectorActionSummaryDto[]>('GET', '/api/connector-actions'),
    ])
      .then(([builtin, connected]) => {
        setWrites(new Set([...builtin, ...connected].filter((a) => a.class === 'write').map((a) => a.name)));
        setTitles(Object.fromEntries(builtin.map((a) => [a.name, a.title])));
        setAllActions(
          [...builtin.map((a) => ({ name: a.name, title: a.title })), ...connected.map((a) => ({ name: a.name, title: a.name }))].sort(
            (x, y) => x.title.localeCompare(y.title),
          ),
        );
      })
      .catch(() => setWrites(null));
  }, []);

  useEffect(() => {
    if (!workflowId) return;
    api<WorkflowDto>('GET', '/api/workflows/' + workflowId)
      .then(setWorkflow)
      .catch(() => setWorkflow(null));
  }, [workflowId]);

  const nodes = workflow?.definition?.nodes ?? [];
  // Guidance is for AI steps, so only those can be chosen.
  const aiSteps = nodes.filter((n) => n.type === 'ai');
  // The write actions this workflow uses, for an action allowed to run without approval.
  const used = [...new Set(nodes.flatMap((n) => (n.type === 'action' ? [n.action] : [])))];
  const writeActions = writes ? used.filter((a) => writes.has(a)) : used;
  useEffect(() => setNodeId(aiSteps[0]?.id ?? ''), [workflow]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (kind === 'auto_execute') setActionName(writeActions[0] ?? '');
  }, [workflow, writes, kind]); // eslint-disable-line react-hooks/exhaustive-deps

  const changeKind = (next: NewKind) => {
    setKind(next);
    setError('');
    if (next === 'auto_execute') setScope('workflow');
    else if (next !== 'soft' && scope === 'node') setScope('workflow');
    else if (next !== 'check' && scope === 'action') setScope('global');
    if (next === 'check') setActionName('');
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const scopeRef =
      scope === 'global' ? undefined : scope === 'workflow' ? workflowId : scope === 'action' ? actionName.trim() : workflowId + '/' + nodeId;
    let constraint: HardConstraint | null = null;
    if (kind === 'value') {
      // A value that looks like a number is stored as one, so conditions can compare it.
      const typed = value.trim() !== '' && !Number.isNaN(Number(value)) ? Number(value) : value;
      constraint = { type: 'value', name, value: typed };
    } else if (kind === 'auto_execute') {
      constraint = { type: 'auto_execute', action: actionName };
    } else if (kind === 'check') {
      try {
        constraint = { type: 'check', message, expression: JSON.parse(expression) as Record<string, unknown> };
      } catch {
        setError('The test is not valid JSON. Check the brackets, quotes and commas.');
        return;
      }
    }
    setBusy(true);
    try {
      if (kind === 'soft') await api('POST', '/api/rules/soft', { scopeType: scope, scopeRef, text });
      else await api('POST', '/api/rules', { scopeType: scope, scopeRef, constraint });
      await onSaved();
      onClose();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <form className="panel" onSubmit={save}>
      <h2>Add a rule</h2>
      <div className="grid">
        <label>
          Kind
          <select value={kind} onChange={(e) => changeKind(e.target.value as NewKind)}>
            <option value="soft">Guidance for the AI</option>
            <option value="value">A limit or value, enforced by code</option>
            <option value="auto_execute">Let an action that changes or sends something run without approval</option>
            <option value="check">A check before actions run, enforced by code (for technical users)</option>
          </select>
        </label>
        {kind !== 'auto_execute' && (
          <label>
            Applies to
            <select value={scope} onChange={(e) => setScope(e.target.value as NewScope)}>
              <option value="global">Whole company</option>
              <option value="workflow">One workflow</option>
              {kind === 'soft' && <option value="node">One step of a workflow</option>}
              {kind === 'check' && <option value="action">One action, in every workflow</option>}
            </select>
          </label>
        )}
        {(scope === 'workflow' || scope === 'node') && (
          <label>
            Workflow
            <select value={workflowId} onChange={(e) => setWorkflowId(e.target.value)} required>
              {workflows.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
            {workflows.length === 0 && <span className="muted">No workflow is in use yet. Put one into use first.</span>}
          </label>
        )}
        {scope === 'node' && (
          <label>
            AI step
            <select value={nodeId} onChange={(e) => setNodeId(e.target.value)} required>
              {aiSteps.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}
        {kind === 'auto_execute' && (
          <label>
            Action that changes or sends something
            <select value={actionName} onChange={(e) => setActionName(e.target.value)} required>
              {writeActions.map((a) => (
                <option key={a} value={a}>
                  {titles[a] ?? a}
                </option>
              ))}
            </select>
          </label>
        )}
        {scope === 'action' && (
          <label>
            Action
            <select value={actionName} onChange={(e) => setActionName(e.target.value)} required>
              <option value="">Choose an action</option>
              {allActions.map((a) => (
                <option key={a.name} value={a.name}>
                  {a.title}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {kind === 'soft' && (
        <label>
          Rule
          <textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="Quote FOB prices first for this customer." required />
        </label>
      )}

      {kind === 'value' && (
        <>
          <div className="grid">
            <label>
              Name
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="manager_limit" pattern="[a-z][a-z0-9_]*" required />
            </label>
            <label>
              Value
              <input value={value} onChange={(e) => setValue(e.target.value)} placeholder="5000" required />
            </label>
          </div>
          <p className="muted">
            Workflows read this as <code>rules.{name || 'manager_limit'}</code>. Use lower-case letters, digits and underscores.
          </p>
        </>
      )}

      {kind === 'auto_execute' && (
        <p className="muted">
          {writeActions.length === 0
            ? 'This workflow uses no write action, so there is nothing to allow.'
            : 'In this workflow only, the action runs without a person approving it first. Each time it runs is still recorded on the job. Use this only for actions you would always approve.'}
        </p>
      )}

      {kind === 'check' && (
        <>
          <label>
            Message when it stops an action
            <input value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Orders above the manager limit need a director." required />
          </label>
          <label>
            Test, in JSONLogic. It must be true for the action to run.
            <textarea className="code" rows={8} spellCheck={false} value={expression} onChange={(e) => setExpression(e.target.value)} required />
          </label>
          <p className="muted small">
            The test can read the action&apos;s details as <code>params.*</code>, its name as <code>action</code>, and also{' '}
            <code>rules.*</code>, <code>trigger.*</code>, <code>requester.*</code> and earlier steps as <code>nodes.*</code>.
          </p>
        </>
      )}

      {error && <p className="error">{error}</p>}
      <div className="actions">
        <button className="primary" disabled={busy || ((kind === 'auto_execute' || scope === 'action') && !actionName)}>
          Add rule
        </button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}
