/**
 * Slack, as a second way to reach Nodstep besides email. A system admin
 * connects the company's Slack workspace in the web UI; each person then
 * links their own Slack account to their Nodstep account.
 */
import { z } from 'zod';

export const SlackSettingsSchema = z
  .object({
    /** The bot's token from Slack ("Bot User OAuth Token", starts with xoxb-). Leave out to keep the one stored. */
    botToken: z.string().trim().regex(/^xoxb-[A-Za-z0-9-]+$/, 'Give the Bot User OAuth Token from Slack. It starts with xoxb-.').max(300).optional(),
    /** The app's signing secret from Slack. Leave out to keep the one stored. */
    signingSecret: z.string().trim().regex(/^[a-f0-9]{16,64}$/i, 'Give the Signing Secret from Slack: a row of letters a-f and digits.').optional(),
  })
  .strict();
export type SlackSettingsInput = z.input<typeof SlackSettingsSchema>;

export interface SlackSettingsDto {
  /** Where the values in force come from: saved here, or the server's environment. */
  source: 'saved' | 'environment';
  /** True once a token and a signing secret are in force. */
  connected: boolean;
  hasBotToken: boolean;
  hasSigningSecret: boolean;
  /** The Slack workspace the token belongs to. Null until connected. */
  teamName: string | null;
  /** Where Slack sends messages and button clicks. */
  eventsUrl: string;
  interactionsUrl: string;
  /** False: this address cannot be reached from the internet, so Slack cannot deliver anything to it. */
  publicAddress: boolean;
  /** A description of the Slack app, to paste into Slack when creating it. */
  manifest: string;
  /** How many people have linked their Slack account. */
  linkedPeople: number;
  /** False: the server has no encryption key, so the token cannot be saved here yet. */
  canStoreSecrets: boolean;
}

export interface SlackTestResult {
  ok: boolean;
  /** The workspace and the bot the token belongs to. */
  team?: string;
  bot?: string;
  error?: string;
}

/** A person's own Slack link, shown on their account page. */
export interface MySlackDto {
  /** False: the company has not connected Slack. */
  available: boolean;
  /** The workspace's name, when connected. */
  teamName: string | null;
  /** Their Slack name, when linked. */
  linkedAs: string | null;
}

/** Whose Slack account a link from the bot would connect, shown before confirming. */
export interface SlackLinkOwnerDto {
  slackName: string;
  teamName: string | null;
}
