/**
 * Connecting the company's chat app, set up in the web UI by a system admin.
 * Each channel says what its form asks for and checks what was typed with its
 * chat app; Nodstep stores it, with the fields the channel calls secret
 * encrypted, and decides everything else: who may change it, one chat app at
 * a time, and removing people's links when the settings point to another
 * workspace.
 */
import { ChannelSettingsSchema, type ChannelSettingsDto, type ChannelsDto, type ChannelSummaryDto, type ChannelTestResult } from '@nodstep/shared';
import type { SetupField } from '@nodstep/channel-sdk';
import { audit, type Actor } from '../audit';
import { channelPackages } from '../channels/packages';
import { activeChannel, channelById, installedChannels, missingChannels, type InstalledChannel } from '../channels/registry';
import { config } from '../config';
import { db } from '../db/client';
import { HttpError } from '../errors';
import { linkedCount, removeAllChatAccounts } from './chat-accounts';
import { encryptSecrets } from './secrets';
import { deleteSection, refreshSettings, writeSection, type StoredChannelSettings } from './settings-store';

/** A field's key, or a value a channel saves: letters and digits, never "secret", where the encrypted fields are kept. */
const KEY = /^[A-Za-z][A-Za-z0-9]{0,39}$/;

/** Whether chat apps, out on the internet, can reach this installation at its address. */
function publicAddress(): boolean {
  try {
    const url = new URL(config.APP_URL);
    const local = /^(localhost|.*\.localhost|.*\.local|.*\.test|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$)/.test(url.hostname);
    return url.protocol === 'https:' && !local;
  } catch {
    return false;
  }
}

function installed(id: string): InstalledChannel {
  const chat = channelById(id);
  if (!chat) throw new HttpError(404, 'This installation has no chat channel "' + id + '".');
  return chat;
}

/** The fields a channel's form asks for, as long as they are well formed. */
function fieldsOf(chat: InstalledChannel): SetupField[] {
  return chat.channel.setup({ connected: chat.connected(), publicAddress: publicAddress() }).fields.filter((f) => KEY.test(f.key) && f.key !== 'secret');
}

const summary = (chat: InstalledChannel): ChannelSummaryDto => ({ id: chat.id, name: chat.name, version: chat.version, connected: chat.connected(), package: chat.package });

export const listChannels = (): ChannelsDto => ({ channels: installedChannels().map(summary), problems: channelPackages().problems, notInstalled: missingChannels() });

/** The other chat app the company uses: one connected, or one it saved settings for that is no longer installed. */
function otherInUse(chat: InstalledChannel): { name: string; installed: boolean } | null {
  const other = activeChannel();
  if (other && other.id !== chat.id) return { name: other.name, installed: true };
  const missing = missingChannels().find((id) => id !== chat.id);
  return missing ? { name: missing, installed: false } : null;
}

/** A channel's settings in force, for its form. Secrets are never included. */
export async function getChannelSettings(id: string): Promise<ChannelSettingsDto> {
  const chat = installed(id);
  const setup = chat.channel.setup({ connected: chat.connected(), publicAddress: publicAddress() });
  const current = chat.channel.workspace();
  const settings = chat.settings();
  return {
    ...summary(chat),
    source: chat.source(),
    workspace: current?.name ?? null,
    linkedPeople: await linkedCount(chat.id),
    otherConnected: otherInUse(chat),
    publicAddress: publicAddress(),
    canStoreSecrets: Boolean(config.CONNECTOR_SECRET_KEY),
    setup: {
      about: setup.about,
      fields: fieldsOf(chat).map((f) => ({ key: f.key, label: f.label, secret: f.secret, required: f.required, placeholder: f.placeholder ?? null, hasValue: Boolean(settings?.[f.key]), value: f.secret ? null : (settings?.[f.key] ?? null) })),
      steps: setup.steps.map((s) => ({ text: s.text, copy: s.copy ?? null })),
      details: chat.connected() ? (setup.details ?? []) : [],
      notes: chat.connected() ? (setup.notes ?? []) : [],
      needsPublicAddress: setup.needsPublicAddress,
    },
  };
}

/**
 * What the form sends, merged with what is in force: a field left empty keeps
 * its value. Fields the channel does not ask for are refused.
 */
function merged(chat: InstalledChannel, body: unknown): { values: Record<string, string>; typed: string[] } {
  const input = ChannelSettingsSchema.parse(body);
  const fields = fieldsOf(chat);
  const unknown = Object.keys(input).filter((k) => !fields.some((f) => f.key === k));
  if (unknown.length) throw new HttpError(400, chat.name + ' has no setting ' + unknown.map((k) => '"' + k + '"').join(', ') + '.');
  const current = chat.settings() ?? {};
  const values: Record<string, string> = {};
  for (const f of fields) values[f.key] = input[f.key] || current[f.key] || '';
  return { values, typed: fields.filter((f) => input[f.key]).map((f) => f.key) };
}

/**
 * Save a channel's settings. They are tried with the chat app first, which
 * also says which workspace they connect to: only that workspace's messages
 * are accepted from then on.
 */
export async function saveChannelSettings(actor: Actor, id: string, body: unknown): Promise<ChannelSettingsDto> {
  const chat = installed(id);
  const other = otherInUse(chat);
  if (other?.installed) throw new HttpError(409, 'Nodstep is connected to ' + other.name + '. A company uses one chat app at a time: disconnect ' + other.name + ' first.');
  if (other) throw new HttpError(409, 'Settings are saved for the chat channel "' + other.name + '", which is no longer installed. A company uses one chat app at a time: remove its settings first.');
  if (!config.CONNECTOR_SECRET_KEY) throw new HttpError(400, 'The server has no encryption key, so these settings cannot be saved here yet.');

  const { values, typed } = merged(chat, body);
  const fields = fieldsOf(chat);
  const missing = fields.find((f) => f.required && !values[f.key]);
  if (missing) throw new HttpError(400, 'Give the ' + missing.label + '.');

  const tested = await chat.channel.test(values);
  if (!tested.ok) throw new HttpError(400, tested.error);
  const extra = Object.entries(tested.values ?? {}).filter(([k, v]) => KEY.test(k) && k !== 'secret' && typeof v === 'string' && !fields.some((f) => f.key === k));

  const secret = Object.fromEntries(fields.filter((f) => f.secret).map((f) => [f.key, values[f.key]!]));
  const stored: StoredChannelSettings = {
    ...Object.fromEntries(fields.filter((f) => !f.secret).map((f) => [f.key, values[f.key]!])),
    ...Object.fromEntries(extra),
    secret: encryptSecrets(secret),
  };
  const before = chat.channel.workspace();
  const movedFrom = before && before.id !== tested.workspace.id ? before.id : null;

  await db.transaction(async (tx) => {
    await writeSection(tx, `channel.${chat.id}`, stored);
    // Another workspace has other people in it: a link made in the old one says nothing about the new one.
    if (movedFrom) await removeAllChatAccounts(tx, chat.id);
    await audit(tx, {
      actor,
      action: 'settings.' + chat.id + '_changed',
      // What changed, never the secrets.
      detail: { workspaceId: tested.workspace.id, workspace: tested.workspace.name, changed: typed, ...(movedFrom ? { linksClearedFrom: movedFrom } : {}) },
    });
  });
  await refreshSettings();
  return getChannelSettings(chat.id);
}

/**
 * Disconnect a channel: forget its settings. People's links are kept for a
 * reconnection to the same workspace. Also for a channel no longer installed,
 * so its saved secrets can be removed. Returns its settings now, or null for one not installed.
 */
export async function clearChannelSettings(actor: Actor, id: string): Promise<ChannelSettingsDto | null> {
  const chat = channelById(id);
  if (!chat && !missingChannels().includes(id)) throw new HttpError(404, 'This installation has no chat channel "' + id + '".');
  await db.transaction(async (tx) => {
    await deleteSection(tx, `channel.${id}`);
    await audit(tx, { actor, action: 'settings.' + id + '_cleared' });
  });
  await refreshSettings();
  return chat ? getChannelSettings(id) : null;
}

/** Try settings as typed in the form with the chat app. Changes nothing. */
export async function testChannelSettings(id: string, body: unknown): Promise<ChannelTestResult> {
  const chat = installed(id);
  const tested = await chat.channel.test(merged(chat, body).values);
  return tested.ok ? { ok: true, detail: tested.detail } : { ok: false, error: tested.error };
}
