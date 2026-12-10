import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ChannelSettingsDto, ChannelsDto, ChannelTestResult } from '@nodstep/shared';
import { requireSystemAdmin } from '../auth/session';
import { isTest } from '../config';
import { clearChannelSettings, getChannelSettings, listChannels, saveChannelSettings, testChannelSettings } from '../services/channel-settings';

const IdParam = z.object({ id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/) });

/** Connecting the company's chat app. System administration. */
export async function channelSettingsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/channels', async (req): Promise<ChannelsDto> => {
    await requireSystemAdmin(req);
    return listChannels();
  });

  app.get('/api/channel-settings/:id', async (req): Promise<ChannelSettingsDto> => {
    await requireSystemAdmin(req);
    return getChannelSettings(IdParam.parse(req.params).id);
  });

  app.put('/api/channel-settings/:id', async (req): Promise<ChannelSettingsDto> => {
    const auth = await requireSystemAdmin(req);
    return saveChannelSettings(auth.user, IdParam.parse(req.params).id, req.body);
  });

  /** Disconnect the chat app, or forget the settings of one no longer installed. */
  app.delete('/api/channel-settings/:id', async (req): Promise<ChannelSettingsDto | null> => {
    const auth = await requireSystemAdmin(req);
    return clearChannelSettings(auth.user, IdParam.parse(req.params).id);
  });

  /** Try settings with the chat app, before saving. */
  app.post('/api/channel-settings/:id/test', { config: { rateLimit: { max: isTest ? 10_000 : 10, timeWindow: '1 minute' } } }, async (req): Promise<ChannelTestResult> => {
    await requireSystemAdmin(req);
    return testChannelSettings(IdParam.parse(req.params).id, req.body);
  });
}
