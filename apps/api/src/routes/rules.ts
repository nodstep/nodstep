import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { RuleDto } from '@nodstep/shared';
import { requireSystemAdmin } from '../auth/session';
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

/** Rules: proposals awaiting approval, and the active and retired rules. Only system admins add, change and approve them. */
export async function ruleRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/rules', async (req): Promise<RuleDto[]> => {
    // Rules, like workflows, are for system admins.
    await requireSystemAdmin(req);
    return listRules();
  });

  /** Create a hard rule. It is active at once: the person creating it must be able to approve it. */
  app.post('/api/rules', async (req, reply) => {
    const id = await createHardRule(await requireSystemAdmin(req), req.body);
    reply.code(201);
    return { id };
  });

  /** Write a soft rule directly, without waiting for the AI to ask. */
  app.post('/api/rules/soft', async (req, reply) => {
    const id = await createSoftRule(await requireSystemAdmin(req), req.body);
    reply.code(201);
    return { id };
  });

  /** Accept a proposed rule, optionally with edited wording or scope. */
  app.post('/api/rules/:id/approve', async (req) => {
    await approveRule(await requireSystemAdmin(req), IdParam.parse(req.params).id, req.body ?? {});
    return { ok: true };
  });

  app.post('/api/rules/:id/reject', async (req) => {
    await rejectRule(await requireSystemAdmin(req), IdParam.parse(req.params).id);
    return { ok: true };
  });

  /** Change an active rule: new wording for a soft rule, a new constraint for a hard one. */
  app.post('/api/rules/:id/versions', async (req) => {
    const body = z.object({ text: z.unknown().optional(), constraint: z.unknown().optional() }).parse(req.body);
    return { version: await reviseRule(await requireSystemAdmin(req), IdParam.parse(req.params).id, body) };
  });

  app.post('/api/rules/:id/retire', async (req) => {
    await retireRule(await requireSystemAdmin(req), IdParam.parse(req.params).id);
    return { ok: true };
  });
}
