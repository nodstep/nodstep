/**
 * The AI providers Nodstep can call, and everything the API and the web UI
 * need to know about each one. To add a provider, add an entry here and its
 * adapter under apps/api/src/model/providers.ts; nothing else names a
 * provider.
 */

export interface ProviderInfo {
  /** The company, as shown in messages: "Anthropic". */
  name: string;
  /** The company and its models, as shown in pickers: "Anthropic (Claude)". */
  label: string;
  /** The setting, and the environment variable, that holds the API key. */
  keySetting: `${string}_API_KEY`;
  /** The model used when none is named: the provider's most capable one. */
  defaultModel: string;
  /** The models offered in pickers until the list is fetched from the provider, most capable first. */
  models: readonly { id: string; label: string }[];
  /**
   * The families of the provider's models, most capable first. The lists of
   * models the providers give do not say which is most capable, so this is
   * how one is chosen as the default: the newest model of the first family offered.
   */
  families: string[];
  /** The start of the provider's model names, as shown to people: "claude-". */
  modelPrefix: string;
  /** Whether a model name is one of the provider's. */
  ownsModel: RegExp;
  /** What a key of the provider looks like, shown in an empty key field. */
  keyPlaceholder: string;
  /** Where to get a key. */
  keyHelp: string;
}

export const PROVIDERS = {
  anthropic: {
    name: 'Anthropic',
    label: 'Anthropic (Claude)',
    keySetting: 'ANTHROPIC_API_KEY',
    defaultModel: 'claude-opus-5-5',
    models: [
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (most capable)' },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (faster, costs less)' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (fastest, costs least)' },
    ],
    families: ['opus', 'sonnet', 'haiku'],
    modelPrefix: 'claude-',
    ownsModel: /^claude/i,
    keyPlaceholder: 'sk-ant-…',
    keyHelp: 'Create a key in your Anthropic account at console.anthropic.com, under API keys, and paste it here.',
  },
  openai: {
    name: 'OpenAI',
    label: 'OpenAI (GPT)',
    keySetting: 'OPENAI_API_KEY',
    defaultModel: 'gpt-6.2-astra',
    models: [
      { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra (most capable)' },
      { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol (faster, costs less)' },
      { id: 'gpt-6-luna', label: 'GPT-6 Luna (fastest, costs least)' },
    ],
    families: ['astra', 'sol', 'terra', 'luna'],
    modelPrefix: 'gpt-',
    ownsModel: /^(gpt|chatgpt|o\d)/i,
    keyPlaceholder: 'sk-…',
    keyHelp: 'Create a key in your OpenAI account at platform.openai.com, under API keys, and paste it here.',
  },
  gemini: {
    name: 'Google Gemini',
    label: 'Google (Gemini)',
    keySetting: 'GEMINI_API_KEY',
    defaultModel: 'gemini-4-carbon',
    models: [
      { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon (most capable)' },
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash (faster, costs less)' },
      { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite (fastest, costs least)' },
    ],
    families: ['carbon', 'argon', 'neon', 'hydrogen', 'pro', 'flash', 'lite'],
    modelPrefix: 'gemini-',
    ownsModel: /^gemini/i,
    keyPlaceholder: 'AIza…',
    keyHelp:
      'Create a key in Google AI Studio at aistudio.google.com, under Get API key, and paste it here. Use a project with billing set up: on the free tier, Google may use what is sent to improve its products.',
  },
} as const satisfies Record<string, ProviderInfo>;

export type ModelProvider = keyof typeof PROVIDERS;
/** The setting that holds a provider's API key, such as ANTHROPIC_API_KEY. */
export type ProviderKeySetting = (typeof PROVIDERS)[ModelProvider]['keySetting'];

/** The AI providers an admin can choose in the web UI. */
export const MODEL_PROVIDERS = Object.keys(PROVIDERS) as [ModelProvider, ...ModelProvider[]];

/** The provider used when none is set. */
export const DEFAULT_PROVIDER: ModelProvider = 'anthropic';

/** Whether a name is that of a provider Nodstep can call (the mock one used for tests is not). */
export const isModelProvider = (name: unknown): name is ModelProvider => typeof name === 'string' && Object.hasOwn(PROVIDERS, name);

/** One value for each provider. */
export const perProvider = <T>(value: (provider: ModelProvider) => T): Record<ModelProvider, T> =>
  Object.fromEntries(MODEL_PROVIDERS.map((p) => [p, value(p)])) as Record<ModelProvider, T>;

/** How the providers' model names start, for people: "claude-… or gpt-…". */
export const modelNameHint = (): string => orList(MODEL_PROVIDERS.map((p) => PROVIDERS[p].modelPrefix + '…'));

/** "a", "a or b", "a, b or c". */
export function orList(items: string[]): string {
  return items.length < 2 ? (items[0] ?? '') : items.slice(0, -1).join(', ') + ' or ' + items[items.length - 1];
}
