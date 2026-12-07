import type { FastifyInstance } from 'fastify';
import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  type ConnectorActionSummaryDto,
  diffWorkflows,
  stepList,
  WorkflowDefinitionSchema,
  WorkflowInvalidError,
  type BuiltinActionDto,
  type StepDiff,
  type WorkflowDefinition,
  type WorkflowVersionDto,
  RequestFilesSchema,
  clip,
} from '@nodstep/shared';
import { audit } from '../audit';
import { config } from '../config';
import { requireUser, type AuthContext } from '../auth/session';
import { db } from '../db/client';
import { connectors, jobs, users, workflowVersions, workflows } from '../db/schema';
import type { JobContext } from '../engine/types';
import { HttpError } from '../errors';
import { requireAiModel, sharedModel } from '../model';
import { CreatorError, draftWorkflow } from '../services/creator';
import { actionNames, BUILTIN_ACTION_GUIDE, builtinConnector } from '../actions/builtin';
import { allActions } from '../actions/registry';
import { startTestRun } from '../services/jobs';
import { decodeFiles, WITH_FILES } from '../services/request-files';
import { activateDraft, createDraftWorkflow, deleteWorkflow, discardDraft, latestDraft, renameWorkflow, retireWorkflow, reuseWorkflow, saveDraft } from '../services/workflows';
import { requireWorkflowAdmin } from '../services/workflow-access';
import { mayView } from './work';

const IdParam = z.object({ id: z.string().uuid() });
const VersionParams = z.object({ id: z.string().uuid(), versionId: z.string().uuid() });
/**
 * A description in plain words, of a new workflow or of a change, no longer
 * than a system admin allows under Settings.
 */
function described(min: number, tooShort: string) {
  const max = config.WORKFLOW_DESCRIPTION_MAX_CHARS;
  return z
    .string()
    .trim()
    .min(min, tooShort)
    .max(max, 'Keep it to ' + max.toLocaleString('en') + ' characters or fewer. A system admin can change this limit under Settings, Workflows.');
}
/**
 * A workflow's name. It is shown in emails, Slack messages and the audit log,
 * so it may not hold line breaks, other control characters or marks that
 * reverse the direction of the text, which could disguise it there.
 */
const WorkflowName = z
  .string()
  .trim()
  .min(1, 'Give the workflow a name.')
  .max(120, 'Use at most 120 characters for the name.')
  .refine((name) => !/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(name), 'Use only ordinary characters in the name: no line breaks, tabs or text-direction marks.');
const Edit = z.object({ definition: z.unknown(), note: z.string().trim().min(3, 'Say in a few words what you changed.').max(500) });

/**
 * The signed-in person, refused unless they are a system admin: only they
 * write, test and put workflows into use. With an id, that workflow must exist.
 */
async function requireWork(req: Parameters<typeof requireUser>[0], workflowId: string | null): Promise<AuthContext> {
  const auth = requireUser(req);
  await requireWorkflowAdmin(auth, workflowId, req.url);
  // Only workflows are worked on here, never the one-off plans of the past (kept for the jobs they ran).
  if (workflowId) {
    const [workflow] = await db.select({ id: workflows.id }).from(workflows).where(and(eq(workflows.id, workflowId), eq(workflows.kind, 'template')));
    if (!workflow) throw new HttpError(404, 'Workflow not found.');
  }
  return auth;
}

/** The newest version of a workflow, whatever became of it. */
async function latestVersion(workflowId: string) {
  const [version] = await db.select().from(workflowVersions).where(eq(workflowVersions.workflowId, workflowId)).orderBy(desc(workflowVersions.version)).limit(1);
  return version ?? null;
}

async function loadVersion(workflowId: string, versionId: string) {
  const [version] = await db
    .select()
    .from(workflowVersions)
    .where(and(eq(workflowVersions.id, versionId), eq(workflowVersions.workflowId, workflowId)));
  if (!version) throw new HttpError(404, 'Version not found.');
  return version;
}

/** The workflow creator: versions, diffs, change requests and test runs. */
/** The hosts a connector lets "Download a file" reach: its own, then the ones a system admin listed. */
function connectorHosts(c: typeof connectors.$inferSelect): string[] {
  const settings = c.settings as { url?: unknown; baseUrl?: unknown };
  let own = '';
  try {
    own = new URL(String(settings.url ?? settings.baseUrl ?? '')).host;
  } catch {
    // No usable address: only the listed hosts.
  }
  return [...(own ? [own] : []), ...c.downloadHosts.map((h) => h.host + (h.allowHttp ? ' (http allowed)' : ''))];
}

/**
 * Where a version's "Download a file" steps may fetch from, by the connector
 * each names. A connector given by a template, such as {{nodes.x.output.system}},
 * cannot be known before the job runs, and is shown as such.
 */
function downloadsFrom(def: WorkflowDefinition, hostsOf: Map<string, string[]>): { connector: string; hosts: string[] }[] {
  const named = [...new Set(def.nodes.flatMap((n) => (n.type === 'action' && n.action === 'download_file' ? [String((n.params as Record<string, unknown>)?.connector ?? '')] : [])))];
  return named.map((connector) => ({ connector, hosts: hostsOf.get(connector) ?? [] }));
}

export async function creatorRoutes(app: FastifyInstance): Promise<void> {
  /**
   * A new workflow, described in plain words. The creator drafts it; it is
   * saved as a draft, which can be tested and must be approved before use.
   */
  app.post('/api/workflows/describe', async (req, reply) => {
    const auth = await requireWork(req, null);
    const { description } = z.object({ description: described(10, 'Describe the work in a sentence or two.') }).parse(req.body);
    requireAiModel();
    try {
      const draft = await draftWorkflow(sharedModel(), {
        brief:
          'Write a reusable workflow for this kind of work, as a business manager describes it. It will be started by requests from staff.\n\nDescription: ' +
          description,
      });
      const { workflowId } = await createDraftWorkflow({
        ...draft,
        origin: { source: 'described', by: auth.user.id, description },
        createdBy: auth.user.id,
        note: 'Described by ' + auth.user.name + ': ' + clip(description, 200),
      });
      await audit(db, { actor: auth.user, action: 'workflow.described', object: 'workflow:' + workflowId, detail: { name: draft.name, description } });
      reply.code(201);
      return { id: workflowId };
    } catch (err) {
      if (err instanceof CreatorError) throw new HttpError(422, 'The AI could not write this workflow: ' + err.message);
      if (err instanceof WorkflowInvalidError) throw new HttpError(422, err.message);
      throw err;
    }
  });

  /** Actions from connectors that workflows can use now: classified by an administrator, and still offered. */
  app.get('/api/connector-actions', async (req): Promise<ConnectorActionSummaryDto[]> => {
    await requireWork(req, null);
    const builtin = new Set(builtinConnector.listActions().map((a) => a.name));
    return (await allActions())
      .filter((a) => a.classified && !builtin.has(a.definition.name))
      .map(({ definition: d }) => ({ name: d.name, description: d.description, class: d.class }))
      .sort((a, b) => a.name.localeCompare(b.name));
  });

  /** The actions that ship with Nodstep, what they do, and which workflows here use them. */
  app.get('/api/builtin-actions', async (req): Promise<BuiltinActionDto[]> => {
    await requireWork(req, null);
    const current = await db
      .select({ id: workflows.id, name: workflows.name, definition: workflowVersions.definition })
      .from(workflows)
      .innerJoin(workflowVersions, eq(workflowVersions.id, workflows.currentVersionId))
      .where(eq(workflows.kind, 'template'))
      .orderBy(workflows.name);
    const actions = builtinConnector.listActions();
    // In the order of the guide: the everyday actions first.
    return Object.entries(BUILTIN_ACTION_GUIDE).map(([name, guide]) => {
      const action = actions.find((t) => t.name === name)!;
      return {
        name: action.name,
        title: guide.title,
        summary: guide.summary,
        class: action.class,
        params: guide.params,
        returns: guide.returns,
        notes: guide.notes,
        usedBy: current
          .filter((w) => (w.definition as WorkflowDefinition).nodes.some((n) => n.type === 'action' && n.action === action.name))
          .map((w) => ({ id: w.id, name: w.name })),
      };
    });
  });

  app.get('/api/workflows/:id/versions', async (req): Promise<WorkflowVersionDto[]> => {
    const { id } = IdParam.parse(req.params);
    await requireWork(req, id);
    const hostsOf = new Map((await db.select().from(connectors)).map((c) => [c.name, connectorHosts(c)]));
    const rows = await db
      .select({ version: workflowVersions, author: users.name })
      .from(workflowVersions)
      .leftJoin(users, eq(users.id, workflowVersions.createdBy))
      .where(eq(workflowVersions.workflowId, id))
      .orderBy(desc(workflowVersions.version));
    return rows.map(({ version, author }) => ({
      id: version.id,
      version: version.version,
      status: version.status,
      note: version.note,
      description: version.description,
      createdBy: author,
      createdAt: version.createdAt.toISOString(),
      steps: stepList(version.definition as WorkflowDefinition, actionNames),
      definition: version.definition as WorkflowDefinition,
      downloadsFrom: downloadsFrom(version.definition as WorkflowDefinition, hostsOf),
    }));
  });

  /** Compare two versions node by node. Without `from`, compares with the active version. */
  app.get('/api/workflows/:id/diff', async (req): Promise<StepDiff[]> => {
    const { id } = IdParam.parse(req.params);
    await requireWork(req, id);
    const query = z.object({ from: z.string().uuid().optional(), to: z.string().uuid() }).parse(req.query);
    const to = await loadVersion(id, query.to);
    const [workflow] = await db.select().from(workflows).where(eq(workflows.id, id));
    const fromId = query.from ?? workflow?.currentVersionId;
    const empty: WorkflowDefinition = { schemaVersion: 1, start: '', nodes: [], edges: [] };
    const from = fromId ? ((await loadVersion(id, fromId)).definition as WorkflowDefinition) : empty;
    return diffWorkflows(from, to.definition as WorkflowDefinition);
  });

  /** A change request in plain words. The creator revises the workflow and saves the result as a draft. */
  app.post('/api/workflows/:id/change-request', async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const auth = await requireWork(req, id);
    const { request } = z.object({ request: described(3, 'Say in a few words what should be different.') }).parse(req.body);
    const [workflow] = await db.select().from(workflows).where(and(eq(workflows.id, id), eq(workflows.kind, 'template')));
    if (!workflow) throw new HttpError(404, 'Workflow not found.');
    // Revise the draft if there is one, so requests build on each other; otherwise the active version.
    // A workflow whose only draft was discarded has neither: the change starts from that last draft.
    const base = (await latestDraft(id)) ?? (workflow.currentVersionId ? await loadVersion(id, workflow.currentVersionId) : await latestVersion(id));
    if (!base) throw new HttpError(409, 'This workflow has no version to change.');
    try {
      const draft = await draftWorkflow(sharedModel(), {
        brief: 'Change the workflow "' + workflow.name + '" as requested.\n\nRequested change: ' + request,
        current: base.definition as WorkflowDefinition,
        workflowId: id,
      });
      // The AI also says what the workflow is for now; that takes effect when the draft is approved.
      const saved = await saveDraft(id, draft.definition, auth.user.id, request.slice(0, 500), draft.description);
      await audit(db, { actor: auth.user, action: 'workflow.change_requested', object: 'workflow:' + id, detail: { request, version: saved.version } });
      reply.code(201);
      return saved;
    } catch (err) {
      if (err instanceof CreatorError) throw new HttpError(422, 'The AI could not make this change: ' + err.message);
      if (err instanceof WorkflowInvalidError) throw new HttpError(422, err.message);
      throw err;
    }
  });

  /**
   * A definition written by hand. It passes the same checks as the creator's
   * drafts and becomes a draft too: nothing uses it until someone approves it.
   */
  app.post('/api/workflows/:id/edit', async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const auth = await requireWork(req, id);
    const { definition, note } = Edit.parse(req.body);
    const [workflow] = await db.select().from(workflows).where(and(eq(workflows.id, id), eq(workflows.kind, 'template')));
    if (!workflow) throw new HttpError(404, 'Workflow not found.');
    const parsed = WorkflowDefinitionSchema.safeParse(definition);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => (i.path.length ? i.path.join('.') + ': ' : '') + i.message);
      throw new HttpError(422, new WorkflowInvalidError(issues).message);
    }
    try {
      const saved = await saveDraft(id, parsed.data, auth.user.id, 'Edited by hand: ' + note);
      await audit(db, { actor: auth.user, action: 'workflow.edited', object: 'workflow:' + id, detail: { note, version: saved.version } });
      reply.code(201);
      return saved;
    } catch (err) {
      if (err instanceof WorkflowInvalidError) throw new HttpError(422, err.message);
      throw err;
    }
  });

  app.post('/api/workflows/:id/versions/:versionId/activate', async (req) => {
    const { id, versionId } = VersionParams.parse(req.params);
    const auth = await requireWork(req, id);
    return { version: await activateDraft(auth.user, id, versionId) };
  });

  /** Rename a workflow. Its versions, jobs, triggers, rules and who may use it stay as they are. */
  app.patch('/api/workflows/:id', async (req) => {
    const { id } = IdParam.parse(req.params);
    const auth = await requireWork(req, id);
    const { name } = z.object({ name: WorkflowName }).strict().parse(req.body);
    return renameWorkflow(auth.user, id, name);
  });

  /** Take a workflow out of use. Its history stays; nobody can start it until it is put back into use. Its triggers are paused. */
  app.post('/api/workflows/:id/retire', async (req) => {
    const { id } = IdParam.parse(req.params);
    const auth = await requireWork(req, id);
    return retireWorkflow(auth.user, id);
  });

  /** Delete a workflow that no real job was ever run with, and its versions, triggers and test runs. */
  app.delete('/api/workflows/:id', async (req) => {
    const { id } = IdParam.parse(req.params);
    const auth = await requireWork(req, id);
    await deleteWorkflow(auth.user, id);
    return { ok: true };
  });

  /** Put a retired workflow back into use, as it was. Its triggers stay paused until someone turns them on. */
  app.post('/api/workflows/:id/reuse', async (req) => {
    const { id } = IdParam.parse(req.params);
    const auth = await requireWork(req, id);
    return reuseWorkflow(auth.user, id);
  });

  app.post('/api/workflows/:id/versions/:versionId/discard', async (req) => {
    const { id, versionId } = VersionParams.parse(req.params);
    const auth = await requireWork(req, id);
    await discardDraft(auth.user, id, versionId);
    return { ok: true };
  });

  /**
   * Run a version, draft or not, as a test: against the request of a past
   * job, or against text typed in. Write actions are stubbed, approvals pass
   * by themselves and no email leaves the system.
   */
  app.post('/api/workflows/:id/versions/:versionId/test-run', WITH_FILES, async (req, reply) => {
    const { id, versionId } = VersionParams.parse(req.params);
    const auth = await requireWork(req, id);
    const body = z
      .object({ jobId: z.string().uuid().optional(), subject: z.string().max(300).optional(), text: z.string().trim().max(50_000).optional(), files: RequestFilesSchema })
      .refine((b) => b.jobId || b.text, 'Give a past job or some text to test with.')
      .parse(req.body);
    await loadVersion(id, versionId);
    let trigger = { source: 'api' as const, subject: body.subject ?? '', text: body.text ?? '' };
    if (body.jobId) {
      const [past] = await db.select().from(jobs).where(eq(jobs.id, body.jobId));
      // Only a job this person may see: a test run shows everything its request carried.
      if (!past || !(await mayView(auth, past))) throw new HttpError(404, 'That job does not exist.');
      trigger = { ...((past.context as JobContext).trigger as typeof trigger), source: 'api' };
    }
    const job = await startTestRun(auth, id, versionId, { ...trigger, files: decodeFiles(body.files) });
    reply.code(201);
    return { id: job.id, number: job.number };
  });
}
