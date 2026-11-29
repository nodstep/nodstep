import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { mayWorkOnWorkflows, type RuleDto } from '@nodstep/shared';
import { requireUser } from '../auth/session';
import { HttpError } from '../errors';
import {
  approveRule,
  createHardRule,
  createSoftRule,
  listRules,
  rejectRule,
  retireRule,
  reviseRule,
} from '../services/rules';

const IdParam = z.object({ id: z.string().uuid() });

/** Rules: proposals awaiting approval, and the active and retired rules. */
export async function ruleRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/rules', async (req): Promise<RuleDto[]> => {
    const auth = requireUser(req);
    if (auth.permissions.rules.approve.length === 0 && !mayWorkOnWorkflows(auth.permissions)) {
      throw new HttpError(403, 'None of your groups may view rules.');
    }
    return listRules();
  });

  /** Create a hard rule. It is active at once: the person creating it must be able to approve it. */
  app.post('/api/rules', async (req, reply) => {
    const id = await createHardRule(requireUser(req), req.body);
    reply.code(201);
    return { id };
  });

  /** Write a soft rule directly, without waiting for the AI to ask. */
  app.post('/api/rules/soft', async (req, reply) => {
    const id = await createSoftRule(requireUser(req), req.body);
    reply.code(201);
    return { id };
  });

  /** Accept a proposed rule, optionally with edited wording or scope. */
  app.post('/api/rules/:id/approve', async (req) => {
    await approveRule(requireUser(req), IdParam.parse(req.params).id, req.body ?? {});
    return { ok: true };
  });

  app.post('/api/rules/:id/reject', async (req) => {
    await rejectRule(requireUser(req), IdParam.parse(req.params).id);
    return { ok: true };
  });

  /** Change an active rule: new wording for a soft rule, a new constraint for a hard one. */
  app.post('/api/rules/:id/versions', async (req) => {
    const body = z.object({ text: z.unknown().optional(), constraint: z.unknown().optional() }).parse(req.body);
    return { version: await reviseRule(requireUser(req), IdParam.parse(req.params).id, body) };
  });

  app.post('/api/rules/:id/retire', async (req) => {
    await retireRule(requireUser(req), IdParam.parse(req.params).id);
    return { ok: true };
  });
}
