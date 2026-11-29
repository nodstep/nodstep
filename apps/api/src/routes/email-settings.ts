import type { FastifyInstance } from 'fastify';
import type { EmailSettingsDto, MailTestResult } from '@nodstep/shared';
import { requireSystemAdmin } from '../auth/session';
import { clearEmailSettings, getEmailSettings, saveEmailSettings, testIncoming, testOutgoing } from '../services/email-settings';

/** The AI mailbox and who may write to it. System administration. */
export async function emailSettingsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/email-settings', async (req): Promise<EmailSettingsDto> => {
    await requireSystemAdmin(req);
    return getEmailSettings();
  });

  app.put('/api/email-settings', async (req): Promise<EmailSettingsDto> => {
    const auth = await requireSystemAdmin(req);
    return saveEmailSettings(auth.user, req.body);
  });

  /** Forget what was saved here and use the server's environment again. */
  app.delete('/api/email-settings', async (req): Promise<EmailSettingsDto> => {
    const auth = await requireSystemAdmin(req);
    return clearEmailSettings(auth.user);
  });

  /** Try the incoming server as typed, before saving. Reads nothing and changes nothing. */
  app.post('/api/email-settings/test-incoming', async (req): Promise<MailTestResult> => {
    await requireSystemAdmin(req);
    return testIncoming(req.body);
  });

  /** Send one test message to the admin through the outgoing server as typed, before saving. */
  app.post('/api/email-settings/test-outgoing', async (req): Promise<MailTestResult> => {
    const auth = await requireSystemAdmin(req);
    return testOutgoing(auth.user, req.body);
  });
}
