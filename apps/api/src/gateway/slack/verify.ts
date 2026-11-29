/**
 * Is this request really from Slack? Slack signs each request with the app's
 * signing secret: an HMAC over the time it was sent and the exact bytes of
 * the body. Nothing in a request is believed before this passes.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** A request older than this is refused, so a captured one cannot be sent again later. */
const MAX_AGE_SECONDS = 5 * 60;

export type SignatureCheck = { ok: true } | { ok: false; reason: string };

export function slackSignature(secret: string, timestamp: string, rawBody: string): string {
  return 'v0=' + createHmac('sha256', secret).update('v0:' + timestamp + ':' + rawBody).digest('hex');
}

export function checkSlackSignature(
  secret: string,
  headers: Record<string, string | string[] | undefined>,
  rawBody: string,
  now: number = Date.now(),
): SignatureCheck {
  const timestamp = headers['x-slack-request-timestamp'];
  const given = headers['x-slack-signature'];
  if (typeof timestamp !== 'string' || typeof given !== 'string') return { ok: false, reason: 'not signed' };
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: 'not signed' };
  if (Math.abs(now / 1000 - Number(timestamp)) > MAX_AGE_SECONDS) return { ok: false, reason: 'too old' };
  const expected = Buffer.from(slackSignature(secret, timestamp, rawBody));
  const actual = Buffer.from(given);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return { ok: false, reason: 'wrong signature' };
  return { ok: true };
}

/** A message a person typed to the bot in a direct conversation: the only kind Nodstep reads. */
export interface DirectMessage {
  user: string;
  channel: string;
  text: string;
  ts: string;
  threadTs: string | null;
}

/**
 * The direct message in a Slack event, or null for anything else: messages
 * in channels, from bots (the bot's own included), edits, deletions, joins.
 */
export function directMessage(event: unknown): DirectMessage | null {
  if (typeof event !== 'object' || event === null) return null;
  const e = event as Record<string, unknown>;
  if (e.type !== 'message' || e.channel_type !== 'im') return null;
  if (e.subtype !== undefined || e.bot_id !== undefined) return null;
  if (typeof e.user !== 'string' || typeof e.channel !== 'string' || typeof e.ts !== 'string' || typeof e.text !== 'string') return null;
  const tables = tablesOf(e.blocks);
  // Slack's text for a message with a table says only "…, with interactive elements": the rows are in its blocks.
  const text = tables ? (e.text.replace(/,?\s*with interactive elements$/, '').trim() + '\n\n' + tables).trim() : e.text;
  return { user: e.user, channel: e.channel, text, ts: e.ts, threadTs: typeof e.thread_ts === 'string' && e.thread_ts !== e.ts ? e.thread_ts : null };
}

/** Slack's own escaping, so cell text reads the same as typed text once typedText undoes it. */
const escaped = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** The words in a table cell: a raw_text cell, or rich text with its text, links, mentions and emoji. */
function cellText(node: unknown): string {
  if (typeof node !== 'object' || node === null) return '';
  const n = node as Record<string, unknown>;
  if (Array.isArray(n.elements)) return n.elements.map(cellText).join('');
  if (typeof n.text === 'string') return n.text;
  if (n.type === 'link' && typeof n.url === 'string') return n.url;
  if (n.type === 'emoji' && typeof n.name === 'string') return ':' + n.name + ':';
  if (n.type === 'user' && typeof n.user_id === 'string') return '@' + n.user_id;
  return '';
}

/**
 * The tables in a message, one line per row with " | " between cells. A
 * table pasted from a spreadsheet is sent only in the blocks, not the text.
 */
export function tablesOf(blocks: unknown): string {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((b): b is { rows: unknown[] } => typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'table' && Array.isArray((b as { rows?: unknown }).rows))
    .map((table) =>
      table.rows
        .filter(Array.isArray)
        .map((row: unknown[]) => row.map((cell) => escaped(cellText(cell).replace(/\s+/g, ' ').trim())).join(' | '))
        .join('\n'),
    )
    .filter(Boolean)
    .join('\n\n');
}
