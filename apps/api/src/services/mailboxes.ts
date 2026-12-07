/**
 * Read-only intake from shared mailboxes such as sales@.
 *
 * Mail there comes from customers and suppliers. They cannot instruct the
 * AI, so nothing in a message chooses what happens: a trigger, set up by a
 * person, starts one fixed workflow as that person, and the message reaches
 * it as data. The mailbox itself is never changed and the sender is never
 * answered, unless the workflow sends a reply through an approval.
 */
import { and, asc, count, eq, gt, isNull, lt, or } from 'drizzle-orm';
import jsonLogic from 'json-logic-js';
import { CreateMailboxSchema, UpdateMailboxSchema, type MailboxDto, type MailboxOptionDto } from '@nodstep/shared';
import { audit, type Actor } from '../audit';
import { config } from '../config';
import { db } from '../db/client';
import { auditLog, messageAttachments, messages, settings, sharedMailboxes, triggerDeliveries, triggerSources } from '../db/schema';
import { HttpError } from '../errors';
import { readNewMail, testMailbox, type MailboxConnection, type MailboxCursor } from '../gateway/imap';
import { ownAddress } from '../gateway/outbound';
import { parseEmail } from '../gateway/parse';
import { decryptSecrets, encryptSecrets } from './secrets';
import { fireTrigger, mailboxUse } from './triggers';

type MailboxRow = typeof sharedMailboxes.$inferSelect;

/** How long one worker may hold a mailbox while reading it. */
const LOCK_MINUTES = 10;

/** Where it is kept which message of a shared mailbox is being read now: this, then the mailbox's id. */
const TRYING_KEY_PREFIX = 'shared_mailbox_trying:';

function connectionOf(row: MailboxRow): MailboxConnection {
  return {
    host: row.host,
    port: row.port,
    secure: row.secure,
    user: row.username,
    password: decryptSecrets<{ password: string }>(row.passwordEncrypted)?.password ?? '',
    folder: row.folder,
  };
}

/** The AI mailbox takes instructions from staff. It must never also be read as outside mail. */
function refuseAiMailbox(address: string, host: string, username: string): void {
  const sameLogin = config.IMAP_HOST && config.IMAP_USER && host.toLowerCase() === config.IMAP_HOST.toLowerCase() && username.toLowerCase() === config.IMAP_USER.toLowerCase();
  if (address === ownAddress() || sameLogin) {
    throw new HttpError(400, 'This is the AI mailbox itself. A shared mailbox must be a different one.');
  }
}

export async function listMailboxes(): Promise<MailboxDto[]> {
  const rows = await db.select().from(sharedMailboxes).orderBy(asc(sharedMailboxes.createdAt));
  const counts = await db
    .select({ mailboxId: triggerSources.mailboxId, n: count() })
    .from(triggerSources)
    .where(eq(triggerSources.kind, 'mailbox'))
    .groupBy(triggerSources.mailboxId);
  return rows.map((m) => ({
    id: m.id,
    name: m.name,
    address: m.address,
    host: m.host,
    port: m.port,
    secure: m.secure,
    username: m.username,
    folder: m.folder,
    hourlyLimit: m.hourlyLimit,
    status: m.status,
    triggers: counts.find((c) => c.mailboxId === m.id)?.n ?? 0,
    lastCheckedAt: m.lastCheckedAt?.toISOString() ?? null,
    lastError: m.lastError,
  }));
}

/** The mailboxes a trigger can be attached to. */
export async function mailboxOptions(): Promise<MailboxOptionDto[]> {
  const rows = await db.select().from(sharedMailboxes).where(eq(sharedMailboxes.status, 'active')).orderBy(asc(sharedMailboxes.name));
  const use = await mailboxUse();
  return rows.map((m) => ({
    id: m.id,
    name: m.name,
    address: m.address,
    usedBy: (use.get(m.id) ?? []).map(({ workflowId, workflowName }) => ({ workflowId, workflowName })),
  }));
}

export async function createMailbox(actor: Actor, input: unknown): Promise<string> {
  const body = CreateMailboxSchema.parse(input);
  refuseAiMailbox(body.address, body.host, body.username);
  const [taken] = await db.select({ id: sharedMailboxes.id }).from(sharedMailboxes).where(eq(sharedMailboxes.name, body.name));
  if (taken) throw new HttpError(409, 'A shared mailbox with this name already exists.');
  const { password, ...rest } = body;
  const [created] = await db
    .insert(sharedMailboxes)
    .values({ ...rest, passwordEncrypted: encryptSecrets({ password }) })
    .returning();
  await audit(db, { actor, action: 'mailbox.created', object: 'mailbox:' + created!.id, detail: { name: body.name, address: body.address, host: body.host } });
  return created!.id;
}

export async function updateMailbox(actor: Actor, id: string, input: unknown): Promise<void> {
  const body = UpdateMailboxSchema.parse(input);
  const [row] = await db.select().from(sharedMailboxes).where(eq(sharedMailboxes.id, id));
  if (!row) throw new HttpError(404, 'Shared mailbox not found.');
  refuseAiMailbox(body.address ?? row.address, body.host ?? row.host, body.username ?? row.username);
  const { password, ...rest } = body;
  // The saved password goes only to the server, port and account it was given for, and only encrypted.
  const elsewhere = (['host', 'port', 'secure', 'username'] as const).some((k) => body[k] !== undefined && body[k] !== row[k]);
  if (elsewhere && password === undefined) {
    throw new HttpError(400, 'Password: give the password again when you change the server, port, encryption or user name.');
  }
  // A different server, account or folder numbers its messages differently: start again from its end.
  const moved = (['host', 'username', 'folder'] as const).some((k) => body[k] !== undefined && body[k] !== row[k]);
  await db
    .update(sharedMailboxes)
    .set({
      ...rest,
      ...(password !== undefined ? { passwordEncrypted: encryptSecrets({ password }) } : {}),
      ...(moved ? { uidValidity: null, lastUid: 0 } : {}),
      lastError: null,
    })
    .where(eq(sharedMailboxes.id, id));
  await audit(db, {
    actor,
    action: 'mailbox.updated',
    object: 'mailbox:' + id,
    detail: { name: row.name, changes: { ...rest, ...(password !== undefined ? { password: '(replaced)' } : {}) } },
  });
}

/** Remove a shared mailbox and the triggers that read it. Jobs already started are kept. */
export async function deleteMailbox(actor: Actor, id: string): Promise<void> {
  const [removed] = await db.delete(sharedMailboxes).where(eq(sharedMailboxes.id, id)).returning();
  if (!removed) throw new HttpError(404, 'Shared mailbox not found.');
  await audit(db, { actor, action: 'mailbox.deleted', object: 'mailbox:' + id, detail: { name: removed.name, address: removed.address } });
}

/** Try the connection now. Reads nothing and changes nothing. */
export async function checkMailbox(id: string): Promise<{ ok: boolean; messages?: number; error?: string }> {
  const [row] = await db.select().from(sharedMailboxes).where(eq(sharedMailboxes.id, id));
  if (!row) throw new HttpError(404, 'Shared mailbox not found.');
  try {
    const found = await testMailbox(connectionOf(row));
    await db.update(sharedMailboxes).set({ lastError: null }).where(eq(sharedMailboxes.id, id));
    return { ok: true, messages: found };
  } catch (err) {
    const error = describe(err);
    await db.update(sharedMailboxes).set({ lastError: error }).where(eq(sharedMailboxes.id, id));
    return { ok: false, error };
  }
}

function describe(err: unknown): string {
  const e = err as { responseText?: string; message?: string; code?: string; errors?: unknown[] };
  // A refused connection arrives as a bundle of errors, one per address tried.
  if (Array.isArray(e?.errors) && e.errors.length) return describe(e.errors[0]);
  return e?.responseText || e?.message || e?.code || String(err);
}

export interface SharedMailResult {
  disposition: 'duplicate' | 'ignored' | 'no_trigger' | 'filtered' | 'over_limit' | 'accepted';
  /** The jobs this message started. */
  jobIds: string[];
  reason?: string;
}

/**
 * Handle one message read from a shared mailbox. A message that starts
 * nothing is not kept: the mailbox remains the record of it.
 */
export async function receiveSharedMail(mailbox: Pick<MailboxRow, 'id' | 'name' | 'address' | 'hourlyLimit'>, raw: Buffer | string): Promise<SharedMailResult> {
  const email = await parseEmail(raw);
  const [seen] = await db.select({ id: messages.id }).from(messages).where(eq(messages.messageId, email.messageId));
  if (seen) return { disposition: 'duplicate', jobIds: [] };

  // Auto-replies, bounces, newsletters and the platform's own mail start nothing.
  const automatic = email.from.includes(ownAddress()) ? 'sent by the platform itself' : email.automatic;
  if (automatic) return { disposition: 'ignored', jobIds: [], reason: automatic };

  const sources = await db
    .select()
    .from(triggerSources)
    .where(and(eq(triggerSources.kind, 'mailbox'), eq(triggerSources.mailboxId, mailbox.id), eq(triggerSources.status, 'active')))
    .orderBy(asc(triggerSources.createdAt));
  if (!sources.length) return { disposition: 'no_trigger', jobIds: [] };

  const files = email.attachments.map((a) => ({ filename: a.filename, contentType: a.contentType, size: a.size }));
  const body = [email.authorText, email.quotedData].filter(Boolean).join('\n\n');
  const facts = { email: { from: email.from[0] ?? '', to: email.to, subject: email.subject, text: body, attachments: files.length } };
  const matching = sources.filter((s) => {
    if (s.filter === null || s.filter === undefined) return true;
    try {
      return Boolean(jsonLogic.apply(s.filter as jsonLogic.RulesLogic, facts));
    } catch {
      return false;
    }
  });
  if (!matching.length) return { disposition: 'filtered', jobIds: [] };

  // Anyone can write to a shared mailbox, so the number of jobs it may start is capped.
  const hourAgo = new Date(Date.now() - 3_600_000);
  const [recent] = await db
    .select({ n: count() })
    .from(triggerDeliveries)
    .innerJoin(triggerSources, eq(triggerSources.id, triggerDeliveries.sourceId))
    .where(and(eq(triggerSources.mailboxId, mailbox.id), gt(triggerDeliveries.createdAt, hourAgo)));
  if ((recent?.n ?? 0) >= mailbox.hourlyLimit) {
    const reason = 'A message was not handled: this mailbox already started its limit of ' + mailbox.hourlyLimit + ' jobs in the last hour, and skipped mail is not tried again. Deal with that message by hand.';
    for (const s of matching) await db.update(triggerSources).set({ lastError: reason }).where(eq(triggerSources.id, s.id));
    const [noted] = await db
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(and(eq(auditLog.action, 'mailbox.over_limit'), eq(auditLog.object, 'mailbox:' + mailbox.id), gt(auditLog.at, hourAgo)))
      .limit(1);
    if (!noted) await audit(db, { actor: null, action: 'mailbox.over_limit', object: 'mailbox:' + mailbox.id, detail: { name: mailbox.name, limit: mailbox.hourlyLimit } });
    return { disposition: 'over_limit', jobIds: [], reason };
  }

  const [message] = await db
    .insert(messages)
    .values({
      direction: 'inbound',
      messageId: email.messageId,
      inReplyTo: email.inReplyTo,
      from: email.from.join(', '),
      to: email.to,
      subject: email.subject,
      // Outside mail holds no instruction: all of it is data.
      authorText: '',
      quotedData: body,
      attachments: files,
      authResult: { disposition: 'shared_mailbox', mailbox: mailbox.address, headers: email.authenticationResults },
      mailboxId: mailbox.id,
    })
    .onConflictDoNothing()
    .returning();
  if (!message) return { disposition: 'duplicate', jobIds: [] };
  if (email.attachments.length) {
    await db.insert(messageAttachments).values(email.attachments.map((a) => ({ messageId: message.id, ...a })));
  }

  const jobIds: string[] = [];
  for (const source of matching) {
    const [claimed] = await db.insert(triggerDeliveries).values({ sourceId: source.id, key: email.messageId }).onConflictDoNothing().returning();
    if (!claimed) continue;
    try {
      const job = await fireTrigger(
        source,
        // The sender's address is whatever the message claims: it has not been verified.
        { mailbox: mailbox.address, from: email.from[0] ?? '', to: email.to, subject: email.subject, text: email.authorText, earlier: email.quotedData, attachments: files },
        {
          quoted: ['From: ' + email.from.join(', '), 'To: ' + email.to.join(', '), 'Subject: ' + email.subject, '', body].join('\n'),
          attachments: files,
          messageId: message.id,
        },
      );
      await db.update(triggerDeliveries).set({ jobId: job.id }).where(eq(triggerDeliveries.id, claimed.id));
      jobIds.push(job.id);
    } catch (err) {
      // The reason is recorded on the trigger. The mail stays in the mailbox for a person to handle.
      console.error('Shared mailbox "' + mailbox.name + '": trigger "' + source.name + '" could not start its job: ' + describe(err));
    }
  }
  if (jobIds.length) await db.update(messages).set({ jobId: jobIds[0]! }).where(eq(messages.id, message.id));
  return { disposition: 'accepted', jobIds };
}

/**
 * Called by the worker: read what is new in every active shared mailbox.
 * A mailbox is held by one worker at a time. A mailbox that cannot be
 * reached records why and does not stop the others.
 */
export async function pollSharedMailboxes(): Promise<number> {
  const rows = await db.select().from(sharedMailboxes).where(eq(sharedMailboxes.status, 'active'));
  let started = 0;
  for (const candidate of rows) {
    const now = new Date();
    const [row] = await db
      .update(sharedMailboxes)
      .set({ lockedUntil: new Date(now.getTime() + LOCK_MINUTES * 60_000) })
      .where(and(eq(sharedMailboxes.id, candidate.id), eq(sharedMailboxes.status, 'active'), or(isNull(sharedMailboxes.lockedUntil), lt(sharedMailboxes.lockedUntil, now))))
      .returning();
    if (!row) continue;
    try {
      // Which message is being read is kept apart from the mailbox's own row, under the mailbox's id.
      const tryingKey = TRYING_KEY_PREFIX + row.id;
      const [trying] = await db.select().from(settings).where(eq(settings.key, tryingKey));
      await readNewMail(
        connectionOf(row),
        { uidValidity: row.uidValidity, lastUid: row.lastUid, trying: (trying?.value as MailboxCursor['trying']) ?? null },
        async (raw) => {
          const result = await receiveSharedMail(row, raw);
          started += result.jobIds.length;
          console.log('Shared mailbox "' + row.name + '": ' + result.disposition + (result.reason ? ' (' + result.reason + ')' : ''));
        },
        async ({ trying: now, ...cursor }) => {
          await db.update(sharedMailboxes).set(cursor).where(eq(sharedMailboxes.id, row.id));
          if (now) await db.insert(settings).values({ key: tryingKey, value: now }).onConflictDoUpdate({ target: settings.key, set: { value: now } });
          else await db.delete(settings).where(eq(settings.key, tryingKey));
        },
      );
      await db.update(sharedMailboxes).set({ lastCheckedAt: new Date(), lastError: null, lockedUntil: null }).where(eq(sharedMailboxes.id, row.id));
    } catch (err) {
      const error = describe(err);
      console.error('Could not read the shared mailbox "' + row.name + '": ' + error);
      await db.update(sharedMailboxes).set({ lastCheckedAt: new Date(), lastError: error, lockedUntil: null }).where(eq(sharedMailboxes.id, row.id));
    }
  }
  return started;
}
