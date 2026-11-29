/**
 * The company's Slack connection, set up in the web UI by a system admin:
 * the bot's token and the app's signing secret. Stored like the other
 * settings, with both secrets encrypted, and read through `config`.
 */
import { count, isNotNull } from 'drizzle-orm';
import { SlackSettingsSchema, type SlackSettingsDto, type SlackTestResult } from '@nodstep/shared';
import { audit, type Actor } from '../audit';
import { config, type Settings } from '../config';
import { db } from '../db/client';
import { users } from '../db/schema';
import { HttpError } from '../errors';
import { authTest, SlackError } from '../gateway/slack/api';
import { decryptSecrets, encryptSecrets } from './secrets';
import { deleteSection, readSection, refreshSettings, registerSection, writeSection } from './settings-store';

interface Stored {
  /** The bot token and the signing secret, encrypted together. */
  secret: string;
  teamId: string;
  teamName: string;
}
interface Secrets {
  botToken: string;
  signingSecret: string;
}

registerSection<Stored>('slack', (saved) => {
  const secrets = decryptSecrets<Secrets>(saved.secret);
  return {
    SLACK_BOT_TOKEN: secrets?.botToken ?? '',
    SLACK_SIGNING_SECRET: secrets?.signingSecret ?? '',
    SLACK_TEAM_ID: saved.teamId,
    SLACK_TEAM_NAME: saved.teamName,
  };
});

const appUrl = (path: string): string => config.APP_URL.replace(/\/$/, '') + path;

/** Whether Slack, out on the internet, can reach this installation at its address. */
function publicAddress(): boolean {
  try {
    const url = new URL(config.APP_URL);
    const local = /^(localhost|.*\.localhost|.*\.local|.*\.test|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$)/.test(url.hostname);
    return url.protocol === 'https:' && !local;
  } catch {
    return false;
  }
}

/**
 * What the Slack app must be: a bot people message directly, told about
 * those messages and about button clicks, and nothing more. It cannot read
 * channels.
 */
function manifest(): string {
  return JSON.stringify(
    {
      display_information: { name: 'Nodstep', description: 'Start jobs and answer approvals in Nodstep.' },
      features: {
        app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
        bot_user: { display_name: 'Nodstep', always_online: true },
      },
      oauth_config: { scopes: { bot: ['chat:write', 'files:write', 'im:history', 'users:read', 'users:read.email'] } },
      settings: {
        event_subscriptions: { request_url: appUrl('/api/slack/events'), bot_events: ['message.im'] },
        interactivity: { is_enabled: true, request_url: appUrl('/api/slack/interactions') },
        org_deploy_enabled: false,
        socket_mode_enabled: false,
        token_rotation_enabled: false,
      },
    },
    null,
    2,
  );
}

/** The Slack settings in force, for the form. The secrets are never included. */
export async function getSlackSettings(): Promise<SlackSettingsDto> {
  const saved = await readSection<Stored>('slack');
  const [linked] = await db.select({ n: count() }).from(users).where(isNotNull(users.slackUserId));
  return {
    source: saved ? 'saved' : 'environment',
    connected: Boolean(config.SLACK_BOT_TOKEN && config.SLACK_SIGNING_SECRET && config.SLACK_TEAM_ID),
    hasBotToken: Boolean(config.SLACK_BOT_TOKEN),
    hasSigningSecret: Boolean(config.SLACK_SIGNING_SECRET),
    teamName: config.SLACK_TEAM_NAME ?? null,
    eventsUrl: appUrl('/api/slack/events'),
    interactionsUrl: appUrl('/api/slack/interactions'),
    publicAddress: publicAddress(),
    manifest: manifest(),
    linkedPeople: Number(linked?.n ?? 0),
    canStoreSecrets: Boolean(config.CONNECTOR_SECRET_KEY),
  };
}

/** The token to use: the one just typed, else the one already in force. */
function botToken(input: { botToken?: string | undefined }): string {
  const token = input.botToken ?? config.SLACK_BOT_TOKEN;
  if (!token) throw new HttpError(400, 'Give the Bot User OAuth Token from Slack.');
  return token;
}

/**
 * Save the Slack connection. The token is tried first, which also tells us
 * the workspace: only that workspace's messages are accepted from then on.
 */
export async function saveSlackSettings(actor: Actor, body: unknown): Promise<SlackSettingsDto> {
  const input = SlackSettingsSchema.parse(body);
  const token = botToken(input);
  const signingSecret = input.signingSecret ?? config.SLACK_SIGNING_SECRET;
  if (!signingSecret) throw new HttpError(400, 'Give the Signing Secret from Slack.');

  let who: Awaited<ReturnType<typeof authTest>>;
  try {
    who = await authTest(token);
  } catch (err) {
    throw new HttpError(400, err instanceof SlackError ? err.message : 'Slack could not be reached.');
  }
  const movedFrom = config.SLACK_TEAM_ID && config.SLACK_TEAM_ID !== who.teamId ? config.SLACK_TEAM_ID : null;

  const value: Stored = { secret: encryptSecrets({ botToken: token, signingSecret } satisfies Secrets), teamId: who.teamId, teamName: who.teamName };
  await db.transaction(async (tx) => {
    await writeSection(tx, 'slack', value);
    // Another workspace has other people in it: a link made in the old one says nothing about the new one.
    if (movedFrom) await tx.update(users).set({ slackUserId: null, slackName: null, slackLinkedAt: null }).where(isNotNull(users.slackUserId));
    await audit(tx, {
      actor,
      action: 'settings.slack_changed',
      // What changed, never the secrets.
      detail: { teamId: who.teamId, teamName: who.teamName, tokenChanged: Boolean(input.botToken), signingSecretChanged: Boolean(input.signingSecret), ...(movedFrom ? { linksClearedFrom: movedFrom } : {}) },
    });
  });
  await refreshSettings();
  return getSlackSettings();
}

/** Disconnect Slack: forget the token and the signing secret. People's links are kept for a reconnection to the same workspace. */
export async function clearSlackSettings(actor: Actor): Promise<SlackSettingsDto> {
  await db.transaction(async (tx) => {
    await deleteSection(tx, 'slack');
    await audit(tx, { actor, action: 'settings.slack_cleared' });
  });
  await refreshSettings();
  return getSlackSettings();
}

/** Ask Slack whose token this is, as typed in the form. Changes nothing. */
export async function testSlackSettings(body: unknown): Promise<SlackTestResult> {
  const input = SlackSettingsSchema.parse(body);
  try {
    const who = await authTest(botToken(input));
    return { ok: true, team: who.teamName, bot: who.botName };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
