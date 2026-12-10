/**
 * Settings a system admin manages in the web UI: the address people open,
 * the AI model, how people sign in, and email (see email-settings.ts).
 * Until a group is saved in the UI, the server's environment applies.
 */
import { z } from 'zod';
import type { NotificationChoices } from './notifications';
import type { EmailSettingsDto } from './email-settings';
import { MODEL_PROVIDERS, PROVIDERS, perProvider, SERVER_PROVIDERS, type ModelProvider, type ServerProvider } from './providers';

export * from './providers';

const webAddress = z
  .string()
  .trim()
  .url()
  .max(300)
  .refine((u) => /^https?:\/\/[^/?#]+\/?$/.test(u), 'Give the address only, for example https://nodstep.example.com, with nothing after it.')
  .transform((u) => u.replace(/\/$/, ''));

/** How large the files are that a job may keep from other systems. */
export const FileSettingsSchema = z
  .object({
    /** The largest single file, in MB. */
    maxFileMb: z.number().int().min(1, 'At least 1 MB.').max(100, 'At most 100 MB for one file.'),
    /** All of one job's files together, in MB. */
    maxJobMb: z.number().int().min(1, 'At least 1 MB.').max(500, 'At most 500 MB for one job.'),
    /** Days after which their contents are removed, once the job is finished. 0 keeps them. */
    keepDays: z.number().int().min(0, 'Use 0 to keep them.').max(3650, 'At most 3650 days (ten years).').default(0),
  })
  .strict()
  .refine((s) => s.maxJobMb >= s.maxFileMb, { path: ['maxJobMb'], message: 'A job must have room for at least one file of the largest size.' });

/** The fewest and most characters a system admin may allow in a workflow's description, and the starting value. */
export const MIN_DESCRIPTION_CHARS = 1_000;
export const MAX_DESCRIPTION_CHARS = 100_000;
export const DEFAULT_DESCRIPTION_CHARS = 20_000;

/** How much may be written when describing a new workflow or asking for a change to one. */
export const CreatorSettingsSchema = z
  .object({
    /** The longest description, in characters. */
    maxDescriptionChars: z
      .number()
      .int()
      .min(MIN_DESCRIPTION_CHARS, 'Allow at least ' + MIN_DESCRIPTION_CHARS.toLocaleString('en') + ' characters.')
      .max(MAX_DESCRIPTION_CHARS, 'Allow at most ' + MAX_DESCRIPTION_CHARS.toLocaleString('en') + ' characters.'),
  })
  .strict();

export const GeneralSettingsSchema = z
  .object({
    /** The address people open Nodstep at. Used in the links inside emails. */
    appUrl: webAddress,
    /** For counting working days and for schedules, for example Europe/London. */
    timezone: z.string().trim().min(1).max(60),
  })
  .strict();

/** The model used when none is named: each provider's most capable one. */
export const DEFAULT_MODELS: Record<ModelProvider, string> = perProvider((p) => PROVIDERS[p].defaultModel);

/** A model offered in pickers. */
export interface ModelOption {
  id: string;
  label: string;
  provider: ModelProvider;
}

/** The models offered in pickers until the list is fetched from the providers. Any other model name can be typed in. */
export const MODELS: ModelOption[] = MODEL_PROVIDERS.flatMap((provider) => PROVIDERS[provider].models.map((m) => ({ ...m, provider })));

/** The families of each provider's models, most capable first. See ProviderInfo.families. */
export const MODEL_FAMILIES: Record<ModelProvider, readonly string[]> = perProvider((p) => PROVIDERS[p].families);

/** The model to suggest as a provider's default: the newest of its most capable family. `models` is newest first. */
export function bestModel(models: ModelOption[], provider: ModelProvider): string | undefined {
  const own = models.filter((m) => m.provider === provider);
  for (const family of MODEL_FAMILIES[provider]) {
    const found = own.find((m) => m.id.split('-').includes(family));
    if (found) return found.id;
  }
  return own[0]?.id;
}

/** Whether a provider still offers a model: by its exact name, or as a dated version of it (claude-sonnet-4-5 as claude-sonnet-4-5-20250929). */
export const isOffered = (model: string, offered: string[]): boolean => offered.some((id) => id === model || id.startsWith(model + '-'));

/** Which provider a model belongs to, from its name. Null for a name no provider uses. */
export function providerOfModel(model: string): ModelProvider | null {
  const known = MODELS.find((m) => m.id === model);
  if (known) return known.provider;
  return MODEL_PROVIDERS.find((p) => PROVIDERS[p].ownsModel.test(model)) ?? null;
}

/** How many model tiers a workflow step can choose from. */
export const MODEL_TIER_COUNT = 5;
export const MODEL_TIERS = [1, 2, 3, 4, 5] as const;

/**
 * What an AI step names to use a tier, as its `model`: "tier-1" to "tier-5".
 * Which model each tier is, is set under Settings, so changing a model there
 * changes every step on that tier, without editing any workflow.
 */
export const tierRef = (tier: number): string => 'tier-' + tier;
/** The tier a step's `model` names, or null for a model name. */
export function tierOf(model: string | undefined): number | null {
  const m = /^tier-([1-5])$/.exec(model ?? '');
  return m ? Number(m[1]) : null;
}

const modelName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  // Slashes: an OpenAI-compatible server's models (compatible/…), and OpenRouter's, such as compatible/mistralai/mistral-large.
  .regex(/^[A-Za-z0-9._:/-]+$/, 'A model name has letters, digits, dots, hyphens, colons and slashes only.');
const modelOrDefault = z.union([z.literal(''), modelName]);
const apiKey = z.string().trim().min(8).max(500).optional();
/** A server's address, such as http://localhost:11434/v1. Empty: no server. */
const serverAddress = z.union([
  z.literal(''),
  z
    .string()
    .trim()
    .max(300)
    .url('The address of the server starts with http:// or https://, for example http://localhost:11434/v1.')
    .refine((a) => /^https?:\/\//i.test(a), 'The address of the server starts with http:// or https://, for example http://localhost:11434/v1.')
    .transform((a) => a.replace(/\/+$/, '')),
]);

export const ModelSettingsSchema = z
  .object({
    /** The model of an AI step that names none. Its provider is the one in use. */
    defaultModel: modelName,
    /** The model that reads requests and picks the workflow. Empty: the default model. */
    allocatorModel: modelOrDefault.default(''),
    /** The model that writes workflows and the changes asked of them. Empty: the default model. */
    builderModel: modelOrDefault.default(''),
    /** The model of each tier, 1 to 5. Empty: the default model. */
    tierModels: z.array(modelOrDefault).length(MODEL_TIER_COUNT).default(['', '', '', '', '']),
    /** A key typed for a provider. Leave a provider out to keep its key already stored. */
    apiKeys: z.object(perProvider(() => apiKey)).strict().default({}),
    /** The address of a server, such as Ollama, for the providers that are one. Leave one out to keep the address saved; empty removes it. */
    addresses: z.object(Object.fromEntries(SERVER_PROVIDERS.map((p) => [p, serverAddress.optional()])) as Record<ServerProvider, z.ZodOptional<typeof serverAddress>>).strict().default({}),
    /** Run a request again on a fallback model when a safety check declines it. Anthropic only. */
    refusalFallback: z.boolean().default(true),
  })
  .strict();

/** Where the values of a group come from: saved in the UI, or the server's environment. */
export type SettingsSource = 'saved' | 'environment';

export interface SettingsDto {
  general: {
    source: SettingsSource;
    appUrl: string;
    timezone: string;
    /** True when several companies are hosted: the address is set by whoever runs the server. */
    addressFixed: boolean;
  };
  model: {
    source: SettingsSource;
    provider: ModelProvider | 'mock';
    defaultModel: string;
    /** The provider in use has what it needs: its key, or for a server, its address. */
    hasKey: boolean;
    /** Which providers have a key in force, saved here or in the environment: those can be switched to without typing one. */
    keys: Record<ModelProvider, boolean>;
    /** Which providers have what they need to be called: their key, or for a server, its address. */
    ready: Record<ModelProvider, boolean>;
    /** The address in force of each server, such as Ollama, saved here or in the environment. Not a secret. */
    addresses: Partial<Record<ServerProvider, string>>;
    /** The provider refused the key in force the last time it was used: the AI is off until a working key is given. */
    keyRefused: boolean;
    /** For each provider, whether it refused its key the last time it was used. */
    refused: Record<ModelProvider, boolean>;
    refusalFallback: boolean;
    /** The model that reads requests and picks the workflow. Empty: the default model. */
    allocatorModel: string;
    /** The model that writes workflows and the changes asked of them. Empty: the default model. */
    builderModel: string;
    /** The model of each tier, 1 to 5. Empty: the default model. */
    tierModels: string[];
    /** The models offered in the pickers: the list last fetched, else the built-in one. */
    models: ModelOption[];
    /** When the list was last fetched from the providers. Null: never, the built-in list is shown. */
    modelsFetchedAt: string | null;
    /** DEFAULT_MODEL is set, here or in the environment: the setup does not choose one itself. */
    defaultModelSet: boolean;
    /** Models in use that their provider no longer offers, found when the list was last fetched. */
    retired: RetiredModel[];
  };
  email: EmailSettingsDto;
  files: { source: SettingsSource; maxFileMb: number; maxJobMb: number; keepDays: number };
  /** How long a description of a new workflow, or of a change asked of one, may be. */
  creator: { source: SettingsSource; maxDescriptionChars: number };
  /** Whether the server asks GitHub once a day for a newer version. `fixed`: several companies are hosted, so whoever runs the server decides. */
  updates: { source: SettingsSource; check: boolean; fixed: boolean };
  /** Where everyone is told of each notification, unless they choose otherwise for themselves. */
  /** `chat`: the name of the chat app the company has connected, or null for none. */
  notifications: { source: SettingsSource; choices: NotificationChoices; chat: string | null };
  /** What still has to be set up before the product is of use. */
  todo: ('model' | 'sending' | 'reading')[];
  /** False: the server could not create or find its encryption key, so secrets cannot be saved. */
  canStoreSecrets: boolean;
}

/** What anyone writing workflows may choose from for an AI step. */
export interface AiModelsDto {
  /** The model a step uses when it names none. */
  defaultModel: string;
  /** The default model's name for people. */
  defaultLabel: string;
  /** The providers with a working key: a step can use their models. */
  available: ModelProvider[];
  /** The model each tier uses, 1 to 5, with its name for people. */
  tiers: { tier: number; model: string; label: string }[];
}

/** A model in use that its provider no longer lists: whatever uses it fails until it is changed. */
export interface RetiredModel {
  model: string;
  /** What uses it, in words: "the default model", "tier 2", "the step Read the request of Purchase request". */
  usedBy: string[];
}

/** What fetching the list of models from the providers found. */
export interface FetchedModels {
  /** The main models, newest first within each provider. */
  models: ModelOption[];
  /** Every model each provider listed, also the older ones left out of `models`: to tell which models are retired. */
  offered: Partial<Record<ModelProvider, string[]>>;
  /** A provider that could not be asked, and why. */
  errors: { provider: ModelProvider; error: string }[];
}

/** The result of trying each provider's key: one entry per provider that has a key, typed or saved. */
export type ModelTestResults = Partial<Record<ModelProvider, ModelTestResult>>;

export interface ModelTestResult {
  ok: boolean;
  /** The model that answered. */
  model?: string;
  error?: string;
  /** The provider refused the key itself, as opposed to being out of reach. */
  keyRefused?: boolean;
}

export interface SetupStatusDto {
  /** The installation has not been finished yet, so the installer is shown. */
  needsSetup: boolean;
  /** The setup page must ask for the code written to the server log. */
  codeRequired: boolean;
  /** The admin account was already created, and the installer is being continued. */
  adminCreated: boolean;
}
