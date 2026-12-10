/**
 * Database schema. Every table is defined here; migrations are generated from
 * it with `pnpm db:generate`. `login_tokens` and `sessions` support signing in
 * by link and by password.
 */
import {
  customType,
  type AnyPgColumn,
  bigserial,
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { Permissions, PersonalNotifications } from '@nodstep/shared';

const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

const id = () => uuid('id').primaryKey().defaultRandom();
const ts = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => ts('created_at').notNull().defaultNow();

/* ---------- Identity ---------- */

export const users = pgTable('users', {
  id: id(),
  /** Lower-cased. The identity used by the email gateway. */
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  /** scrypt hash of the person's password. Null until they choose one. */
  passwordHash: text('password_hash'),
  /** When an invitation was first emailed or a link made for them. Null while an admin holds it back. */
  invitedAt: ts('invited_at'),
  status: text('status').$type<'active' | 'disabled'>().notNull().default('active'),
  /** Optional expiry, after which the account is disabled automatically. */
  expiresAt: ts('expires_at'),
  /** A system admin may do everything. Not a group, so no group can grant it by accident. */
  isAdmin: boolean('is_admin').notNull().default(false),
  /** Asked by approval steps that ask "the requester's manager". */
  managerId: uuid('manager_id').references((): AnyPgColumn => users.id, { onDelete: 'set null' }),
  /** No longer read: chat accounts are in chat_accounts. Kept one release, so that release can be rolled back to; then dropped. */
  slackUserId: text('slack_user_id').unique(),
  slackName: text('slack_name'),
  slackLinkedAt: ts('slack_linked_at'),
  /** Where they chose to be told of each notification, where it differs from what a system admin set for everyone. */
  notifications: jsonb('notifications').$type<PersonalNotifications>().notNull().default({}),
  createdAt: createdAt(),
});

/** A group of users (shown as "group"; stored under its old name, role). */
export const roles = pgTable('roles', {
  id: id(),
  name: text('name').notNull().unique(),
  builtIn: boolean('built_in').notNull().default(false),
  /** New users get this group unless the admin unticks it. */
  isDefault: boolean('is_default').notNull().default(false),
  permissions: jsonb('permissions').$type<Permissions>().notNull(),
  createdAt: createdAt(),
});

export const userRoles = pgTable(
  'user_roles',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    roleId: uuid('role_id')
      .notNull()
      .references(() => roles.id, { onDelete: 'restrict' }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.roleId] })],
);

export const loginTokens = pgTable(
  'login_tokens',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** SHA-256 of the token. The token itself is only ever in the email. */
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: ts('expires_at').notNull(),
    usedAt: ts('used_at'),
    createdAt: createdAt(),
  },
  (t) => [index('login_tokens_user_idx').on(t.userId)],
);

/**
 * A change of email address the person asked for, waiting for them to open
 * the link sent to the new address. The address changes only then.
 */
export const emailChanges = pgTable(
  'email_changes',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** Lower-cased. */
    newEmail: text('new_email').notNull(),
    /** SHA-256 of the token. The token itself is only ever in the email. */
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: ts('expires_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('email_changes_user_idx').on(t.userId)],
);

export const sessions = pgTable(
  'sessions',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    /** How the person signed in. */
    method: text('method').$type<'link' | 'setup' | 'password'>().notNull().default('link'),
    expiresAt: ts('expires_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('sessions_user_idx').on(t.userId)],
);

/* ---------- Workflows ---------- */

export const workflows = pgTable('workflows', {
  id: id(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  triggerExamples: jsonb('trigger_examples').$type<string[]>().notNull().default([]),
  currentVersionId: uuid('current_version_id').references((): AnyPgColumn => workflowVersions.id),
  /** Always "template" now. "one_off" marks the one-off plans of the past, kept for the jobs they ran. */
  kind: text('kind').$type<'template' | 'one_off'>().notNull().default('template'),
  /** Where a workflow came from, such as a business manager's description. */
  origin: jsonb('origin'),
  createdAt: createdAt(),
});

export const workflowVersions = pgTable(
  'workflow_versions',
  {
    id: id(),
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    /** The workflow definition: nodes and edges. Immutable once active. */
    definition: jsonb('definition').notNull(),
    status: text('status').$type<'draft' | 'active' | 'retired' | 'discarded'>().notNull().default('draft'),
    createdBy: uuid('created_by').references(() => users.id),
    approvedBy: uuid('approved_by').references(() => users.id),
    /** What this version changes, in words: the change request that produced it. */
    note: text('note'),
    /** The workflow's description as this version has it, when a change rewrote it; it takes effect on approval. */
    description: text('description'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('workflow_versions_unique').on(t.workflowId, t.version)],
);

/* ---------- Jobs ---------- */

export const jobs = pgTable(
  'jobs',
  {
    id: id(),
    /** Human-facing job number, shown as JOB-1234. */
    number: integer('number').notNull().generatedAlwaysAsIdentity({ startWith: 1000 }).unique(),
    workflowVersionId: uuid('workflow_version_id')
      .notNull()
      .references(() => workflowVersions.id),
    requesterUserId: uuid('requester_user_id')
      .notNull()
      .references(() => users.id),
    status: text('status')
      .$type<'pending' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled'>()
      .notNull()
      .default('pending'),
    /** Accumulates each node's structured output. */
    context: jsonb('context').notNull().default({}),
    /** A test run: write actions are stubbed, approvals pass by themselves, and no email leaves. */
    dryRun: boolean('dry_run').notNull().default(false),
    /**
     * The node the job is at: the first one, when parallel branches are in
     * progress, or the node that failed. Null once the job has finished.
     * Where a job is comes from its finished nodes; this is for display.
     */
    currentNodeId: text('current_node_id'),
    /** When the job should next be looked at: the earliest timer, reminder or retry of its steps. */
    wakeAt: ts('wake_at'),
    /** Lease held by the worker that is running this job right now. */
    lockedUntil: ts('locked_until'),
    /** Why the job failed or was cancelled. */
    error: text('error'),
    createdAt: createdAt(),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
  },
  (t) => [
    index('jobs_requester_idx').on(t.requesterUserId),
    index('jobs_status_idx').on(t.status),
    index('jobs_wake_idx').on(t.wakeAt),
  ],
);

export const stepRuns = pgTable(
  'step_runs',
  {
    id: id(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    nodeId: text('node_id').notNull(),
    attempt: integer('attempt').notNull().default(1),
    status: text('status')
      .$type<'running' | 'waiting' | 'completed' | 'failed' | 'escalated'>()
      .notNull()
      .default('running'),
    /** Which edge to follow next, for example "approved" or "true". */
    outcome: text('outcome'),
    /** The rule ids and versions that applied to this step. */
    rulesApplied: jsonb('rules_applied').$type<{ id: string; version: number; summary: string; kind?: 'value' | 'check' | 'auto_execute' }[]>(),
    error: text('error'),
    input: jsonb('input'),
    output: jsonb('output'),
    /** Full prompt and response for AI nodes; request and response for action nodes. */
    trace: jsonb('trace'),
    tokens: integer('tokens'),
    cost: numeric('cost', { precision: 12, scale: 6 }),
    /** A waiting step: when its timer or reminder is due. A failed step: when to try again. */
    wakeAt: ts('wake_at'),
    startedAt: ts('started_at').notNull().defaultNow(),
    finishedAt: ts('finished_at'),
  },
  (t) => [uniqueIndex('step_runs_unique').on(t.jobId, t.nodeId, t.attempt)],
);

export const approvals = pgTable(
  'approvals',
  {
    id: id(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    stepRunId: uuid('step_run_id')
      .notNull()
      .references(() => stepRuns.id, { onDelete: 'cascade' }),
    /** The approver is a user or a role; exactly one is set. */
    approverUserId: uuid('approver_user_id').references(() => users.id),
    approverRoleId: uuid('approver_role_id').references(() => roles.id),
    decision: text('decision').$type<'approved' | 'rejected' | 'edited' | 'input_provided' | 'timed_out'>(),
    edits: jsonb('edits'),
    comment: text('comment'),
    decidedBy: uuid('decided_by').references(() => users.id),
    decidedAt: ts('decided_at'),
    /** How it was decided: in the web UI, by email, or the id of a chat channel such as "slack". */
    channel: text('channel').$type<'email' | 'ui' | (string & {})>(),
    createdAt: createdAt(),
  },
  (t) => [index('approvals_job_idx').on(t.jobId)],
);

export const escalations = pgTable(
  'escalations',
  {
    id: id(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    stepRunId: uuid('step_run_id')
      .notNull()
      .references(() => stepRuns.id, { onDelete: 'cascade' }),
    question: text('question').notNull(),
    /** What the AI said it was missing. */
    missing: text('missing').notNull().default(''),
    /** Assigned to a user or to a role; exactly one is set. */
    assignedTo: uuid('assigned_to').references(() => users.id),
    assignedRoleId: uuid('assigned_role_id').references(() => roles.id),
    decision: jsonb('decision'),
    decidedBy: uuid('decided_by').references(() => users.id),
    decidedAt: ts('decided_at'),
    /** Whether a rule was drafted from the decision: "proposed", "none" or "failed". Null: not looked at yet. */
    proposalState: text('proposal_state'),
    createdAt: createdAt(),
  },
  (t) => [index('escalations_job_idx').on(t.jobId)],
);

export const proposedActions = pgTable(
  'proposed_actions',
  {
    id: id(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    stepRunId: uuid('step_run_id')
      .notNull()
      .references(() => stepRuns.id, { onDelete: 'cascade' }),
    action: text('action').notNull(),
    params: jsonb('params').notNull(),
    /** job id + node id + attempt, so a re-run never duplicates a write. */
    idempotencyKey: text('idempotency_key').notNull().unique(),
    status: text('status')
      .$type<'pending' | 'approved' | 'executing' | 'executed' | 'failed' | 'rejected'>()
      .notNull()
      .default('pending'),
    /** The action's result, kept so a re-run returns it instead of acting again. */
    result: jsonb('result'),
    error: text('error'),
    createdAt: createdAt(),
  },
  (t) => [index('proposed_actions_job_idx').on(t.jobId)],
);

/* ---------- Email ---------- */

export const messages = pgTable(
  'messages',
  {
    id: id(),
    direction: text('direction').$type<'inbound' | 'outbound'>().notNull(),
    /** How it arrived: "email", or the id of a chat channel such as "slack". A chat message's id is "<channel>.<conversation>.<message>", and it has no subject. */
    channel: text('channel').$type<'email' | (string & {})>().notNull().default('email'),
    messageId: text('message_id').notNull().unique(),
    inReplyTo: text('in_reply_to'),
    from: text('from').notNull(),
    to: jsonb('to').$type<string[]>().notNull().default([]),
    subject: text('subject').notNull().default(''),
    /** The author's own text: the only part treated as an instruction. */
    authorText: text('author_text').notNull().default(''),
    /** Quoted and forwarded content: data, never instructions. */
    quotedData: text('quoted_data').notNull().default(''),
    attachments: jsonb('attachments').notNull().default([]),
    authResult: jsonb('auth_result'),
    /** Set for mail read from a shared mailbox: it came from outside and is data only. */
    mailboxId: uuid('mailbox_id'),
    jobId: uuid('job_id').references(() => jobs.id, { onDelete: 'set null' }),
    /** For a notice sent in a chat app: the approval or question it asks about, so an answer in its thread is matched to it. An email carries this in its Message-ID. */
    itemId: uuid('item_id'),
    /** What handling an inbound message led to (a gateway disposition), and why, shown to system admins. */
    outcome: text('outcome'),
    outcomeReason: text('outcome_reason'),
    createdAt: createdAt(),
  },
  (t) => [index('messages_job_idx').on(t.jobId), index('messages_in_reply_to_idx').on(t.inReplyTo)],
);

export const triggers = pgTable('triggers', {
  id: id(),
  /** The email that made the request. Null for a request made in the web UI. */
  messageId: uuid('message_id').references(() => messages.id, { onDelete: 'cascade' }),
  senderUserId: uuid('sender_user_id').references(() => users.id),
  allocatorDecision: jsonb('allocator_decision'),
  status: text('status')
    .$type<'received' | 'allocated' | 'clarifying' | 'no_workflow' | 'not_a_job' | 'quarantined' | 'ignored' | 'failed'>()
    .notNull()
    .default('received'),
  /** Why the message was quarantined, ignored or could not be handled. */
  reason: text('reason'),
  /** The job this trigger started, once allocated. */
  jobId: uuid('job_id').references(() => jobs.id, { onDelete: 'set null' }),
  /** Message-ID of the clarifying question sent to the requester, so the answer can be matched. */
  clarificationMessageId: text('clarification_message_id'),
  createdAt: createdAt(),
});

/**
 * An email to the AI mailbox held until its sender confirms it, because their
 * mail service's signature does not cover the To or Cc line: a genuine email
 * of theirs may have been written to someone else and passed on. The link to
 * confirm goes to the sender's own address; the confirmed email is then
 * handled by the worker as if it had just arrived.
 */
export const emailConfirmations = pgTable(
  'email_confirmations',
  {
    id: id(),
    messageId: uuid('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** SHA-256 of the token. The token itself is only ever in the email to the sender. */
    tokenHash: text('token_hash').notNull().unique(),
    /** The email as received, to handle once confirmed. Cleared once it is handled or has expired. */
    raw: bytea('raw'),
    status: text('status').$type<'waiting' | 'confirmed' | 'working' | 'done' | 'failed' | 'expired'>().notNull().default('waiting'),
    /** When a worker took it. One taken long ago and never finished is taken again. */
    claimedAt: ts('claimed_at'),
    confirmedAt: ts('confirmed_at'),
    expiresAt: ts('expires_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('email_confirmations_status_idx').on(t.status, t.createdAt), index('email_confirmations_user_idx').on(t.userId, t.createdAt)],
);

/** Attachment contents. Metadata is also listed on the message itself. */
export const messageAttachments = pgTable(
  'message_attachments',
  {
    id: id(),
    messageId: uuid('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    filename: text('filename').notNull(),
    contentType: text('content_type').notNull(),
    size: integer('size').notNull(),
    content: bytea('content').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('message_attachments_message_idx').on(t.messageId)],
);

/**
 * Files attached to a request made in the web UI (Ask the AI, Start a job or
 * a test run): the web counterpart of an email's attachments. A file belongs
 * to the job the request started.
 */
export const requestFiles = pgTable(
  'request_files',
  {
    id: id(),
    uploadedBy: uuid('uploaded_by')
      .notNull()
      .references(() => users.id),
    jobId: uuid('job_id').references(() => jobs.id, { onDelete: 'cascade' }),
    filename: text('filename').notNull(),
    contentType: text('content_type').notNull(),
    size: integer('size').notNull(),
    content: bytea('content').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('request_files_job_idx').on(t.jobId)],
);

/**
 * Files a job got while it ran: so far, files another system returned from
 * a connector action, such as a label PDF from the ERP. Each file belongs to
 * one job and is found only through it; workflows and AI steps see its id,
 * name, type and size, never its contents. Files that came with the request
 * stay in message_attachments and request_files.
 */
export const jobFiles = pgTable(
  'job_files',
  {
    id: id(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    /** The step that got the file. */
    nodeId: text('node_id').notNull(),
    /** Where it came from: returned by a connector action, downloaded from a link, or made by Nodstep from the job's data. */
    source: text('source').$type<'connector' | 'download' | 'made'>().notNull(),
    /** The action that returned it, for example "erp.labels_pdf", or the host it was downloaded from. */
    origin: text('origin').notNull(),
    /** The system it came from. Its "files may be sent outside" setting decides where the file may go. None for a file Nodstep made. */
    connectorId: uuid('connector_id').references(() => connectors.id, { onDelete: 'set null' }),
    filename: text('filename').notNull(),
    /** The type its contents were checked to be, not merely the type the system claimed. */
    contentType: text('content_type').notNull(),
    size: integer('size').notNull(),
    sha256: text('sha256').notNull(),
    /** Empty once removed after the number of days a system admin set; the record of the file stays. */
    content: bytea('content').notNull(),
    /** When the contents were removed, if they were. */
    contentRemovedAt: ts('content_removed_at'),
    createdAt: createdAt(),
  },
  (t) => [index('job_files_job_idx').on(t.jobId), index('job_files_created_idx').on(t.createdAt)],
);

/* ---------- Chat ---------- */

/**
 * A person's account in the company's chat app, once they have linked it: the
 * identity a chat channel's messages and clicks are matched to. `channel` is
 * the chat channel's id, such as "slack". One account per person per channel,
 * and one person per account.
 */
export const chatAccounts = pgTable(
  'chat_accounts',
  {
    id: id(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    channel: text('channel').notNull(),
    /** The account's id in the chat app. */
    externalUserId: text('external_user_id').notNull(),
    /** Its name in the chat app, as shown to people here. */
    displayName: text('display_name'),
    linkedAt: ts('linked_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('chat_accounts_external_idx').on(t.channel, t.externalUserId), uniqueIndex('chat_accounts_user_idx').on(t.userId, t.channel)],
);

/**
 * A single-use link the bot gives a chat account it does not know. Opening
 * it while signed in ties that account to the signed-in user.
 */
export const chatLinkTokens = pgTable(
  'chat_link_tokens',
  {
    id: id(),
    channel: text('channel').notNull(),
    /** SHA-256 of the token. The token itself is only ever in the chat message. */
    tokenHash: text('token_hash').notNull().unique(),
    externalUserId: text('external_user_id').notNull(),
    displayName: text('display_name').notNull(),
    /** The direct conversation the link was sent in, to confirm there afterwards. */
    conversation: text('conversation').notNull(),
    expiresAt: ts('expires_at').notNull(),
    usedAt: ts('used_at'),
    createdAt: createdAt(),
  },
  (t) => [index('chat_link_tokens_user_idx').on(t.channel, t.externalUserId)],
);

/**
 * Messages a chat app has delivered, waiting for the worker. Chat apps want an
 * answer within seconds and repeat a delivery they think was lost: the unique
 * event id makes a repeat harmless.
 */
export const chatEvents = pgTable(
  'chat_events',
  {
    id: id(),
    channel: text('channel').notNull(),
    eventId: text('event_id').notNull(),
    payload: jsonb('payload').notNull(),
    status: text('status').$type<'pending' | 'working' | 'done' | 'failed'>().notNull().default('pending'),
    /** When a worker took it. One taken long ago and never finished is taken again. */
    claimedAt: ts('claimed_at'),
    outcome: text('outcome'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('chat_events_event_idx').on(t.channel, t.eventId), index('chat_events_status_idx').on(t.status, t.createdAt)],
);

/* ---------- Slack, no longer read ---------- */
// Moved to the chat tables above. Kept one release, so that release can be rolled back to; then dropped.

/**
 * A single-use link the bot gives a Slack account it does not know. Opening
 * it while signed in ties that Slack account to the signed-in user.
 */
export const slackLinkTokens = pgTable(
  'slack_link_tokens',
  {
    id: id(),
    /** SHA-256 of the token. The token itself is only ever in the Slack message. */
    tokenHash: text('token_hash').notNull().unique(),
    slackUserId: text('slack_user_id').notNull(),
    slackName: text('slack_name').notNull(),
    /** The direct-message conversation the link was sent in, to confirm there afterwards. */
    slackChannel: text('slack_channel').notNull(),
    expiresAt: ts('expires_at').notNull(),
    usedAt: ts('used_at'),
    createdAt: createdAt(),
  },
  (t) => [index('slack_link_tokens_user_idx').on(t.slackUserId)],
);

/**
 * Messages Slack has delivered, waiting for the worker. Slack wants an answer
 * within three seconds and repeats a delivery it thinks was lost: the unique
 * event id makes a repeat harmless.
 */
export const slackEvents = pgTable(
  'slack_events',
  {
    id: id(),
    eventId: text('event_id').notNull().unique(),
    payload: jsonb('payload').notNull(),
    status: text('status').$type<'pending' | 'working' | 'done' | 'failed'>().notNull().default('pending'),
    /** When a worker took it. One taken long ago and never finished is taken again. */
    claimedAt: ts('claimed_at'),
    outcome: text('outcome'),
    createdAt: createdAt(),
  },
  (t) => [index('slack_events_status_idx').on(t.status, t.createdAt)],
);

/** Values the instance generates for itself, such as its link-signing secret. */
export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
});

/* ---------- Scheduled and system-event triggers ---------- */

/**
 * Something other than an email that starts a workflow: a schedule, or an
 * event sent by one of the company's own systems. The job runs as the person
 * who set the trigger up, with their permissions.
 */
/**
 * Shared mailboxes, such as sales@: read only. Mail in them comes from
 * outside the company and is never an instruction.
 */
export const sharedMailboxes = pgTable('shared_mailboxes', {
  id: id(),
  name: text('name').notNull().unique(),
  address: text('address').notNull(),
  host: text('host').notNull(),
  port: integer('port').notNull().default(993),
  secure: boolean('secure').notNull().default(true),
  username: text('username').notNull(),
  /** Encrypted at rest. Never shown again. */
  passwordEncrypted: text('password_encrypted').notNull(),
  folder: text('folder').notNull().default('INBOX'),
  /** The most jobs the mailbox may start in an hour. */
  hourlyLimit: integer('hourly_limit').notNull().default(60),
  status: text('status').$type<'active' | 'disabled'>().notNull().default('active'),
  /** Where reading has got to. Messages are never marked as read, so this is the only record. */
  uidValidity: text('uid_validity'),
  lastUid: integer('last_uid').notNull().default(0),
  /** Held by the worker that is reading the mailbox, so two workers do not read it at once. */
  lockedUntil: ts('locked_until'),
  lastCheckedAt: ts('last_checked_at'),
  lastError: text('last_error'),
  createdAt: createdAt(),
});

export const triggerSources = pgTable(
  'trigger_sources',
  {
    id: id(),
    kind: text('kind').$type<'schedule' | 'event' | 'mailbox'>().notNull(),
    name: text('name').notNull(),
    workflowId: uuid('workflow_id')
      .notNull()
      .references(() => workflows.id, { onDelete: 'cascade' }),
    /** The jobs run as this person. */
    ownerUserId: uuid('owner_user_id')
      .notNull()
      .references(() => users.id),
    status: text('status').$type<'active' | 'paused'>().notNull().default('active'),
    /** The request given to the workflow, written by the owner. */
    subject: text('subject').notNull().default(''),
    requestText: text('request_text').notNull(),
    /** Schedules: a cron expression and the time zone it is read in. */
    cron: text('cron'),
    timezone: text('timezone'),
    nextRunAt: ts('next_run_at'),
    /** Events: SHA-256 of the token the sending system must present. */
    tokenHash: text('token_hash'),
    /** Events and mailboxes: a JSONLogic condition; the job starts only when it is true. */
    filter: jsonb('filter'),
    /** Mailbox triggers: the shared mailbox whose new mail starts the workflow. */
    mailboxId: uuid('mailbox_id').references(() => sharedMailboxes.id, { onDelete: 'cascade' }),
    lastFiredAt: ts('last_fired_at'),
    lastError: text('last_error'),
    createdAt: createdAt(),
  },
  (t) => [index('trigger_sources_due_idx').on(t.nextRunAt), index('trigger_sources_workflow_idx').on(t.workflowId)],
);

/** One event received, so that the same event delivered twice starts one job. */
export const triggerDeliveries = pgTable(
  'trigger_deliveries',
  {
    id: id(),
    sourceId: uuid('source_id')
      .notNull()
      .references(() => triggerSources.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    jobId: uuid('job_id').references(() => jobs.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('trigger_deliveries_unique').on(t.sourceId, t.key)],
);

/* ---------- Rules ---------- */

export const rules = pgTable('rules', {
  id: id(),
  type: text('type').$type<'soft' | 'hard'>().notNull(),
  scopeType: text('scope_type').$type<'global' | 'workflow' | 'node' | 'action'>().notNull(),
  /** Workflow id, "workflowId/nodeId" or action name. Null for global scope. */
  scopeRef: text('scope_ref'),
  currentVersionId: uuid('current_version_id').references((): AnyPgColumn => ruleVersions.id),
  status: text('status').$type<'proposed' | 'active' | 'retired' | 'rejected'>().notNull().default('proposed'),
  createdFromEscalationId: uuid('created_from_escalation_id').references(() => escalations.id, {
    onDelete: 'set null',
  }),
  /** For a proposed rule: the question and decision it came from, and any conflicts found. */
  origin: jsonb('origin'),
  createdAt: createdAt(),
});

export const ruleVersions = pgTable(
  'rule_versions',
  {
    id: id(),
    ruleId: uuid('rule_id')
      .notNull()
      .references(() => rules.id, { onDelete: 'cascade' }),
    version: integer('version').notNull(),
    /** Soft rule: natural-language guidance. */
    text: text('text'),
    /** Hard rule: declarative constraint evaluated by code. */
    constraint: jsonb('constraint'),
    createdBy: uuid('created_by').references(() => users.id),
    approvedBy: uuid('approved_by').references(() => users.id),
    approvedAt: ts('approved_at'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('rule_versions_unique').on(t.ruleId, t.version)],
);

/* ---------- Connectors ---------- */

export const connectors = pgTable('connectors', {
  id: id(),
  type: text('type').$type<'builtin' | 'mcp' | 'http'>().notNull(),
  name: text('name').notNull().unique(),
  /** What is safe to show: the address and, for HTTP connectors, the action descriptions. */
  settings: jsonb('settings').notNull().default({}),
  /** Credentials, encrypted at rest. Never shown again, and never placed in prompts or traces. */
  configEncrypted: text('config_encrypted'),
  status: text('status').$type<'active' | 'disabled'>().notNull().default('active'),
  lastSyncedAt: ts('last_synced_at'),
  /** Why the last attempt to read the connector's actions failed, if it did. */
  lastError: text('last_error'),
  /**
   * Files this system returns may be emailed to people outside the company.
   * Off until a system admin turns it on, so a sensitive system's files
   * (payslips, contracts) stay inside even if an email is approved carelessly.
   */
  filesMayLeave: boolean('files_may_leave').notNull().default(false),
  /**
   * Files that came with a request (an email's attachments, files attached in
   * the web UI) may be sent to this system. Off until a system admin turns it
   * on, so a request's file reaches another system only where someone decided
   * it may.
   */
  takesRequestFiles: boolean('takes_request_files').notNull().default(false),
  /**
   * Other hosts "Download a file" may fetch from for this system, as a system
   * admin listed them, for example the storage its download links point to.
   * The connector's own host is always allowed and is not listed here.
   */
  downloadHosts: jsonb('download_hosts').$type<{ host: string; allowHttp: boolean }[]>().notNull().default([]),
  /**
   * What a call does for a requester with no key of their own for this
   * system: use the connector's shared credentials, or stop the step.
   */
  userCredentials: text('user_credentials').$type<'fallback' | 'required'>().notNull().default('fallback'),
  /**
   * Each person may sign in at the MCP server's own sign-in page themselves,
   * on their account page, to get credentials of their own. Off until a
   * system admin turns it on.
   */
  peopleSignIn: boolean('people_sign_in').notNull().default(false),
  createdAt: createdAt(),
});

/**
 * A person's own credentials for a connector: a key a system admin gave, or a
 * sign-in the person made themselves at the server's sign-in page. A
 * job this person requested calls the system with these instead of the
 * connector's shared ones, so the other system records them as the one who
 * acted and applies their own permissions there.
 */
export const connectorUserCredentials = pgTable(
  'connector_user_credentials',
  {
    id: id(),
    connectorId: uuid('connector_id')
      .notNull()
      .references(() => connectors.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** The headers or the sign-in, encrypted at rest. Never shown again, and never placed in prompts or traces. */
    configEncrypted: text('config_encrypted').notNull(),
    /** Email of the system admin who gave them, or of the person who signed in. */
    setBy: text('set_by').notNull(),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('connector_user_credentials_unique').on(t.connectorId, t.userId), index('connector_user_credentials_user_idx').on(t.userId)],
);

export const actionDefinitions = pgTable(
  'action_definitions',
  {
    id: id(),
    connectorId: uuid('connector_id')
      .notNull()
      .references(() => connectors.id, { onDelete: 'cascade' }),
    /** "<connector name>.<action name>": how workflows refer to the action. */
    name: text('name').notNull().unique(),
    /** The action's own name at the connector. */
    remoteName: text('remote_name').notNull().default(''),
    description: text('description').notNull().default(''),
    paramSchema: jsonb('param_schema').notNull().default({}),
    outputFields: jsonb('output_fields').$type<string[]>().notNull().default([]),
    /** Unclassified actions are treated as write. */
    class: text('class').$type<'read' | 'write'>().notNull().default('write'),
    /** An administrator has reviewed the action and set its class. Until then it cannot be called. */
    classified: boolean('classified').notNull().default(false),
    /** What the connector itself says the action is. A hint for the administrator, never trusted. */
    hint: text('hint').$type<'read' | 'write'>(),
    /** False once the connector no longer offers the action. */
    active: boolean('active').notNull().default(true),
    /**
     * Parameters a system admin marked as taking a file. A step gives a file
     * of the job there by its id, and the file's contents are put in only
     * when the action is called.
     */
    fileParams: jsonb('file_params').$type<string[]>().notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [index('action_definitions_connector_idx').on(t.connectorId)],
);

/* ---------- Audit ---------- */

/** Append-only: a database trigger rejects UPDATE, DELETE and TRUNCATE. */
export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'bigint' }).primaryKey(),
    at: ts('at').notNull().defaultNow(),
    /** Null for actions taken by the system itself. */
    actorUserId: uuid('actor_user_id'),
    /** Email of the actor at the time, or "system". */
    actor: text('actor').notNull(),
    action: text('action').notNull(),
    /** For example "user:<id>" or "role:<id>". */
    object: text('object'),
    detail: jsonb('detail'),
  },
  (t) => [index('audit_log_at_idx').on(t.at)],
);
