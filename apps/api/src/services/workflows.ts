import { and, desc, eq, inArray, like, ne, or, sql } from 'drizzle-orm';
import { actorGroups, idListAllows, mergePermissions, roleLabel, parseWorkflowFile, validateWorkflow, WorkflowInvalidError, type WorkflowAccess, type WorkflowDefinition } from '@nodstep/shared';
import { audit, type Actor } from '../audit';
import { db, type Tx } from '../db/client';
import { jobs, roles, rules, triggerSources, userRoles, users, workflowVersions, workflows } from '../db/schema';
import { HttpError } from '../errors';
import { actionCatalogue } from '../actions/gate';
import { hardRulesFor } from './rules';
import { isUsable, loadUserPermissions } from './users';

/** The action catalogue for one workflow: a write action that a hard rule lets run unapproved there needs no approval node. */
async function catalogueFor(workflowId: string | null) {
  const catalogue = await actionCatalogue();
  if (workflowId) {
    for (const rule of await hardRulesFor(workflowId, '')) {
      if (rule.constraint.type === 'auto_execute' && rule.scopeType === 'workflow' && catalogue[rule.constraint.action]) {
        catalogue[rule.constraint.action] = { ...catalogue[rule.constraint.action], class: 'read' };
      }
    }
  }
  return catalogue;
}

/** Every group and every person an approval or escalation names must exist. */
export async function missingActors(definition: WorkflowDefinition): Promise<string[]> {
  const known = new Set((await db.select({ name: roles.name }).from(roles)).map((r) => r.name));
  const emails = new Set((await db.select({ email: users.email }).from(users)).map((u) => u.email.toLowerCase()));
  return definition.nodes.flatMap((node) =>
    [('approver' in node && node.approver) || null, ('escalateTo' in node && node.escalateTo) || null].flatMap((actor) => {
      if (!actor) return [];
      if ('user' in actor) {
        return emails.has(actor.user.toLowerCase()) ? [] : ['Node "' + node.id + '": the user "' + actor.user + '" does not exist. Name a person by the email address they have under Users.'];
      }
      return actorGroups(actor).filter((name) => !known.has(name)).map((name) => 'Node "' + node.id + '": the group "' + name + '" does not exist.');
    }),
  );
}

/**
 * Serialise everything that gives a workflow its name, so two requests
 * cannot each give a different workflow the same one.
 */
async function lockWorkflowNames(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(727002)`);
}

async function nextVersion(tx: Tx, workflowId: string): Promise<number> {
  const all = await tx.select({ version: workflowVersions.version }).from(workflowVersions).where(eq(workflowVersions.workflowId, workflowId));
  return Math.max(0, ...all.map((v) => v.version)) + 1;
}

/** Make one version the active one. Jobs already running stay on the version they started with. */
async function activate(tx: Tx, workflowId: string, versionId: string, approver: Actor | null): Promise<void> {
  await tx
    .update(workflowVersions)
    .set({ status: 'retired' })
    .where(and(eq(workflowVersions.workflowId, workflowId), eq(workflowVersions.status, 'active')));
  await tx.update(workflowVersions).set({ status: 'active', approvedBy: approver?.id ?? null }).where(eq(workflowVersions.id, versionId));
  // A change that rewrote what the workflow is for says so once it is in use.
  const [{ description } = { description: null }] = await tx.select({ description: workflowVersions.description }).from(workflowVersions).where(eq(workflowVersions.id, versionId));
  await tx
    .update(workflows)
    .set({ currentVersionId: versionId, ...(description ? { description } : {}) })
    .where(eq(workflows.id, workflowId));
  // A trigger's jobs run with its owner's permissions. A version someone else put into use must not
  // borrow them, so the owner's triggers wait until the owner has looked at it and turns them on again.
  if (approver) {
    await tx
      .update(triggerSources)
      .set({ status: 'paused', nextRunAt: null, lastError: 'Paused because ' + approver.email + ' put a new version of this workflow into use. The jobs run as you: check the new version, then resume.' })
      .where(and(eq(triggerSources.workflowId, workflowId), eq(triggerSources.status, 'active'), ne(triggerSources.ownerUserId, approver.id)));
  }
}

/**
 * Validate a workflow file and store it as a new, active version. A workflow
 * with the same name gets a new version and its old one is retired. `note`,
 * when given, is shown as what the version changed.
 */
export async function saveWorkflow(
  input: unknown,
  actor: Actor | null,
  note?: string,
  options: { activate?: boolean } = {},
): Promise<{ id: string; version: number; created: boolean; draft: boolean }> {
  const activateNow = options.activate ?? true;
  // First check the file on its own, to learn its name.
  const draft = parseWorkflowFile(input);
  const [known] = await db.select().from(workflows).where(and(eq(workflows.name, draft.name), eq(workflows.kind, 'template')));
  const file = parseWorkflowFile(input, await catalogueFor(known?.id ?? null));
  const missing = await missingActors(file.definition);
  if (missing.length) throw new WorkflowInvalidError(missing);

  return db.transaction(async (tx) => {
    await lockWorkflowNames(tx);
    const [existing] = await tx
      .select()
      .from(workflows)
      .where(and(eq(workflows.name, file.name), eq(workflows.kind, 'template')));
    const workflow =
      existing ??
      (await tx.insert(workflows).values({ name: file.name, description: file.description, triggerExamples: file.triggerExamples }).returning())[0]!;
    const version = await nextVersion(tx, workflow.id);
    const [created] = await tx
      .insert(workflowVersions)
      .values({ workflowId: workflow.id, version, definition: file.definition, status: 'draft', createdBy: actor?.id ?? null, note: note ?? null })
      .returning();
    if (activateNow) {
      await activate(tx, workflow.id, created!.id, actor);
      await tx.update(workflows).set({ description: file.description, triggerExamples: file.triggerExamples }).where(eq(workflows.id, workflow.id));
    }
    await audit(tx, {
      actor,
      action: !existing ? 'workflow.created' : activateNow ? 'workflow.version_activated' : 'workflow.draft_saved',
      object: 'workflow:' + workflow.id,
      detail: { name: file.name, version },
    });
    return { id: workflow.id, version, created: !existing, draft: !activateNow };
  });
}

export interface NewWorkflow {
  name: string;
  description: string;
  triggerExamples: string[];
  origin: unknown;
  definition: WorkflowDefinition;
  createdBy: string | null;
  note: string;
}

/** Store a new workflow with one draft version. Nothing can start it until the draft is approved. */
export async function createDraftWorkflow(input: NewWorkflow): Promise<{ workflowId: string; versionId: string }> {
  return db.transaction(async (tx) => {
    // A new workflow must not take the name of an existing one.
    await lockWorkflowNames(tx);
    let name = input.name;
    const taken = (await tx.select({ name: workflows.name }).from(workflows).where(eq(workflows.kind, 'template'))).map((w) => w.name);
    for (let n = 2; taken.includes(name); n++) name = input.name + ' ' + n;
    const [workflow] = await tx
      .insert(workflows)
      .values({ name, description: input.description, triggerExamples: input.triggerExamples, origin: input.origin })
      .returning();
    const [version] = await tx
      .insert(workflowVersions)
      .values({ workflowId: workflow!.id, version: 1, definition: input.definition, status: 'draft', createdBy: input.createdBy, note: input.note })
      .returning();
    await audit(tx, { actor: null, action: 'workflow.drafted', object: 'workflow:' + workflow!.id, detail: { name, note: input.note } });
    return { workflowId: workflow!.id, versionId: version!.id };
  });
}

/** Add a draft version to an existing workflow, for example from a change request. */
export async function saveDraft(workflowId: string, definition: WorkflowDefinition, createdBy: string | null, note: string, description?: string) {
  const issues = [...validateWorkflow(definition, await catalogueFor(workflowId)), ...(await missingActors(definition))];
  if (issues.length) throw new WorkflowInvalidError(issues);
  return db.transaction(async (tx) => {
    // One draft at a time: a newer draft replaces the one before it.
    await tx
      .update(workflowVersions)
      .set({ status: 'discarded' })
      .where(and(eq(workflowVersions.workflowId, workflowId), eq(workflowVersions.status, 'draft')));
    const version = await nextVersion(tx, workflowId);
    const [created] = await tx
      .insert(workflowVersions)
      .values({ workflowId, version, definition, status: 'draft', createdBy, note, description: description || null })
      .returning();
    return { versionId: created!.id, version };
  });
}

/** Approve a draft: it becomes the active version. */
export async function activateDraft(actor: Actor | null, workflowId: string, versionId: string): Promise<number> {
  return db.transaction(async (tx) => {
    const [version] = await tx.select().from(workflowVersions).where(and(eq(workflowVersions.id, versionId), eq(workflowVersions.workflowId, workflowId)));
    if (!version || version.status !== 'draft') throw new HttpError(409, 'This version is not a draft waiting for approval.');
    await activate(tx, workflowId, versionId, actor);
    await audit(tx, { actor, action: 'workflow.version_activated', object: 'workflow:' + workflowId, detail: { version: version.version, note: version.note } });
    return version.version;
  });
}

export async function discardDraft(actor: Actor | null, workflowId: string, versionId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [version] = await tx.select().from(workflowVersions).where(and(eq(workflowVersions.id, versionId), eq(workflowVersions.workflowId, workflowId)));
    if (!version || version.status !== 'draft') throw new HttpError(409, 'This version is not a draft.');
    await tx.update(workflowVersions).set({ status: 'discarded' }).where(eq(workflowVersions.id, versionId));
    await audit(tx, { actor, action: 'workflow.draft_discarded', object: 'workflow:' + workflowId, detail: { version: version.version } });
  });
}

/**
 * Give a workflow a new name. Everything else refers to it by its id, so its
 * versions, jobs, triggers, rules and group permissions stay as they are.
 * Two workflows may not have names that differ only in case: people would
 * not tell them apart.
 */
export async function renameWorkflow(actor: Actor, workflowId: string, name: string): Promise<{ name: string }> {
  return db.transaction(async (tx) => {
    await lockWorkflowNames(tx);
    const [workflow] = await tx.select().from(workflows).where(and(eq(workflows.id, workflowId), eq(workflows.kind, 'template'))).for('update');
    if (!workflow) throw new HttpError(404, 'Workflow not found.');
    if (workflow.name === name) return { name };
    const [clash] = await tx
      .select({ name: workflows.name })
      .from(workflows)
      .where(and(eq(workflows.kind, 'template'), ne(workflows.id, workflowId), sql`lower(${workflows.name}) = lower(${name})`));
    if (clash) throw new HttpError(409, 'Another workflow is already called "' + clash.name + '". Choose a different name.');
    await tx.update(workflows).set({ name }).where(eq(workflows.id, workflowId));
    await audit(tx, { actor, action: 'workflow.renamed', object: 'workflow:' + workflowId, detail: { workflow: workflow.name, newName: name } });
    return { name };
  });
}

/** A workflow's version in use, or its retired one, with the workflow. */
async function currentVersion(tx: Tx, workflowId: string) {
  const [workflow] = await tx.select().from(workflows).where(and(eq(workflows.id, workflowId), eq(workflows.kind, 'template')));
  if (!workflow) throw new HttpError(404, 'Workflow not found.');
  const [version] = workflow.currentVersionId ? await tx.select().from(workflowVersions).where(eq(workflowVersions.id, workflow.currentVersionId)) : [];
  return { workflow, version: version ?? null };
}

/**
 * Take a workflow out of use. Nothing is deleted: its versions, jobs and
 * audit entries stay, and jobs already running finish on their version. It
 * can no longer be started, and its triggers are paused.
 */
export async function retireWorkflow(actor: Actor, workflowId: string): Promise<{ pausedTriggers: number }> {
  return db.transaction(async (tx) => {
    const { workflow, version } = await currentVersion(tx, workflowId);
    if (version?.status !== 'active') throw new HttpError(409, 'This workflow is not in use.');
    await tx.update(workflowVersions).set({ status: 'retired' }).where(eq(workflowVersions.id, version.id));
    const paused = await tx
      .update(triggerSources)
      .set({ status: 'paused' })
      .where(and(eq(triggerSources.workflowId, workflowId), eq(triggerSources.status, 'active')))
      .returning({ id: triggerSources.id });
    await audit(tx, { actor, action: 'workflow.retired', object: 'workflow:' + workflowId, detail: { workflow: workflow.name, version: version.version, pausedTriggers: paused.length } });
    return { pausedTriggers: paused.length };
  });
}

/** Put a retired workflow back into use with the version it had. Its triggers stay paused until someone turns them on again. */
export async function reuseWorkflow(actor: Actor, workflowId: string): Promise<{ version: number }> {
  return db.transaction(async (tx) => {
    const { workflow, version } = await currentVersion(tx, workflowId);
    if (version?.status !== 'retired') throw new HttpError(409, 'This workflow is not retired.');
    await tx.update(workflowVersions).set({ status: 'active' }).where(eq(workflowVersions.id, version.id));
    await audit(tx, { actor, action: 'workflow.reused', object: 'workflow:' + workflowId, detail: { workflow: workflow.name, version: version.version } });
    return { version: version.version };
  });
}

/** How many real jobs were run with any version of a workflow. Test runs are not counted. */
export async function realJobCount(workflowId: string): Promise<number> {
  const rows = await db
    .select({ id: jobs.id })
    .from(jobs)
    .innerJoin(workflowVersions, eq(workflowVersions.id, jobs.workflowVersionId))
    .where(and(eq(workflowVersions.workflowId, workflowId), eq(jobs.dryRun, false)));
  return rows.length;
}

/**
 * Delete a workflow for good: its versions, its triggers and its test runs.
 * Refused once a real job has been run with it: a job's record is kept, and
 * it needs the version it ran on. Such a workflow is retired instead. The
 * rules written for this workflow alone are retired with it, and the audit
 * log keeps what it was.
 */
export async function deleteWorkflow(actor: Actor, workflowId: string): Promise<void> {
  await db.transaction(async (tx) => {
    // The row lock keeps a job from starting on it while it goes.
    const [workflow] = await tx.select().from(workflows).where(and(eq(workflows.id, workflowId), eq(workflows.kind, 'template'))).for('update');
    if (!workflow) throw new HttpError(404, 'Workflow not found.');
    const ran = await tx
      .select({ id: jobs.id, dryRun: jobs.dryRun, status: jobs.status })
      .from(jobs)
      .innerJoin(workflowVersions, eq(workflowVersions.id, jobs.workflowVersionId))
      .where(eq(workflowVersions.workflowId, workflowId));
    const real = ran.filter((j) => !j.dryRun).length;
    if (real > 0) {
      throw new HttpError(409, '"' + workflow.name + '" cannot be deleted: ' + (real === 1 ? '1 job was run with it, and its record is kept' : real + ' jobs were run with it, and their records are kept') + '. Retire it instead, so nobody can start it.');
    }
    if (ran.some((j) => ['pending', 'running', 'waiting'].includes(j.status))) {
      throw new HttpError(409, '"' + workflow.name + '" cannot be deleted while a test run of it is still in progress. Let it finish, or cancel it, first.');
    }
    const versions = await tx.select({ id: workflowVersions.id }).from(workflowVersions).where(eq(workflowVersions.workflowId, workflowId));
    // Test runs go with it: they were only ever tries of this workflow.
    if (ran.length) await tx.delete(jobs).where(inArray(jobs.id, ran.map((j) => j.id)));
    // A rule for this workflow, or for one of its steps, has nothing left to apply to.
    const own = and(inArray(rules.scopeType, ['workflow', 'node']), or(eq(rules.scopeRef, workflowId), like(rules.scopeRef, workflowId + '/%')));
    const retired = await tx.update(rules).set({ status: 'retired' }).where(and(own, eq(rules.status, 'active'))).returning({ id: rules.id });
    await tx.update(rules).set({ status: 'rejected' }).where(and(own, eq(rules.status, 'proposed')));
    // Groups that were allowed this workflow by name no longer list it.
    for (const role of await tx.select().from(roles)) {
      const lists = role.permissions.workflows;
      const without = Object.fromEntries(Object.entries(lists).map(([work, ids]) => [work, Array.isArray(ids) ? ids.filter((id) => id !== workflowId) : ids])) as typeof lists;
      if (JSON.stringify(without) !== JSON.stringify(lists)) await tx.update(roles).set({ permissions: { ...role.permissions, workflows: without } }).where(eq(roles.id, role.id));
    }
    // Its versions and triggers go with it.
    await tx.delete(workflows).where(eq(workflows.id, workflowId));
    await audit(tx, {
      actor,
      action: 'workflow.deleted',
      object: 'workflow:' + workflowId,
      detail: { workflow: workflow.name, description: workflow.description, versions: versions.length, testRuns: ran.length, rulesRetired: retired.length },
    });
  });
}

/** The newest draft of a workflow, if it has one. */
export async function latestDraft(workflowId: string) {
  const [draft] = await db
    .select()
    .from(workflowVersions)
    .where(and(eq(workflowVersions.workflowId, workflowId), eq(workflowVersions.status, 'draft')))
    .orderBy(desc(workflowVersions.version))
    .limit(1);
  return draft ?? null;
}

/**
 * Who may start a workflow and approve its steps, by group, and what is
 * wrong with whom its steps ask. Worked out each time, so it follows changes
 * to groups and their members.
 */
export async function workflowAccess(workflowId: string, definition: WorkflowDefinition | null): Promise<{ access: WorkflowAccess; checks: string[] }> {
  const groups = await db.select().from(roles);
  const members = await db
    .select({ roleId: userRoles.roleId })
    .from(userRoles)
    .innerJoin(users, eq(users.id, userRoles.userId))
    .where(eq(users.status, 'active'));
  const allowed = (kind: keyof WorkflowAccess) => groups.filter((g) => idListAllows(g.permissions.workflows[kind], workflowId)).map((g) => roleLabel(g.name));
  const access: WorkflowAccess = { start: allowed('start'), approve: allowed('approve') };
  const checks: string[] = [];
  for (const node of definition?.nodes ?? []) {
    // Approval steps need "may approve"; a question from the AI only needs someone to answer it.
    const asked = [
      ...(node.type === 'approval' ? [{ actor: node.approver, approves: true }] : []),
      ...('escalateTo' in node && node.escalateTo ? [{ actor: node.escalateTo, approves: node.type === 'approval' }] : []),
    ];
    for (const { actor, approves } of asked) {
      // One named person: they must be able to sign in, and to approve this workflow like anyone else.
      if ('user' in actor) {
        const [person] = await db.select().from(users).where(eq(users.email, actor.user.toLowerCase()));
        const step = 'Step "' + node.name + '" asks ';
        if (!person) checks.push(step + actor.user + ', who is not a user.');
        else if (!isUsable({ status: person.status, expiresAt: person.expiresAt?.toISOString() ?? null })) {
          checks.push(step + person.name + ', whose account is disabled or has expired, so nobody would be asked. Name someone else, or a group.');
        } else if (approves && !idListAllows(mergePermissions(await loadUserPermissions(db, person.id)).workflows.approve, workflowId)) {
          checks.push(step + person.name + ', but none of their groups may approve this workflow, so they cannot decide. Tick "May approve steps" for one of their groups under Groups.');
        }
      }
      for (const name of actorGroups(actor)) {
        const group = groups.find((g) => g.name === name);
        if (!group) continue;
        const label = '"' + roleLabel(name) + '"';
        if (!members.some((m) => m.roleId === group.id)) checks.push('Step "' + node.name + '" asks the group ' + label + ', which has nobody in it.');
        else if (approves && !idListAllows(group.permissions.workflows.approve, workflowId)) {
          checks.push('Step "' + node.name + '" asks the group ' + label + ', but that group may not approve this workflow, so its members cannot decide. Tick "May approve steps" for it under Groups.');
        }
      }
    }
  }
  return { access, checks: [...new Set(checks)] };
}
