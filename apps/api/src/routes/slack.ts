import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { MySlackDto, SlackLinkOwnerDto } from '@nodstep/shared';
import { requireSystemAdmin, requireUser } from '../auth/session';
import { channelById } from '../channels/registry';
import { isTest } from '../config';
import { chatLinkOwner, linkChat, myChat, unlinkChat } from '../services/chat-links';

const TokenBody = z.object({ token: z.string().min(1).max(200) });
const IdParam = z.object({ id: z.string().uuid() });
const limited = (max: number) => ({ config: { rateLimit: { max: isTest ? 10_000 : max, timeWindow: '1 minute' } } });

/** Slack is built in, so always installed. */
const slack = () => channelById('slack')!;

/** People's own Slack links. Where Slack delivers to is in routes/channels.ts. */
export async function slackRoutes(app: FastifyInstance): Promise<void> {
  /** Your own Slack link. */
  app.get('/api/me/slack', async (req): Promise<MySlackDto> => myChat(slack(), requireUser(req).user.id));

  /** Whose Slack account the link from the bot would connect. Does not use the link up. */
  app.post('/api/me/slack/link/check', limited(20), async (req): Promise<SlackLinkOwnerDto> => {
    return chatLinkOwner(slack(), requireUser(req), TokenBody.parse(req.body).token);
  });

  app.post('/api/me/slack/link', limited(20), async (req): Promise<MySlackDto> => linkChat(slack(), requireUser(req), TokenBody.parse(req.body).token));

  app.delete('/api/me/slack', async (req): Promise<MySlackDto> => {
    const auth = requireUser(req);
    await unlinkChat(slack(), auth.user, auth.user.id);
    return myChat(slack(), auth.user.id);
  });

  /** An admin removes someone's Slack link, for example when a phone is lost. */
  app.delete('/api/users/:id/slack', async (req) => {
    const auth = await requireSystemAdmin(req);
    await unlinkChat(slack(), auth.user, IdParam.parse(req.params).id);
    return { ok: true };
  });
}
