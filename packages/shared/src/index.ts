import { z } from 'zod';

/**
 * Permissions.
 *
 * A group (stored as a role) holds one Permissions document. A user's
 * effective permissions are the union of the permissions of all their groups.
 * A system admin is a flag on the user, and a system admin may do everything.
 */

/** Either every id ("*") or an explicit list of workflow ids / action names. */
export const IdListSchema = z.union([z.literal('*'), z.array(z.string())]);
export type IdList = z.infer<typeof IdListSchema>;

export const RuleScopeSchema = z.enum(['global', 'workflow', 'node', 'action']);
export type RuleScope = z.infer<typeof RuleScopeSchema>;

/** Own jobs (plus jobs the person is asked to act on), or all jobs. */
export const JobViewSchema = z.enum(['own', 'all']);
export type JobView = z.infer<typeof JobViewSchema>;

/**
 * Groups saved before drafting and putting into use were separate had one
 * "edit" switch for both. Read that as both, for all workflows or none, so
 * nobody gains or loses anything.
 */
export function upgradeWorkflowPermissions(value: unknown): unknown {
  if (!value || typeof value !== 'object' || !('edit' in value) || 'draft' in value) return value;
  const { edit, ...rest } = value as { edit?: unknown };
  return { ...rest, draft: edit === true ? '*' : [], publish: edit === true ? '*' : [] };
}

export const PermissionsSchema = z
  .object({
    /** System authority: settings, users and groups, connectors, audit log. Set only for a system admin, never by a group. */
    system: z.object({ admin: z.boolean() }).strict(),
    workflows: z.preprocess(
      upgradeWorkflowPermissions,
      z
        .object({
          start: IdListSchema,
          /** Decide the steps of running jobs. */
          approve: IdListSchema,
          /** Draft and test workflows: write and change drafts, run tests. "*" also allows new workflows. Nothing reaches real jobs. */
          draft: IdListSchema,
          /** Put versions into use, retire workflows, and set up the triggers that start them. */
          publish: IdListSchema,
        })
        .strict(),
    ),
    actions: z.object({ read: IdListSchema, write: IdListSchema }).strict(),
    rules: z.object({ approve: z.array(RuleScopeSchema) }).strict(),
    jobs: z.object({ view: JobViewSchema }).strict(),
  })
  .strict();
export type Permissions = z.infer<typeof PermissionsSchema>;

export const NO_PERMISSIONS: Permissions = {
  system: { admin: false },
  workflows: { start: [], approve: [], draft: [], publish: [] },
  actions: { read: [], write: [] },
  rules: { approve: [] },
  jobs: { view: 'own' },
};

/** What a system admin may do: everything. */
export const ALL_PERMISSIONS: Permissions = {
  system: { admin: true },
  workflows: { start: '*', approve: '*', draft: '*', publish: '*' },
  actions: { read: '*', write: '*' },
  rules: { approve: ['global', 'workflow', 'node', 'action'] },
  jobs: { view: 'all' },
};

export const ROLE_BUSINESS_MANAGER = 'business_manager';
export const ROLE_STAFF = 'staff';

/**
 * The groups a new installation starts with. A system admin can change,
 * rename or delete them. Staff is the default group for new users.
 */
export const DEFAULT_ROLES: Record<string, { label: string; permissions: Permissions; isDefault?: boolean }> = {
  [ROLE_BUSINESS_MANAGER]: {
    label: 'Business manager',
    permissions: {
      system: { admin: false },
      workflows: { start: '*', approve: '*', draft: '*', publish: '*' },
      actions: { read: '*', write: '*' },
      rules: { approve: ['global', 'workflow', 'node', 'action'] },
      jobs: { view: 'all' },
    },
  },
  [ROLE_STAFF]: {
    label: 'Staff',
    isDefault: true,
    permissions: {
      system: { admin: false },
      workflows: { start: '*', approve: [], draft: [], publish: [] },
      // Staff jobs may call actions; every write still passes an approval node.
      actions: { read: '*', write: '*' },
      rules: { approve: [] },
      jobs: { view: 'own' },
    },
  },
};

function mergeIdList(a: IdList, b: IdList): IdList {
  if (a === '*' || b === '*') return '*';
  return [...new Set([...a, ...b])];
}

const JOB_VIEW_RANK: Record<JobView, number> = { own: 0, all: 1 };

/** Union of several groups' permissions. */
export function mergePermissions(list: Permissions[]): Permissions {
  return list.reduce<Permissions>(
    (acc, p) => ({
      system: { admin: acc.system.admin || p.system.admin },
      workflows: {
        start: mergeIdList(acc.workflows.start, p.workflows.start),
        approve: mergeIdList(acc.workflows.approve, p.workflows.approve),
        draft: mergeIdList(acc.workflows.draft, p.workflows.draft),
        publish: mergeIdList(acc.workflows.publish, p.workflows.publish),
      },
      actions: {
        read: mergeIdList(acc.actions.read, p.actions.read),
        write: mergeIdList(acc.actions.write, p.actions.write),
      },
      rules: { approve: [...new Set([...acc.rules.approve, ...p.rules.approve])] },
      jobs: { view: JOB_VIEW_RANK[p.jobs.view] > JOB_VIEW_RANK[acc.jobs.view] ? p.jobs.view : acc.jobs.view },
    }),
    NO_PERMISSIONS,
  );
}

/**
 * May these permissions draft, or put into use, this workflow? Without an
 * id, a new workflow: only "all workflows" allows that.
 */
export function mayWorkOnWorkflow(p: Permissions, kind: 'draft' | 'publish', workflowId?: string | null): boolean {
  const list = p.workflows[kind];
  return workflowId ? idListAllows(list, workflowId) : list === '*';
}

/** Whether these permissions may draft, or put into use, any workflow at all: what opens the Workflows page. */
export const mayWorkOnWorkflows = (p: Permissions): boolean =>
  p.workflows.draft === '*' || p.workflows.draft.length > 0 || p.workflows.publish === '*' || p.workflows.publish.length > 0;

export function idListAllows(list: IdList, id: string): boolean {
  return list === '*' || list.includes(id);
}

/* ---------- API shapes shared by the backend and the web UI ---------- */

export type UserStatus = 'active' | 'disabled';

/** A group of users and what its members may do. (Stored as a role.) */
export interface RoleDto {
  id: string;
  name: string;
  builtIn: boolean;
  /** New users get this group unless the admin unticks it. */
  isDefault: boolean;
  permissions: Permissions;
  /** Ids of the users in the group. */
  memberIds: string[];
}

export interface UserDto {
  id: string;
  email: string;
  name: string;
  status: UserStatus;
  expiresAt: string | null;
  createdAt: string;
  /** May do everything, including managing users, groups and settings. */
  isAdmin: boolean;
  /** The user's manager, asked by approval steps that ask "the requester's manager". */
  managerId: string | null;
  /** The user's groups. */
  roles: { id: string; name: string }[];
  /** False until they choose a password, from their invitation or "Forgot your password?". */
  hasPassword: boolean;
  /** Their name in Slack, once they have linked their Slack account. */
  slackName: string | null;
  /** The connectors a system admin gave them a key of their own for, by name. */
  ownKeys: string[];
}

/** Whose an emailed sign-in link is, shown before they choose a password. */
export interface LinkOwnerDto {
  name: string;
  email: string;
  /** True for an invitation: they have no password yet. */
  joining: boolean;
}

/** A new invitation link, for a system admin to pass on when email does not reach the person. */
export interface InvitationLinkDto {
  link: string;
  expiresAt: string;
}

/** How people sign in on this installation. */
export interface SignInMethodsDto {
  /**
   * Where an emailed link to choose a password ends up: a real inbox, the
   * built-in mail catcher, or only the server's log. Until email is set up,
   * the page has to say where to look.
   */
  delivery: { kind: 'inbox' | 'catcher' | 'log'; catcherUrl?: string };
}

export interface MeDto {
  user: UserDto;
  permissions: Permissions;
  /** Whether this person has chosen a password. */
  hasPassword: boolean;
  /** The name of this person's manager, asked by steps that ask "the requester's manager". Null for none. */
  managerName: string | null;
  /** Whether an AI model is connected. Without one the features that need the AI are turned off. */
  aiConnected: boolean;
  /** A new email address this person asked for, until they open the link sent to it. */
  pendingEmail: string | null;
}

/** Whose change of email address a link confirms, shown before it is confirmed. */
export interface EmailChangeDto {
  name: string;
  from: string;
  to: string;
}

/** The shortest password accepted. */
export const PASSWORD_MIN_LENGTH = 10;

export interface AuditEntryDto {
  id: string;
  at: string;
  actor: string;
  action: string;
  object: string | null;
  detail: unknown;
}

export function roleLabel(name: string): string {
  return DEFAULT_ROLES[name]?.label ?? name;
}

const RULE_SCOPE_WORDS: Record<string, string> = { global: 'company-wide', workflow: 'whole workflows', node: 'single steps', action: 'single actions' };

/**
 * What a set of permissions allows, as rows of a table, in the words the
 * Groups page uses. `person` is "you" on your own account page, which also
 * says whether you are a system admin.
 */
export function permissionLines(saved: Permissions, person: 'you' | 'they' = 'they', workflowNames: Record<string, string> = {}): [string, string][] {
  // Old audit entries hold permissions in the shape from before drafting and putting into use were separate.
  const p = { ...saved, workflows: upgradeWorkflowPermissions(saved.workflows) as Permissions['workflows'] };
  const list = (ids: IdList, noun: string, names: Record<string, string> = {}) => {
    if (ids === '*') return 'All ' + noun;
    if (!ids.length) return 'None';
    // Name the ones known here; count the rest, such as workflows since removed.
    const named = ids.flatMap((id) => (names[id] ? [names[id]] : []));
    const others = ids.length - named.length;
    if (!named.length) return others + ' selected ' + (others === 1 ? noun.replace(/s$/, '') : noun);
    return named.join(', ') + (others ? ', and ' + others + ' other' + (others === 1 ? '' : 's') : '');
  };
  const scopes = p.rules.approve;
  const rules =
    scopes.length === 0
      ? 'None'
      : Object.keys(RULE_SCOPE_WORDS).every((s) => scopes.includes(s as RuleScope))
        ? 'All rules'
        : scopes.map((s) => RULE_SCOPE_WORDS[s] ?? s).join(', ').replace(/^./, (c) => c.toUpperCase());
  // A group never makes anyone a system admin, so only a person's own page says whether they are one.
  return [
    ...(person === 'you' ? [['System admin', p.system.admin ? 'Yes' : 'No'] as [string, string]] : []),
    // The words of the Groups page and a workflow's "Who may do what".
    ...WORKFLOW_PERMISSIONS.map((w): [string, string] => [w.label, list(p.workflows[w.key], 'workflows', workflowNames)]),
    ['Actions that read information', list(p.actions.read, 'actions')],
    ['Actions that change or send something, after approval', list(p.actions.write, 'actions')],
    ['Add, change and approve rules', rules],
    ['See jobs', p.jobs.view === 'all' ? 'All jobs' : person === 'you'
          ? 'Your own, and the ones you are asked to approve or answer, or have answered'
          : 'Their own, and the ones they are asked to approve or answer, or have answered'],
  ];
}

export * from './workflow';
export * from './rules';
export * from './steps';
export * from './explain';
export * from './connectors';
export * from './triggers';
export * from './mailboxes';
export * from './email-settings';
export * from './settings';
export * from './slack';
export * from './files';
export * from './updates';

/* ---------- Jobs, timeline and inbox ---------- */

import type { JobFileDto } from './files';
import type { RuleRefDto } from './rules';
import type { StepLine } from './steps';
import type { NodeType, WorkflowDefinition } from './workflow';

export type JobStatus = 'pending' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled';
export type StepStatus = 'running' | 'waiting' | 'completed' | 'failed' | 'escalated';

export interface WorkflowSummaryDto {
  id: string;
  name: string;
  description: string;
  version: number | null;
  /** Whether the signed-in user may start this workflow. */
  canStart: boolean;
  /** Whether they may draft and test it: write drafts, ask for changes, run tests. */
  canDraft: boolean;
  /** Whether they may put its versions into use, retire it, and set up its triggers. */
  canPublish: boolean;
  /** Taken out of use: nobody can start it until it is put back into use. */
  retired: boolean;
  /** A draft version waiting for approval, if there is one. */
  draftVersionId: string | null;
  /** True for a template the creator proposed that has never been approved. */
  proposed: boolean;
}

export interface WorkflowVersionDto {
  id: string;
  version: number;
  /** Retired once replaced after being in use; discarded if it never was. */
  status: 'draft' | 'active' | 'retired' | 'discarded';
  /** What this version changes, in words. */
  note: string | null;
  /** What the workflow is for, as this version would say it once approved, when a change rewrote it. */
  description: string | null;
  createdBy: string | null;
  createdAt: string;
  steps: StepLine[];
  /** The version exactly as stored, for editing by hand. */
  definition: WorkflowDefinition;
  /**
   * Where its "Download a file" steps may fetch from: each connector they
   * name, with the hosts that connector allows. Shown to the person who
   * approves the version.
   */
  downloadsFrom: { connector: string; hosts: string[] }[];
}

/** Group names, as shown in the product, for each permission the Groups page sets per workflow. */
export interface WorkflowAccess {
  start: string[];
  approve: string[];
  draft: string[];
  publish: string[];
}

/** The four workflow permissions, in the words the Groups page and the workflow page both use. */
export const WORKFLOW_PERMISSIONS: { key: keyof WorkflowAccess; label: string; means: string }[] = [
  { key: 'start', label: 'May start', means: 'Use the workflow. The AI only offers people the workflows they may start.' },
  { key: 'approve', label: 'May approve steps', means: 'Decide the approval steps that ask them.' },
  { key: 'draft', label: 'May draft and test', means: 'Change drafts and run tests. Nothing reaches real jobs.' },
  { key: 'publish', label: 'May put into use', means: 'Approve a draft, retire the workflow, and set up what starts it.' },
];

export interface WorkflowDto extends WorkflowSummaryDto {
  triggerExamples: string[];
  definition: WorkflowDefinition | null;
  /** The groups whose members may do each thing with this workflow. System admins may do all of them. */
  access: WorkflowAccess;
  /** Problems with who its steps ask, in words: an empty group, or one that may not approve this workflow. */
  checks: string[];
  /** How many real jobs were run with it. Test runs are not counted. While there are any, it cannot be deleted, only retired. */
  jobs: number;
  /** The company asks for a version to be approved by someone other than the person who wrote it. */
  separateApprover: boolean;
  /** Whether the signed-in user may approve the waiting draft: they may put this workflow into use, and did not write the draft if that matters. */
  mayApproveDraft: boolean;
}

export interface PersonDto {
  name: string;
  email: string;
}

export interface JobSummaryDto {
  id: string;
  number: number;
  workflowName: string;
  status: JobStatus;
  requester: PersonDto;
  /** The start of the request text. */
  request: string;
  /** Name of the step the job is at, while it is not finished. */
  currentStep: string | null;
  /** For a completed job, its last decision, such as "Rejected by Jamie Lee". */
  outcome: string | null;
  createdAt: string;
  finishedAt: string | null;
  /** A test run of a workflow version: nothing was really sent or decided. */
  dryRun: boolean;
}

export interface EvidenceDto {
  /** The output field this supports. */
  field: string;
  /** Where in the inputs it was taken from. */
  source: string;
  /** The supporting passage, quoted. */
  quote: string;
}

export interface StepDto {
  id: string;
  nodeId: string;
  nodeName: string;
  nodeType: NodeType;
  attempt: number;
  status: StepStatus;
  outcome: string | null;
  input: unknown;
  output: unknown;
  error: string | null;
  evidence: EvidenceDto[];
  /** The rules that applied to this step, with the version in force at the time. */
  rules: RuleRefDto[];
  /** Full prompt and response for AI steps; request and response for action steps. */
  trace: unknown;
  tokens: number | null;
  cost: string | null;
  startedAt: string;
  finishedAt: string | null;
  approval: {
    approver: string;
    /** Why the people asked are not the ones the step names first, such as a manager who is disabled. */
    approverWhy: string | null;
    decision: string | null;
    decidedBy: string | null;
    decidedAt: string | null;
    channel: string | null;
    comment: string | null;
  } | null;
  escalation: {
    question: string;
    assignedTo: string;
    answer: string | null;
    decidedBy: string | null;
    decidedAt: string | null;
  } | null;
}

export interface JobDto extends JobSummaryDto {
  error: string | null;
  trigger: unknown;
  steps: StepDto[];
  /** Every step of the workflow by id, including the ones this job never reached. */
  stepNames: Record<string, string>;
  canCancel: boolean;
  canRetry: boolean;
  /** Files sent with the request and files the job attached to its emails, to download. */
  files: JobFileDto[];
}

/** A message that was not accepted as an instruction. Only its envelope is shown. */
/**
 * What handling an email to the AI mailbox led to. Null while it is still
 * being handled, or for mail from before outcomes were recorded.
 */
export type ReceivedEmailOutcome =
  | 'ignored'
  | 'quarantined'
  | 'job_started'
  | 'clarifying'
  /** From before one-off plans were removed. */
  | 'planning'
  | 'no_workflow'
  | 'not_a_job'
  /** From before one-off plans were removed. */
  | 'plan_cancelled'
  | 'failed'
  | 'approval_decided'
  | 'approval_unclear'
  | 'escalation_answered'
  | 'event_delivered'
  | 'recorded'
  /** The sender's signature does not cover the To line, so they were asked to confirm it by email. */
  | 'awaiting_confirmation'
  /** Its sender did not confirm it in time, so nothing was done. */
  | 'unconfirmed';

/**
 * An email held until its sender confirms it, as the page the link in the
 * request to confirm leads to shows it.
 */
export interface EmailConfirmationDto {
  from: string;
  subject: string;
  receivedAt: string;
  /** The start of the sender's own words, so they know which email it is. */
  excerpt: string;
  /** 'confirmed' once the link has been used: the AI is handling it, or has. */
  status: 'waiting' | 'confirmed';
}

/** How a step stopped by a hard rule's check begins its error. */
export const BLOCKED_BY_RULE = 'Blocked by a rule: ';

/** An action that ships with Nodstep, explained for the people who build workflows. */
export interface BuiltinActionDto {
  name: string;
  /** A plain name, for example "Email people inside the company". */
  title: string;
  summary: string;
  /** "write" actions change something outside Nodstep and need an approval first. */
  class: 'read' | 'write';
  params: { name: string; required: boolean; about: string }[];
  returns: { name: string; about: string }[];
  notes: string[];
  /** Workflows here whose current version uses it. */
  usedBy: { id: string; name: string }[];
}

/** What asking the AI in the web UI led to. */
export type AskResultDto =
  | { outcome: 'job_started'; jobId: string; jobNumber: number; workflowName: string; interpretation: string }
  | { outcome: 'question'; question: string }
  /** `limited`: the person may start only some workflows, so one they may not start could fit. */
  | { outcome: 'no_workflow'; interpretation: string; limited: boolean }
  | { outcome: 'not_a_job' };

/** Whether the AI mailbox is being read, and how the latest check went. */
export interface AiMailboxStatusDto {
  /** False when no incoming mail server is set up: nothing is read. */
  reading: boolean;
  /** When the mailbox was last checked, or null before the first check. */
  checkedAt: string | null;
  /** Why the latest check failed, or null if it worked. */
  error: string | null;
}

/** An email that reached the AI mailbox. Envelope only: admins do not read contents here. */
export interface ReceivedEmailDto {
  id: string;
  receivedAt: string;
  from: string;
  subject: string;
  outcome: ReceivedEmailOutcome | null;
  reason: string;
  jobId: string | null;
  jobNumber: number | null;
}

/**
 * A step that changes or sends something, as an approver is shown it before
 * deciding: the action and the values it will be given. A value that a later
 * step fills in is named by that step instead.
 */
export interface NextActionDto {
  step: string;
  action: string;
  /** For a step that repeats for each item of a list: how many items. */
  items?: number;
  params: { label: string; value: unknown; later?: string }[];
}

export interface InboxItemDto {
  /** "failed": a job of this person's (or one they may see) stopped, and can be tried again. */
  kind: 'approval' | 'escalation' | 'failed';
  id: string;
  jobId: string;
  jobNumber: number;
  workflowName: string;
  requester: PersonDto;
  stepName: string;
  createdAt: string;
  /** The question put to the person. */
  title: string;
  /** Approvals only. */
  mode?: 'approve' | 'provide_input';
  show?: { label: string; value: unknown }[];
  /** Approve mode: what the steps that change or send something will do once this is approved. */
  next?: NextActionDto[];
  /** Approve mode: the object the approver may edit before approving. */
  editable?: Record<string, unknown> | null;
  /** Provide-input mode: JSON Schema of the fields to fill in. */
  inputSchema?: Record<string, unknown> | null;
  /** Escalations only: what the AI said was missing. */
  missing?: string;
  /** Failed jobs only: why the step failed. */
  error?: string | null;
  /** Failed jobs only: a company rule stopped it, so trying again only helps once the rule is changed. */
  blockedByRule?: boolean;
  /** Failed jobs only: whether this person may try the step again. */
  mayRetry?: boolean;
  /** Approvals and AI questions: the files sent with the request and those other systems returned, so they can be checked while deciding. */
  files?: JobFileDto[];
}
