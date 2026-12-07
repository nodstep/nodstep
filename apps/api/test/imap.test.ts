/**
 * Reading a mailbox, against a stand-in for the IMAP server: a message that
 * stops the program each time it is read must not hold up the mailbox.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_ATTEMPTS, readNewMail, type MailboxCursor } from '../src/gateway/imap';

const server = { uidValidity: 7, messages: new Map<number, string>() };

vi.mock('imapflow', () => ({
  ImapFlow: class {
    mailbox = { uidValidity: server.uidValidity, uidNext: 1, exists: 0 };
    async connect() {
      this.mailbox = { uidValidity: server.uidValidity, uidNext: Math.max(0, ...server.messages.keys()) + 1, exists: server.messages.size };
    }
    async getMailboxLock() {
      return { release() {} };
    }
    async logout() {}
    async search() {
      return [...server.messages.keys()];
    }
    async fetchOne(uid: string, what: { size?: boolean; source?: boolean }) {
      const text = server.messages.get(Number(uid))!;
      return what.size ? { size: text.length } : { source: Buffer.from(text) };
    }
  },
}));

const conn = { host: 'imap.acme.test', port: 993, secure: true, user: 'ai@acme.test', password: 'x', folder: 'INBOX' };

/** One pass over the mailbox, as one run of the worker makes. The saved cursor is what the next run starts from. */
async function pass(state: { cursor: MailboxCursor }, handle: (raw: string, uid: number) => Promise<void>) {
  await readNewMail(conn, state.cursor, (raw, uid) => handle(raw.toString(), uid), async (next) => void (state.cursor = next));
}

beforeEach(() => {
  server.messages = new Map([
    [1, 'first'],
    [2, 'second'],
    [3, 'third'],
  ]);
});

describe('reading a mailbox', () => {
  it('hands over each new message once and remembers where it got to', async () => {
    const state = { cursor: { uidValidity: '7', lastUid: 1 } as MailboxCursor };
    const read: string[] = [];
    await pass(state, async (raw) => void read.push(raw));
    expect(read).toEqual(['second', 'third']);
    expect(state.cursor).toEqual({ uidValidity: '7', lastUid: 3, trying: null });
    await pass(state, async (raw) => void read.push(raw));
    expect(read).toHaveLength(2);
  });

  it('gives up on a message that stops the program every time, and reads on', async () => {
    const state = { cursor: { uidValidity: '7', lastUid: 1 } as MailboxCursor };
    const read: string[] = [];
    /** The program stopping in the middle of a message: nothing after it runs, not even saving the cursor. */
    class Stopped extends Error {}
    const handle = async (raw: string) => {
      if (raw === 'second') throw new Stopped();
      read.push(raw);
    };
    // readNewMail itself carries on after an error, so the stop is made where the cursor is saved next.
    const run = () =>
      readNewMail(
        conn,
        state.cursor,
        async (raw) => handle(raw.toString()).catch((err) => void (stopped = err)),
        async (next) => {
          if (stopped) throw stopped;
          state.cursor = next;
        },
      );
    let stopped: unknown = null;
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      stopped = null;
      await expect(run()).rejects.toBeInstanceOf(Stopped);
      // The message is still the next one to read, and it is noted how often it was begun.
      expect(state.cursor).toEqual({ uidValidity: '7', lastUid: 1, trying: { uid: 2, attempts: i + 1 } });
    }
    stopped = null;
    await run();
    expect(read).toEqual(['third']);
    expect(state.cursor).toEqual({ uidValidity: '7', lastUid: 3, trying: null });
  });
});
