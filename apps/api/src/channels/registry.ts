/**
 * The chat channels this installation has: Slack, built in, and any channel
 * packages in the channels directory (see packages.ts). A company uses at most
 * one at a time, the one it has connected. The rest of Nodstep reaches a chat
 * app only through here, and never names one.
 */
import type { Channel, ChannelModule } from '@nodstep/channel-sdk';
import { config, environmentSetting } from '../config';
import { channelSettings, savedChannelIds } from '../services/settings-store';
import { tenantKey } from '../tenancy';
import slack from './slack';

export interface InstalledChannel {
  id: string;
  name: string;
  version: string;
  channel: Channel;
  /** The current company's settings for it, secrets decrypted: what the channel itself reads. Null while not connected. */
  settings(): Record<string, string> | null;
  /** Whether the current company has connected it. */
  connected(): boolean;
  /** Where the current company's settings for it come from: saved in the web UI, the server's environment, or nowhere yet. */
  source(): 'saved' | 'environment' | null;
  /** Null for one built in. For a package: the Nodstep version it was built for, and the SHA-256 of its code. */
  package: { nodstep: string; sha256: string } | null;
}

/** What a channel must have. Checked when it is installed, so a package missing a part is refused rather than failing later. */
const PARTS = ['workspace', 'setup', 'test', 'message', 'send', 'closeButtons', 'person'] as const;

const CHANNEL_ID = /^[a-z][a-z0-9-]{0,39}$/;
const installed = new Map<string, InstalledChannel>();

/**
 * Add a channel. Its settings are those saved in the web UI, or else those
 * `environment` gives, from the server's environment: only Slack has any.
 */
export function installChannel(
  module: ChannelModule,
  environment: () => Record<string, string> | null = () => null,
  pkg: InstalledChannel['package'] = null,
): InstalledChannel {
  if (!CHANNEL_ID.test(module.id)) throw new Error('A chat channel id is lower-case letters, digits and hyphens, starting with a letter. Not: ' + JSON.stringify(module.id) + '.');
  if (installed.has(module.id)) throw new Error('The chat channel "' + module.id + '" is installed twice.');
  if (typeof module.name !== 'string' || !module.name.trim() || module.name.length > 60) throw new Error('The chat channel "' + module.id + '" has no name.');
  const settings = () => channelSettings(module.id) ?? environment();
  const channel = module.create({
    settings,
    company: tenantKey,
    appUrl: (path) => config.APP_URL.replace(/\/$/, '') + path,
  });
  const missing = PARTS.filter((part) => typeof channel?.[part] !== 'function');
  if (missing.length || typeof channel.hooks !== 'object' || channel.hooks === null) {
    throw new Error('The chat channel "' + module.id + '" lacks ' + (missing.length ? missing.join(', ') : 'hooks') + '.');
  }
  const entry: InstalledChannel = {
    id: module.id,
    name: module.name,
    version: module.version,
    channel,
    settings,
    connected: () => settings() !== null,
    source: () => (channelSettings(module.id) ? 'saved' : environment() ? 'environment' : null),
    package: pkg,
  };
  installed.set(module.id, entry);
  return entry;
}

export const installedChannels = (): InstalledChannel[] => [...installed.values()];

export const channelById = (id: string): InstalledChannel | null => installed.get(id) ?? null;

/** The current company's chat channel: the one it has connected, or null. */
export const activeChannel = (): InstalledChannel | null => installedChannels().find((c) => c.connected()) ?? null;

/** Chat channels the current company has saved settings for that this installation no longer has: a package taken out of the image. */
export const missingChannels = (): string[] => savedChannelIds().filter((id) => !installed.has(id));

/** A chat channel's name, for showing where something happened: its id if it is no longer installed. */
export const channelName = (id: string): string => channelById(id)?.name ?? id;

// Built in. Its settings are saved in the web UI, or given in the server's environment as SLACK_*.
installChannel(slack, () => {
  const [botToken, signingSecret, teamId] = [environmentSetting('SLACK_BOT_TOKEN'), environmentSetting('SLACK_SIGNING_SECRET'), environmentSetting('SLACK_TEAM_ID')];
  return botToken && signingSecret && teamId ? { botToken, signingSecret, teamId, teamName: environmentSetting('SLACK_TEAM_NAME') ?? '' } : null;
});
