import { useCallback, useEffect, useState } from 'react';
import { NO_PERMISSIONS, permissionLines, roleLabel, WORKFLOW_PERMISSIONS, type IdList, type Permissions, type RoleDto, type RuleScope, type UserDto, type WorkflowSummaryDto } from '@nodstep/shared';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../api';
import { askConfirm } from '../confirm';

interface Draft {
  id: string | null;
  /** The stored name, which for a starting group differs from the name shown. */
  storedName: string;
  name: string;
  isDefault: boolean;
  permissions: Permissions;
}

const RULE_SCOPES: { scope: RuleScope; label: string }[] = [
  { scope: 'global', label: 'Company-wide rules' },
  { scope: 'workflow', label: 'Rules for a whole workflow' },
  { scope: 'node', label: 'Rules for a single step' },
  { scope: 'action', label: 'Rules for a single action' },
];

/** What a group may do with each workflow, one column each. */
const WORKFLOW_COLUMNS = WORKFLOW_PERMISSIONS.map((w) => ({ key: w.key, head: w.label }));

const has = (list: IdList, id: string) => list === '*' || list.includes(id);
const toggle = (list: IdList, id: string): IdList =>
  list === '*' ? list : list.includes(id) ? list.filter((x) => x !== id) : [...list, id];

/** Groups: what their members may do. Only system admins see this page. */
export function GroupsPage({ onSelfChange }: { onSelfChange: () => Promise<void> }) {
  const [groups, setGroups] = useState<RoleDto[]>([]);
  const [users, setUsers] = useState<UserDto[]>([]);
  const [workflows, setWorkflows] = useState<WorkflowSummaryDto[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  /** The group whose permissions are shown, without editing them. */
  const [viewing, setViewing] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);
  const workflowNames = Object.fromEntries(workflows.map((w) => [w.id, w.name]));

  const load = useCallback(async () => {
    try {
      const [g, u, w] = await Promise.all([
        api<RoleDto[]>('GET', '/api/roles'),
        api<UserDto[]>('GET', '/api/users'),
        api<WorkflowSummaryDto[]>('GET', '/api/workflows'),
      ]);
      setGroups(g);
      setUsers(u);
      // Also those not in use yet, so drafting them can be given.
      setWorkflows(w);
      setError('');
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const names = (ids: string[]) =>
    users
      .filter((u) => ids.includes(u.id))
      .map((u) => u.name)
      .join(', ');

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    setBusy(true);
    setFormError('');
    try {
      // A starting group shows a friendly name; sending it back unchanged must not rename the group.
      const renamed = draft.name.trim() !== roleLabel(draft.storedName);
      const body = { ...(renamed || !draft.id ? { name: draft.name } : {}), isDefault: draft.isDefault, permissions: draft.permissions };
      if (draft.id) await api('PATCH', '/api/roles/' + draft.id, body);
      else await api('POST', '/api/roles', body);
      setDraft(null);
      // Your own permissions may have changed.
      await onSelfChange();
      await load();
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!draft?.id) return;
    // Say who would be left in no group, and whether new users would join none.
    const stranded = users.filter((u) => !u.isAdmin && u.roles.length === 1 && u.roles[0]!.id === draft.id).map((u) => u.name);
    const noDefault = draft.isDefault && !groups.some((g) => g.id !== draft.id && g.isDefault);
    const warnings = [
      stranded.length === 1 ? stranded[0] + ' is in no other group, and will be able to do nothing.' : '',
      stranded.length > 1 ? stranded.join(', ') + ' are in no other group, and will be able to do nothing.' : '',
      noDefault ? 'New users will join no group.' : '',
    ].filter(Boolean);
    const question = 'Delete the group "' + draft.name + '"? Its members stay, but lose what this group allowed.';
    if (!(await askConfirm([question, ...warnings].join(' '), { confirmLabel: 'Delete' }))) return;
    setBusy(true);
    setFormError('');
    try {
      await api('DELETE', '/api/roles/' + draft.id);
      setDraft(null);
      await onSelfChange();
      await load();
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const edit = (g: RoleDto) => {
    setFormError('');
    setViewing(null);
    setDraft({ id: g.id, storedName: g.name, name: roleLabel(g.name), isDefault: g.isDefault, permissions: g.permissions });
  };
  const shown = groups.find((g) => g.id === viewing);

  const set = (change: (p: Permissions) => Permissions) => setDraft((d) => d && { ...d, permissions: change(d.permissions) });
  const p = draft?.permissions;

  return (
    <>
      <div className="row">
        <h1>Groups</h1>
        <button
          className="primary"
          onClick={() => {
            setFormError('');
            setViewing(null);
            setDraft({ id: null, storedName: '', name: '', isDefault: false, permissions: NO_PERMISSIONS });
          }}
        >
          Add group
        </button>
      </div>
      <p className="muted">
        A group says what its members may do. A person may do what all of their groups allow, added together. Choose each person's groups
        under Users. System admins may do everything, whatever their groups.
      </p>
      {error && <p className="error">{error}</p>}

      {draft && p && (
        <form className="panel" onSubmit={save}>
          <h2>{draft.id ? 'Edit ' + roleLabel(draft.name) : 'Add a group'}</h2>
          <div className="grid">
            <label>
              Name
              <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} required autoFocus placeholder="Sales Manager" />
            </label>
          </div>
          <label className="check">
            <input type="checkbox" checked={draft.isDefault} onChange={(e) => setDraft({ ...draft, isDefault: e.target.checked })} />
            New users join this group
          </label>

          <h3>Workflows</h3>
          <table>
            <thead>
              <tr>
                <th>Workflow</th>
                {WORKFLOW_COLUMNS.map((c) => (
                  <th key={c.key}>{c.head}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  <strong>All workflows</strong>, including ones added later
                </td>
                {WORKFLOW_COLUMNS.map((c) => (
                  <td key={c.key}>
                    <input
                      type="checkbox"
                      aria-label={c.head + ': all workflows'}
                      checked={p.workflows[c.key] === '*'}
                      onChange={(e) => set((q) => ({ ...q, workflows: { ...q.workflows, [c.key]: e.target.checked ? '*' : [] } }))}
                    />
                  </td>
                ))}
              </tr>
              {workflows.map((w) => (
                <tr key={w.id}>
                  <td>
                    {w.name}
                    {w.version === null && <span className="muted small"> (not in use yet)</span>}
                    {w.retired && <span className="muted small"> (retired)</span>}
                  </td>
                  {WORKFLOW_COLUMNS.map((c) => (
                    <td key={c.key}>
                      <input
                        type="checkbox"
                        aria-label={c.head + ': ' + w.name}
                        checked={has(p.workflows[c.key], w.id)}
                        disabled={p.workflows[c.key] === '*'}
                        onChange={() => set((q) => ({ ...q, workflows: { ...q.workflows, [c.key]: toggle(q.workflows[c.key], w.id) } }))}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <ul className="muted small">
            <li>"May start": who can use a workflow. The AI only offers people the workflows they may start.</li>
            <li>"May approve steps": members decide the approval steps that ask them. Nobody approves their own request unless the step allows it.</li>
            <li>"May draft and test": write and change drafts, and run tests. Nothing reaches real jobs. Only "All workflows" lets members write new ones.</li>
            <li>
              "May put into use": approve a draft so everyone uses it, retire the workflow, and set up the schedules, events and shared mailboxes
              that start it.
            </li>
          </ul>

          <h3>Actions</h3>
          <label className="check">
            <input
              type="checkbox"
              checked={p.actions.read === '*'}
              onChange={(e) => set((q) => ({ ...q, actions: { ...q.actions, read: e.target.checked ? '*' : [] } }))}
            />
            Jobs they start may use actions that only read information
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={p.actions.write === '*'}
              onChange={(e) => set((q) => ({ ...q, actions: { ...q.actions, write: e.target.checked ? '*' : [] } }))}
            />
            Jobs they start may use actions that change or send something. A person approves first, unless a rule lets the action run on its
            own.
          </label>

          <h3>Rules</h3>
          <p className="muted small">May add, change and approve these rules:</p>
          {RULE_SCOPES.map(({ scope, label }) => (
            <label key={scope} className="check">
              <input
                type="checkbox"
                checked={p.rules.approve.includes(scope)}
                onChange={(e) =>
                  set((q) => ({
                    ...q,
                    rules: { approve: e.target.checked ? [...q.rules.approve, scope] : q.rules.approve.filter((s) => s !== scope) },
                  }))
                }
              />
              {label}
            </label>
          ))}

          <h3>Jobs</h3>
          <label className="check">
            <input
              type="checkbox"
              checked={p.jobs.view === 'all'}
              onChange={(e) => set((q) => ({ ...q, jobs: { view: e.target.checked ? 'all' : 'own' } }))}
            />
            May see all jobs
          </label>
          <p className="muted small">
            Everyone sees the jobs they started, and the jobs they are asked to approve or answer, or have answered.
          </p>

          {draft.id && (
            <p className="muted">
              Members: {names(groups.find((g) => g.id === draft.id)?.memberIds ?? []) || 'nobody yet'}. Change who is in it under{' '}
              <Link to="/users">Users</Link>.
            </p>
          )}
          {formError && <p className="error">{formError}</p>}
          <div className="actions">
            <button className="primary" disabled={busy}>
              {draft.id ? 'Save changes' : 'Add group'}
            </button>
            <button type="button" onClick={() => setDraft(null)}>
              Cancel
            </button>
            {draft.id && (
              <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>
                Delete group
              </button>
            )}
          </div>
        </form>
      )}

      {shown && (
        <GroupMayDo
          group={shown}
          members={names(shown.memberIds)}
          workflowNames={workflowNames}
          onEdit={() => edit(shown)}
          onClose={() => setViewing(null)}
        />
      )}

      <table>
        <thead>
          <tr>
            <th>Group</th>
            <th>Members</th>
            <th>May do</th>
            <th>New users join it</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => (
            <tr key={g.id}>
              <td>
                <button className="link" aria-label={'What ' + roleLabel(g.name) + ' may do'} onClick={() => { setDraft(null); setViewing(viewing === g.id ? null : g.id); }}>
                  {roleLabel(g.name)}
                </button>
              </td>
              <td>{names(g.memberIds) || <span className="muted">Nobody</span>}</td>
              <td>
                {/* What the group allows, so it can be read without opening it to edit. */}
                <ul className="plain small">
                  {permissionLines(g.permissions, 'they', workflowNames)
                    .filter(([, v]) => v !== 'None' && v !== 'No')
                    .map(([label, v]) => (
                      <li key={label}>
                        {label}
                        {v === 'Yes' ? '' : ': ' + (label === 'See jobs' && v !== 'All jobs' ? 'their own, and those they act on' : v.replace(/^All /, 'all '))}
                      </li>
                    ))}
                </ul>
              </td>
              <td>{g.isDefault ? 'Yes' : ''}</td>
              <td className="right">
                <button
                  className="link"
                  aria-label={'Edit ' + roleLabel(g.name)}
                  onClick={() => edit(g)}
                >
                  Edit
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

/** A group's workflow permissions, in the words and layout of a workflow's "Who may do what". */
function GroupMayDo({
  group,
  members,
  workflowNames,
  onEdit,
  onClose,
}: {
  group: RoleDto;
  members: string;
  workflowNames: Record<string, string>;
  onEdit: () => void;
  onClose: () => void;
}) {
  const workflows = (ids: IdList) => {
    if (ids === '*') return 'All workflows, including ones added later';
    if (!ids.length) return null;
    const named = ids.flatMap((id) => (workflowNames[id] ? [workflowNames[id]] : []));
    const others = ids.length - named.length;
    return [...named, ...(others ? [others + ' removed workflow' + (others === 1 ? '' : 's')] : [])].join(', ');
  };
  // The rest of what the group allows, in the words of the list below.
  const other = permissionLines(group.permissions, 'they', workflowNames).filter(
    ([label]) => !WORKFLOW_PERMISSIONS.some((w) => w.label === label),
  );
  return (
    <section className="panel">
      <h2>What {roleLabel(group.name)} may do</h2>
      <p className="muted">Members: {members || 'nobody yet'}.</p>
      <table>
        <thead>
          <tr>
            <th>Permission</th>
            <th>Workflows</th>
          </tr>
        </thead>
        <tbody>
          {WORKFLOW_PERMISSIONS.map((row) => (
            <tr key={row.key}>
              <td>
                <strong>{row.label}</strong>
                <div className="muted small">{row.means}</div>
              </td>
              <td>{workflows(group.permissions.workflows[row.key]) ?? <span className="muted">None</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h3>Also</h3>
      <ul className="plain small">
        {other.map(([label, value]) => (
          <li key={label}>
            {label}: {value}
          </li>
        ))}
      </ul>
      <p className="muted small">Members may also do what their other groups allow. System admins may do everything.</p>
      <div className="actions">
        <button className="primary" onClick={onEdit}>
          Edit {roleLabel(group.name)}
        </button>
        <button onClick={onClose}>Close</button>
      </div>
    </section>
  );
}
