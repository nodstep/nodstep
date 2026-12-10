/**
 * The company's chat app, such as Slack, as a second way to reach Nodstep
 * besides email. A system admin connects one in the web UI; each person then
 * links their own account there to their Nodstep account.
 */
import { z } from 'zod';

/** What a system admin typed into a chat channel's settings form. A field left out keeps what is stored. */
export const ChannelSettingsSchema = z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,39}$/), z.string().trim().max(2000)).refine((v) => Object.keys(v).length <= 20, 'Too many fields.');
export type ChannelSettingsInput = z.input<typeof ChannelSettingsSchema>;

/** A chat channel this installation has, as the Settings page lists them. */
export interface ChannelSummaryDto {
  id: string;
  name: string;
  version: string;
  connected: boolean;
}

/** One chat channel's settings, for its form. Secrets are never included. */
export interface ChannelSettingsDto extends ChannelSummaryDto {
  /** Where the values in force come from: saved here, the server's environment, or nowhere yet. */
  source: 'saved' | 'environment' | null;
  /** The connected workspace's name. */
  workspace: string | null;
  /** How many people have linked their account in this chat app. */
  linkedPeople: number;
  /** The other chat channel the company has connected, if any: only one at a time. */
  otherConnected: string | null;
  /** False: this address cannot be reached from the internet. */
  publicAddress: boolean;
  /** False: the server has no encryption key, so secrets cannot be saved here yet. */
  canStoreSecrets: boolean;
  /** How it is set up, from the channel itself. All plain text. */
  setup: {
    about: string;
    /** `value`: what a field that is not secret holds now. Never given for a secret one. */
    fields: { key: string; label: string; secret: boolean; required: boolean; placeholder: string | null; hasValue: boolean; value: string | null }[];
    steps: { text: string; copy: { label: string; value: string } | null }[];
    details: { label: string; value: string }[];
    notes: string[];
    needsPublicAddress: boolean;
  };
}

export type ChannelTestResult = { ok: true; detail: string } | { ok: false; error: string };

/** A person's own chat account, shown on their account page. */
export interface MyChatDto {
  /** The chat app the company has connected, or null for none. */
  channel: { id: string; name: string } | null;
  /** The workspace's name, when connected. */
  workspace: string | null;
  /** Their name in the chat app, when linked. */
  linkedAs: string | null;
}

/** Whose chat account a link from the bot would connect, shown before confirming. */
export interface ChatLinkOwnerDto {
  name: string;
  workspace: string | null;
}
