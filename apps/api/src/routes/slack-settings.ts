import type { FastifyInstance } from 'fastify';
import type { SlackSettingsDto, SlackTestResult } from '@nodstep/shared';
import { requireSystemAdmin } from '../auth/session';
import { isTest } from '../config';
import { clearSlackSettings, getSlackSettings, saveSlackSettings, testSlackSettings } from '../services/slack-settings';

/** The company's Slack connection. System administration. */
export async function slackSettingsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/slack-settings', async (req): Promise<SlackSettingsDto> => {
    await requireSystemAdmin(req);
    return getSlackSettings();
  });

  app.put('/api/slack-settings', async (req): Promise<SlackSettingsDto> => {
    const auth = await requireSystemAdmin(req);
    return saveSlackSettings(auth.user, req.body);
  });

  /** Disconnect Slack. */
  app.delete('/api/slack-settings', async (req): Promise<SlackSettingsDto> => {
    const auth = await requireSystemAdmin(req);
    return clearSlackSettings(auth.user);
  });

  /** Ask Slack whose token this is, before saving. */
  app.post('/api/slack-settings/test', { config: { rateLimit: { max: isTest ? 10_000 : 10, timeWindow: '1 minute' } } }, async (req): Promise<SlackTestResult> => {
    await requireSystemAdmin(req);
    return testSlackSettings(req.body);
  });
}
