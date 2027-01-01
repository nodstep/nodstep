import {
  DEFAULT_MODELS,
  isModelProvider,
  isServerProvider,
  MODEL_PROVIDERS,
  MODEL_TIERS,
  PROVIDERS,
  providerOfModel,
  providerReady,
  SERVER_PROVIDERS,
  tierOf,
  whatToGive,
  type ModelProvider,
} from '@nodstep/shared';
import { config } from '../config';
import { HttpError } from '../errors';
import { tenantKey } from '../tenancy';
import type { CompleteRequest, CompleteResult, ModelAdapter } from './adapter';
import { AI_KEY_REFUSED, ModelError, NO_AI_MODEL } from './adapter';
import { keyRefused } from './key-check';
import { MockAdapter } from './mock';
import { PROVIDER_BACKENDS, type AdapterOptions, type Connection } from './providers';

export * from './adapter';
export { AnthropicAdapter } from './anthropic';
export { GeminiAdapter } from './gemini';
export { MockAdapter } from './mock';
export { OpenAIAdapter } from './openai';
export { keyRefused } from './key-check';
export { PROVIDER_BACKENDS, type AdapterOptions, type Connection, type ProviderBackend } from './providers';
export { CompatibleAdapter } from './compatible';
export { XaiAdapter } from './xai';

/**
 * What an adapter was built from. When the model settings change, in the
 * environment or in the web UI, the key changes and a new adapter is built.
 */
export const modelSettingsKey = (): string =>
  [
    tenantKey(),
    config.MODEL_PROVIDER,
    config.DEFAULT_MODEL ?? '',
    config.MODEL_TIERS ?? '',
    config.ANTHROPIC_REFUSAL_FALLBACK,
    ...MODEL_PROVIDERS.map((p) => config[PROVIDERS[p].keySetting] ?? ''),
    ...SERVER_PROVIDERS.map((p) => config[PROVIDERS[p].server.setting] ?? ''),
  ].join('\n');

/** Whether the provider is a real one, called with an API key (the mock one used for tests is not). */
export const needsKey = (provider: string): provider is ModelProvider => isModelProvider(provider);

/** The model in force: the one named in the settings, else the provider's default. */
export const currentDefaultModel = (): string =>
  config.DEFAULT_MODEL || (needsKey(config.MODEL_PROVIDER) ? DEFAULT_MODELS[config.MODEL_PROVIDER] : 'mock');

/** The model of each tier, 1 to 5, as set: an empty one means the default model. */
export const tierModels = (): string[] => {
  const set = (config.MODEL_TIERS ?? '').split(',').map((m) => m.trim());
  return MODEL_TIERS.map((t) => set[t - 1] ?? '');
};

/** The model a request names, with a tier ("tier-2") turned into the model set for it. Undefined: the default model. */
export function resolveModel(model: string | undefined): string | undefined {
  const tier = tierOf(model);
  if (tier === null) return model || undefined;
  return tierModels()[tier - 1] || undefined;
}

/** The key configured for a provider: the one in the settings, else the environment's. */
export function keyFor(provider: ModelProvider): string | undefined {
  const setting = PROVIDERS[provider].keySetting;
  // A server's key goes with its address: with none in the settings there is none, whatever the environment holds.
  return config[setting] || (isServerProvider(provider) ? undefined : process.env[setting]) || undefined;
}

/** The address configured for a server, such as Ollama: the one in the settings, else the environment's. */
export function addressFor(provider: ModelProvider): string | undefined {
  if (!isServerProvider(provider)) return undefined;
  const setting = PROVIDERS[provider].server.setting;
  return (config[setting] || process.env[setting] || undefined)?.replace(/\/+$/, '');
}

/** What a provider is called with, if it has what it needs: its key, or for a server, its address. */
export function connectionFor(provider: ModelProvider): Connection | undefined {
  const apiKey = keyFor(provider);
  const baseUrl = addressFor(provider);
  return providerReady(provider, { key: Boolean(apiKey), address: Boolean(baseUrl) }) ? { apiKey, baseUrl } : undefined;
}

/** The providers whose models can be called: they have what they need, and have not refused the key. */
export function availableProviders(): ModelProvider[] {
  return MODEL_PROVIDERS.filter((p) => {
    const connection = connectionFor(p);
    return Boolean(connection) && !keyRefused(connection!.apiKey);
  });
}

/**
 * Sends each request to the provider of the model it names, so that one
 * workflow step can use Claude and another GPT. A request that names no
 * model, or one no provider is known for, goes to the provider in use.
 */
export class ProviderRouter implements ModelAdapter {
  private readonly adapters = new Map<ModelProvider, ModelAdapter>();

  constructor(
    readonly provider: ModelProvider,
    private readonly build: (provider: ModelProvider) => ModelAdapter,
  ) {}

  async complete<T = unknown>(original: CompleteRequest): Promise<CompleteResult<T>> {
    // A step on a tier uses the model set for that tier under Settings.
    const model = resolveModel(original.model);
    const { model: _named, ...rest } = original;
    const request: CompleteRequest = model ? { ...rest, model } : rest;
    const wanted = (request.model && providerOfModel(request.model)) || this.provider;
    if (wanted !== this.provider && !connectionFor(wanted)) {
      throw new ModelError(
        'provider',
        `The AI model ${request.model} is from ${PROVIDERS[wanted].name}, but ${whatToGive(wanted)} is not saved. A system admin gives it under Settings, in AI model, or the step is changed to another model.`,
      );
    }
    let adapter = this.adapters.get(wanted);
    if (!adapter) this.adapters.set(wanted, (adapter = this.build(wanted)));
    return adapter.complete<T>(request);
  }
}

/** One adapter per hosted company and per set of model settings. */
const shared = new Map<string, { key: string; model: ModelAdapter }>();
/** Set by tests with `useModel`; wins over the settings. */
const replaced = new Map<string, ModelAdapter>();

/** The current company's model adapter in the API process. Tests replace it with `useModel`. */
export function sharedModel(): ModelAdapter {
  const fixed = replaced.get(tenantKey());
  if (fixed) return fixed;
  const key = modelSettingsKey();
  let entry = shared.get(tenantKey());
  if (!entry || entry.key !== key) shared.set(tenantKey(), (entry = { key, model: createModelAdapter() }));
  return entry.model;
}

/** Replace the model, for tests. Null goes back to the one the settings choose. */
export function useModel(model: ModelAdapter | null): void {
  if (model) replaced.set(tenantKey(), model);
  else replaced.delete(tenantKey());
}

/** The AI key in force: the one in the settings, else the environment's. */
export const currentModelKey = (): string | undefined => (needsKey(config.MODEL_PROVIDER) ? keyFor(config.MODEL_PROVIDER) : undefined);

/**
 * Whether an AI model can be called: the provider in use has what it needs
 * (a key, or a server's address), and has not refused the key. Tests that
 * give a model of their own always can.
 */
export function aiModelConnected(): boolean {
  if (replaced.has(tenantKey())) return true;
  if (!needsKey(config.MODEL_PROVIDER)) return true;
  const connection = connectionFor(config.MODEL_PROVIDER);
  return Boolean(connection) && !keyRefused(connection!.apiKey);
}

/** The smallest request that shows a key works: used by "Test the key" and when the server starts. */
export const KEY_CHECK_REQUEST = {
  system: 'Reply with the JSON object {"ok": true}.',
  messages: [{ role: 'user' as const, content: 'Connection test.' }],
  jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
  maxTokens: 200,
};

/**
 * Try the key in force once, so that a key the provider refuses is known
 * (and the AI shown as off) before anyone relies on it. What is refused is
 * only remembered in memory, so this runs each time the server starts.
 */
export async function checkModelKey(): Promise<void> {
  // Only a key can be refused: a server used without one, such as Ollama, is not asked.
  if (!needsKey(config.MODEL_PROVIDER) || !connectionFor(config.MODEL_PROVIDER)?.apiKey || replaced.has(tenantKey())) return;
  await sharedModel()
    .complete(KEY_CHECK_REQUEST)
    .catch(() => undefined);
}

/** Refuse plainly, before starting, what needs the AI when no key is given. */
export function requireAiModel(): void {
  if (!aiModelConnected()) throw new HttpError(409, currentModelKey() ? AI_KEY_REFUSED : NO_AI_MODEL);
}

/** An adapter for one provider, key and model. Providers are added in providers.ts. */
export function adapterFor(provider: ModelProvider, options: AdapterOptions): ModelAdapter {
  return PROVIDER_BACKENDS[provider].createAdapter(options);
}

/** The model adapter selected by configuration. */
export function createModelAdapter(): ModelAdapter {
  const active = config.MODEL_PROVIDER;
  // Fixed answers, for the automated tests. Not offered in the web UI.
  if (!needsKey(active)) return new MockAdapter();
  const defaultModel = currentDefaultModel();
  return new ProviderRouter(active, (provider) =>
    adapterFor(provider, {
      apiKey: config[PROVIDERS[provider].keySetting],
      baseUrl: addressFor(provider),
      // Only reached when a request names no model, which then goes to the provider in use.
      defaultModel: provider === active ? defaultModel : DEFAULT_MODELS[provider],
      refusalFallback: config.ANTHROPIC_REFUSAL_FALLBACK === 'on',
    }),
  );
}
