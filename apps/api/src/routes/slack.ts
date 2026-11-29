import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { MySlackDto, SlackLinkOwnerDto } from '@nodstep/shared';
import { audit } from '../audit';
import { requireSystemAdmin, requireUser } from '../auth/session';
import { config, isTest } from '../config';
import { db } from '../db/client';
import { HttpError } from '../errors';
import { queueSlackEvent } from '../gateway/slack/inbound';
import { handleSlackClick } from '../gateway/slack/interactions';
import { checkSlackSignature, directMessage } from '../gateway/slack/verify';
import { linkSlack, mySlack, slackLinkOwner, unlinkSlack } from '../services/slack-links';

const TokenBody = z.object({ token: z.string().min(1).max(200) });
const IdParam = z.object({ id: z.string().uuid() });
const limited = (max: number) => ({ config: { rateLimit: { max: isTest ? 10_000 : max, timeWindow: '1 minute' } } });

/**
 * Refuse anything that Slack did not sign with this company's signing
 * secret. Returns the body as text, exactly as it was signed.
 */
async function fromSlack(req: FastifyRequest): Promise<string> {
  const secret = config.SLACK_SIGNING_SECRET;
  if (!secret) throw new HttpError(404, 'Slack is not connected.');
  const raw = typeof req.body === 'string' ? req.body : '';
  const check = checkSlackSignature(secret, req.headers, raw);
  if (!check.ok) {
    await audit(db, { actor: null, action: 'slack.refused', detail: { reason: check.reason, path: req.url, from: req.ip } });
    throw new HttpError(401, 'Not from Slack.');
  }
  return raw;
}

/** Where Slack delivers to. No session: each request proves itself with Slack's signature. */
async function slackWebhooks(app: FastifyInstance): Promise<void> {
  // The signature covers the exact bytes Slack sent, so here the body is kept as text and parsed only after the check.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser(['application/json', 'application/x-www-form-urlencoded'], { parseAs: 'string' }, (_req, body, done) => done(null, body));
  const options = { ...limited(600), bodyLimit: 256 * 1024 };

  /** Messages people send the bot. Kept for the worker and answered at once: Slack waits three seconds. */
  app.post('/api/slack/events', options, async (req) => {
    const raw = await fromSlack(req);
    const body = z
      .object({ type: z.string(), challenge: z.string().optional(), team_id: z.string().optional(), event_id: z.string().max(200).optional(), event: z.unknown().optional() })
      .parse(JSON.parse(raw));
    // Slack asks this once, when the address is entered in the app's settings.
    if (body.type === 'url_verification') return { challenge: body.challenge ?? '' };
    if (body.team_id !== config.SLACK_TEAM_ID) {
      await audit(db, { actor: null, action: 'slack.refused', detail: { reason: 'another workspace', teamId: body.team_id ?? null } });
      throw new HttpError(401, 'Not from this company\'s Slack workspace.');
    }
    // Only direct messages typed by a person are kept. Slack is told "received" for the rest, or it would send them again.
    if (body.type === 'event_callback' && body.event_id && directMessage(body.event)) await queueSlackEvent(body.event_id, body.event);
    return { ok: true };
  });

  /** Button clicks. Handled here and now: they need no AI, and the person is waiting. */
  app.post('/api/slack/interactions', options, async (req) => {
    const raw = await fromSlack(req);
    let payload: unknown = null;
    try {
      payload = JSON.parse(new URLSearchParams(raw).get('payload') ?? 'null');
    } catch {
      // Not a click as Slack sends them: nothing to do.
    }
    const outcome = await handleSlackClick(payload);
    req.log.info('Slack click: ' + outcome);
    return '';
  });
}

export async function slackRoutes(app: FastifyInstance): Promise<void> {
  await app.register(slackWebhooks);

  /** Your own Slack link. */
  app.get('/api/me/slack', async (req): Promise<MySlackDto> => mySlack(requireUser(req).user.id));

  /** Whose Slack account the link from the bot would connect. Does not use the link up. */
  app.post('/api/me/slack/link/check', limited(20), async (req): Promise<SlackLinkOwnerDto> => {
    return slackLinkOwner(requireUser(req), TokenBody.parse(req.body).token);
  });

  app.post('/api/me/slack/link', limited(20), async (req): Promise<MySlackDto> => linkSlack(requireUser(req), TokenBody.parse(req.body).token));

  app.delete('/api/me/slack', async (req): Promise<MySlackDto> => {
    const auth = requireUser(req);
    await unlinkSlack(auth.user, auth.user.id);
    return mySlack(auth.user.id);
  });

  /** An admin removes someone's Slack link, for example when a phone is lost. */
  app.delete('/api/users/:id/slack', async (req) => {
    const auth = await requireSystemAdmin(req);
    await unlinkSlack(auth.user, IdParam.parse(req.params).id);
    return { ok: true };
  });
}
