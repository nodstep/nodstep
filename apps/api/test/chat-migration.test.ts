/**
 * The upgrade that made Slack the first chat channel: Slack's links, pending
 * links, waiting messages, settings and notification choices move to the
 * chat tables and the "chat" key, and the old places are left empty.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db, pool } from '../src/db/client';

const MIGRATIONS = join(import.meta.dirname, '..', 'drizzle');
/** The last migration before the chat tables. */
const BEFORE = '0007_request_files_to_systems';

let before: string;

beforeAll(async () => {
  // A copy of the migrations that stops just before the chat tables.
  before = mkdtempSync(join(tmpdir(), 'nodstep-migrations-'));
  cpSync(MIGRATIONS, before, { recursive: true });
  const journalPath = join(before, 'meta', '_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { idx: number; tag: string }[] };
  const last = journal.entries.findIndex((e) => e.tag === BEFORE);
  expect(last).toBeGreaterThanOrEqual(0);
  journal.entries = journal.entries.slice(0, last + 1);
  writeFileSync(journalPath, JSON.stringify(journal));

  await db.execute(sql`drop schema if exists public cascade`);
  await db.execute(sql`drop schema if exists drizzle cascade`);
  await db.execute(sql`create schema public`);
  await migrate(db, { migrationsFolder: before });
});

afterAll(async () => {
  rmSync(before, { recursive: true, force: true });
  // Leave a database the other tests can rebuild from scratch.
  await db.execute(sql`drop schema if exists public cascade`);
  await db.execute(sql`drop schema if exists drizzle cascade`);
  await db.execute(sql`create schema public`);
  await pool.end();
});

const rows = async <T>(query: ReturnType<typeof sql>): Promise<T[]> => (await db.execute(query)).rows as T[];

describe('moving Slack to the chat tables', () => {
  it('keeps every link, pending link, waiting message, setting and choice, and empties the old places', async () => {
    const [mei] = await rows<{ id: string }>(sql`
      insert into users (email, name, slack_user_id, slack_name, slack_linked_at, notifications)
      values ('mei@acme.test', 'Mei', 'U-MEI', 'Mei in Slack', '2026-01-02T03:04:05Z', ${JSON.stringify({ waiting: { slack: false }, job_started: { email: true } })}::jsonb)
      returning id`);
    const [sam] = await rows<{ id: string }>(sql`
      insert into users (email, name, slack_user_id, created_at) values ('sam@acme.test', 'Sam', 'U-SAM', '2025-05-05T00:00:00Z') returning id`);
    await db.execute(sql`insert into users (email, name) values ('bo@acme.test', 'Bo')`);
    await db.execute(sql`
      insert into slack_link_tokens (token_hash, slack_user_id, slack_name, slack_channel, expires_at)
      values ('hash-1', 'U-NEW', 'New Person', 'D-NEW', '2030-01-01T00:00:00Z')`);
    await db.execute(sql`
      insert into slack_events (event_id, payload, status) values ('Ev1', '{"type":"message"}'::jsonb, 'pending'), ('Ev0', '{}'::jsonb, 'done')`);
    await db.execute(sql`insert into settings (key, value) values ('slack', '{"secret":"encrypted","teamId":"T1","teamName":"Acme"}'::jsonb)`);
    await db.execute(sql`
      insert into settings (key, value) values ('notifications', ${JSON.stringify({ job_started: { email: false, slack: true }, waiting: { email: true, slack: false } })}::jsonb)`);

    await migrate(db, { migrationsFolder: MIGRATIONS });

    const accounts = await rows<{ user_id: string; channel: string; external_user_id: string; display_name: string | null; linked_at: Date }>(
      sql`select user_id, channel, external_user_id, display_name, linked_at from chat_accounts order by external_user_id`,
    );
    expect(accounts).toMatchObject([
      { user_id: mei!.id, channel: 'slack', external_user_id: 'U-MEI', display_name: 'Mei in Slack' },
      { user_id: sam!.id, channel: 'slack', external_user_id: 'U-SAM', display_name: null },
    ]);
    expect(new Date(accounts[0]!.linked_at).toISOString()).toBe('2026-01-02T03:04:05.000Z');
    // Linked before the date was kept: the account's own creation stands in.
    expect(new Date(accounts[1]!.linked_at).toISOString()).toBe('2025-05-05T00:00:00.000Z');

    expect(await rows(sql`select channel, token_hash, external_user_id, display_name, conversation from chat_link_tokens`)).toEqual([
      { channel: 'slack', token_hash: 'hash-1', external_user_id: 'U-NEW', display_name: 'New Person', conversation: 'D-NEW' },
    ]);
    expect(await rows(sql`select channel, event_id, status from chat_events order by event_id`)).toEqual([
      { channel: 'slack', event_id: 'Ev0', status: 'done' },
      { channel: 'slack', event_id: 'Ev1', status: 'pending' },
    ]);

    // Moved, not copied: a rollback finds nothing to bring back.
    expect(await rows(sql`select email from users where slack_user_id is not null or slack_name is not null or slack_linked_at is not null`)).toEqual([]);
    expect(await rows(sql`select id from slack_link_tokens`)).toEqual([]);
    expect(await rows(sql`select id from slack_events`)).toEqual([]);

    expect(await rows(sql`select key, value from settings where key in ('slack', 'channel.slack')`)).toEqual([
      { key: 'channel.slack', value: { secret: 'encrypted', teamId: 'T1', teamName: 'Acme' } },
    ]);
    expect(await rows(sql`select value from settings where key = 'notifications'`)).toEqual([
      { value: { job_started: { email: false, chat: true }, waiting: { email: true, chat: false } } },
    ]);
    expect(await rows(sql`select email, notifications from users order by email`)).toEqual([
      { email: 'bo@acme.test', notifications: {} },
      { email: 'mei@acme.test', notifications: { waiting: { chat: false }, job_started: { email: true } } },
      { email: 'sam@acme.test', notifications: {} },
    ]);
  });
});
