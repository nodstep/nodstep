import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AiClassificationDto, ConnectorDto, MyConnectorDto } from '@nodstep/shared';
import { requireSystemAdmin, requireUser } from '../auth/session';
import { HttpError } from '../errors';
import { appUrl } from '../gateway/outbound';
import { requireAiModel, sharedModel } from '../model';
import { classifyActionsWithAi } from '../services/classify-actions';
import {
  beginConnectorSignIn,
  beginPersonSignIn,
  endPersonSignIn,
  finishConnectorSignIn,
  finishPersonSignIn,
  isPersonSignIn,
  OAUTH_CALLBACK_PATH,
} from '../services/connector-oauth';
import { classifyAction, createConnector, deleteConnector, listConnectors, myConnectors, removeUserKey, setFileParams, setUserKey, syncActions, updateConnector } from '../services/connectors';

const IdParam = z.object({ id: z.string().uuid() });
const UserKeyParams = z.object({ id: z.string().uuid(), userId: z.string().uuid() });

/** Connections to external systems, and the read or write class of their actions: system administration. */
export async function connectorRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/connectors', async (req): Promise<ConnectorDto[]> => {
    await requireSystemAdmin(req);
    return listConnectors();
  });

  app.post('/api/connectors', async (req, reply) => {
    const auth = await requireSystemAdmin(req);
    const id = await createConnector(auth.user, req.body);
    reply.code(201);
    return { id };
  });

  /** Change the address or actions, replace the credentials, or disable the connector. */
  app.patch('/api/connectors/:id', async (req) => {
    const auth = await requireSystemAdmin(req);
    await updateConnector(auth.user, IdParam.parse(req.params).id, req.body);
    return { ok: true };
  });

  /** Delete the connector and its actions. Refused while a workflow or an unfinished job uses them. */
  app.delete('/api/connectors/:id', async (req) => {
    const auth = await requireSystemAdmin(req);
    await deleteConnector(auth.user, IdParam.parse(req.params).id);
    return { ok: true };
  });

  /** Give a person their own key for this connector, or replace it. The value is never shown again. */
  app.put('/api/connectors/:id/user-keys/:userId', async (req) => {
    const auth = await requireSystemAdmin(req);
    const { id, userId } = UserKeyParams.parse(req.params);
    await setUserKey(auth.user, id, userId, req.body);
    return { ok: true };
  });

  /** Take a person's own key for this connector away. */
  app.delete('/api/connectors/:id/user-keys/:userId', async (req) => {
    const auth = await requireSystemAdmin(req);
    const { id, userId } = UserKeyParams.parse(req.params);
    await removeUserKey(auth.user, id, userId);
    return { ok: true };
  });

  /** Read the connector's actions again. */
  app.post('/api/connectors/:id/sync', async (req) => {
    const auth = await requireSystemAdmin(req);
    return syncActions(IdParam.parse(req.params).id, auth.user);
  });

  /** The address a sign-in service sends the browser back to: what an admin enters when registering Nodstep there by hand. */
  app.get('/api/connectors/oauth/return-address', async (req): Promise<{ url: string }> => {
    await requireSystemAdmin(req);
    return { url: appUrl(OAUTH_CALLBACK_PATH) };
  });

  /** Start signing in at an MCP server's own sign-in page. Answers with that page's address, for the browser to open. */
  app.post('/api/connectors/:id/sign-in', async (req): Promise<{ url: string }> => {
    await requireSystemAdmin(req);
    return { url: await beginConnectorSignIn(IdParam.parse(req.params).id) };
  });

  /**
   * The MCP server's sign-in page sends the browser back here. For the
   * connector's own sign-in the tokens are kept, the connector's actions are
   * read, and the admin lands on the Connectors page again; for a person's own
   * sign-in they land on their account page. Either way with a note saying how
   * it went.
   */
  app.get(OAUTH_CALLBACK_PATH, async (req, reply) => {
    const answer = z.object({ state: z.string().optional(), code: z.string().optional(), error: z.string().optional(), error_description: z.string().optional() }).parse(req.query);
    const personal = isPersonSignIn(answer.state);
    const back = (params: Record<string, string>) => reply.redirect((personal ? '/account?' : '/connectors?') + new URLSearchParams(params).toString());
    try {
      if (personal) {
        const connector = await finishPersonSignIn(requireUser(req).user, answer);
        return back({ signed_in: connector.name });
      }
      const auth = await requireSystemAdmin(req);
      const connector = await finishConnectorSignIn(auth.user, answer);
      await syncActions(connector.id, auth.user);
      return back({ signed_in: connector.name });
    } catch (err) {
      if (!(err instanceof HttpError)) req.log.error({ err }, 'A connector sign-in could not be finished');
      return back({ sign_in_failed: err instanceof HttpError ? err.message : 'The sign-in could not be finished. Try again.' });
    }
  });

  /* ---------- A person's own sign-ins, on their account page ---------- */

  /** The systems this person may sign in to themselves, and what Nodstep holds for them there. Never a key or token. */
  app.get('/api/me/connectors', async (req): Promise<MyConnectorDto[]> => myConnectors(requireUser(req).user.id));

  /** Start this person's own sign-in at the server's sign-in page. Answers with that page's address, for the browser to open. */
  app.post('/api/me/connectors/:id/sign-in', async (req): Promise<{ url: string }> => {
    const auth = requireUser(req);
    return { url: await beginPersonSignIn(auth.user, IdParam.parse(req.params).id) };
  });

  /** End this person's own sign-in. A key a system admin gave them stays. */
  app.delete('/api/me/connectors/:id/sign-in', async (req) => {
    const auth = requireUser(req);
    await endPersonSignIn(auth.user, IdParam.parse(req.params).id);
    return { ok: true };
  });

  /**
   * Let the AI classify the connector's unclassified actions from their descriptions.
   * The ones it cannot tell about stay unclassified, for a person.
   */
  app.post('/api/connectors/:id/classify', async (req): Promise<AiClassificationDto> => {
    const auth = await requireSystemAdmin(req);
    const { id } = IdParam.parse(req.params);
    requireAiModel();
    return classifyActionsWithAi(sharedModel(), auth.user, id);
  });

  /** Classify an imported action as read or write (until then it cannot be called), or say which of its parameters take a file. */
  app.patch('/api/actions/:id', async (req) => {
    const auth = await requireSystemAdmin(req);
    const body = z
      .object({ class: z.enum(['read', 'write']).optional(), fileParams: z.array(z.string().max(200)).max(20).optional() })
      .strict()
      .refine((b) => b.class !== undefined || b.fileParams !== undefined, 'Give "class" or "fileParams".')
      .parse(req.body);
    const id = IdParam.parse(req.params).id;
    if (body.class) await classifyAction(auth.user, id, body.class);
    if (body.fileParams) await setFileParams(auth.user, id, body.fileParams);
    return { ok: true };
  });
}
