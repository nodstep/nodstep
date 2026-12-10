import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit';
import { channelById } from '../channels/registry';
import { isTest } from '../config';
import { db } from '../db/client';
import { HttpError } from '../errors';
import { handleChatClick } from '../gateway/chat/clicks';
import { queueChatEvent } from '../gateway/chat/inbound';

const Name = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const HookParams = z.object({ id: Name, hook: Name });
const EventId = z.string().min(1).max(200);

/**
 * One delivery from a chat app. The channel checks that it really comes from
 * its chat app before anything in it is believed; what it asks for is then
 * done here, by the same services as everywhere else.
 */
async function hook(req: FastifyRequest, id: string, name: string): Promise<unknown> {
  const chat = channelById(id);
  const handler = chat && Object.hasOwn(chat.channel.hooks, name) ? chat.channel.hooks[name] : undefined;
  if (!chat || typeof handler !== 'function') throw new HttpError(404, 'Not found.');
  if (!chat.connected()) throw new HttpError(404, chat.name + ' is not connected.');

  // The signature covers the exact bytes the chat app sent, so the body is still text here.
  const result = await handler({ headers: req.headers, body: typeof req.body === 'string' ? req.body : '' });
  if ('refused' in result) {
    await audit(db, { actor: null, action: chat.id + '.refused', detail: { ...result.detail, reason: result.refused, path: req.url, from: req.ip } });
    throw new HttpError(401, result.message ?? 'Not from ' + chat.name + '.');
  }
  // Kept for the worker, and answered at once: chat apps wait only a few seconds.
  for (const item of result.queue ?? []) {
    if (EventId.safeParse(item.eventId).success && chat.channel.message(item.payload)) await queueChatEvent(chat.id, item.eventId, item.payload);
  }
  // Handled here and now: a click needs no AI, and the person is waiting.
  if (result.click) req.log.info(chat.name + ' click: ' + (await handleChatClick(chat, result.click)));
  return result.reply ?? '';
}

/** Where chat apps deliver to. No session: each request proves itself to its channel, with the chat app's signature. */
export async function channelRoutes(app: FastifyInstance): Promise<void> {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser(['application/json', 'application/x-www-form-urlencoded'], { parseAs: 'string' }, (_req, body, done) => done(null, body));
  const options = { config: { rateLimit: { max: isTest ? 10_000 : 600, timeWindow: '1 minute' } }, bodyLimit: 256 * 1024 };

  app.post('/api/channels/:id/hooks/:hook', options, async (req) => {
    const { id, hook: name } = HookParams.parse(req.params);
    return hook(req, id, name);
  });

  // The addresses Slack apps were set up with before there were chat channels.
  app.post('/api/slack/events', options, async (req) => hook(req, 'slack', 'events'));
  app.post('/api/slack/interactions', options, async (req) => hook(req, 'slack', 'interactions'));
}
