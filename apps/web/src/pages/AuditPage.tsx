import { useEffect, useState } from 'react';
import {
  fieldName,
  isModelProvider,
  permissionLines,
  plainText,
  PROVIDERS,
  roleLabel,
  ruleKindLabel,
  ruleTitle,
  summariseConstraint,
  tierOf,
  type AuditEntryDto,
  type HardConstraint,
  type Permissions,
  type WorkflowSummaryDto,
} from '@nodstep/shared';
import { api, errorMessage, formatDate } from '../api';
import { zoneLabel } from '../timezones';
import { MODELS } from './SettingsPage';

const PAGE = 100;

/** What each recorded event means, in words. Events not listed here are put into words from their name. */
const EVENTS: Record<string, string> = {
  action: 'Ran an action',
  'action.classified': 'Marked an action as read or write',
  'action.denied': 'An action was refused',
  'action.write_executed': 'Ran an action that changes or sends something',
  'approval.answers_kept': 'Gave part of the information asked for',
  'approval.decided': 'Decided an approval',
  'auth.password_changed': 'Changed a password',
  'auth.password_chosen': 'Chose a password',
  'auth.password_link_issued_on_server': 'Made a password link on the server',
  'auth.password_refused': 'Sign-in refused',
  'auth.signed_in': 'Signed in',
  'auth.sso_denied': 'Company sign-in refused',
  'connector.actions_synced': "Updated a connection's actions",
  'connector.created': 'Added a connection to another system',
  'connector.updated': 'Changed a connection to another system',
  'escalation.answered': 'Answered a question from the AI',
  'job.cancelled': 'Cancelled a job',
  'job.retried': 'Retried a failed step',
  'job.started': 'Started a job',
  'job.test_run_started': 'Started a test run',
  'mail.failed': 'Could not handle an email',
  'mail.quarantine_notice_sent': 'Told the system admins about a quarantined email',
  'mail.quarantined': 'Quarantined an email',
  'mailbox.created': 'Added a shared mailbox',
  'mailbox.deleted': 'Removed a shared mailbox',
  'mailbox.over_limit': 'A shared mailbox reached its hourly limit',
  'mailbox.updated': 'Changed a shared mailbox',
  'permission.denied': 'Was refused access',
  'plan.approved': 'Approved a one-off plan',
  'plan.discarded': 'Cancelled a one-off plan',
  'request.asked': 'Asked the AI',
  'role.created': 'Added a group',
  'role.deleted': 'Deleted a group',
  'role.permissions_changed': "Changed a group's permissions",
  'role.updated': 'Changed a group',
  'rule.approved': 'Approved a rule',
  'rule.created': 'Added a rule',
  'rule.proposed': 'The AI proposed a rule',
  'rule.rejected': 'Rejected a proposed rule',
  'rule.retired': 'Retired a rule',
  'rule.revised': 'Changed a rule',
  'seed.user_created': 'Added a user from the server',
  'setup.code_refused': 'Setup refused: wrong setup code',
  'setup.finished': 'Finished setup',
  'setup.first_admin_created': 'Added the first system admin',
  'setup.resumed': 'Went back to setup',
  'trigger.created': 'Added a trigger',
  'trigger.deleted': 'Removed a trigger',
  'trigger.failed': 'A trigger could not start a job',
  'trigger.fired': 'A trigger started a job',
  'trigger.updated': 'Changed a trigger',
  'user.expired': "A user's access expired",
  'user.added': 'Added a user without inviting them yet',
  'user.invited': 'Invited a user',
  'user.invitation_sent': 'Sent an invitation',
  'user.invitation_resent': 'Sent an invitation again',
  'user.invitation_link_created': 'Made a new invitation link',
  'user.admin_removed': 'Took away system admin',
  'user.made_admin': 'Made a user system admin',
  'user.roles_changed': "Changed a user's groups",
  'user.updated': 'Changed a user',
  'workflow.change_requested': 'Asked the AI to change a workflow',
  'workflow.created': 'Added a workflow',
  'workflow.described': 'Asked the AI for a new workflow',
  'workflow.draft_discarded': 'Discarded a workflow draft',
  'workflow.drafted': 'The AI drafted a workflow',
  'workflow.edited': 'Edited a workflow',
  'workflow.renamed': 'Renamed a workflow',
  'workflow.retired': 'Retired a workflow',
  'workflow.reused': 'Put a workflow back into use',
  'workflow.template_proposed': 'The AI proposed a workflow from earlier jobs',
  'workflow.version_activated': 'Put a workflow version into use',
};

/** Detail fields with a clearer name than their code name. */
const DETAIL_NAMES: Record<string, string> = {
  ip: 'IP address',
  appliesTo: 'Applies to',
  appUrl: 'Address',
  authservId: 'Mail server that checks incoming mail',
  senderCheck: 'Who checks that a sender is genuine',
  refusalFallback: 'Retry declined requests on another model',
  outsideEmail: 'Email to people outside the company',
  security: 'Encryption',
  systemAdmin: 'System admin',
  isDefault: 'New users join it',
  defaultModel: 'Default model for AI steps',
  allocatorModel: 'Allocator model',
  builderModel: 'Workflow builder model',
  tierModels: 'Model tiers',
  keysChanged: 'New API keys',
  modelsListed: 'Models fetched',
  timezone: 'Time zone',
  type: 'Kind',
  fromJob: 'From job',
  node: 'Step',
  step: 'Step',
  pausedTriggers: 'Triggers paused',
  separateApprover: 'Someone other than the author approves each version',
  request: 'Request',
  files: 'Files',
  constraint: 'Rule',
};

const ENCRYPTION: Record<string, string> = { tls: 'TLS from the start', starttls: 'STARTTLS', auto: 'Encrypted if the server offers it', none: 'None' };
const CONSTRAINT_TYPES = ['value', 'check', 'auto_execute'];

/** A model by its name for people, or a tier a step uses. */
const modelLabel = (id: string): string => {
  const tier = tierOf(id);
  if (tier !== null) return 'Tier ' + tier;
  return MODELS.find((m) => m.id === id)?.label.replace(/ \(.*\)$/, '') ?? id;
};

const isPermissions = (v: unknown): v is Permissions => typeof v === 'object' && v !== null && 'workflows' in v && 'jobs' in v;
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/**
 * One detail value in words: group names as shown on the Groups page,
 * permissions as on the Account page, a rule as on the Rules page.
 */
function detailValue(key: string, value: unknown, action: string, indent: string, names: Record<string, string>): string {
  if (isPermissions(value)) return permissionLines(value, 'they', names).map(([label, v]) => '\n' + indent + '  ' + label + ': ' + v).join('');
  if ((key === 'groups' || key === 'before' || key === 'after') && isStrings(value)) return value.map(roleLabel).join(', ') || 'None';
  if (key === 'name' && action.startsWith('role.') && typeof value === 'string') return roleLabel(value);
  if (key === 'type' && (value === 'hard' || value === 'soft')) return ruleKindLabel(value);
  if (key === 'security' && typeof value === 'string') return ENCRYPTION[value] ?? value;
  if (key === 'provider' && isModelProvider(value)) return PROVIDERS[value].name;
  if ((key === 'allocatorModel' || key === 'builderModel') && value === '') return 'The default model';
  if (key === 'tierModels' && isStrings(value)) return value.map((m, i) => 'Tier ' + (i + 1) + ': ' + (m ? modelLabel(m) : 'the default model')).join(', ');
  if (key === 'keysChanged' && isStrings(value)) return value.map((p) => (isModelProvider(p) ? PROVIDERS[p].name : p)).join(', ') || 'None';
  if ((key === 'defaultModel' || key === 'allocatorModel' || key === 'builderModel' || key === 'model') && typeof value === 'string') return modelLabel(value);
  if (key === 'timezone' && typeof value === 'string') return zoneLabel(value);
  if (key === 'constraint' && typeof value === 'object' && value !== null && CONSTRAINT_TYPES.includes((value as { type?: string }).type ?? '')) {
    return ruleTitle(summariseConstraint(value as HardConstraint));
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    return entries.length ? entries.map(([k, v]) => '\n' + indent + '  ' + detailLine(k, v, action, names, indent + '  ')).join('') : 'None';
  }
  return plainText(value, indent);
}

function detailLine(key: string, value: unknown, action: string, names: Record<string, string>, indent = ''): string {
  return (DETAIL_NAMES[key] ?? fieldName(key)) + ': ' + detailValue(key, value, action, indent, names);
}

function eventLabel(action: string): string {
  if (EVENTS[action]) return EVENTS[action];
  const settings = /^settings\.(.+)_(changed|cleared)$/.exec(action);
  if (settings) return (settings[2] === 'changed' ? 'Changed' : 'Cleared') + ' the ' + (settings[1] === 'workflows' ? 'workflow' : settings[1]!.replace(/_/g, ' ')) + ' settings';
  return fieldName(action.replace(/\./g, ': '));
}

export function AuditPage() {
  const [entries, setEntries] = useState<AuditEntryDto[]>([]);
  const [more, setMore] = useState(false);
  const [error, setError] = useState('');
  // Workflow names, so permissions name the workflows they cover.
  const [names, setNames] = useState<Record<string, string>>({});

  const load = async (before?: string) => {
    try {
      const page = await api<AuditEntryDto[]>('GET', `/api/audit-log?limit=${PAGE}${before ? `&before=${before}` : ''}`);
      setEntries((prev) => (before ? [...prev, ...page] : page));
      setMore(page.length === PAGE);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  useEffect(() => {
    void load();
    api<WorkflowSummaryDto[]>('GET', '/api/workflows')
      .then((list) => setNames(Object.fromEntries(list.map((w) => [w.id, w.name]))))
      .catch(() => undefined);
  }, []);

  return (
    <>
      <h1>Audit log</h1>
      <p className="muted">A record of what people and Nodstep did, newest first. Entries cannot be changed or removed.</p>
      {error && <p className="error">{error}</p>}
      <table>
        <thead>
          <tr>
            <th>When</th>
            <th>Who</th>
            <th>Action</th>
            <th>Detail</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr key={e.id}>
              <td className="nowrap">{formatDate(e.at, true)}</td>
              <td>{e.actor === 'system' ? 'Nodstep' : e.actor}</td>
              <td title={e.action}>{eventLabel(e.action)}</td>
              <td className="prewrap small">
                {e.detail && typeof e.detail === 'object'
                  ? Object.entries(e.detail)
                      .map(([k, v]) => detailLine(k, v, e.action, names))
                      .join('\n')
                  : e.detail
                    ? plainText(e.detail)
                    : ''}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {more && <button onClick={() => void load(entries[entries.length - 1]?.id)}>Show older entries</button>}
    </>
  );
}
