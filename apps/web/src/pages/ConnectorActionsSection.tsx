import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { AiClassificationDto, ConnectorActionDto, ConnectorDto } from '@nodstep/shared';
import { api, errorMessage } from '../api';
import { NoAiNote, useAiConnected } from '../components';

/**
 * For system admins, on the Actions page: the actions each connector adds, and
 * their read or write class. The connectors themselves are on the Connectors page.
 */
export function ConnectorActionsSection() {
  const [connectors, setConnectors] = useState<ConnectorDto[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const ai = useAiConnected();
  // The connector the AI is classifying now, and what it did for each one it has finished.
  const [classifying, setClassifying] = useState<string | null>(null);
  const [byAi, setByAi] = useState<Record<string, AiClassificationDto>>({});
  // Which actions to list, by class: with many actions, "Not classified" finds the ones still waiting.
  const [show, setShow] = useState<ClassFilter>('all');
  // What the admin has changed and not yet saved, by action: kept until they press Save.
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  // The connector whose changes were just saved, to say so until the next change.
  const [saved, setSaved] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setConnectors(await api<ConnectorDto[]>('GET', '/api/connectors'));
      setError('');
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  // A link to one connector's actions, such as "See its actions" on the Connectors page, lands on them once they are listed.
  useEffect(() => {
    if (connectors && window.location.hash.startsWith('#connector')) document.getElementById(window.location.hash.slice(1))?.scrollIntoView();
  }, [connectors]);

  /** Note a change to an action, to be saved with the Save button. A change back to what is saved is no change. */
  const change = (action: ConnectorActionDto, edit: Draft) => {
    setSaved(null);
    setDrafts((all) => {
      const next = { ...all[action.id], ...edit };
      if (next.class === action.class) delete next.class;
      if (next.fileParams && sameNames(next.fileParams, action.fileParams)) delete next.fileParams;
      const rest = { ...all };
      delete rest[action.id];
      return Object.keys(next).length ? { ...rest, [action.id]: next } : rest;
    });
  };

  const unsavedIn = (connector: ConnectorDto) => connector.actions.filter((a) => drafts[a.id]);

  const forget = (connector: ConnectorDto) =>
    setDrafts((all) => Object.fromEntries(Object.entries(all).filter(([id]) => !connector.actions.some((a) => a.id === id))));

  const save = async (connector: ConnectorDto) => {
    setBusy(true);
    setError('');
    try {
      for (const action of unsavedIn(connector)) await api('PATCH', '/api/actions/' + action.id, drafts[action.id]);
      forget(connector);
      setSaved(connector.id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      await load();
      setBusy(false);
    }
  };

  const classifyWithAi = async (connector: ConnectorDto) => {
    setBusy(true);
    setClassifying(connector.id);
    setError('');
    try {
      const result = await api<AiClassificationDto>('POST', '/api/connectors/' + connector.id + '/classify');
      setByAi((all) => ({ ...all, [connector.id]: result }));
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
      setClassifying(null);
    }
  };

  return (
    <>
      <h2 className="section-title" id="connectors">
        From connectors
      </h2>
      <p className="muted">
        The actions that connectors add from other systems, such as your ERP. Mark each one as read or write before any workflow can use it: a
        write action needs a person's approval first, unless a rule on the Rules page allows it in that workflow. Connectors are added and
        changed on the <Link to="/connectors">Connectors page</Link>.
      </p>
      {error && <p className="error">{error}</p>}
      {connectors?.length === 0 && <p className="muted">No connectors yet.</p>}
      {!!connectors?.length && (
        <label className="class-filter">
          Show
          <select value={show} onChange={(e) => setShow(e.target.value as ClassFilter)}>
            <option value="all">All actions</option>
            <option value="unclassified">Not classified ({countBy(connectors, 'unclassified')})</option>
            <option value="read">Read ({countBy(connectors, 'read')})</option>
            <option value="write">Write ({countBy(connectors, 'write')})</option>
          </select>
        </label>
      )}
      {show !== 'all' && connectors && countBy(connectors, show) === 0 && (
        <p className="muted">{show === 'unclassified' ? 'Every action is classified.' : 'No ' + show + ' actions.'}</p>
      )}
      {connectors?.map((connector) => {
        const shown = connector.actions.filter((a) => matches(a, show));
        // While filtering, a connector with nothing to show is left out, so the matching actions are easy to find.
        if (show !== 'all' && shown.length === 0) return null;
        const waiting = connector.actions.filter((t) => t.active && t.class === null).length;
        const done = byAi[connector.id];
        const classified = done ? done.read.length + done.write.length : 0;
        const unsaved = unsavedIn(connector).length;
        return (
          <section key={connector.id} className="panel" id={'connector-' + connector.name}>
            <div className="row">
              <h2>
                {connector.name} {connector.status !== 'active' && <span className="badge disabled">Disabled</span>}
              </h2>
              <div className="actions">
                {saved === connector.id && <span className="muted">Saved.</span>}
                {unsaved > 0 && (
                  <>
                    <span className="muted">
                      {unsaved} unsaved {unsaved === 1 ? 'change' : 'changes'}
                    </span>
                    <button disabled={busy} onClick={() => forget(connector)}>
                      Undo changes
                    </button>
                    <button className="primary" disabled={busy} onClick={() => void save(connector)}>
                      Save
                    </button>
                  </>
                )}
                {waiting > 0 && (
                  <button disabled={busy || !ai} onClick={() => void classifyWithAi(connector)}>
                    {classifying === connector.id ? 'Classifying…' : 'Classify automatically'}
                  </button>
                )}
              </div>
            </div>
            {waiting > 0 && (
              <p className="callout note">
                {waiting} {waiting === 1 ? 'action is' : 'actions are'} waiting to be classified. Until then no workflow can call {waiting === 1 ? 'it' : 'them'}. Choose Read or Write in the Class column and press Save, or
                press Classify automatically to have the AI read each description and mark the action read or write; the ones it is not sure about stay for you.
              </p>
            )}
            {waiting > 0 && !ai && <NoAiNote what="Classifying automatically" />}
            {done && (
              <p className="callout note">
                {classified === 0
                  ? 'The AI was not sure about any of them, so nothing was classified.'
                  : 'The AI classified ' + classified + (classified === 1 ? ' action: ' : ' actions: ') + done.read.length + ' read, ' + done.write.length + ' write.'}{' '}
                {done.unsure.length > 0 &&
                  (classified === 0 ? 'Choose a class for each yourself.' : 'It was not sure about ' + done.unsure.length + ', which ' + (done.unsure.length === 1 ? 'is' : 'are') + ' left for you to classify.')}{' '}
                Look over its choices: you can change any of them.
              </p>
            )}
            {connector.actions.length === 0 ? (
              <p className="muted">No actions yet.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Action</th>
                    <th>What it does</th>
                    <th>The system says</th>
                    <th>Class</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((action) => (
                    <ActionRow
                      key={action.id}
                      action={action}
                      draft={drafts[action.id]}
                      busy={busy}
                      onClassify={(c) => change(action, { class: c })}
                      onFileParams={(fileParams) => change(action, { fileParams })}
                    />
                  ))}
                </tbody>
              </table>
            )}
          </section>
        );
      })}
    </>
  );
}

type ClassFilter = 'all' | 'unclassified' | 'read' | 'write';

/** An action's changes not yet saved. */
type Draft = { class?: 'read' | 'write'; fileParams?: string[] };

function sameNames(a: string[], b: string[]) {
  return a.length === b.length && a.every((n) => b.includes(n));
}

/** Whether an action is listed under a class filter. "Not classified" means only those a workflow could use once classified. */
function matches(action: ConnectorActionDto, show: ClassFilter) {
  if (show === 'all') return true;
  if (show === 'unclassified') return action.active && action.class === null;
  return action.class === show;
}

function countBy(connectors: ConnectorDto[], show: ClassFilter) {
  return connectors.reduce((n, c) => n + c.actions.filter((a) => matches(a, show)).length, 0);
}

/** What a step must fill in for an action, from its parameter schema: "Needs: customer (text), total (number)". */
function Needs({ schema }: { schema: Record<string, unknown> }) {
  const properties = (schema.properties ?? {}) as Record<string, { type?: unknown; description?: string }>;
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  // Required ones first, in the order the system lists them: the stored schema's own key order is not kept.
  const rank = (n: string) => (required.includes(n) ? required.indexOf(n) : required.length);
  const names = Object.keys(properties).sort((a, b) => rank(a) - rank(b));
  if (names.length === 0) return <div className="muted small">Needs nothing</div>;
  const kind = (t: unknown) => (t === 'string' ? 'text' : t === 'integer' ? 'whole number' : typeof t === 'string' ? t : 'value');
  return (
    <div className="muted small">
      Needs:{' '}
      {names
        .map((n) => n + ' (' + kind(properties[n]!.type) + (required.includes(n) ? '' : ', optional') + ')')
        .join(', ')}
    </div>
  );
}

/** A parameter that can carry a file: text (the file in base64), an object, or a list of either. */
function canTakeFile(schema: unknown): boolean {
  const typeOf = (s: unknown) => {
    const t = (s as { type?: unknown } | undefined)?.type;
    return Array.isArray(t) ? t.find((x) => x !== 'null') : t;
  };
  const type = typeOf(schema);
  if (type === 'array') return ['string', 'object'].includes(String(typeOf((schema as { items?: unknown }).items)));
  return type === 'string' || type === 'object';
}

/**
 * Which parameters take a file of the job, such as the PDF to attach to a
 * record. A workflow then gives the file's id, and the action gets its
 * contents. Ticked by a system admin, who knows what the system expects.
 */
function FileParams({
  action,
  fileParams,
  busy,
  onChange,
}: {
  action: ConnectorActionDto;
  fileParams: string[];
  busy: boolean;
  onChange: (names: string[]) => void;
}) {
  const properties = (action.paramSchema.properties ?? {}) as Record<string, unknown>;
  const candidates = Object.keys(properties).filter((n) => canTakeFile(properties[n]));
  if (!action.active || candidates.length === 0) return null;
  const toggle = (name: string, on: boolean) => onChange(on ? [...fileParams, name] : fileParams.filter((n) => n !== name));
  return (
    <details className="small" open={fileParams.length > 0}>
      <summary className="muted">Takes a file{fileParams.length ? ': ' + fileParams.join(', ') : '?'}</summary>
      <p className="muted small">Tick the parameters that take a file of the job, such as a PDF to attach to a record. Text parameters get the file in base64; others get its name, type and contents. A workflow gives a file another system returned by its id, or the files that came with the request as {'{"type": "received"}'}, where the Connectors page allows that for this system.</p>
      {candidates.map((name) => (
        <label key={name} className="check">
          <input type="checkbox" checked={fileParams.includes(name)} disabled={busy} onChange={(e) => toggle(name, e.target.checked)} /> {name}
        </label>
      ))}
    </details>
  );
}

function ActionRow({
  action,
  draft,
  busy,
  onClassify,
  onFileParams,
}: {
  action: ConnectorActionDto;
  draft: Draft | undefined;
  busy: boolean;
  onClassify: (c: 'read' | 'write') => void;
  onFileParams: (names: string[]) => void;
}) {
  return (
    <tr className={draft ? 'unsaved' : undefined}>
      <td className="action-name">
        <code>{action.name}</code>
        {!action.active && <div className="muted small">No longer offered</div>}
      </td>
      <td>
        {action.description || <span className="muted">No description</span>}
        <Needs schema={action.paramSchema} />
        <FileParams action={action} fileParams={draft?.fileParams ?? action.fileParams} busy={busy} onChange={onFileParams} />
      </td>
      <td className="nowrap">{action.hint === 'read' ? 'Read only' : action.hint === 'write' ? 'Changes data' : <span className="muted">Nothing</span>}</td>
      <td>
        <select
          value={draft?.class ?? action.class ?? ''}
          disabled={busy || !action.active}
          onChange={(e) => onClassify(e.target.value as 'read' | 'write')}
          aria-label={'Class of ' + action.name}
        >
          <option value="" disabled>
            Not classified
          </option>
          <option value="read">Read</option>
          <option value="write">Write: needs approval</option>
        </select>
      </td>
    </tr>
  );
}
