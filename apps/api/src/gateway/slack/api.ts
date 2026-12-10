/**
 * Calls to Slack's Web API. Everything Nodstep says in Slack goes through
 * here, with the bot's token. Plain HTTPS: there is nothing else to it.
 */
import { config, isTest } from '../../config';

/** Slack refused a call, or could not be reached. `code` is Slack's own short reason. */
export class SlackError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SlackError';
  }
}

export interface SlackCall {
  method: string;
  token: string;
  body: Record<string, unknown>;
}

/**
 * Calls captured instead of sent while running tests. `respond` may answer
 * one (return the fields Slack would), or throw to play a failure.
 */
export const testSlack: { calls: SlackCall[]; respond: ((call: SlackCall) => Record<string, unknown> | undefined) | null } = { calls: [], respond: null };

/** Slack's short reasons, in words an admin can act on. */
const REASONS: Record<string, string> = {
  invalid_auth: 'Slack does not know this token. Copy the Bot User OAuth Token again.',
  not_authed: 'Slack does not know this token. Copy the Bot User OAuth Token again.',
  account_inactive: 'This token was withdrawn: the app was removed from the workspace. Install it again and copy the new token.',
  token_revoked: 'This token was withdrawn. Install the app again and copy the new token.',
  missing_scope: 'The Slack app lacks a permission it needs. Create it from the description on the Settings page, then install it again.',
  channel_not_found: 'Slack could not find that conversation.',
  ratelimited: 'Slack is asking Nodstep to slow down. Try again in a minute.',
};

/** Slack's id as a chat channel: in the chat tables, message ids and audit actions. */
export const SLACK = 'slack';

export const slackConfigured = (): boolean => Boolean(config.SLACK_BOT_TOKEN && config.SLACK_SIGNING_SECRET && config.SLACK_TEAM_ID);

export async function slackCall<T = Record<string, unknown>>(
  method: string,
  body: Record<string, unknown>,
  token: string | undefined = config.SLACK_BOT_TOKEN,
  /** Sent as a form, for the methods that do not take JSON, such as the file uploads. */
  asForm = false,
): Promise<T> {
  if (!token) throw new SlackError('not_set_up', 'Slack is not connected.');
  if (isTest) {
    const call = { method, token, body };
    testSlack.calls.push(call);
    return { ok: true, ts: '1700000000.' + String(testSlack.calls.length).padStart(6, '0'), ...testSlack.respond?.(call) } as T;
  }
  let answer: { ok: boolean; error?: string };
  try {
    const res = await fetch('https://slack.com/api/' + method, {
      method: 'POST',
      headers: { 'content-type': asForm ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8', authorization: 'Bearer ' + token },
      body: asForm ? new URLSearchParams(Object.entries(body).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])).toString() : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    answer = (await res.json()) as { ok: boolean; error?: string };
  } catch (err) {
    throw new SlackError('unreachable', 'Slack could not be reached: ' + (err instanceof Error ? err.message : String(err)));
  }
  if (!answer.ok) {
    const code = answer.error ?? 'unknown';
    throw new SlackError(code, REASONS[code] ?? 'Slack refused (' + code + ').');
  }
  return answer as T;
}

/** Whose token this is: the workspace and the bot. */
export async function authTest(token: string): Promise<{ teamId: string; teamName: string; botName: string }> {
  const who = await slackCall<{ team_id: string; team: string; user: string }>('auth.test', {}, token);
  return { teamId: who.team_id, teamName: who.team, botName: who.user };
}

/** Say something in a conversation. Returns the message's timestamp, which is its id in Slack. */
export async function postMessage(channel: string, text: string, extra: { threadTs?: string; blocks?: unknown[] } = {}): Promise<string> {
  return (await post(channel, text, extra)).ts;
}

/**
 * Say something, and learn where it went. `channel` may be a person's Slack
 * id, which Slack takes as their direct conversation with the bot: the
 * answer then names that conversation.
 */
export async function post(channel: string, text: string, extra: { threadTs?: string; blocks?: unknown[] } = {}): Promise<{ channel: string; ts: string }> {
  const sent = await slackCall<{ ts: string; channel?: string }>('chat.postMessage', {
    channel,
    text,
    // Links are shown as written, without a preview of the page behind them.
    unfurl_links: false,
    unfurl_media: false,
    ...(extra.threadTs ? { thread_ts: extra.threadTs } : {}),
    ...(extra.blocks ? { blocks: extra.blocks } : {}),
  });
  return { channel: sent.channel ?? channel, ts: sent.ts };
}

/** A file to share in Slack. */
export interface SlackFile {
  filename: string;
  content: Buffer;
}

/** Files Slack holds but has not shown anywhere yet: what `shareFiles` shares. */
export type UploadedFiles = { id: string; title: string }[];

/**
 * Hand files to Slack, without showing them yet. Done before anything is
 * posted, so that a workspace whose app lacks the permission to upload files
 * refuses here, and the person can be told by email instead with nothing
 * half-sent in Slack.
 */
export async function uploadFiles(files: SlackFile[]): Promise<UploadedFiles> {
  const uploaded: UploadedFiles = [];
  for (const file of files) {
    const { upload_url: url, file_id: id } = await slackCall<{ upload_url: string; file_id: string }>(
      'files.getUploadURLExternal',
      { filename: file.filename, length: String(file.content.length) },
      undefined,
      true,
    );
    if (isTest) testSlack.calls.push({ method: 'upload', token: '', body: { url, filename: file.filename, size: file.content.length } });
    else {
      let res: Response;
      try {
        res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file.content, signal: AbortSignal.timeout(60_000) });
      } catch (err) {
        throw new SlackError('unreachable', 'Slack could not be reached to upload ' + file.filename + ': ' + (err instanceof Error ? err.message : String(err)));
      }
      if (!res.ok) throw new SlackError('upload_failed', 'Slack did not take the file ' + file.filename + ' (' + res.status + ').');
    }
    uploaded.push({ id: id ?? 'F' + uploaded.length, title: file.filename });
  }
  return uploaded;
}

/** Show uploaded files in a conversation (a channel id, not a person), under a thread when given. */
export async function shareFiles(channel: string, files: UploadedFiles, threadTs?: string): Promise<void> {
  if (!files.length) return;
  await slackCall('files.completeUploadExternal', { files, channel_id: channel, ...(threadTs ? { thread_ts: threadTs } : {}) }, undefined, true);
}

/** Replace a message the bot sent earlier, for example to take its buttons away once one was pressed. */
export async function updateMessage(channel: string, ts: string, text: string, blocks: unknown[] = []): Promise<void> {
  await slackCall('chat.update', { channel, ts, text, blocks });
}

/**
 * Text from elsewhere (a person, the AI, a workflow's name) made safe to put
 * in a Slack message: Slack reads <...> as links and mentions, so a name
 * could otherwise dress a link up as something else.
 */
export const plain = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** What a person typed, as they saw it: Slack sends links as <address|label> and escapes &, < and >. */
export function typedText(text: string): string {
  return text
    .replace(/<(?:mailto:)?([^|>\s]+)\|([^>]+)>/g, (_all, target: string, label: string) => (label === target || target.endsWith(label) ? label : label + ' (' + target + ')'))
    .replace(/<((?:https?:\/\/|mailto:)[^>\s]+)>/g, (_all, target: string) => target.replace(/^mailto:/, ''))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim();
}

/**
 * The email address on a person's Slack profile, lower-cased, or null when
 * Slack will not say (the app lacks the users:read.email permission, or the
 * account has none, as for a bot).
 */
export async function slackEmailOf(userId: string): Promise<string | null> {
  try {
    const { user } = await slackCall<{ user: { profile?: { email?: string } } }>('users.info', { user: userId });
    return user?.profile?.email?.trim().toLowerCase() || null;
  } catch {
    return null;
  }
}

/** A person's name as Slack shows it. Falls back to their id if Slack will not say. */
export async function slackNameOf(userId: string): Promise<string> {
  try {
    const { user } = await slackCall<{ user: { real_name?: string; name?: string; profile?: { display_name?: string } } }>('users.info', { user: userId });
    return user?.profile?.display_name || user?.real_name || user?.name || userId;
  } catch {
    return userId;
  }
}
