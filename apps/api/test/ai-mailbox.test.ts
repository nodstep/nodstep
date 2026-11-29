/**
 * The AI mailbox is read from where reading got to, so mail already in it
 * when it is connected is left alone. The IMAP part (readNewMail) is shared
 * with shared mailboxes; here it is replaced by a fake server, to check what
 * position each poll starts from and what is remembered.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailboxConnection, MailboxCursor } from '../src/gateway/imap';
import { setSettingOverrides } from '../src/config';
import { pool } from '../src/db/client';
import { resetDb } from './helpers';

/** A fake folder: its numbering (uidValidity) and the messages in it, by uid. */
const server = { uidValidity: '7', messages: new Map<number, string>(), fail: null as string | null };
const seen: { conn: MailboxConnection; cursor: MailboxCursor }[] = [];

vi.mock('../src/gateway/imap', async (original) => {
  const actual = await original<typeof import('../src/gateway/imap')>();
  return {
    ...actual,
    // Behaves as the real readNewMail does: the first pass only notes where the folder ends.
    readNewMail: async (
      conn: MailboxConnection,
      cursor: MailboxCursor,
      handle: (raw: Buffer, uid: number) => Promise<unknown>,
      save: (cursor: MailboxCursor) => Promise<unknown>,
    ) => {
      seen.push({ conn, cursor });
      if (server.fail) throw new Error(server.fail);
      const uids = [...server.messages.keys()].sort((a, b) => a - b);
      if (cursor.uidValidity !== server.uidValidity) {
        await save({ uidValidity: server.uidValidity, lastUid: uids.at(-1) ?? 0 });
        return 0;
      }
      let handled = 0;
      for (const uid of uids.filter((u) => u > cursor.lastUid)) {
        await handle(Buffer.from(server.messages.get(uid)!), uid);
        handled++;
        await save({ uidValidity: server.uidValidity, lastUid: uid });
      }
      return handled;
    },
  };
});

const { aiMailboxStatus, pollAiMailbox } = await import('../src/services/ai-mailbox');

const MAILBOX = { IMAP_HOST: 'imap.acme.test', IMAP_USER: 'ai@acme.test', IMAP_PASSWORD: 'pw', IMAP_MAILBOX: 'INBOX' };

async function poll(): Promise<string[]> {
  const got: string[] = [];
  await pollAiMailbox(async (raw) => got.push(raw.toString()));
  return got;
}

beforeEach(async () => {
  await resetDb();
  server.uidValidity = '7';
  server.fail = null;
  server.messages = new Map([
    [1, 'old one'],
    [2, 'old two'],
    [3, 'old three'],
  ]);
  seen.length = 0;
  setSettingOverrides(MAILBOX);
});
afterEach(() => setSettingOverrides({}));
afterAll(async () => {
  await pool.end();
});

describe('reading the AI mailbox', () => {
  it('leaves mail already in the mailbox alone, and reads only what arrives after', async () => {
    expect(await poll()).toEqual([]);
    server.messages.set(4, 'new one');
    server.messages.set(5, 'new two');
    expect(await poll()).toEqual(['new one', 'new two']);
    // Each message is handled once.
    expect(await poll()).toEqual([]);
    server.messages.set(6, 'new three');
    expect(await poll()).toEqual(['new three']);
  });

  it('reads the mailbox it is set up for, read-only, from the configured folder', async () => {
    await poll();
    expect(seen[0]!.conn).toMatchObject({ host: 'imap.acme.test', user: 'ai@acme.test', folder: 'INBOX' });
    expect(seen[0]!.cursor).toEqual({ uidValidity: null, lastUid: 0 });
  });

  it('starts again from the end when a different mailbox is set up', async () => {
    await poll();
    server.messages.set(4, 'new one');
    // A new server holds its own old mail; none of it is read.
    setSettingOverrides({ ...MAILBOX, IMAP_HOST: 'imap.gmail.com' });
    server.messages.set(9, 'old mail at the new server');
    expect(await poll()).toEqual([]);
    expect(seen.at(-1)!.cursor).toEqual({ uidValidity: null, lastUid: 0 });
    server.messages.set(10, 'arrived at the new server');
    expect(await poll()).toEqual(['arrived at the new server']);
  });

  it('treats a change of capitals in the server or account name as the same mailbox', async () => {
    await poll();
    setSettingOverrides({ ...MAILBOX, IMAP_HOST: 'IMAP.Acme.test', IMAP_USER: 'AI@acme.test' });
    server.messages.set(4, 'new one');
    expect(await poll()).toEqual(['new one']);
  });

  it('starts again from the end when the server renumbers the folder', async () => {
    await poll();
    server.uidValidity = '8';
    expect(await poll()).toEqual([]);
    server.messages.set(4, 'new one');
    expect(await poll()).toEqual(['new one']);
  });

  it('records whether each check worked, so an admin can see why nothing arrives', async () => {
    expect(await aiMailboxStatus()).toEqual({ reading: true, checkedAt: null, error: null });

    server.fail = 'unable to verify the first certificate';
    await expect(poll()).rejects.toThrow('unable to verify the first certificate');
    const failed = await aiMailboxStatus();
    expect(failed.error).toBe('unable to verify the first certificate');
    expect(failed.checkedAt).not.toBeNull();
    // Nothing was read, so no starting point was noted yet.
    expect(seen.at(-1)!.cursor).toEqual({ uidValidity: null, lastUid: 0 });

    server.fail = null;
    await poll();
    expect(await aiMailboxStatus()).toMatchObject({ reading: true, error: null });
  });

  it('does not show a failure from a mailbox set up earlier', async () => {
    server.fail = 'Invalid credentials';
    await expect(poll()).rejects.toThrow();
    setSettingOverrides({ ...MAILBOX, IMAP_USER: 'other@acme.test' });
    expect(await aiMailboxStatus()).toEqual({ reading: true, checkedAt: null, error: null });
  });

  it('says so when no incoming mail server is set', async () => {
    setSettingOverrides({ IMAP_HOST: '', IMAP_USER: '' });
    expect(await aiMailboxStatus()).toEqual({ reading: false, checkedAt: null, error: null });
  });
});
