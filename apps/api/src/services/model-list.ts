/**
 * The list of models the providers offer, kept up to date: fetched when an
 * admin presses "Fetch models" or enters a key, and again once a day by the
 * worker. From it the pickers are filled, and the models in use that a
 * provider no longer offers are found, so an admin is warned before the
 * steps using them fail.
 *
 * Kept in its own row of the settings table, apart from the AI model
 * settings: it is what the providers say, not a choice anyone made.
 */
import { MODEL_PROVIDERS, isOffered, providerOfModel, tierOf, type FetchedModels, type ModelOption, type ModelProvider, type RetiredModel, type WorkflowDefinition } from '@nodstep/shared';
import { and, eq } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../db/client';
import { settings, workflows, workflowVersions } from '../db/schema';
import { connectionFor, currentDefaultModel, keyRefused, needsKey, tierModels, type Connection } from '../model';
import { fetchModels } from '../model/catalog';

const KEY = 'model_list';
/** How often the worker fetches the list again. */
export const REFRESH_MS = 24 * 60 * 60 * 1000;

export interface StoredModelList {
  /** The main models, for the pickers. */
  models: ModelOption[];
  /** Every model each provider listed the last time it was asked. */
  offered: Partial<Record<ModelProvider, string[]>>;
  /** When a provider last answered. */
  fetchedAt: string;
  /** When the providers were last asked, whether they answered or not. */
  checkedAt: string;
}

export async function readModelList(): Promise<StoredModelList | null> {
  const [row] = await db.select().from(settings).where(eq(settings.key, KEY));
  return row ? (row.value as StoredModelList) : null;
}

async function writeModelList(value: StoredModelList): Promise<void> {
  await db.insert(settings).values({ key: KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
}

/**
 * Ask each provider given for its models, and keep what they say. A
 * provider that does not answer keeps the models listed for it before.
 */
export async function refreshModelList(connections: Partial<Record<ModelProvider, Connection>>, now = new Date(), fetchFn?: typeof fetch): Promise<FetchedModels> {
  const result = await fetchModels(connections, fetchFn);
  const before = await readModelList();
  const answered = MODEL_PROVIDERS.filter((p) => result.offered[p]);
  const kept = (before?.models ?? []).filter((m) => !answered.includes(m.provider));
  await writeModelList({
    models: answered.length ? [...result.models, ...kept] : (before?.models ?? []),
    offered: { ...before?.offered, ...result.offered },
    fetchedAt: answered.length ? now.toISOString() : (before?.fetchedAt ?? ''),
    checkedAt: now.toISOString(),
  });
  return result;
}

/** The providers set up, with a key the provider has not refused. */
function workingConnections(): Partial<Record<ModelProvider, Connection>> {
  return Object.fromEntries(
    MODEL_PROVIDERS.flatMap((p) => {
      const connection = connectionFor(p);
      return connection && !keyRefused(connection.apiKey) ? [[p, connection]] : [];
    }),
  );
}

/** Fetch the list again when it is a day old. Run by the worker every minute; does nothing most of the time. */
export async function refreshModelListIfDue(now = new Date(), fetchFn?: typeof fetch): Promise<boolean> {
  if (!needsKey(config.MODEL_PROVIDER)) return false;
  const connections = workingConnections();
  if (!Object.keys(connections).length) return false;
  const list = await readModelList();
  if (list && now.getTime() - Date.parse(list.checkedAt) < REFRESH_MS) return false;
  await refreshModelList(connections, now, fetchFn);
  return true;
}

/**
 * The models in use that their provider no longer lists: the default, the
 * allocator's, the workflow builder's, the tiers', and those named by the
 * steps of workflows in use.
 * Only providers whose list is known are checked.
 */
export async function retiredModels(list: StoredModelList | null): Promise<RetiredModel[]> {
  if (!list || !needsKey(config.MODEL_PROVIDER)) return [];
  const uses = new Map<string, string[]>();
  const use = (model: string, what: string) => uses.set(model, [...(uses.get(model) ?? []), what]);
  use(currentDefaultModel(), 'the default model');
  if (config.ALLOCATOR_MODEL) use(config.ALLOCATOR_MODEL, 'the allocator');
  if (config.BUILDER_MODEL) use(config.BUILDER_MODEL, 'the workflow builder');
  tierModels().forEach((m, i) => m && use(m, 'tier ' + (i + 1)));
  const active = await db
    .select({ name: workflows.name, definition: workflowVersions.definition })
    .from(workflowVersions)
    .innerJoin(workflows, eq(workflows.id, workflowVersions.workflowId))
    .where(and(eq(workflowVersions.status, 'active'), eq(workflows.kind, 'template')));
  for (const w of active) {
    for (const node of (w.definition as WorkflowDefinition).nodes) {
      if (node.type === 'ai' && node.model && tierOf(node.model) === null) use(node.model, 'the step "' + node.name + '" of ' + w.name);
    }
  }
  const provider = config.MODEL_PROVIDER;
  return [...uses].flatMap(([model, usedBy]) => {
    const offered = list.offered[providerOfModel(model) ?? provider];
    return offered && !isOffered(model, offered) ? [{ model, usedBy }] : [];
  });
}
