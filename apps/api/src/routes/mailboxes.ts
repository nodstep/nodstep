import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { MailboxDto, MailboxOptionDto } from '@nodstep/shared';
import { requireSystemAdmin } from '../auth/session';
import { checkMailbox, createMailbox, deleteMailbox, listMailboxes, mailboxOptions, updateMailbox } from '../services/mailboxes';

const IdParam = z.object({ id: z.string().uuid() });

/**
 * Shared mailboxes. Connecting one is system administration. Deciding which
 * workflow its mail starts is done with a trigger, by a person who may edit
 * workflows.
 */
export async function mailboxRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/mailboxes', async (req): Promise<MailboxDto[]> => {
    await requireSystemAdmin(req);
    return listMailboxes();
  });

  app.post('/api/mailboxes', async (req, reply) => {
    const auth = await requireSystemAdmin(req);
    const id = await createMailbox(auth.user, req.body);
    reply.code(201);
    return { id };
  });

  /** Change the connection, replace the password, or disable the mailbox. */
  app.patch('/api/mailboxes/:id', async (req) => {
    const auth = await requireSystemAdmin(req);
    await updateMailbox(auth.user, IdParam.parse(req.params).id, req.body);
    return { ok: true };
  });

  app.delete('/api/mailboxes/:id', async (req) => {
    const auth = await requireSystemAdmin(req);
    await deleteMailbox(auth.user, IdParam.parse(req.params).id);
    return { ok: true };
  });

  /** Try the connection. Reads nothing and changes nothing. */
  app.post('/api/mailboxes/:id/test', async (req) => {
    await requireSystemAdmin(req);
    return checkMailbox(IdParam.parse(req.params).id);
  });

  /** The mailboxes a trigger can read: names and addresses only. */
  app.get('/api/mailbox-options', async (req): Promise<MailboxOptionDto[]> => {
    // Only system admins set up triggers.
    await requireSystemAdmin(req);
    return mailboxOptions();
  });
}
