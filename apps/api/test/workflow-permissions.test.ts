/**
 * Writing workflows, testing them and putting them into use are for system
 * admins only; so are rules. Groups give only two rights on a workflow: to
 * start it, and to decide its approval steps. A workflow can be retired and
 * put back.
 */
import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AuditEntryDto, MeDto, RoleDto, TriggerDto, WorkflowDto, WorkflowSummaryDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { db, pool } from '../src/db/client';
import { roles, workflows } from '../src/db/schema';
import { addWorkflow, Client, company, makeSystemAdmin, resetDb } from './helpers';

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

const userId = async (client: Client) => ((await client.get('/api/me')).body as MeDto).user.id;

/** A draft written by hand: the active version with its first step renamed. */
async function writeDraft(client: Client, name: string) {
  const current = ((await admin.get('/api/workflows/' + purchase)).body as WorkflowDto).definition!;
  const definition = { ...current, nodes: current.nodes.map((n, i) => (i === 0 ? { ...n, name } : n)) };
  return client.post('/api/workflows/' + purchase + '/edit', { definition, note: 'Rename the first step' });
}
const draftOf = async () => ((await admin.get('/api/workflows/' + purchase)).body as WorkflowDto).draftVersionId!;
const approve = async (client: Client) => client.post('/api/workflows/' + purchase + '/versions/' + (await draftOf()) + '/activate');
const auditLog = async () => (await admin.get('/api/audit-log')).body as AuditEntryDto[];

beforeEach(async () => {
  await resetDb();
  ({ admin, manager, mei, sam } = await company(app));
  purchase = await addWorkflow('purchase-request');
});

describe('writing, testing and putting workflows into use', () => {
  it('refuses everyone but system admins, even a group that may start and approve every workflow', async () => {
    // The business manager may start every workflow and approve all its steps, and nothing more on workflows.
    expect(((await manager.get('/api/me')).body as MeDto).permissions.workflows).toEqual({ start: '*', approve: '*' });
    await writeDraft(admin, 'Read the request');
    const draft = await draftOf();
    const trigger = (await admin.post('/api/workflows/' + purchase + '/triggers', { kind: 'event', name: 'ERP', text: 'An order came in.' })).body as { id: string };
    const definition = ((await admin.get('/api/workflows/' + purchase)).body as WorkflowDto).definition!;
    const w = '/api/workflows/' + purchase;

    const refused: [string, () => ReturnType<Client['get']>][] = [
      ['describe a new workflow', () => manager.post('/api/workflows/describe', { description: 'Order office supplies for the team.' })],
      ['load a workflow file', () => manager.post('/api/workflows', { name: 'Purchase request', definition })],
      ['ask for a change', () => manager.post(w + '/change-request', { request: 'Ask finance as well.' })],
      ['edit by hand (also the AI models and who each step acts as)', () => writeDraft(manager, 'Something else')],
      ['see the versions', () => manager.get(w + '/versions')],
      ['see what a draft changes', () => manager.get(w + '/diff?to=' + draft)],
      ['test a draft', () => manager.post(w + '/versions/' + draft + '/test-run', { text: 'A chair, GBP 240.' })],
      ['approve a draft', () => approve(manager)],
      ['discard a draft', () => manager.post(w + '/versions/' + draft + '/discard')],
      ['rename', () => manager.patch(w, { name: 'Buying things' })],
      ['retire', () => manager.post(w + '/retire')],
      ['put back into use', () => manager.post(w + '/reuse')],
      ['delete', () => manager.del(w)],
      ['see the triggers', () => manager.get(w + '/triggers')],
      ['set up a trigger', () => manager.post(w + '/triggers', { kind: 'event', name: 'ERP', text: 'An order came in.' })],
      ['pause a trigger', () => manager.patch('/api/triggers/' + trigger.id, { status: 'paused' })],
      ['run a trigger', () => manager.post('/api/triggers/' + trigger.id + '/fire')],
      ['delete a trigger', () => manager.del('/api/triggers/' + trigger.id)],
      ['list the shared mailboxes for triggers', () => manager.get('/api/mailbox-options')],
      ['list the AI models for steps', () => manager.get('/api/ai-models')],
      ['list the built-in actions', () => manager.get('/api/builtin-actions')],
      ['list the connector actions', () => manager.get('/api/connector-actions')],
    ];
    for (const [what, call] of refused) {
      const res = await call();
      expect(res.status, what).toBe(403);
    }
    expect(((await writeDraft(manager, 'Something else')).body as { error: string }).error).toBe('Only a system admin may write workflows, test them and put them into use.');
    expect((await auditLog()).filter((e) => e.action === 'permission.denied').length).toBeGreaterThanOrEqual(refused.length);

    // Nothing changed: the draft is still waiting, and the trigger is still there and on.
    expect(((await admin.get(w)).body as WorkflowDto).draftVersionId).toBe(draft);
    expect(((await admin.get(w + '/triggers')).body as TriggerDto[])[0]).toMatchObject({ id: trigger.id, status: 'active' });
  });

  it('lets a system admin do all of it', async () => {
    expect((await writeDraft(admin, 'Read the request')).status).toBe(201);
    const draft = await draftOf();
    expect((await admin.post('/api/workflows/' + purchase + '/versions/' + draft + '/test-run', { text: 'A chair, GBP 240.' })).status).toBe(201);
    expect(((await admin.get('/api/workflows/' + purchase)).body as WorkflowDto).mayApproveDraft).toBe(true);
    expect((await approve(admin)).status).toBe(200);
    expect((await admin.post('/api/workflows/' + purchase + '/triggers', { kind: 'event', name: 'ERP', text: 'An order came in.' })).status).toBe(201);
    expect((await admin.post('/api/workflows/' + purchase + '/retire')).status).toBe(200);
  });

  it('shows others only the workflows they may start, and never offers them the draft', async () => {
    await writeDraft(admin, 'Read the request');
    const leave = await addWorkflow('leave-request');
    const startOnly = (await admin.post('/api/roles', {
      name: 'Purchasers',
      permissions: { system: { admin: false }, workflows: { start: [purchase], approve: [] }, actions: { read: '*', write: '*' }, jobs: { view: 'own' } },
    })).body as RoleDto;
    expect((await admin.patch('/api/users/' + (await userId(mei)), { roleIds: [startOnly.id] })).status).toBe(200);

    const listed = (await mei.get('/api/workflows')).body as WorkflowSummaryDto[];
    expect(listed.map((w) => w.id)).toEqual([purchase]);
    expect(listed[0]).not.toHaveProperty('canDraft');
    expect(((await mei.get('/api/workflows/' + purchase)).body as WorkflowDto).mayApproveDraft).toBe(false);
    expect((await mei.get('/api/workflows/' + leave)).status).toBe(404);
    // A system admin sees every workflow.
    expect(((await admin.get('/api/workflows')).body as WorkflowSummaryDto[]).map((w) => w.id).sort()).toEqual([leave, purchase].sort());
  });
});

describe('what a group may give', () => {
  it('keeps only "may start" and "may approve steps", whatever is sent', async () => {
    const group = (await admin.post('/api/roles', {
      name: 'Old style',
      isDefault: false,
      permissions: {
        system: { admin: false },
        workflows: { start: '*', approve: [purchase], draft: '*', publish: '*' },
        actions: { read: '*', write: [] },
        rules: { approve: ['global'] },
        jobs: { view: 'own' },
      },
    })).body as RoleDto;
    expect(group.permissions).toEqual({
      system: { admin: false },
      workflows: { start: '*', approve: [purchase] },
      actions: { read: '*', write: [] },
      jobs: { view: 'own' },
    });
    expect((await admin.post('/api/roles', { name: 'Bad', permissions: { ...group.permissions, workflows: { start: '*', approve: [], invent: '*' } } })).status).toBe(400);
  });

  it('reads a group saved before as without the rights that are gone', async () => {
    const group = (await admin.post('/api/roles', { name: 'Old editors', permissions: ((await admin.get('/api/roles')).body as RoleDto[])[0]!.permissions })).body as RoleDto;
    await db
      .update(roles)
      .set({ permissions: sql`${roles.permissions} || '{"workflows": {"start": "*", "approve": [], "edit": true, "draft": "*", "publish": "*"}, "rules": {"approve": ["global"]}}'::jsonb` })
      .where(eq(roles.id, group.id));
    expect((await admin.patch('/api/users/' + (await userId(mei)), { roleIds: [group.id] })).status).toBe(200);
    const permissions = ((await mei.get('/api/me')).body as MeDto).permissions;
    expect(permissions.workflows).toEqual({ start: '*', approve: [] });
    expect(permissions).not.toHaveProperty('rules');
    expect(((await admin.get('/api/roles')).body as RoleDto[]).find((r) => r.id === group.id)!.permissions).not.toHaveProperty('rules');
    expect((await writeDraft(mei, 'Read the request')).status).toBe(403);
  });

  it('drops the old rights from stored groups on upgrade, and says so in the audit log', async () => {
    const all = (await admin.get('/api/roles')).body as RoleDto[];
    const managers = all.find((r) => r.name === 'business_manager')!;
    const staff = all.find((r) => r.name === 'staff')!;
    // As an older version stored them.
    await db
      .update(roles)
      .set({ permissions: sql`${roles.permissions} || '{"workflows": {"start": "*", "approve": "*", "draft": "*", "publish": "*"}, "rules": {"approve": ["global", "workflow", "node", "action"]}}'::jsonb` })
      .where(eq(roles.id, managers.id));
    await db
      .update(roles)
      .set({ permissions: sql`${roles.permissions} || '{"workflows": {"start": "*", "approve": [], "draft": [], "publish": []}, "rules": {"approve": []}}'::jsonb` })
      .where(eq(roles.id, staff.id));

    await pool.query(readFileSync(new URL('../drizzle/0003_admin_only_authoring.sql', import.meta.url), 'utf8'));

    const stored = Object.fromEntries((await db.select().from(roles)).map((r) => [r.name, r.permissions]));
    expect(stored.business_manager).toEqual({ system: { admin: false }, workflows: { start: '*', approve: '*' }, actions: { read: '*', write: '*' }, jobs: { view: 'all' } });
    expect(stored.staff).toEqual({ system: { admin: false }, workflows: { start: '*', approve: [] }, actions: { read: '*', write: '*' }, jobs: { view: 'own' } });
    // Only the group that lost something is in the audit log.
    const changed = (await auditLog()).filter((e) => e.action === 'role.permissions_changed');
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({
      actor: 'system',
      object: 'role:' + managers.id,
      detail: { name: 'business_manager', removed: ['May draft and test', 'May put into use', 'Add, change and approve rules'] },
    });
  });
});

describe('rules', () => {
  it('are added, seen and approved by system admins only', async () => {
    const rule = { scopeType: 'workflow', scopeRef: purchase, constraint: { type: 'value', name: 'desk_limit', value: 500 } };
    expect((await manager.get('/api/rules')).status).toBe(403);
    expect((await manager.post('/api/rules', rule)).status).toBe(403);
    expect((await admin.post('/api/rules', rule)).status).toBe(201);
    expect(((await admin.get('/api/rules')).body as { summary: string }[]).length).toBeGreaterThan(0);
  });
});

describe('retiring a workflow', () => {
  it('stops new jobs and pauses its triggers, keeps its history, and can be undone', async () => {
    await admin.post('/api/workflows/' + purchase + '/triggers', { kind: 'event', name: 'ERP', text: 'An order came in.' });
    const retired = await admin.post('/api/workflows/' + purchase + '/retire');
    expect(retired.body).toEqual({ pausedTriggers: 1 });

    expect(((await mei.get('/api/workflows')).body as WorkflowSummaryDto[]).some((w) => w.id === purchase)).toBe(false);
    expect((await mei.post('/api/jobs', { workflowId: purchase, text: 'A chair, GBP 240.' })).status).toBe(404);
    expect(((await admin.get('/api/workflows/' + purchase)).body as WorkflowDto)).toMatchObject({ retired: true, proposed: false, active: false, canStart: false });
    expect(((await admin.get('/api/workflows/' + purchase + '/triggers')).body as TriggerDto[])[0]).toMatchObject({ status: 'paused' });
    expect((await admin.post('/api/workflows/' + purchase + '/retire')).status).toBe(409);

    expect((await admin.post('/api/workflows/' + purchase + '/reuse')).body).toEqual({ version: 1 });
    expect((await mei.post('/api/jobs', { workflowId: purchase, text: 'A chair, GBP 240.' })).status).toBe(201);
    // Triggers stay paused until someone turns them on again.
    expect(((await admin.get('/api/workflows/' + purchase + '/triggers')).body as TriggerDto[])[0]).toMatchObject({ status: 'paused' });
  });
});

describe('renaming a workflow', () => {
  it('changes only the name, keeps who may start it, and records the change', async () => {
    await admin.post('/api/workflows/' + purchase + '/triggers', { kind: 'event', name: 'ERP', text: 'An order came in.' });
    const before = (await admin.get('/api/workflows/' + purchase)).body as WorkflowDto;
    const res = await admin.patch('/api/workflows/' + purchase, { name: '  Buying things  ' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ name: 'Buying things' });

    const after = (await admin.get('/api/workflows/' + purchase)).body as WorkflowDto;
    expect(after).toMatchObject({ id: purchase, name: 'Buying things', version: before.version, description: before.description, access: before.access });
    expect(((await admin.get('/api/workflows/' + purchase + '/triggers')).body as TriggerDto[])[0]).toMatchObject({ status: 'active' });
    // People who could start it still can, under its new name.
    expect(((await mei.get('/api/workflows')).body as WorkflowSummaryDto[]).find((w) => w.id === purchase)?.name).toBe('Buying things');
    expect((await mei.post('/api/jobs', { workflowId: purchase, text: 'A chair, GBP 240.' })).status).toBe(201);

    const entry = (await auditLog()).find((e) => e.action === 'workflow.renamed');
    expect(entry?.detail).toEqual({ workflow: before.name, newName: 'Buying things' });
  });

  it('refuses a name another workflow has, in any case, but lets a workflow change the case of its own', async () => {
    const leave = await addWorkflow('leave-request');
    const leaveName = ((await admin.get('/api/workflows/' + leave)).body as WorkflowDto).name;
    const clash = await admin.patch('/api/workflows/' + purchase, { name: leaveName.toUpperCase() });
    expect(clash.status).toBe(409);
    expect((clash.body as { error: string }).error).toContain(leaveName);

    const own = ((await admin.get('/api/workflows/' + purchase)).body as WorkflowDto).name;
    expect((await admin.patch('/api/workflows/' + purchase, { name: own.toLowerCase() })).status).toBe(200);
    // The same name again changes nothing and records nothing.
    expect((await admin.patch('/api/workflows/' + purchase, { name: own.toLowerCase() })).status).toBe(200);
    expect((await auditLog()).filter((e) => e.action === 'workflow.renamed')).toHaveLength(1);
  });

  it('refuses an empty name, a long one, and line breaks or text-direction marks that could disguise it', async () => {
    const w = '/api/workflows/' + purchase;
    for (const name of ['', '   ', 'x'.repeat(121), 'Pay\nnow', 'Tab\there', 'Invoice \u202Efdp.exe', 'Bell\u0007']) {
      expect((await admin.patch(w, { name })).status, JSON.stringify(name)).toBe(400);
    }
    expect((await admin.patch(w, { name: 'Fine', description: 'Something else' })).status).toBe(400);
    expect((await admin.patch(w, { name: 'Réception de commandes – étape 1 📦' })).status).toBe(200);
  });

  it('keeps the one-off plans of the past and unknown workflows out', async () => {
    const [plan] = await db.insert(workflows).values({ name: 'Book a courier', kind: 'one_off' }).returning();
    expect((await admin.patch('/api/workflows/' + plan!.id, { name: 'Something' })).status).toBe(404);
    expect((await admin.patch('/api/workflows/00000000-0000-4000-8000-000000000000', { name: 'Something' })).status).toBe(404);
  });
});

describe('found in the security review', () => {
  it('keeps the one-off plans of the past out of the workflow pages', async () => {
    const [plan] = await db.insert(workflows).values({ name: 'Book a courier', kind: 'one_off' }).returning();
    expect((await admin.get('/api/workflows/' + plan!.id + '/versions')).status).toBe(404);
  });

  it('pauses a trigger when another admin puts a new version into use, and not when its owner does', async () => {
    await makeSystemAdmin(admin, sam);
    const created = await admin.post('/api/workflows/' + purchase + '/triggers', { kind: 'event', name: 'ERP', text: 'An order came in.' });
    expect(created.status).toBe(201);
    const id = (created.body as { id: string }).id;
    const trigger = async () => ((await admin.get('/api/workflows/' + purchase + '/triggers')).body as TriggerDto[])[0]!;

    // The trigger's jobs run as the admin who set it up: a new version from someone else waits for them.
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
