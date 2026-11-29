/**
 * The list of models offered in the pickers, fetched from the providers
 * themselves, so that new models can be chosen as soon as they come out and
 * retired ones drop off the list. Only the main models are kept: the newest
 * of each family (for example the newest Claude Sonnet, the newest GPT Sol),
 * not dated snapshots, older generations, or models for audio, images or
 * embeddings, which an AI step cannot use.
 */
import type { FetchedModels, ModelOption, ModelProvider } from '@nodstep/shared';

type Fetch = typeof fetch;

/** What a provider listed: the main models, and every id it named. */
interface Listing {
  models: Listed[];
  offered: string[];
}

interface Listed extends ModelOption {
  family: string;
  /** Seconds since 1970, for picking the newest of a family. */
  created: number;
}

const ANTHROPIC_FAMILY = /^claude-(?:[\d-]*?-)?([a-z]+)(?:-|$)/;
/** Kinds of OpenAI model an AI step cannot use, or dated copies of one that can. */
const OPENAI_SKIP = /(audio|realtime|transcribe|tts|image|dall-e|embedding|search|moderation|instruct|computer-use|codex|deep-research|-\d{4}-\d{2}-\d{2}$|-\d{4}$|preview|chat-latest)/;

/** Claude models: the list names each one for people. */
async function anthropicModels(apiKey: string, fetchFn: Fetch): Promise<Listing> {
  const res = await fetchFn('https://api.anthropic.com/v1/models?limit=1000', {
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(await failure(res));
  const body = (await res.json()) as { data?: { id: string; display_name?: string; created_at?: string }[] };
  const data = body.data ?? [];
  const models = data.flatMap((m) => {
    const family = ANTHROPIC_FAMILY.exec(m.id)?.[1];
    if (!family) return [];
    return [{ id: m.id, label: m.display_name || m.id, provider: 'anthropic' as const, family, created: Date.parse(m.created_at ?? '') / 1000 || 0 }];
  });
  return { models, offered: data.map((m) => m.id) };
}

/** "gpt-6.2-astra" as "GPT-6.2 Astra", "o3-pro" as "o3 Pro". */
function openaiLabel(id: string): string {
  const [first, ...rest] = id.split('-');
  const name = /^\d/.test(rest[0] ?? '') ? first!.toUpperCase() + '-' + rest.shift() : first!.replace(/^gpt$/, 'GPT');
  return [name, ...rest.map((w) => w.charAt(0).toUpperCase() + w.slice(1))].join(' ');
}

/** GPT and o-series models for text. The list also has every other kind of OpenAI model, which are left out. */
async function openaiModels(apiKey: string, fetchFn: Fetch): Promise<Listing> {
  const res = await fetchFn('https://api.openai.com/v1/models', { headers: { authorization: 'Bearer ' + apiKey }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(await failure(res));
  const body = (await res.json()) as { data?: { id: string; created?: number }[] };
  const data = body.data ?? [];
  const models = data.flatMap((m) => {
    if (OPENAI_SKIP.test(m.id)) return [];
    // gpt-6.2-astra: family "gpt astra". o3-pro: family "o pro". gpt-5.5: family "gpt".
    const match = /^(gpt|o)-?(\d+(?:\.\d+)?)(?:-(.+))?$/.exec(m.id);
    if (!match) return [];
    return [{ id: m.id, label: openaiLabel(m.id), provider: 'openai' as const, family: match[1] + ' ' + (match[3] ?? ''), created: m.created ?? 0 }];
  });
  return { models, offered: data.map((m) => m.id) };
}

async function failure(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  let message = '';
  try {
    message = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? '';
  } catch {
    // Not JSON: the status says enough.
  }
  if (res.status === 401 || res.status === 403) return 'The provider refused the API key.';
  return 'The provider answered ' + res.status + (message ? ': ' + message : '.');
}

/** The newest model of each family, newest first. */
function newestOfEachFamily(models: Listed[]): ModelOption[] {
  const newest = new Map<string, Listed>();
  for (const m of models) {
    const seen = newest.get(m.family);
    if (!seen || m.created > seen.created || (m.created === seen.created && m.id > seen.id)) newest.set(m.family, m);
  }
  return [...newest.values()].sort((a, b) => b.created - a.created || a.id.localeCompare(b.id)).map(({ id, label, provider }) => ({ id, label, provider }));
}

const LISTERS: Record<ModelProvider, (apiKey: string, fetchFn: Fetch) => Promise<Listing>> = { anthropic: anthropicModels, openai: openaiModels };

/** Ask each provider that has a key for its models. A provider that cannot be asked is reported, and the others are still listed. */
export async function fetchModels(keys: Partial<Record<ModelProvider, string>>, fetchFn: Fetch = fetch): Promise<FetchedModels> {
  const result: FetchedModels = { models: [], offered: {}, errors: [] };
  const providers = (Object.keys(LISTERS) as ModelProvider[]).filter((p) => keys[p]);
  const lists = await Promise.all(
    providers.map((p) =>
      LISTERS[p](keys[p]!, fetchFn).then(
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
