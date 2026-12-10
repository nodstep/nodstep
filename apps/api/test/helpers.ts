import { readFileSync } from 'node:fs';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { and, eq, sql } from 'drizzle-orm';
import type { HardConstraint } from '@nodstep/shared';
import { db } from '../src/db/client';
import { chatAccounts, users, workflows } from '../src/db/schema';
import { runMigrations } from '../src/db/migrate';
import { testOutbox } from '../src/mailer';
import { createHardRule } from '../src/services/rules';
import { ensureDefaultRoles } from '../src/services/users';
import { saveWorkflow } from '../src/services/workflows';

/** Link (or, with null, unlink) a person's Slack account, as if they had done it through the bot's link. */
export async function linkSlack(email: string, slackUserId: string | null, name: string | null = slackUserId): Promise<void> {
  const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
  if (!user) throw new Error('No user ' + email);
  await db.delete(chatAccounts).where(and(eq(chatAccounts.userId, user.id), eq(chatAccounts.channel, 'slack')));
  if (slackUserId) await db.insert(chatAccounts).values({ userId: user.id, channel: 'slack', externalUserId: slackUserId, displayName: name });
}

/** Drop everything and rebuild the schema from the migrations. */
export async function resetDb(): Promise<void> {
  await db.execute(sql`drop schema if exists public cascade`);
  await db.execute(sql`drop schema if exists drizzle cascade`);
  await db.execute(sql`create schema public`);
  await runMigrations();
  await ensureDefaultRoles(db);
  testOutbox.length = 0;
}

/** A signed-in (or anonymous) caller of the API. */
export class Client {
  private cookie: string | undefined;
  constructor(private readonly app: FastifyInstance) {}

  async call(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: object) {
    const options: InjectOptions = { method, url };
    if (body !== undefined) options.payload = body;
    if (this.cookie) options.cookies = { nodstep_session: this.cookie };
    const res = await this.app.inject(options);
    const set = res.cookies.find((c) => c.name === 'nodstep_session');
    if (set) this.cookie = set.value || undefined;
    return { status: res.statusCode, body: res.json() };
  }

  /** A GET whose answer is not JSON, such as a file download. */
  async download(url: string) {
    const res = await this.app.inject({ method: 'GET', url, ...(this.cookie ? { cookies: { nodstep_session: this.cookie } } : {}) });
    return { status: res.statusCode, headers: res.headers, body: res.rawPayload };
  }

  get = (url: string) => this.call('GET', url);
  post = (url: string, body: object = {}) => this.call('POST', url, body);
  patch = (url: string, body: object) => this.call('PATCH', url, body);
  del = (url: string) => this.call('DELETE', url);
}

/** The sign-in token from the most recent email sent to an address. */
export function lastLinkToken(email: string): string {
  const mail = [...testOutbox].reverse().find((m) => [m.to].flat().includes(email) && m.text.includes('#token='));
  const token = mail?.text.match(/#token=([\w-]+)/)?.[1];
  if (!token) throw new Error(`No sign-in email for ${email}`);
  return token;
}

/** A small company: an admin, a business manager and two staff, all signed in. */
export async function company(app: FastifyInstance) {
  const admin = new Client(app);
  await admin.post('/api/setup', { password: 'test-password-123', email: 'admin@acme.test', name: 'Ada Admin' });
  // A finished installation, as people use it.
  await admin.post('/api/setup/finish');
  const roles = Object.fromEntries(((await admin.get('/api/roles')).body as { name: string; id: string }[]).map((r) => [r.name, r.id]));
  // Handed over: the admin is in no group, so approvals the workflows send to groups go to the managers.
  const me = (await admin.get('/api/me')).body as { user: { id: string } };
  await admin.call('PATCH', '/api/users/' + me.user.id, { roleIds: [] });
  const people: [string, string, string][] = [
    ['boss@acme.test', 'Bo Boss', 'business_manager'],
    ['mei@acme.test', 'Mei', 'staff'],
    ['sam@acme.test', 'Sam', 'staff'],
  ];
  const signedIn: Client[] = [];
  for (const [email, name, role] of people) {
    await admin.post('/api/users', { email, name, roleIds: [roles[role]] });
    const client = new Client(app);
    await client.post('/api/auth/verify', { token: lastLinkToken(email), password: 'test-password-123' });
    signedIn.push(client);
  }
  testOutbox.length = 0;
  return { admin, manager: signedIn[0]!, mei: signedIn[1]!, sam: signedIn[2]! };
}

/**
 * Make a signed-in person a system admin as well, keeping their groups. Only
 * system admins write workflows and set up triggers, which run as them.
 */
export async function makeSystemAdmin(admin: Client, client: Client): Promise<void> {
  const me = (await client.get('/api/me')).body as { user: { id: string; roles: { id: string }[] } };
  const res = await admin.patch('/api/users/' + me.user.id, { roleIds: me.user.roles.map((r) => r.id), isAdmin: true });
  if (res.status !== 200) throw new Error('Could not make them a system admin: ' + JSON.stringify(res.body));
}

/** A workflow file from test/fixtures/workflows, by its name without ".json". */
export const fixtureWorkflow = (name: string) =>
  JSON.parse(readFileSync(new URL('./fixtures/workflows/' + name + '.json', import.meta.url), 'utf8')) as { name: string; definition: { nodes: unknown[] } };

/**
 * The hard rules a fixture workflow reads, scoped to it (or to one of its
 * steps). The purchase request asks for no approval up to the limit and stops
 * any approval above the maximum.
 */
const FIXTURE_RULES: Record<string, { node?: string; constraint: HardConstraint }[]> = {
  'purchase-request': [
    { constraint: { type: 'value', name: 'purchase_approval_limit', value: 1000 } },
    { constraint: { type: 'value', name: 'purchase_maximum', value: 20000 } },
    {
      node: 'tell_approved',
      constraint: {
        type: 'check',
        expression: {
          '<=': [
            { if: [{ '!=': [{ var: 'nodes.ask_amount.output.value.amount' }, null] }, { var: 'nodes.ask_amount.output.value.amount' }, { var: 'nodes.read.output.amount' }] },
            { var: 'rules.purchase_maximum' },
          ],
        },
        message: 'Purchases above the company maximum (the Purchase maximum rule) cannot be approved in this workflow. Ask the directors.',
      },
    },
  ],
};

/** Put a fixture workflow into use, with the rules it reads. Adding it again returns the same workflow. */
export async function addWorkflow(name: string): Promise<string> {
  const file = fixtureWorkflow(name);
  const [existing] = await db.select({ id: workflows.id }).from(workflows).where(and(eq(workflows.name, file.name), eq(workflows.kind, 'template')));
  if (existing) return existing.id;
  const { id } = await saveWorkflow(file, null, 'Added for a test');
  for (const rule of FIXTURE_RULES[name] ?? []) {
    await createHardRule(null, { scopeType: rule.node ? 'node' : 'workflow', scopeRef: rule.node ? id + '/' + rule.node : id, constraint: rule.constraint });
  }
  return id;
}
