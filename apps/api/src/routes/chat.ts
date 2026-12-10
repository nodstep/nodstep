import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ChatLinkOwnerDto, MyChatDto } from '@nodstep/shared';
import { requireSystemAdmin, requireUser } from '../auth/session';
import { activeChannel, type InstalledChannel } from '../channels/registry';
import { isTest } from '../config';
import { HttpError } from '../errors';
import { chatLinkOwner, linkChat, myChat, unlinkAllChats, unlinkChat } from '../services/chat-links';

const TokenBody = z.object({ token: z.string().min(1).max(200) });
const IdParam = z.object({ id: z.string().uuid() });
const limited = (max: number) => ({ config: { rateLimit: { max: isTest ? 10_000 : max, timeWindow: '1 minute' } } });

/** The chat app the company has connected. */
function connected(): InstalledChannel {
  const chat = activeChannel();
  if (!chat) throw new HttpError(404, 'Nodstep is not connected to a chat app.');
  return chat;
}

/** People's own links to their chat account. Where chat apps deliver to is in routes/channels.ts. */
export async function chatRoutes(app: FastifyInstance): Promise<void> {
  /** Your own chat account, in the chat app the company has connected. */
  app.get('/api/me/chat', async (req): Promise<MyChatDto> => myChat(activeChannel(), requireUser(req).user.id));

  /** Whose chat account the link from the bot would connect. Does not use the link up. */
  app.post('/api/me/chat/link/check', limited(20), async (req): Promise<ChatLinkOwnerDto> => {
    return chatLinkOwner(connected(), requireUser(req), TokenBody.parse(req.body).token);
  });

  app.post('/api/me/chat/link', limited(20), async (req): Promise<MyChatDto> => linkChat(connected(), requireUser(req), TokenBody.parse(req.body).token));

  app.delete('/api/me/chat', async (req): Promise<MyChatDto> => {
    const auth = requireUser(req);
    await unlinkChat(connected(), auth.user, auth.user.id);
    return myChat(activeChannel(), auth.user.id);
  });

  /** An admin removes someone's links in every chat app, for example when a phone is lost. */
  app.delete('/api/users/:id/chat', async (req) => {
    const auth = await requireSystemAdmin(req);
    await unlinkAllChats(auth.user, IdParam.parse(req.params).id);
    return { ok: true };
  });
}
