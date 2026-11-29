import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { TriggerDto } from '@nodstep/shared';
import { requireUser } from '../auth/session';
import { config, isTest } from '../config';
import { HttpError } from '../errors';
import { requireAnyWorkflowWork } from '../services/workflow-access';
import { createTrigger, deleteTrigger, fireNow, listTriggers, previewRuns, receiveEvent, updateTrigger } from '../services/triggers';

const IdParam = z.object({ id: z.string().uuid() });

/** Scheduled and system-event triggers. */
export async function triggerRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/workflows/:id/triggers', async (req): Promise<TriggerDto[]> => {
    const auth = requireUser(req);
    const { id } = IdParam.parse(req.params);
    await requireAnyWorkflowWork(auth, id, req.url);
    return listTriggers(id);
  });

  /** Set up a schedule or an event trigger for a workflow. Its jobs run as the person creating it. */
  app.post('/api/workflows/:id/triggers', async (req, reply) => {
    const created = await createTrigger(requireUser(req), IdParam.parse(req.params).id, req.body);
    reply.code(201);
    return created;
  });

  app.patch('/api/triggers/:id', async (req) => {
    await updateTrigger(requireUser(req), IdParam.parse(req.params).id, req.body);
    return { ok: true };
  });

  app.delete('/api/triggers/:id', async (req) => {
    await deleteTrigger(requireUser(req), IdParam.parse(req.params).id);
    return { ok: true };
  });

  /** Start the trigger's workflow now, to try it out. */
  app.post('/api/triggers/:id/fire', async (req) => {
    const job = await fireNow(requireUser(req), IdParam.parse(req.params).id);
    return { jobId: job.id, number: job.number };
  });

  /** The next run times of a schedule, for checking it before saving. */
  app.get('/api/schedule-preview', async (req) => {
    requireUser(req);
    const query = z.object({ cron: z.string().min(1).max(100), timezone: z.string().max(60).optional() }).parse(req.query);
    return { timezone: query.timezone || config.TIMEZONE, runs: previewRuns(query.cron, query.timezone || config.TIMEZONE) };
  });

  /**
   * Where a company system reports an event. It authenticates with the
   * trigger's token: `Authorization: Bearer <token>`. An `Idempotency-Key`
   * header makes a repeated delivery start only one job.
   */
  app.post(
    '/api/events/:id',
    { config: { rateLimit: { max: isTest ? 10_000 : 120, timeWindow: '1 minute' } }, bodyLimit: 256 * 1024 },
    async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const token = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
      const key = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].slice(0, 200) : undefined;
      const result = await receiveEvent(id, token, req.body ?? null, key);
      if (!result.started) return { started: false, reason: result.reason };
      reply.code(result.duplicate ? 200 : 202);
      return { started: true, duplicate: result.duplicate, job: 'JOB-' + result.job.number };
    },
  );
}
