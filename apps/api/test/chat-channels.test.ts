/**
 * The chat channel interface: built-in channels use only the interface, and
 * the core's own handling of chat message ids and the registry.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ChannelModule } from '@nodstep/channel-sdk';
import { channelById, installChannel, installedChannels } from '../src/channels/registry';
import { chatMessageId, chatPlace, startingWith } from '../src/gateway/chat/ids';
import { CURRENT_VERSION } from '../src/version';

const CHANNELS = join(import.meta.dirname, '..', 'src', 'channels');

function filesIn(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesIn(path) : path.endsWith('.ts') ? [path] : [];
  });
}

describe('a built-in chat channel', () => {
  const folders = readdirSync(CHANNELS).filter((name) => statSync(join(CHANNELS, name)).isDirectory());

  it('is in its own folder under channels', () => {
    expect(folders).toContain('slack');
  });

  it('imports nothing from Nodstep but the channel interface, as a channel from elsewhere could not', () => {
    for (const folder of folders) {
      const root = join(CHANNELS, folder);
      for (const file of filesIn(root)) {
        const imports = [...readFileSync(file, 'utf8').matchAll(/(?:^|\n)\s*(?:import|export)[^'"]*?from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]!);
        for (const spec of imports) {
          const where = relative(CHANNELS, file) + ' imports ' + spec;
          if (spec.startsWith('.')) expect(resolve(file, '..', spec).startsWith(root), where).toBe(true);
          else expect(spec === '@nodstep/channel-sdk' || !spec.startsWith('@nodstep/'), where).toBe(true);
        }
      }
    }
  });
});

describe('the channel interface package', () => {
  it('carries the version of Nodstep it belongs to, which channels name as the one they were built for', () => {
    const sdk = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'packages', 'channel-sdk', 'package.json'), 'utf8')) as { version: string };
    expect(sdk.version).toBe(CURRENT_VERSION);
  });
});

describe('the registry', () => {
  const module = (id: string): ChannelModule => ({ id, name: 'Test', version: '1', create: () => ({}) as never });

  it('has Slack built in', () => {
    expect(installedChannels().map((c) => c.id)).toContain('slack');
    expect(channelById('slack')).toMatchObject({ id: 'slack', name: 'Slack' });
    expect(channelById('nothing')).toBeNull();
  });

  it('refuses an id that could be confused with another, or one already taken', () => {
    for (const id of ['', 'Slack', '1chat', 'chat.app', 'chat app', 'a'.repeat(41)]) {
      expect(() => installChannel(module(id), () => null), JSON.stringify(id)).toThrow(/lower-case/);
    }
    expect(() => installChannel(module('slack'), () => null)).toThrow(/twice/);
  });
});

describe('chat message ids', () => {
  it('say where a message is, and nothing else is taken for one', () => {
    const id = chatMessageId('slack', 'D123', '1700000001.000001');
    expect(id).toBe('slack.D123.1700000001.000001');
    expect(chatPlace(id)).toEqual({ channel: 'slack', conversation: 'D123', message: '1700000001.000001' });
    expect(chatPlace('<request-1@mail.acme.test>')).toBeNull();
    expect(chatPlace(null)).toBeNull();
  });

  it('match by prefix without reading the conversation id as a pattern', () => {
    expect(startingWith(chatMessageId('chat', 'oc_1%', ''))).toBe('chat.oc\\_1\\%.%');
  });
});
