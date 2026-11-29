/**
 * Settings a system admin manages in the web UI: the address people open,
 * the AI model, how people sign in, and email (see email-settings.ts).
 * Until a group is saved in the UI, the server's environment applies.
 */
import { z } from 'zod';
import type { EmailSettingsDto } from './email-settings';

const webAddress = z
  .string()
  .trim()
  .url()
  .max(300)
  .refine((u) => /^https?:\/\/[^/?#]+\/?$/.test(u), 'Give the address only, for example https://nodstep.example.com, with nothing after it.')
  .transform((u) => u.replace(/\/$/, ''));

/** How new workflow versions are approved. */
export const WorkflowSettingsSchema = z
  .object({
    /** A version must be approved by someone other than the person who wrote it. */
    separateApprover: z.boolean(),
  })
  .strict();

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

export const GeneralSettingsSchema = z
  .object({
    /** The address people open Nodstep at. Used in the links inside emails. */
    appUrl: webAddress,
    /** For counting working days and for schedules, for example Europe/London. */
    timezone: z.string().trim().min(1).max(60),
  })
  .strict();

/** The AI providers an admin can choose in the web UI. */
export const MODEL_PROVIDERS = ['anthropic', 'openai'] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

/** The model used when none is named: each provider's most capable one. */
export const DEFAULT_MODELS: Record<ModelProvider, string> = {
  anthropic: 'claude-opus-5-5',
  openai: 'gpt-6.2-astra',
};

/** A model offered in pickers. */
export interface ModelOption {
  id: string;
  label: string;
  provider: ModelProvider;
}

/** The models offered in pickers until the list is fetched from the providers. Any other model name can be typed in. */
export const MODELS: ModelOption[] = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 (most capable)', provider: 'anthropic' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 (faster, costs less)', provider: 'anthropic' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (fastest, costs least)', provider: 'anthropic' },
  { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra (most capable)', provider: 'openai' },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol (faster, costs less)', provider: 'openai' },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna (fastest, costs least)', provider: 'openai' },
];

/**
 * The families of each provider's models, most capable first. The lists of
 * models the providers give do not say which is most capable, so this is how
 * one is chosen as the default: the newest model of the first family offered.
 */
export const MODEL_FAMILIES: Record<ModelProvider, string[]> = {
  anthropic: ['opus', 'sonnet', 'haiku'],
  openai: ['astra', 'sol', 'terra', 'luna'],
};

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

/** Which provider a model belongs to, from its name. Null for a name neither uses. */
export function providerOfModel(model: string): ModelProvider | null {
  const known = MODELS.find((m) => m.id === model);
  if (known) return known.provider;
  if (/^claude/i.test(model)) return 'anthropic';
  if (/^(gpt|chatgpt|o\d)/i.test(model)) return 'openai';
  return null;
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
  .regex(/^[A-Za-z0-9._:-]+$/, 'A model name has letters, digits, dots and hyphens only.');
const modelOrDefault = z.union([z.literal(''), modelName]);

export const ModelSettingsSchema = z
  .object({
    /** The model of an AI step that names none. Its provider is the one in use. */
    defaultModel: modelName,
    /** The model that reads requests and picks the workflow. Empty: the default model. */
    allocatorModel: modelOrDefault.default(''),
    /** The model of each tier, 1 to 5. Empty: the default model. */
    tierModels: z.array(modelOrDefault).length(MODEL_TIER_COUNT).default(['', '', '', '', '']),
    /** A key typed for a provider. Leave a provider out to keep its key already stored. */
    apiKeys: z.object({ anthropic: z.string().trim().min(8).max(500).optional(), openai: z.string().trim().min(8).max(500).optional() }).strict().default({}),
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
    /** A key is in force for this provider. */
    hasKey: boolean;
    /** Which providers have a key in force, saved here or in the environment: those can be switched to without typing one. */
    keys: Record<ModelProvider, boolean>;
    /** The provider refused the key in force the last time it was used: the AI is off until a working key is given. */
    keyRefused: boolean;
    /** For each provider, whether it refused its key the last time it was used. */
    refused: Record<ModelProvider, boolean>;
    refusalFallback: boolean;
    /** The model that reads requests and picks the workflow. Empty: the default model. */
    allocatorModel: string;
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
  workflows: { source: SettingsSource; separateApprover: boolean };
  files: { source: SettingsSource; maxFileMb: number; maxJobMb: number; keepDays: number };
  /** Whether the server asks GitHub once a day for a newer version. `fixed`: several companies are hosted, so whoever runs the server decides. */
  updates: { source: SettingsSource; check: boolean; fixed: boolean };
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
