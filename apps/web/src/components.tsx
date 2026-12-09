import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { describeLogic, fieldName, MODELS, modelNameHint, PROVIDERS, providerOfModel, type ModelOption, type ModelProvider, MAX_REQUEST_FILE_BYTES, MAX_REQUEST_FILES, readableDate, readsAsAmount, stepDetails, type BuiltinActionDto, type RequestFile, type JobStatus, type StepLine, type StepStatus } from '@nodstep/shared';

/** Plain names of the built-in actions, such as "Email people outside the company" for send_email; loaded once. */
let builtinTitles: Promise<Record<string, string>> | null = null;
export function useActionTitle(): (name: string) => string {
  const [titles, setTitles] = useState<Record<string, string>>({});
  useEffect(() => {
    builtinTitles ??= api<BuiltinActionDto[]>('GET', '/api/builtin-actions')
      .then((all) => Object.fromEntries(all.map((a) => [a.name, a.title])))
      .catch(() => ({}));
    void builtinTitles.then(setTitles);
  }, []);
  return (name) => titles[name] ?? name;
}

type FieldMap = Record<string, unknown>;
const isFields = (value: unknown): value is FieldMap => value !== null && typeof value === 'object' && !Array.isArray(value);
/** A value that reads on a line or two: text, a number, yes or no, or a list of those. */
const isSimple = (value: unknown) => !isFields(value) && (!Array.isArray(value) || value.every((item) => item === null || typeof item !== 'object'));

/** True when every field of a value is simple, so it reads as one labelled line per field with nothing nested. */
export function isFlat(value: unknown): boolean {
  return Array.isArray(value) ? isSimple(value) : !isFields(value) || Object.values(value).every(isSimple);
}

/** Show any value as people read it: text as text, objects as labelled fields, lists one item per line. */
export function Value({ value }: { value: unknown }) {
  if (value === null || value === undefined || value === '') return <span className="muted">None</span>;
  if (typeof value === 'string') return <span className="prewrap">{String(readableDate(value))}</span>;
  if (typeof value === 'boolean') return <span>{value ? 'Yes' : 'No'}</span>;
  if (typeof value === 'number') return <span>{String(value)}</span>;
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="muted">None</span>;
    if (value.every(isFields)) {
      // One record reads as its fields; several flat ones, such as order lines or search results, as a table.
      if (value.length === 1) return <KeyValues data={value[0]} />;
      if (value.every(isFlat)) return <RecordTable records={value} />;
      return (
        <ul className="records">
          {value.map((item, i) => (
            <li key={i}>
              <KeyValues data={item} />
            </li>
          ))}
        </ul>
      );
    }
    return (
      <ul className="plain">
        {value.map((item, i) => (
          <li key={i}>{isFields(item) ? <KeyValues data={item} /> : <Value value={item} />}</li>
        ))}
      </ul>
    );
  }
  return <KeyValues data={value} />;
}

/** One field's value; an amount reads as on the approval card and in emails, "25,000". */
function FieldValue({ name, value }: { name: string; value: unknown }) {
  return typeof value === 'number' && readsAsAmount(name) ? <span>{value.toLocaleString('en')}</span> : <Value value={value} />;
}

/** Text longer than this wraps in a table cell; shorter values stay on one line. */
const LONG_TEXT = 40;

/** Records with simple fields, one row each, with a column for every field any of them has. */
function RecordTable({ records }: { records: FieldMap[] }) {
  const columns = [...new Set(records.flatMap((record) => Object.keys(record)))];
  return (
    <div className="records-table">
      <table>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column}>{fieldName(column)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {records.map((record, i) => (
            <tr key={i}>
              {columns.map((column) => (
                <td key={column} className={typeof record[column] === 'string' && (record[column] as string).length > LONG_TEXT ? 'long' : undefined}>
                  <FieldValue name={column} value={record[column]} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A labelled list of the fields of an object. */
export function KeyValues({ data }: { data: unknown }) {
  if (!isFields(data)) return <Value value={data} />;
  const entries = Object.entries(data);
  if (entries.length === 0) return <span className="muted">None</span>;
  return (
    <dl className="kv">
      {entries.map(([key, value]) => (
        <div key={key}>
          <dt>{fieldName(key)}</dt>
          <dd>
            <FieldValue name={key} value={value} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

export const STATUS_LABEL: Record<JobStatus | StepStatus, string> = {
  pending: 'Queued',
  running: 'Running',
  waiting: 'Waiting',
  completed: 'Completed',
  failed: 'Stopped',
  cancelled: 'Cancelled',
  escalated: 'Needs a decision',
};

export function Status({ status }: { status: JobStatus | StepStatus }) {
  return <span className={'badge status-' + status}>{STATUS_LABEL[status]}</span>;
}

type FieldSchema = { type?: string; title?: string; enum?: unknown[]; format?: string };

/**
 * Form fields for a flat object. With a JSON Schema, one field per property;
 * without one, the fields are inferred from the current values.
 */
export function Fields({
  schema,
  value,
  onChange,
}: {
  schema?: Record<string, unknown> | null;
  value: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
}) {
  const properties = (schema?.properties ?? null) as Record<string, FieldSchema> | null;
  const required = (schema?.required ?? []) as string[];
  // In the order the workflow lists them ("required"): the stored schema's own key order is not kept.
  const order = Array.isArray(schema?.required) ? (schema.required as string[]) : [];
  const rank = (key: string) => (order.includes(key) ? order.indexOf(key) : order.length);
  const fields: [string, FieldSchema][] = properties
    ? Object.entries(properties).sort(([a], [b]) => rank(a) - rank(b))
    : Object.entries(value).map(([key, v]) => [key, { type: typeof v }]);
  const set = (key: string, v: unknown) => onChange({ ...value, [key]: v });

  return (
    <div className="fields">
      {fields.map(([key, field]) => {
        const label = field.title ?? fieldName(key);
        const current = value[key];
        if (field.enum) {
          return (
            <label key={key}>
              {label}
              <select value={String(current ?? '')} onChange={(e) => set(key, e.target.value)} required={required.includes(key)}>
                <option value="" disabled>
                  Choose…
                </option>
                {field.enum.map((option) => (
                  <option key={String(option)}>{String(option)}</option>
                ))}
              </select>
            </label>
          );
        }
        if (field.type === 'boolean') {
          return (
            <label key={key} className="check">
              <input type="checkbox" checked={Boolean(current)} onChange={(e) => set(key, e.target.checked)} />
              {label}
            </label>
          );
        }
        if (field.type === 'number' || field.type === 'integer') {
          return (
            <label key={key}>
              {label}
              <input
                type="number"
                step="any"
                value={typeof current === 'number' ? current : ''}
                onChange={(e) => set(key, e.target.value === '' ? undefined : Number(e.target.value))}
                required={required.includes(key)}
              />
            </label>
          );
        }
        if (field.type === 'string' && field.format === 'date') {
          return (
            <label key={key}>
              {label}
              <input type="date" value={String(current ?? '')} onChange={(e) => set(key, e.target.value)} required={required.includes(key)} />
            </label>
          );
        }
        if (field.type === 'string') {
          return (
            <label key={key}>
              {label}
              <textarea
                rows={String(current ?? '').length > 80 ? 5 : 1}
                value={String(current ?? '')}
                onChange={(e) => set(key, e.target.value)}
                required={required.includes(key)}
              />
            </label>
          );
        }
        // Lists and nested objects are shown, not edited.
        return (
          <div key={key}>
            <span className="label">{label}</span>
            <Value value={current} />
          </div>
        );
      })}
    </div>
  );
}

const STEP_TYPE = { ai: 'AI', action: 'Action', approval: 'Person', condition: 'Condition', wait: 'Wait' } as const;

/** A workflow as a numbered step list. */
export function StepLines({ steps, ruleValues }: { steps: StepLine[]; ruleValues?: Record<string, unknown> }) {
  const names = {
    step: (id: string) => {
      const s = steps.find((x) => x.id === id);
      return s ? 'step ' + s.number + ' "' + s.name + '"' : undefined;
    },
    rule: (name: string) => ruleValues?.[name],
    action: useActionTitle(),
  };
  // A condition reads with the rules' current values, "(now 1,000)", once they are known; steps by number, as in the rest of the line.
  const summary = (step: StepLine) =>
    step.node?.type === 'condition' && ruleValues
      ? 'Code decides, not the AI: ' +
        describeLogic(step.node.expression, {
          step: (id) => {
            const s = steps.find((x) => x.id === id);
            return s ? 'step ' + s.number : undefined;
          },
          rule: names.rule,
        })
      : step.detail;
  return (
    <ol className="steplist">
      {steps.map((step) => (
        <li key={step.id}>
          <span className="type">{STEP_TYPE[step.type]}</span> <strong>{step.name}</strong>
          <div className="muted">{summary(step)}</div>
          {step.after && <div className="muted small">Starts when steps {step.after} are done</div>}
          <div className="muted small">Next: {step.next}</div>
          {step.node && (
            <details className="step-details">
              <summary>Details</summary>
              <dl className="kv">
                {stepDetails(step.node, names).map((d, i) => (
                  <div key={i}>
                    <dt>{d.label}</dt>
                    <dd className="prewrap">{d.value}</dd>
                  </div>
                ))}
                <div>
                  <dt>Next</dt>
                  <dd>{step.next}</dd>
                </div>
              </dl>
              <details>
                <summary>Exact definition (what the engine runs)</summary>
                <pre className="json">{JSON.stringify(step.node, null, 2)}</pre>
              </details>
            </details>
          )}
        </li>
      ))}
    </ol>
  );
}

/**
 * Run `load` now and then every few seconds while the page is open.
 * With `enabled` false it still loads once, but does not repeat until `enabled` turns true again.
 */
export function usePolling(load: () => void | Promise<void>, ms = 4000, enabled = true) {
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => void load(), ms);
    return () => clearInterval(timer);
  }, [load, ms, enabled]);
}

/** Whether an AI model is connected. Without one, the features that need the AI are turned off. */
export const AiConnected = createContext(true);
export const useAiConnected = () => useContext(AiConnected);

/** Said where a feature is off because no AI model is connected. */
export function NoAiNote({ what }: { what: string }) {
  return (
    <p className="muted small">
      {what} needs a working AI model, and none is connected yet. A system admin can add or fix the AI key under Settings, in AI model.
    </p>
  );
}

/** A size as people read it: "240 KB", "1.5 MB". */
export const fileSize = (bytes: number): string =>
  bytes < 1024 ? bytes + ' bytes' : bytes < 1024 * 1024 ? Math.round(bytes / 1024) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB';

/** Files as the API takes them: name, type and contents in base64. */
export async function encodeFiles(files: File[]): Promise<RequestFile[]> {
  return Promise.all(
    files.map(
      (file) =>
        new Promise<RequestFile>((resolve, reject) => {
          const reader = new FileReader();
          // A data URL is "data:<type>;base64,<contents>": keep the contents.
          reader.onload = () => resolve({ filename: file.name, contentType: file.type, data: String(reader.result).split(',')[1] ?? '' });
          reader.onerror = () => reject(new Error(file.name + ' could not be read. Choose it again.'));
          reader.readAsDataURL(file);
        }),
    ),
  );
}

/**
 * Attach files to a request, by choosing them or dropping them here. They
 * reach the workflow as an email's attachments do.
 */
export function FilePicker({ files, onChange, disabled = false }: { files: File[]; onChange: (files: File[]) => void; disabled?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const total = files.reduce((n, f) => n + f.size, 0);
  const add = (more: FileList | null) => {
    if (!more?.length) return;
    // The same file chosen twice is kept once.
    const known = new Set(files.map((f) => f.name + '/' + f.size));
    onChange([...files, ...[...more].filter((f) => !known.has(f.name + '/' + f.size))]);
  };
  const tooMany = files.length > MAX_REQUEST_FILES;
  const tooBig = total > MAX_REQUEST_FILE_BYTES;
  return (
    <div
      className={'filepicker' + (over ? ' over' : '')}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        if (!disabled) add(e.dataTransfer.files);
      }}
    >
      <input
        ref={input}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          add(e.target.files);
          // So the same file can be chosen again after it was removed.
          e.target.value = '';
        }}
      />
      <button type="button" disabled={disabled} onClick={() => input.current?.click()}>
        Attach files
      </button>{' '}
      <span className="muted small">
        or drop them here. PDFs, photos (JPEG, PNG), Word documents (.docx), spreadsheets (.xlsx, .csv) and text files are read; up to{' '}
        {MAX_REQUEST_FILES} files and {MAX_REQUEST_FILE_BYTES / 1024 / 1024} MB in all.
      </span>
      {files.length > 0 && (
        <ul className="plain files">
          {files.map((f, i) => (
            <li key={f.name + '/' + f.size}>
              {f.name} <span className="muted small">({fileSize(f.size)})</span>{' '}
              <button type="button" className="link" disabled={disabled} onClick={() => onChange(files.filter((_, j) => j !== i))} aria-label={'Remove ' + f.name}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {(tooMany || tooBig) && (
        <p className="error small">
          {tooMany ? 'Attach at most ' + MAX_REQUEST_FILES + ' files.' : 'These files add up to ' + fileSize(total) + ', more than ' + MAX_REQUEST_FILE_BYTES / 1024 / 1024 + ' MB.'}
        </p>
      )}
    </div>
  );
}

/** Whether the chosen files are within the limits, so the form may be sent. */
export const filesFit = (files: File[]): boolean =>
  files.length <= MAX_REQUEST_FILES && files.reduce((n, f) => n + f.size, 0) <= MAX_REQUEST_FILE_BYTES;

/**
 * Choose an AI model: the listed models of the providers given, or another
 * model typed by name. An empty value means `emptyLabel`, such as the default model.
 */
export function ModelPicker({
  value,
  onChange,
  providers,
  emptyLabel,
  label,
  models = MODELS,
}: {
  value: string;
  onChange: (model: string) => void;
  /** The providers whose models may be chosen: those with a key. */
  providers: ModelProvider[];
  /** What choosing no model means. Left out: a model must be chosen. */
  emptyLabel?: string;
  label: string;
  /** The models to offer. Default: the built-in list. */
  models?: ModelOption[];
}) {
  const listed = models.filter((m) => providers.includes(m.provider));
  // "Another model…" was chosen, or the model is not on the list (any more).
  const [typingChosen, setTyping] = useState(false);
  const typing = typingChosen || (value !== '' && !listed.some((m) => m.id === value));
  const other = value !== '' && providerOfModel(value) !== null && !providers.includes(providerOfModel(value)!);
  return (
    <>
      <label>
        {label}
        <select
          value={typing ? 'other' : value}
          // With no empty choice, a model must be chosen.
          required={emptyLabel === undefined}
          onChange={(e) => {
            const v = e.target.value;
            setTyping(v === 'other');
            onChange(v === 'other' ? '' : v);
          }}
        >
          {emptyLabel !== undefined ? <option value="">{emptyLabel}</option> : value === '' && !typing && <option value="">Choose a model</option>}
          {providers.map((p) => (
            <optgroup key={p} label={PROVIDERS[p].label}>
              {listed
                .filter((m) => m.provider === p)
                .map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
            </optgroup>
          ))}
          <option value="other">Another model…</option>
        </select>
      </label>
      {typing && (
        <label>
          Model name
          <input value={value} onChange={(e) => onChange(e.target.value.trim())} placeholder={modelNameHint()} required />
        </label>
      )}
      {other && <p className="error small">No key is saved for this model's provider, so it cannot be called. A system admin adds one under Settings, in AI model.</p>}
    </>
  );
}
