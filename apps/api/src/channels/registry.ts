/**
 * The chat channels this installation has: Slack, built in. A company uses at
 * most one at a time, the one it has connected. The rest of Nodstep reaches a
 * chat app only through here, and never names one.
 */
import type { Channel, ChannelModule } from '@nodstep/channel-sdk';
import { config } from '../config';
import { tenantKey } from '../tenancy';
import slack from './slack';

export interface InstalledChannel {
  id: string;
  name: string;
  version: string;
  channel: Channel;
  /** Whether the current company has connected it. */
  connected(): boolean;
}

const CHANNEL_ID = /^[a-z][a-z0-9-]{0,39}$/;
const installed = new Map<string, InstalledChannel>();

/** Add a channel, with where its settings come from. */
export function installChannel(module: ChannelModule, settings: () => Record<string, string> | null): InstalledChannel {
  if (!CHANNEL_ID.test(module.id)) throw new Error('A chat channel id is lower-case letters, digits and hyphens, starting with a letter. Not: ' + JSON.stringify(module.id) + '.');
  if (installed.has(module.id)) throw new Error('The chat channel "' + module.id + '" is installed twice.');
  const channel = module.create({
    settings,
    company: tenantKey,
    appUrl: (path) => config.APP_URL.replace(/\/$/, '') + path,
  });
  const entry: InstalledChannel = { id: module.id, name: module.name, version: module.version, channel, connected: () => settings() !== null };
  installed.set(module.id, entry);
  return entry;
}

export const installedChannels = (): InstalledChannel[] => [...installed.values()];

export const channelById = (id: string): InstalledChannel | null => installed.get(id) ?? null;

/** The current company's chat channel: the one it has connected, or null. */
export const activeChannel = (): InstalledChannel | null => installedChannels().find((c) => c.connected()) ?? null;

// Built in. Its settings are saved in the web UI, or given in the server's environment as SLACK_*.
installChannel(slack, () =>
  config.SLACK_BOT_TOKEN && config.SLACK_SIGNING_SECRET && config.SLACK_TEAM_ID
    ? { botToken: config.SLACK_BOT_TOKEN, signingSecret: config.SLACK_SIGNING_SECRET, teamId: config.SLACK_TEAM_ID, teamName: config.SLACK_TEAM_NAME ?? '' }
    : null,
);
