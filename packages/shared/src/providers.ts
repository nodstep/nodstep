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
  /**
   * For a server run by whoever chooses it, at an address they give, such as
   * Ollama: the setting that holds the address, and addresses to start from.
   * Such a provider needs its address; the key is optional, as some servers
   * take none. Without this, the provider needs a key.
   */
  server?: { setting: `${string}_BASE_URL`; presets: readonly ServerPreset[] };
}

/** A known server that speaks OpenAI's API, offered to fill in its address. */
export interface ServerPreset {
  name: string;
  /** Empty: the admin types the address. */
  address: string;
  /** Whether the server wants a key. */
  needsKey: boolean;
  /** Shown under the address when this server is chosen. */
  help: string;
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
  xai: {
    name: 'xAI',
    label: 'xAI (Grok)',
    keySetting: 'XAI_API_KEY',
    defaultModel: 'grok-4.7',
    models: [
      { id: 'grok-4.7', label: 'Grok 4.7 (most capable)' },
      { id: 'grok-4.3', label: 'Grok 4.3 (costs less)' },
    ],
    // Grok's models are told apart by version only, so the newest one offered is the default.
    families: [],
    modelPrefix: 'grok-',
    ownsModel: /^grok/i,
    keyPlaceholder: 'xai-…',
    keyHelp: 'Create a key in your xAI account at console.x.ai, under API keys, and paste it here. Grok models read text and images, not PDF files.',
  },
  compatible: {
    name: 'OpenAI-compatible server',
    label: 'OpenAI-compatible server',
    keySetting: 'OPENAI_COMPATIBLE_API_KEY',
    // Whatever the server offers: no model is known before it is asked.
    defaultModel: '',
    models: [],
    families: [],
    // The server's models are named like this in Nodstep, so that a step can name one beside the other providers' models.
    modelPrefix: 'compatible/',
    ownsModel: /^compatible\//,
    keyPlaceholder: 'The key, if the server needs one',
    keyHelp: 'Ollama and LM Studio on your own computers need no key. A service such as OpenRouter gives you one in your account there.',
    server: {
      setting: 'OPENAI_COMPATIBLE_BASE_URL',
      presets: [
        {
          name: 'Ollama',
          address: 'http://localhost:11434/v1',
          needsKey: false,
          help:
            "Models run on your own computer, so nothing leaves your network, except Ollama's cloud models, whose names end in :cloud. If Nodstep runs in Docker on the same computer as Ollama, use http://host.docker.internal:11434/v1. Start Ollama with OLLAMA_CONTEXT_LENGTH=16384 or more: its usual limit without a large GPU is too short for writing workflows.",
        },
        {
          name: 'LM Studio',
          address: 'http://localhost:1234/v1',
          needsKey: false,
          help: 'Models run on your own computer, so nothing leaves your network. If Nodstep runs in Docker on the same computer, use http://host.docker.internal:1234/v1.',
        },
        { name: 'OpenRouter', address: 'https://openrouter.ai/api/v1', needsKey: true, help: "Many companies' models behind one key, billed by OpenRouter." },
        { name: 'DeepSeek', address: 'https://api.deepseek.com', needsKey: true, help: "DeepSeek's own models, billed by DeepSeek." },
        { name: 'Mistral', address: 'https://api.mistral.ai/v1', needsKey: true, help: "Mistral's models, billed by Mistral." },
        { name: 'Groq', address: 'https://api.groq.com/openai/v1', needsKey: true, help: 'Open models run fast on Groq, billed by Groq.' },
        { name: 'Another server', address: '', needsKey: false, help: 'Any server that speaks OpenAI\'s Chat Completions API, such as vLLM or LiteLLM: give its address, ending in /v1 for most.' },
      ],
    },
  },
} as const satisfies Record<string, ProviderInfo>;

export type ModelProvider = keyof typeof PROVIDERS;
/** The setting that holds a provider's API key, such as ANTHROPIC_API_KEY. */
export type ProviderKeySetting = (typeof PROVIDERS)[ModelProvider]['keySetting'];
/** The providers that are a server at an address of the admin's choosing. */
export type ServerProvider = { [P in ModelProvider]: (typeof PROVIDERS)[P] extends { server: object } ? P : never }[ModelProvider];
/** The setting that holds such a server's address, such as OPENAI_COMPATIBLE_BASE_URL. */
export type ProviderAddressSetting = (typeof PROVIDERS)[ServerProvider]['server']['setting'];

/** The AI providers an admin can choose in the web UI. */
export const MODEL_PROVIDERS = Object.keys(PROVIDERS) as [ModelProvider, ...ModelProvider[]];

/** The provider used when none is set. */
export const DEFAULT_PROVIDER: ModelProvider = 'anthropic';

/** Whether a name is that of a provider Nodstep can call (the mock one used for tests is not). */
export const isModelProvider = (name: unknown): name is ModelProvider => typeof name === 'string' && Object.hasOwn(PROVIDERS, name);

/** The providers that are a server at an address of the admin's choosing. */
export const SERVER_PROVIDERS = MODEL_PROVIDERS.filter((p) => 'server' in PROVIDERS[p]) as ServerProvider[];
export const isServerProvider = (p: ModelProvider): p is ServerProvider => 'server' in PROVIDERS[p];

/**
 * Whether a provider has what it needs to be called: its key, or for a
 * server, its address (the key being optional there).
 */
export const providerReady = (p: ModelProvider, given: { key: boolean; address: boolean }): boolean => (isServerProvider(p) ? given.address : given.key);

/** What to give before a provider's models can be used, for messages: "the Anthropic API key". */
export const whatToGive = (p: ModelProvider): string => (isServerProvider(p) ? 'the address of the ' + PROVIDERS[p].name : 'the ' + PROVIDERS[p].name + ' API key');

/** One value for each provider. */
export const perProvider = <T>(value: (provider: ModelProvider) => T): Record<ModelProvider, T> =>
  Object.fromEntries(MODEL_PROVIDERS.map((p) => [p, value(p)])) as Record<ModelProvider, T>;

/** How the providers' model names start, for people: "claude-… or gpt-…". */
export const modelNameHint = (): string => orList(MODEL_PROVIDERS.map((p) => PROVIDERS[p].modelPrefix + '…'));

/** "a", "a or b", "a, b or c". */
export function orList(items: string[]): string {
  return items.length < 2 ? (items[0] ?? '') : items.slice(0, -1).join(', ') + ' or ' + items[items.length - 1];
}
