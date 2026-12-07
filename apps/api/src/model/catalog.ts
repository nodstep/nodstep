/**
 * The list of models offered in the pickers, fetched from the providers
 * themselves, so that new models can be chosen as soon as they come out and
 * retired ones drop off the list. Only the main models are kept: the newest
 * of each family (for example the newest Claude Sonnet, the newest GPT Sol),
 * not dated snapshots, older generations, or models for audio, images or
 * embeddings, which an AI step cannot use.
 */
import { MODEL_PROVIDERS, type FetchedModels, type ModelOption, type ModelProvider } from '@nodstep/shared';
import { guardedFetch } from '../services/guarded-fetch';
import type { Listed } from './listing';
import { PROVIDER_BACKENDS, type Connection } from './providers';

type Fetch = typeof fetch;

/** The newest model of each family, newest first. */
function newestOfEachFamily(models: Listed[]): ModelOption[] {
  const newest = new Map<string, Listed>();
  for (const m of models) {
    const seen = newest.get(m.family);
    if (!seen || m.created > seen.created || (m.created === seen.created && m.id > seen.id)) newest.set(m.family, m);
  }
  return [...newest.values()].sort((a, b) => b.created - a.created || a.id.localeCompare(b.id)).map(({ id, label, provider }) => ({ id, label, provider }));
}

/** Ask each provider given for its models. A provider that cannot be asked is reported, and the others are still listed. */
export async function fetchModels(connections: Partial<Record<ModelProvider, Connection>>, fetchFn: Fetch = guardedFetch as Fetch): Promise<FetchedModels> {
  const result: FetchedModels = { models: [], offered: {}, errors: [] };
  const providers = MODEL_PROVIDERS.filter((p) => connections[p]);
  const lists = await Promise.all(
    providers.map((p) =>
      PROVIDER_BACKENDS[p].listModels(connections[p]!, fetchFn).then(
        (listing) => ({ p, listing }),
        (err: unknown) => ({ p, error: err instanceof Error && err.name !== 'TimeoutError' ? err.message : 'The provider could not be reached.' }),
      ),
    ),
  );
  for (const list of lists) {
    if ('error' in list) result.errors.push({ provider: list.p, error: list.error });
    else {
      result.models.push(...newestOfEachFamily(list.listing.models));
      result.offered[list.p] = list.listing.offered;
    }
  }
  return result;
}
