import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { BuiltinActionDto, ConnectorActionSummaryDto } from '@nodstep/shared';
import { api, errorMessage } from '../api';
import { ConnectorActionsSection } from './ConnectorActionsSection';

/**
 * Everything a workflow step can do: the actions built into Nodstep, and
 * those that connectors add from other systems. System admins also set the
 * read or write class of connector actions here.
 */
export function ActionsPage({ isAdmin }: { isAdmin: boolean }) {
  const [actions, setActions] = useState<BuiltinActionDto[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api<BuiltinActionDto[]>('GET', '/api/builtin-actions')
      .then(setActions)
      .catch((err: unknown) => setError(errorMessage(err)));
  }, []);

  // A link to the connector actions, or to one connector's, lands there once the page above is filled in.
  useEffect(() => {
    if (actions && window.location.hash.startsWith('#connector')) document.getElementById(window.location.hash.slice(1))?.scrollIntoView();
  }, [actions]);


  return (
    <div className="stack">
      <h1>Actions</h1>
      <p className="muted">
        What a workflow step can do, such as sending an email or looking up an order. A step runs one action at a fixed point in the
        workflow, with the details written in the step; a value written like <code>{'{{requester.email}}'}</code> is taken from the request
        or an earlier step. The AI never chooses or runs an action itself.
      </p>
      <p className="muted">
        Attachments need no action. An AI step that is set to include attachments reads them itself: PDFs and photos (JPEG, PNG, GIF, WebP) as
        they are, and Word documents (.docx), spreadsheets (.xlsx, .csv) and text files as text, for example receipts attached to an expense claim.
        Other files, such as old .doc files or iPhone HEIC photos, are not read; the job shows them under "Attachments not read".
      </p>

      <h2 className="section-title">Built in</h2>

      {error && <p className="error">{error}</p>}
      {!actions && !error && <p className="muted">Loading…</p>}
      {actions?.map((action) => (
        <section key={action.name} className="panel">
          <h2>
            {action.title}{' '}
            <ApprovalBadge actionClass={action.class} />
          </h2>
          <p className="muted small">
            In a workflow: <code>{action.name}</code>
          </p>
          <p>{action.summary}</p>

          <h3 className="sub">What a step fills in</h3>
          <table>
            <tbody>
              {action.params.map((p) => (
                <tr key={p.name}>
                  <td style={{ width: '30%' }}>
                    <code>{p.name}</code>
                    {p.required ? '' : <span className="muted small"> (optional)</span>}
                  </td>
                  <td style={{ whiteSpace: 'pre-line' }}>{p.about}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <h3 className="sub">What later steps can use</h3>
          <table>
            <tbody>
              {action.returns.map((r) => (
                <tr key={r.name}>
                  <td style={{ width: '30%' }}>
                    <code>{r.name}</code>
                  </td>
                  <td>{r.about}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <h3 className="sub">Good to know</h3>
          <ul>
            {action.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>

          <p className="small">
            <span className="muted">Your workflows that use it: </span>
            {action.usedBy.length === 0
              ? 'none yet'
              : action.usedBy.map((w, i) => (
                  <span key={w.id}>
                    {i > 0 && ', '}
                    <Link to={'/workflows/' + w.id}>{w.name}</Link>
                  </span>
                ))}
          </p>
        </section>
      ))}

      {isAdmin ? <ConnectorActionsSection /> : <ConnectorActions />}
    </div>
  );
}

/** For the people who build workflows: the connector actions they can use, without the connector settings. */
function ConnectorActions() {
  const [actions, setActions] = useState<ConnectorActionSummaryDto[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api<ConnectorActionSummaryDto[]>('GET', '/api/connector-actions')
      .then(setActions)
      .catch((err: unknown) => setError(errorMessage(err)));
  }, []);

  return (
    <>
      <h2 className="section-title" id="connectors">
        From connectors
      </h2>
      <p className="muted">A connector links Nodstep to another system, such as your ERP, and adds that system's actions. An administrator sets them up.</p>
      {error && <p className="error">{error}</p>}
      {actions?.length === 0 && <p className="muted">None yet.</p>}
      {!!actions?.length && (
        <section className="panel">
          <table>
            <tbody>
              {actions.map((a) => (
                <tr key={a.name}>
                  <td style={{ width: '30%' }}>
                    <code>{a.name}</code>
                  </td>
                  <td>{a.description}</td>
                  <td className="right nowrap">
                    <ApprovalBadge actionClass={a.class} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </>
  );
}

/** Whether an action needs a person's approval before it runs. */
function ApprovalBadge({ actionClass }: { actionClass: 'read' | 'write' }) {
  return actionClass === 'write' ? (
    <span className="badge" title="Unless a rule on the Rules page allows it to run on its own in that workflow.">
      Needs an approval first
    </span>
  ) : (
    <span className="badge active">No approval needed</span>
  );
}
