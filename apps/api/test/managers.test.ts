/**
 * Who an approval step asks (users and groups design, part 2): the
 * requester's manager, an "otherwise" group, and the rule that a requester
 * does not decide their own request unless the step allows it.
 */
import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AuditEntryDto, InboxItemDto, JobDto, JobSummaryDto, MeDto, RoleDto, UserDto, WorkflowDto } from '@nodstep/shared';
import { buildApp } from '../src/app';
import { db, pool } from '../src/db/client';
import { workflowVersions } from '../src/db/schema';
import { Engine } from '../src/engine/engine';
import { MockAdapter } from '../src/model';
import { Client, company, resetDb } from './helpers';

let app: FastifyInstance;
let engine: Engine;
let admin: Client;
let manager: Client;
let mei: Client;
let sam: Client;
let ids: Record<string, string>;
let groups: Record<string, RoleDto>;

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
beforeEach(async () => {
  await resetDb();
  ({ admin, manager, mei, sam } = await company(app));
  engine = new Engine({ model: new MockAdapter() });
  ids = Object.fromEntries(((await admin.get('/api/users')).body as UserDto[]).map((u) => [u.email.split('@')[0]!, u.id]));
  groups = Object.fromEntries(((await admin.get('/api/roles')).body as RoleDto[]).map((g) => [g.name, g]));
});

/** A workflow with one approval step that asks `approver`. */
async function workflow(approver: object, extra: object = {}): Promise<string> {
  const res = await admin.post('/api/workflows', {
    name: 'Leave request',
    description: 'Time off, approved by one person.',
    definition: {
      schemaVersion: 1,
      start: 'check',
      nodes: [{ id: 'check', type: 'approval', name: 'Approve the leave', approver, mode: 'approve', title: 'Leave for {{requester.name}}?', ...extra }],
      edges: [],
    },
  });
  expect(res.status).toBe(201);
  return (res.body as { id: string }).id;
}

async function start(client: Client, workflowId: string): Promise<string> {
  const res = await client.post('/api/jobs', { workflowId, text: 'Leave on 3 December, please.' });
  expect(res.status).toBe(201);
  await engine.runUntilIdle();
  return (res.body as JobSummaryDto).id;
}

const inbox = async (client: Client) => (await client.get('/api/inbox')).body as InboxItemDto[];

/** A group whose members may approve every workflow. */
async function approvers(name: string, members: string[]): Promise<void> {
  const permissions = { ...groups.staff!.permissions, workflows: { start: '*', approve: '*', edit: false } };
  const group = (await admin.post('/api/roles', { name, permissions })).body as RoleDto;
  for (const email of members) {
    const user = ((await admin.get('/api/users')).body as UserDto[]).find((u) => u.email.startsWith(email + '@'))!;
    await admin.patch('/api/users/' + user.id, { roleIds: [...user.roles.map((r) => r.id), group.id] });
  }
}

describe('managers', () => {
  it('records a manager on the user, who cannot be themselves', async () => {
    const res = await admin.patch('/api/users/' + ids.mei, { managerId: ids.sam });
    expect((res.body as UserDto).managerId).toBe(ids.sam);
    expect((await admin.patch('/api/users/' + ids.mei, { managerId: ids.mei })).status).toBe(400);
    expect((await admin.patch('/api/users/' + ids.mei, { managerId: null })).body).toMatchObject({ managerId: null });
    // The audit log names the manager by email, not by id.
    const updates = ((await admin.get('/api/audit-log')).body as AuditEntryDto[]).filter((e) => e.action === 'user.updated');
    expect(updates.map((e) => (e.detail as { changes: { directManager?: string | null } }).changes.directManager)).toEqual([null, 'sam@acme.test']);
    // Only what changed is listed: the expiry date was not touched.
    expect(updates.every((e) => !('expiresAt' in (e.detail as { changes: object }).changes))).toBe(true);
    // The person sees their manager on their account page.
    await admin.patch('/api/users/' + ids.mei, { managerId: ids.sam });
    expect(((await mei.get('/api/me')).body as MeDto).managerName).toBe('Sam');
  });

  it("asks the requester's manager, or the otherwise group when the manager may not approve", async () => {
    const id = await workflow({ direct_manager: true, otherwise: 'business_manager' });
    await admin.patch('/api/users/' + ids.mei, { managerId: ids.sam });

    // Sam is Mei's manager but may not approve, so the step asks the Manager group, and the job says why.
    const first = await start(mei, id);
    expect(await inbox(sam)).toEqual([]);
    expect(await inbox(manager)).toHaveLength(1);
    const asked = ((await manager.get('/api/jobs/' + first)).body as JobDto).steps.find((s) => s.approval)!.approval!;
    expect(asked.approverWhy).toMatch(/'s manager, .+, may not approve this workflow$/);

    // Once Sam may approve, Mei's next request goes to Sam alone.
    await approvers('Team leads', ['sam']);
    const second = await start(mei, id);
    const [item] = await inbox(sam);
    expect(item).toMatchObject({ jobId: second });
    expect(await inbox(manager)).toHaveLength(1);
    expect((await sam.post('/api/approvals/' + item!.id + '/decide', { decision: 'approved' })).status).toBe(200);
    await engine.runUntilIdle();
    expect(((await mei.get('/api/jobs/' + second)).body as JobDto).status).toBe('completed');

    // Sam sees the job they decided, though they may not see all jobs.
    expect(((await sam.get('/api/jobs')).body as JobSummaryDto[]).map((j) => j.id)).toContain(second);
  });

  it('skips a manager whose access has expired, before the worker disables them', async () => {
    const id = await workflow({ direct_manager: true, otherwise: 'business_manager' });
    await approvers('Team leads', ['sam']);
    await admin.patch('/api/users/' + ids.mei, { managerId: ids.sam });
    await pool.query("update users set expires_at = now() - interval '1 minute' where id = $1", [ids.sam]);
    await start(mei, id);
    expect(await inbox(manager)).toHaveLength(1);
  });

  it('asks the otherwise group when the requester has no manager', async () => {
    const id = await workflow({ direct_manager: true, otherwise: 'business_manager' });
    const job = await start(mei, id);
    expect(await inbox(manager)).toHaveLength(1);
    expect(((await manager.get('/api/jobs/' + job)).body as JobDto).steps.find((s) => s.approval)!.approval!.approverWhy).toMatch(/ has no manager$/);
  });
});

describe('the requester and their own request', () => {
  it('does not let the requester decide, and goes to the otherwise group when nobody else is left', async () => {
    // The manager is the only business manager, and asks for leave.
    const plain = await workflow({ role: 'business_manager' });
    const stuck = await start(manager, plain);
    const job = (await manager.get('/api/jobs/' + stuck)).body as JobDto;
    expect(job.status).toBe('failed');
    expect(job.error ?? job.steps.at(-1)?.error).toContain('Only the requester could decide this step');

    await approvers('Directors', ['sam']);
    const withFallback = await workflow({ role: 'business_manager', otherwise: 'Directors' });
    await start(manager, withFallback);
    // Only the job that stopped earlier, which is the manager's own to retry.
    expect((await inbox(manager)).map((i) => i.kind)).toEqual(['failed']);
    expect(await inbox(sam)).toHaveLength(1);
  });

  it('lets the requester decide when the step allows it', async () => {
    const id = await workflow({ role: 'business_manager' }, { requesterMayDecide: true });
    await start(manager, id);
    const [item] = await inbox(manager);
    expect((await manager.post('/api/approvals/' + item!.id + '/decide', { decision: 'approved' })).status).toBe(200);
  });

  it('refuses the requester even when they are in the group asked', async () => {
    await approvers('Approvers', ['mei', 'sam']);
    const id = await workflow({ role: 'Approvers' });
    await start(mei, id);
    expect(await inbox(mei)).toEqual([]);
    const [item] = await inbox(sam);
    expect(item).toBeDefined();
    // Mei is in the group, but it is her own request.
    expect((await mei.post('/api/approvals/' + item!.id + '/decide', { decision: 'approved' })).status).toBe(403);
  });
});

describe('the old spelling "manager"', () => {
  const stored = async (id: string) => (await db.select().from(workflowVersions).where(eq(workflowVersions.workflowId, id)))[0]!;

  it('is still read from a workflow written before the rename, and saved as "direct_manager"', async () => {
    const id = await workflow({ manager: true, otherwise: 'business_manager' });
    expect((await stored(id)).definition).toMatchObject({ nodes: [{ approver: { direct_manager: true, otherwise: 'business_manager' } }] });
  });

  it('is rewritten in saved versions by the migration, and nothing else is', async () => {
    const id = await workflow({ requester: true });
    const old = { manager: true, otherwise: 'business_manager' };
    const text = 'Keep {"manager": true, "otherwise": "x"} and the manager.';
    const definition = (who: object) => ({
      schemaVersion: 1,
      start: 'check',
      nodes: [
        { id: 'check', type: 'approval', name: 'Approve', approver: who, escalateTo: who, timeoutAfter: { days: 1 }, mode: 'approve', title: text },
        { id: 'tell', type: 'action', name: 'Tell', action: 'tell_people', params: { to: [{ requester: true }, who], subject: 'manager', message: text } },
      ],
      edges: [{ from: 'check', to: 'tell', when: 'approved' }],
    });
    await db.update(workflowVersions).set({ definition: definition(old) }).where(eq(workflowVersions.workflowId, id));
    await pool.query(readFileSync(new URL('../drizzle/0009_direct_manager.sql', import.meta.url), 'utf8'));
    expect((await stored(id)).definition).toEqual(definition({ direct_manager: true, otherwise: 'business_manager' }));
  });
});

describe('a workflow page', () => {
  it('says which groups may start the workflow and approve its steps, and warns about the groups its steps ask', async () => {
    await admin.post('/api/roles', { name: 'Empty', permissions: groups.staff!.permissions });
    const id = await workflow({ direct_manager: true, otherwise: 'Empty' });
    const page = (await admin.get('/api/workflows/' + id)).body as WorkflowDto;
    expect(page.access).toEqual({
      start: expect.arrayContaining(['Manager', 'Staff']),
      approve: ['Manager'],
    });
    expect(page.checks).toEqual(['Step "Approve the leave" asks the group "Empty", which has nobody in it.']);

    await admin.patch('/api/users/' + ids.mei, { roleIds: [groups.staff!.id, ((await admin.get('/api/roles')).body as RoleDto[]).find((g) => g.name === 'Empty')!.id] });
    const after = (await admin.get('/api/workflows/' + id)).body as WorkflowDto;
    expect(after.checks).toEqual([
      'Step "Approve the leave" asks the group "Empty", but that group may not approve this workflow, so its members cannot decide. Tick "May approve steps" for it under Groups.',
    ]);
  });

  it('lists a group that may approve only this workflow under approve, and not under start', async () => {
    const id = await workflow({ requester: true });
    await admin.post('/api/roles', {
      name: 'Deciders',
      permissions: { ...groups.staff!.permissions, workflows: { start: [], approve: [id] } },
    });
    const page = (await admin.get('/api/workflows/' + id)).body as WorkflowDto;
    expect(page.access.approve).toEqual(expect.arrayContaining(['Manager', 'Deciders']));
    expect(page.access.start).not.toContain('Deciders');
  });

  it('will not rename or delete a group that workflow steps name, and says which workflows', async () => {
    const group = (await admin.post('/api/roles', { name: 'Leads', permissions: groups.staff!.permissions })).body as RoleDto;
    await workflow({ role: 'Leads' });
    const message = 'The steps of these workflows name this group: Leave request. Change those steps first, then ';
    const renamed = await admin.patch('/api/roles/' + group.id, { name: 'Team leads' });
    expect(renamed).toMatchObject({ status: 409, body: { error: message + 'rename the group.' } });
    expect(await admin.del('/api/roles/' + group.id)).toMatchObject({ status: 409, body: { error: message + 'delete the group.' } });
  });

  it('refuses a step whose otherwise group does not exist', async () => {
    const res = await admin.post('/api/workflows', {
      name: 'Bad',
      description: 'Names a missing group.',
      definition: {
        schemaVersion: 1,
        start: 'check',
        nodes: [{ id: 'check', type: 'approval', name: 'Approve', approver: { direct_manager: true, otherwise: 'nobody_here' }, mode: 'approve', title: 'OK?' }],
        edges: [],
      },
    });
    expect(res.status).toBe(400);
    expect((res.body as { issues: string[] }).issues).toEqual(['Node "check": the group "nobody_here" does not exist.']);
  });
});
