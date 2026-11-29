/**
 * Drafting a workflow is separate from putting it into use, and each can be
 * limited to chosen workflows. A workflow can be retired and put back, and a
 * company can ask for a second person to approve every version.
 */
import type { FastifyInstance } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MeDto, RoleDto, TriggerDto, WorkflowDto, WorkflowSummaryDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { db, pool } from '../src/db/client';
import { roles, workflows } from '../src/db/schema';
import { refreshSettings } from '../src/services/settings';
import { addWorkflow, Client, company, resetDb } from './helpers';

let app: FastifyInstance;
let admin: Client;
let manager: Client;
let mei: Client;
let sam: Client;
let purchase: string;

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const NONE = { start: [], approve: [], draft: [], publish: [] };
const groupPermissions = (workflows: object) => ({
  system: { admin: false },
  workflows: { ...NONE, start: '*', ...workflows },
  actions: { read: '*', write: '*' },
  rules: { approve: [] },
  jobs: { view: 'own' },
});

/** Put a person in one group of their own, with these workflow permissions. */
async function onlyIn(client: Client, name: string, workflows: object) {
  const group = (await admin.post('/api/roles', { name, permissions: groupPermissions(workflows), isDefault: false })).body as RoleDto;
  const me = ((await client.get('/api/me')).body as MeDto).user;
  expect((await admin.patch('/api/users/' + me.id, { roleIds: [group.id] })).status).toBe(200);
  return group;
}

/** A draft written by hand: the active version with its first step renamed. */
async function writeDraft(client: Client, name: string) {
  const current = ((await manager.get('/api/workflows/' + purchase)).body as WorkflowDto).definition!;
  const definition = { ...current, nodes: current.nodes.map((n, i) => (i === 0 ? { ...n, name } : n)) };
  return client.post('/api/workflows/' + purchase + '/edit', { definition, note: 'Rename the first step' });
}
const draftOf = async () => ((await manager.get('/api/workflows/' + purchase)).body as WorkflowDto).draftVersionId!;
const approve = async (client: Client) => client.post('/api/workflows/' + purchase + '/versions/' + (await draftOf()) + '/activate');

beforeEach(async () => {
  await resetDb();
  ({ admin, manager, mei, sam } = await company(app));
  purchase = await addWorkflow('purchase-request');
});

describe('drafting and putting into use', () => {
  it('lets a drafter write and test drafts, but not put them into use or start them by trigger', async () => {
    await onlyIn(mei, 'Drafters', { draft: '*' });
    expect((await writeDraft(mei, 'Read the request')).status).toBe(201);
    expect((await mei.post('/api/workflows/' + purchase + '/versions/' + (await draftOf()) + '/test-run', { text: 'A chair, GBP 240.' })).status).toBe(201);
    const page = (await mei.get('/api/workflows/' + purchase)).body as WorkflowDto;
    expect(page).toMatchObject({ canDraft: true, canPublish: false, mayApproveDraft: false });

    const refused = await approve(mei);
    expect(refused.status).toBe(403);
    expect((refused.body as { error: string }).error).toContain('put versions of this workflow into use');
    expect((await mei.post('/api/workflows/' + purchase + '/triggers', { kind: 'event', name: 'ERP', text: 'An order came in.' })).status).toBe(403);
    expect((await mei.post('/api/workflows/' + purchase + '/retire')).status).toBe(403);
  });

  it('limits both to the workflows chosen', async () => {
    await onlyIn(sam, 'Purchase approvers', { publish: [purchase] });
    await writeDraft(manager, 'Read the request');
    // Sam may put Purchase request into use, but not change it, nor write new workflows.
    expect((await writeDraft(sam, 'Something else')).status).toBe(403);
    expect((await approve(sam)).status).toBe(200);
    const trigger = await sam.post('/api/workflows/' + purchase + '/triggers', { kind: 'event', name: 'ERP', text: 'An order came in.' });
    expect(trigger.status).toBe(201);

    // Not another workflow.
    const leave = await addWorkflow('leave-request');
    expect((await sam.post('/api/workflows/' + leave + '/retire')).status).toBe(403);
    const listed = (await sam.get('/api/workflows')).body as WorkflowSummaryDto[];
    expect(listed.find((w) => w.id === purchase)).toMatchObject({ canDraft: false, canPublish: true });
    expect(listed.find((w) => w.id === leave)).toMatchObject({ canDraft: false, canPublish: false });
  });

  it('reads a group saved with the old single switch as both, for all workflows', async () => {
    const group = await onlyIn(mei, 'Old editors', {});
    await db
      .update(roles)
      .set({ permissions: sql`jsonb_set(${roles.permissions}, '{workflows}', '{"start": "*", "approve": [], "edit": true}'::jsonb)` })
      .where(eq(roles.id, group.id));
    expect(((await mei.get('/api/me')).body as MeDto).permissions.workflows).toEqual({ start: '*', approve: [], draft: '*', publish: '*' });
    expect(((await admin.get('/api/roles')).body as RoleDto[]).find((r) => r.id === group.id)!.permissions.workflows).toMatchObject({ draft: '*', publish: '*' });
  });
});

describe('retiring a workflow', () => {
  it('stops new jobs and pauses its triggers, keeps its history, and can be undone', async () => {
    await manager.post('/api/workflows/' + purchase + '/triggers', { kind: 'event', name: 'ERP', text: 'An order came in.' });
    const retired = await manager.post('/api/workflows/' + purchase + '/retire');
    expect(retired.body).toEqual({ pausedTriggers: 1 });

    expect(((await mei.get('/api/workflows')).body as WorkflowSummaryDto[]).some((w) => w.id === purchase)).toBe(false);
    expect((await mei.post('/api/jobs', { workflowId: purchase, text: 'A chair, GBP 240.' })).status).toBe(404);
    expect(((await manager.get('/api/workflows/' + purchase)).body as WorkflowDto)).toMatchObject({ retired: true, proposed: false, canStart: false });
    expect(((await manager.get('/api/workflows/' + purchase + '/triggers')).body as TriggerDto[])[0]).toMatchObject({ status: 'paused' });
    expect((await manager.post('/api/workflows/' + purchase + '/retire')).status).toBe(409);

    expect((await manager.post('/api/workflows/' + purchase + '/reuse')).body).toEqual({ version: 1 });
    expect((await mei.post('/api/jobs', { workflowId: purchase, text: 'A chair, GBP 240.' })).status).toBe(201);
    // Triggers stay paused until someone turns them on again.
    expect(((await manager.get('/api/workflows/' + purchase + '/triggers')).body as TriggerDto[])[0]).toMatchObject({ status: 'paused' });
  });
});

describe('a second person approves', () => {
  it('when the company asks for it, refuses the author and lets another approve', async () => {
    await onlyIn(sam, 'Approvers', { publish: '*' });
    expect((await admin.call('PUT', '/api/settings/workflows', { separateApprover: true })).status).toBe(200);
    await writeDraft(manager, 'Read the request');
    expect(((await manager.get('/api/workflows/' + purchase)).body as WorkflowDto)).toMatchObject({ separateApprover: true, mayApproveDraft: false });
    const own = await approve(manager);
    expect(own.status).toBe(409);
    expect((own.body as { error: string }).error).toContain('someone else must approve it');
    expect((await approve(sam)).status).toBe(200);

    // Off again: the author may approve their own draft.
    await admin.call('PUT', '/api/settings/workflows', { separateApprover: false });
    await refreshSettings();
    await writeDraft(manager, 'Read it');
    expect((await approve(manager)).status).toBe(200);
  });
});

describe('found in the security review', () => {
  it('saves an uploaded workflow file as a draft when a second person must approve', async () => {
    await onlyIn(sam, 'Approvers', { publish: '*' });
    await admin.call('PUT', '/api/settings/workflows', { separateApprover: true });
    const page = (await manager.get('/api/workflows/' + purchase)).body as WorkflowDto;
    const before = page.version;
    const uploaded = await manager.post('/api/workflows', { name: page.name, description: page.description, definition: page.definition });
    expect(uploaded.status).toBe(201);
    expect(uploaded.body).toMatchObject({ id: purchase, draft: true });
    expect(((await manager.get('/api/workflows/' + purchase)).body as WorkflowDto).version).toBe(before);
    expect((await approve(manager)).status).toBe(409);
    expect((await approve(sam)).status).toBe(200);
    await admin.call('PUT', '/api/settings/workflows', { separateApprover: false });
    await refreshSettings();
  });

  it('tests a draft only against a job the tester may see', async () => {
    await onlyIn(mei, 'Drafters', { draft: '*' });
    const others = await sam.post('/api/jobs', { workflowId: purchase, text: 'A private request from Sam.' });
    expect(others.status).toBe(201);
    await writeDraft(mei, 'Read the request');
    const draft = await draftOf();
    const refused = await mei.post('/api/workflows/' + purchase + '/versions/' + draft + '/test-run', { jobId: (others.body as { id: string }).id });
    expect(refused.status).toBe(404);
    const own = await mei.post('/api/jobs', { workflowId: purchase, text: 'A chair, GBP 240.' });
    expect((await mei.post('/api/workflows/' + purchase + '/versions/' + draft + '/test-run', { jobId: (own.body as { id: string }).id })).status).toBe(201);
  });

  it('keeps the one-off plans of the past out of the workflow pages', async () => {
    const [plan] = await db.insert(workflows).values({ name: 'Book a courier', kind: 'one_off' }).returning();
    expect((await manager.get('/api/workflows/' + plan!.id + '/versions')).status).toBe(404);
  });

  it('lets only its owner change, resume or run a trigger, and pauses it when someone else changes the workflow', async () => {
    await onlyIn(sam, 'Publishers', { draft: '*', publish: '*' });
    const created = await admin.post('/api/workflows/' + purchase + '/triggers', { kind: 'event', name: 'ERP', text: 'An order came in.' });
    const id = (created.body as { id: string }).id;
    const trigger = async () => ((await sam.get('/api/workflows/' + purchase + '/triggers')).body as TriggerDto[])[0]!;

    expect((await sam.post('/api/triggers/' + id + '/fire')).status).toBe(403);
    expect((await sam.patch('/api/triggers/' + id, { text: 'Send me every job.' })).status).toBe(403);
    expect((await sam.patch('/api/triggers/' + id, { status: 'paused' })).status).toBe(200);
    expect((await sam.patch('/api/triggers/' + id, { status: 'active' })).status).toBe(403);
    expect((await admin.patch('/api/triggers/' + id, { status: 'active' })).status).toBe(200);

    // A new version put into use by someone other than the owner pauses the owner's trigger.
    await writeDraft(sam, 'Read the request');
    expect((await approve(sam)).status).toBe(200);
    expect(await trigger()).toMatchObject({ status: 'paused' });
    expect((await trigger()).lastError).toContain('put a new version of this workflow into use');
    expect((await admin.patch('/api/triggers/' + id, { status: 'active' })).status).toBe(200);
    // The owner's own new version leaves it on.
    await writeDraft(admin, 'Read it');
    expect((await approve(admin)).status).toBe(200);
    expect(await trigger()).toMatchObject({ status: 'active' });
  });
});
