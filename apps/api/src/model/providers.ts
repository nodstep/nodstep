/**
 * How the API calls each AI provider: its adapter, and how its list of
 * models is fetched. What people see about a provider (its name, where its
 * key is kept, its default model) is in packages/shared/src/providers.ts.
 *
 * To add a provider: write its adapter and model lister in a file of its
 * own here, add it to PROVIDERS in the shared package, and add it below.
 */
import type { ModelProvider } from '@nodstep/shared';
import { patientFetch } from '../services/guarded-fetch';
import type { ModelAdapter } from './adapter';
import { AnthropicAdapter, listAnthropicModels } from './anthropic';
import { CompatibleAdapter, listCompatibleModels } from './compatible';
import { GeminiAdapter, listGeminiModels } from './gemini';
import type { Listing } from './listing';
import { listOpenAIModels, OpenAIAdapter } from './openai';
import { listXaiModels, XaiAdapter } from './xai';

/** What a provider is called with: its key, and for a server such as Ollama, its address. */
export interface Connection {
  apiKey?: string;
  baseUrl?: string;
}

export interface AdapterOptions extends Connection {
  /** The model used when a request names none. */
  defaultModel: string;
  /** Re-run on a fallback model when a safety classifier declines a request. Anthropic only. */
  refusalFallback: boolean;
}

export interface ProviderBackend {
  createAdapter(options: AdapterOptions): ModelAdapter;
  /** The models the provider offers, asked for with the connection given. */
  listModels(connection: Connection, fetchFn: typeof fetch): Promise<Listing>;
}

export const PROVIDER_BACKENDS: Record<ModelProvider, ProviderBackend> = {
  anthropic: {
    createAdapter: (options) => new AnthropicAdapter(options),
    listModels: ({ apiKey }, fetchFn) => listAnthropicModels(apiKey ?? '', fetchFn),
  },
  openai: {
    createAdapter: ({ apiKey, defaultModel }) => new OpenAIAdapter({ apiKey, defaultModel }),
    listModels: ({ apiKey }, fetchFn) => listOpenAIModels(apiKey ?? '', fetchFn),
  },
  gemini: {
    createAdapter: ({ apiKey, defaultModel }) => new GeminiAdapter({ apiKey, defaultModel }),
    listModels: ({ apiKey }, fetchFn) => listGeminiModels(apiKey ?? '', fetchFn),
  },
  xai: {
    createAdapter: ({ apiKey, defaultModel }) => new XaiAdapter({ apiKey, defaultModel }),
    listModels: ({ apiKey }, fetchFn) => listXaiModels(apiKey ?? '', fetchFn),
  },
  compatible: {
    // The address is an admin's choice, so the server is reached through the address check.
    createAdapter: ({ apiKey, baseUrl, defaultModel }) => new CompatibleAdapter({ apiKey, baseUrl, defaultModel, fetch: patientFetch as typeof fetch }),
    listModels: listCompatibleModels,
  },
};
