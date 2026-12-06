import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { MODEL_TIERS, type AiModelsDto, type FetchedModels, type MyNotificationsDto, type ModelTestResults, type SettingsDto, type UpdateStatusDto } from '@nodstep/shared';
import { requireSystemAdmin, requireUser } from '../auth/session';
import { availableProviders, currentDefaultModel, tierModels } from '../model';
import { currentModelList, fetchModelList, getSettings, resetSection, saveCreatorSettings, saveFileSettings, saveGeneral, saveModel, saveUpdateSettings, testModel } from '../services/settings';
import { myNotifications, saveCompanyNotifications, saveMyNotifications } from '../services/notifications';
import { updateStatus } from '../services/updates';

const SectionParam = z.object({ section: z.enum(['general', 'model', 'files', 'creator', 'updates', 'notifications']) });

/** The address the admin's browser is at, as the browser itself reports it. */
const originOf = (req: FastifyRequest): string | undefined => (typeof req.headers.origin === 'string' ? req.headers.origin : undefined);

/** Everything a system admin sets up in the web UI. Email has its own routes. */
export async function settingsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/settings', async (req): Promise<SettingsDto> => (await requireSystemAdmin(req), getSettings()));
  // For a system admin choosing the model of a workflow step: which models can be called. No keys, only whether they are set.
  app.get('/api/ai-models', async (req): Promise<AiModelsDto> => {
    await requireSystemAdmin(req);
    const models = await currentModelList();
    // Without what follows in brackets, such as "(most capable)".
    const nameOf = (id: string) => models.find((m) => m.id === id)?.label.replace(/ \(.*\)$/, '') ?? id;
    const defaultModel = currentDefaultModel();
    const tiers = tierModels();
    return {
      defaultModel,
      defaultLabel: nameOf(defaultModel),
      available: availableProviders(),
      tiers: MODEL_TIERS.map((tier) => {
        const model = tiers[tier - 1] || defaultModel;
        return { tier, model, label: nameOf(model) };
      }),
    };
  });

  app.put('/api/settings/general', async (req): Promise<SettingsDto> => {
    const auth = await requireSystemAdmin(req);
    await saveGeneral(auth.user, req.body, originOf(req));
    return getSettings();
  });

  app.put('/api/settings/files', async (req): Promise<SettingsDto> => {
    const auth = await requireSystemAdmin(req);
    await saveFileSettings(auth.user, req.body);
    return getSettings();
  });

  app.put('/api/settings/creator', async (req): Promise<SettingsDto> => {
    const auth = await requireSystemAdmin(req);
    await saveCreatorSettings(auth.user, req.body);
    return getSettings();
  });

  app.put('/api/settings/notifications', async (req): Promise<SettingsDto> => {
    const auth = await requireSystemAdmin(req);
    await saveCompanyNotifications(auth.user, req.body);
    return getSettings();
  });

  /** Where the signed-in person is told of each notification: as a system admin set it for everyone, or as they chose. */
  app.get('/api/me/notifications', async (req): Promise<MyNotificationsDto> => myNotifications(requireUser(req)));
  app.put('/api/me/notifications', async (req): Promise<MyNotificationsDto> => saveMyNotifications(requireUser(req), req.body));

  app.put('/api/settings/updates', async (req): Promise<SettingsDto> => {
    const auth = await requireSystemAdmin(req);
    await saveUpdateSettings(auth.user, req.body);
    return getSettings();
  });

  /** The version this server runs, and whether a newer one has been released. */
  app.get('/api/updates', async (req): Promise<UpdateStatusDto> => (await requireSystemAdmin(req), updateStatus()));

  app.put('/api/settings/model', async (req): Promise<SettingsDto> => {
    const auth = await requireSystemAdmin(req);
    await saveModel(auth.user, req.body);
    return getSettings();
  });

  /** Ask the model one small question with what is typed, before saving. Costs a fraction of a cent. */
  app.post('/api/settings/model/test', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req): Promise<ModelTestResults> => {
    await requireSystemAdmin(req);
    return testModel(req.body);
  });

  /** Ask the providers for their latest main models, with the keys typed or saved. Saved only with the form. */
  app.post('/api/settings/model/fetch', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req): Promise<FetchedModels> => {
    await requireSystemAdmin(req);
    return fetchModelList(req.body);
  });

  /** Forget what was saved for a group: its starting values apply again and its stored secret is gone. */
  app.delete('/api/settings/:section', async (req): Promise<SettingsDto> => {
    const auth = await requireSystemAdmin(req);
    await resetSection(auth.user, SectionParam.parse(req.params).section);
    return getSettings();
  });
}
