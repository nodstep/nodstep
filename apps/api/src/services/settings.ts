/**
 * The settings a system admin manages in the web UI besides email: the
 * address people open, the AI model, files and updates. Stored and loaded
 * through the settings store; see settings-store.ts.
 */
import {
  DEFAULT_MODELS,
  DEFAULT_PROVIDER,
  CreatorSettingsSchema,
  FileSettingsSchema,
  GeneralSettingsSchema,
  ModelSettingsSchema,
  UpdateSettingsSchema,
  isModelProvider,
  isServerProvider,
  MODEL_PROVIDERS,
  MODELS,
  modelNameHint,
  perProvider,
  PROVIDERS,
  providerOfModel,
  providerReady,
  SERVER_PROVIDERS,
  whatToGive,
  type FetchedModels,
  type ModelOption,
  type ModelProvider,
  type ModelTestResults,
  type ServerProvider,
  type SettingsDto,
} from '@nodstep/shared';
import { audit, type Actor } from '../audit';
import { config, environmentSetting } from '../config';
import { db } from '../db/client';
import { HttpError } from '../errors';
import { adapterFor, currentDefaultModel, currentModelKey, KEY_CHECK_REQUEST, keyRefused, ModelError, needsKey, PROVIDER_BACKENDS, tierModels, type Connection } from '../model';
import { readModelList, refreshModelList, retiredModels, type StoredModelList } from './model-list';
import { isMultiTenant } from '../tenancy';
import { getEmailSettings } from './email-settings';
// Loaded here so that every process that reads settings also knows the Slack ones.
import './slack-settings';
import { decryptSecrets, encryptSecrets } from './secrets';
import { checkForUpdate, forgetUpdates } from './updates';
import { companyNotifications } from './notifications';
import { deleteSection, readSection, refreshSettings, registerSection, SECTIONS, writeSection, type Section } from './settings-store';

export { ensureSettings, refreshSettings } from './settings-store';

/* ---------- What is stored ---------- */

interface StoredGeneral {
  appUrl: string;
  timezone: string;
}
interface StoredModel {
  /** "mock" was demo mode, which is gone: such a row now means the default provider, Anthropic. */
  provider: ModelProvider | 'mock';
  defaultModel: string;
  refusalFallback: boolean;
  /** The model that reads requests and picks the workflow. Empty or missing: the default model. */
  allocatorModel?: string;
  /** The model that writes workflows. Empty or missing: the default model. */
  builderModel?: string;
  /** The models of tiers 1 to 5. Empty or missing: the default model. */
  tierModels?: string[];
  /** Saved by the version before the list had a row of its own: the list last fetched. */
  models?: ModelOption[];
  modelsFetchedAt?: string;
  /** Each provider's key, encrypted, so that switching back needs no key typed again. */
  secrets?: Partial<Record<ModelProvider, string>>;
  /** Saved before each provider kept its own key: the key of `provider`. */
  secret?: string | null;
  /** The address of each server, such as Ollama. Not a secret. */
  addresses?: Partial<Record<ServerProvider, string>>;
}

const secretOf = (stored: string | null | undefined): string => (stored ? (decryptSecrets<{ value: string }>(stored)?.value ?? '') : '');
const providerOf = (v: StoredModel): ModelProvider => (isModelProvider(v.provider) ? v.provider : DEFAULT_PROVIDER);
/** The keys saved, whichever way they were stored. */
const secretsOf = (v: StoredModel): Partial<Record<ModelProvider, string>> => v.secrets ?? (v.secret ? { [providerOf(v)]: v.secret } : {});
/** The key in force for a provider: the one saved here, else the environment's. */
const configuredKey = (provider: ModelProvider): string | undefined => config[PROVIDERS[provider].keySetting] || undefined;
/** The address in force for a server: the one saved here, else the environment's. */
const configuredAddress = (provider: ModelProvider): string | undefined =>
  isServerProvider(provider) ? config[PROVIDERS[provider].server.setting] || undefined : undefined;

/** An address without the slashes at its end. Cut off one by one: a pattern would try each run of slashes again. */
const withoutEndSlashes = (address: string | undefined): string => {
  let end = address?.length ?? 0;
  while (end > 0 && address![end - 1] === '/') end--;
  return (address ?? '').slice(0, end);
};
const sameAddress = (a: string | undefined, b: string | undefined): boolean => withoutEndSlashes(a) === withoutEndSlashes(b);
/** A server's address and key as whoever runs the server gave them, in the environment or the tenants file. */
const environmentAddress = (p: ServerProvider): string | undefined => environmentSetting(PROVIDERS[p].server.setting) || undefined;
const environmentKey = (p: ModelProvider): string | undefined => environmentSetting(PROVIDERS[p].keySetting) || undefined;
/**
 * The key that goes with a server's address. A key belongs to the server it was given for: the
 * one in force goes only to the address in force, and the environment's only to the
 * environment's address. For any other address there is none until one is typed, so that
 * changing the address never sends a key somewhere new.
 */
const keyWith = (p: ServerProvider, address: string | undefined): string | undefined =>
  sameAddress(address, configuredAddress(p)) ? configuredKey(p) : sameAddress(address, environmentAddress(p)) ? environmentKey(p) : undefined;

registerSection<StoredGeneral>('general', (v) => ({ APP_URL: v.appUrl, TIMEZONE: v.timezone }));
registerSection<StoredModel>('model', (v) => {
  const provider = providerOf(v);
  const secrets = secretsOf(v);
  return {
    MODEL_PROVIDER: provider,
    DEFAULT_MODEL: v.defaultModel,
    ALLOCATOR_MODEL: v.allocatorModel ?? '',
    BUILDER_MODEL: v.builderModel ?? '',
    MODEL_TIERS: (v.tierModels ?? []).join(','),
    ANTHROPIC_REFUSAL_FALLBACK: v.refusalFallback ? 'on' : 'off',
    // A saved key wins over the environment's. The provider in use always has
    // one: an empty string turns it off, where leaving it out would fall back
    // to the environment. Another provider without a saved key keeps the environment's.
    // A server's saved address without a saved key has none, unless the address is the
    // environment's own: the environment's key was given for that address only.
    ...Object.fromEntries(
      MODEL_PROVIDERS.filter((p) => {
        if (secrets[p] || p === provider) return true;
        return isServerProvider(p) && v.addresses?.[p] !== undefined && !sameAddress(v.addresses[p], environmentAddress(p));
      }).map((p) => {
        const environments = !secrets[p] && isServerProvider(p) && v.addresses?.[p] !== undefined && sameAddress(v.addresses[p], environmentAddress(p));
        return [PROVIDERS[p].keySetting, environments ? (environmentKey(p) ?? '') : secretOf(secrets[p])];
      }),
    ),
    // The same for a server's address.
    ...Object.fromEntries(
      SERVER_PROVIDERS.filter((p) => v.addresses?.[p] !== undefined || p === provider).map((p) => [PROVIDERS[p].server.setting, v.addresses?.[p] ?? '']),
    ),
  };
});
interface StoredFiles {
  maxFileMb: number;
  maxJobMb: number;
  /** Saved before removal could be set: keep. */
  keepDays?: number;
}
registerSection<StoredFiles>('files', (v) => ({ FILE_MAX_MB: v.maxFileMb, JOB_FILES_MAX_MB: v.maxJobMb, JOB_FILES_KEEP_DAYS: v.keepDays ?? 0 }));
interface StoredCreator {
  maxDescriptionChars: number;
}
registerSection<StoredCreator>('creator', (v) => ({ WORKFLOW_DESCRIPTION_MAX_CHARS: v.maxDescriptionChars }));
interface StoredUpdates {
  check: boolean;
}
registerSection<StoredUpdates>('updates', (v) => ({ UPDATE_CHECK: v.check ? 'on' : 'off' }));

/* ---------- Reading ---------- */

const validTimeZone = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

/** Everything on the Settings page. Secrets are never included, only whether one is stored. */
export async function getSettings(): Promise<SettingsDto> {
  const saved = new Set<Section>();
  for (const section of SECTIONS) if ((await readSection(section)) !== null) saved.add(section);
  const source = (section: Section) => (saved.has(section) ? ('saved' as const) : ('environment' as const));
  const email = await getEmailSettings();
  const storedModel = await readSection<StoredModel>('model');
  const list = await readModelList();
  const provider = config.MODEL_PROVIDER;
  const keys = perProvider((p) => Boolean(configuredKey(p)));
  const ready = perProvider((p) => providerReady(p, { key: keys[p], address: Boolean(configuredAddress(p)) }));
  const hasKey = ready[needsKey(provider) ? provider : DEFAULT_PROVIDER];
  const refusedKeys = perProvider((p) => keys[p] && keyRefused(configuredKey(p)!));
  // A key the provider refused is as good as none. Another provider (the mock one used for development) uses no key, so none is refused.
  const refused = needsKey(provider) && hasKey && keyRefused(currentModelKey());

  const todo: SettingsDto['todo'] = [];
  if (needsKey(provider) && (!hasKey || refused)) todo.push('model');
  if (!email.outgoing) todo.push('sending');
  if (!email.incoming) todo.push('reading');

  return {
    general: { source: source('general'), appUrl: config.APP_URL.replace(/\/$/, ''), timezone: config.TIMEZONE, addressFixed: isMultiTenant() },
    model: {
      source: source('model'),
      provider,
      defaultModel: currentDefaultModel(),
      hasKey,
      keys,
      ready,
      addresses: Object.fromEntries(SERVER_PROVIDERS.flatMap((p) => (configuredAddress(p) ? [[p, configuredAddress(p)!]] : []))),
      keyRefused: refused,
      refused: refusedKeys,
      refusalFallback: config.ANTHROPIC_REFUSAL_FALLBACK === 'on',
      allocatorModel: config.ALLOCATOR_MODEL ?? '',
      builderModel: config.BUILDER_MODEL ?? '',
      tierModels: tierModels(),
      models: modelList(list, storedModel),
      modelsFetchedAt: list?.fetchedAt || (storedModel?.models ? (storedModel.modelsFetchedAt ?? null) : null),
      defaultModelSet: Boolean(config.DEFAULT_MODEL),
      retired: await retiredModels(list),
    },
    email,
    files: { source: source('files'), maxFileMb: config.FILE_MAX_MB, maxJobMb: config.JOB_FILES_MAX_MB, keepDays: config.JOB_FILES_KEEP_DAYS },
    creator: { source: source('creator'), maxDescriptionChars: config.WORKFLOW_DESCRIPTION_MAX_CHARS },
    updates: { source: source('updates'), check: config.UPDATE_CHECK === 'on', fixed: isMultiTenant() },
    notifications: { source: source('notifications'), choices: await companyNotifications() },
    todo,
    canStoreSecrets: Boolean(config.CONNECTOR_SECRET_KEY),
  };
}

/* ---------- Saving ---------- */

async function save(actor: Actor, section: Section, value: unknown, detail: unknown): Promise<void> {
  await db.transaction(async (tx) => {
    await writeSection(tx, section, value);
    await audit(tx, { actor, action: 'settings.' + section + '_changed', detail });
  });
  await refreshSettings();
}

/**
 * The address and the time zone. `origin` is the address the admin's browser
 * is at: a new address is accepted only when it is that one. This catches
 * typing mistakes, and it means the admin can never save an address they
 * cannot reach, which would break every link and their own next sign-in.
 */
export async function saveGeneral(actor: Actor, body: unknown, origin: string | undefined): Promise<void> {
  const input = GeneralSettingsSchema.parse(body);
  if (!validTimeZone(input.timezone)) throw new HttpError(400, 'Time zone: "' + input.timezone + '" is not a time zone. Use a name such as Europe/London.');
  const current = config.APP_URL.replace(/\/$/, '');
  if (input.appUrl !== current) {
    if (isMultiTenant()) throw new HttpError(400, 'The address of a hosted company is set by whoever runs the server.');
    if (!origin || input.appUrl !== origin.replace(/\/$/, '')) {
      throw new HttpError(400, 'To change the address, open Nodstep at the new address (' + input.appUrl + ') and save it from there. You are at ' + (origin ?? 'an unknown address') + '.');
    }
  }
  await save(actor, 'general', { appUrl: input.appUrl, timezone: input.timezone } satisfies StoredGeneral, input);
}

/** How large the files may be that a job keeps from other systems. */
export async function saveFileSettings(actor: Actor, body: unknown): Promise<void> {
  const input = FileSettingsSchema.parse(body);
  await save(actor, 'files', { maxFileMb: input.maxFileMb, maxJobMb: input.maxJobMb, keepDays: input.keepDays } satisfies StoredFiles, input);
}

/** How long a description of a new workflow, or of a change asked of one, may be. */
export async function saveCreatorSettings(actor: Actor, body: unknown): Promise<void> {
  const input = CreatorSettingsSchema.parse(body);
  await save(actor, 'creator', { maxDescriptionChars: input.maxDescriptionChars } satisfies StoredCreator, input);
}

/** Whether the server asks GitHub once a day for a newer version. Turned on, it asks at once. */
export async function saveUpdateSettings(actor: Actor, body: unknown): Promise<void> {
  const input = UpdateSettingsSchema.parse(body);
  if (isMultiTenant()) throw new HttpError(400, 'With several companies hosted, whoever runs the server decides whether it checks for new versions.');
  await save(actor, 'updates', { check: input.check } satisfies StoredUpdates, input);
  if (input.check) await checkForUpdate();
  else forgetUpdates();
}

/** The models offered in the pickers: the list last fetched, else the built-in one. */
const modelList = (list: StoredModelList | null, stored: StoredModel | null): ModelOption[] =>
  list?.models.length ? list.models : (stored?.models ?? MODELS);

/** The models offered in the pickers, for the current company. */
export async function currentModelList(): Promise<ModelOption[]> {
  return modelList(await readModelList(), await readSection<StoredModel>('model'));
}

const nameOf = (provider: ModelProvider): string => PROVIDERS[provider].name;

type Typed = { apiKeys: Partial<Record<ModelProvider, string>>; addresses: Partial<Record<ServerProvider, string>> };

/**
 * What each provider is called with: the key and address just typed, else
 * those already in force. A server whose address was changed is called
 * without the key in force, unless one is typed with it. Only the providers
 * that have what they need.
 */
function connectionsOf(input: Typed): Partial<Record<ModelProvider, Connection>> {
  return Object.fromEntries(
    MODEL_PROVIDERS.flatMap((p) => {
      // An address typed empty removes the one in force.
      const typedAddress = isServerProvider(p) ? input.addresses[p] : undefined;
      const baseUrl = typedAddress !== undefined ? typedAddress || undefined : configuredAddress(p);
      // A server's key in force goes only to the address it was given for.
      const apiKey = input.apiKeys[p] ?? (isServerProvider(p) ? keyWith(p, baseUrl) : configuredKey(p));
      return providerReady(p, { key: Boolean(apiKey), address: Boolean(baseUrl) }) ? [[p, { apiKey, baseUrl }]] : [];
    }),
  );
}

/** The provider of the default model: the one in use. */
function providerOfDefault(model: string): ModelProvider {
  const provider = providerOfModel(model);
  if (!provider) throw new HttpError(400, 'Default model for AI steps: "' + model + '" is not a model of a provider Nodstep knows. Its name starts with ' + modelNameHint().replaceAll('…', '') + '.');
  return provider;
}

/** The models chosen, each with what it is chosen for. */
const chosenModels = (input: { defaultModel: string; allocatorModel: string; builderModel: string; tierModels: string[] }): [string, string][] => [
  ['Default model for AI steps', input.defaultModel],
  ['Allocator model', input.allocatorModel],
  ['Workflow builder model', input.builderModel],
  ...input.tierModels.map((m, i): [string, string] => ['Tier ' + (i + 1) + ' model', m]),
];

export async function saveModel(actor: Actor, body: unknown): Promise<void> {
  const input = ModelSettingsSchema.parse(body);
  const provider = providerOfDefault(input.defaultModel);
  const connections = connectionsOf(input);
  // Every model chosen needs its provider set up. One of no known provider goes to the provider in use.
  for (const [what, model] of chosenModels(input)) {
    const p = model ? (providerOfModel(model) ?? provider) : provider;
    if (!connections[p]) throw new HttpError(400, what + ': ' + (model || input.defaultModel) + ' is a model of ' + nameOf(p) + '. Give ' + whatToGive(p) + ' first.');
  }
  const stored = await readSection<StoredModel>('model');
  // Every provider's key is kept, so that switching back needs none typed again.
  const secrets = { ...(stored ? secretsOf(stored) : {}) };
  for (const p of MODEL_PROVIDERS) {
    const typed = input.apiKeys[p];
    const key = connections[p]?.apiKey;
    // A key from the environment is stored too once the provider is in use, since the saved settings then win.
    // A saved key is not kept for a server whose address changes: it was given for the old one.
    if (!typed && isServerProvider(p) && input.addresses[p] !== undefined && !sameAddress(input.addresses[p], configuredAddress(p))) delete secrets[p];
    if (typed || (!secrets[p] && key && p === provider)) secrets[p] = encryptSecrets({ value: (typed ?? key)! });
  }
  // The same for a server's address. One typed empty is kept empty, so that the environment's does not come back.
  const addresses = { ...stored?.addresses };
  for (const p of SERVER_PROVIDERS) {
    const typed = input.addresses[p];
    if (typed !== undefined) addresses[p] = typed;
    else if (addresses[p] === undefined && p === provider && connections[p]?.baseUrl) addresses[p] = connections[p]!.baseUrl!;
  }
  const value: StoredModel = {
    provider,
    defaultModel: input.defaultModel,
    allocatorModel: input.allocatorModel,
    builderModel: input.builderModel,
    tierModels: input.tierModels,
    refusalFallback: input.refusalFallback,
    secrets,
    ...(Object.keys(addresses).length ? { addresses } : {}),
    // Kept so that the version before this one can still read it.
    ...(stored?.models ? { models: stored.models, ...(stored.modelsFetchedAt ? { modelsFetchedAt: stored.modelsFetchedAt } : {}) } : {}),
  };
  await save(actor, 'model', value, {
    provider,
    defaultModel: input.defaultModel,
    allocatorModel: input.allocatorModel,
    builderModel: input.builderModel,
    tierModels: input.tierModels,
    refusalFallback: input.refusalFallback,
    keysChanged: MODEL_PROVIDERS.filter((p) => input.apiKeys[p]),
    // Addresses are not secret, so the new ones are recorded.
    ...(Object.keys(input.addresses).length ? { addresses: input.addresses } : {}),
  });
}

/**
 * The model to try a provider with: the default model for the provider in
 * use; for another, a model chosen for it here, else its own default; for a
 * server, which has none, the first model it lists.
 */
async function modelToTry(p: ModelProvider, provider: ModelProvider, input: { defaultModel: string; allocatorModel: string; builderModel: string; tierModels: string[] }, connection: Connection): Promise<string> {
  if (p === provider) return input.defaultModel;
  const chosen = chosenModels(input).find(([, m]) => m && providerOfModel(m) === p)?.[1];
  if (chosen) return chosen;
  if (DEFAULT_MODELS[p]) return DEFAULT_MODELS[p];
  const listed = (await PROVIDER_BACKENDS[p].listModels(connection, fetch)).models[0]?.id;
  if (!listed) throw new ModelError('provider', 'The server lists no models to try.');
  return listed;
}

/** Ask each provider that is set up, with what was typed or saved, one small question, before saving. */
export async function testModel(body: unknown): Promise<ModelTestResults> {
  const input = ModelSettingsSchema.parse(body);
  const provider = providerOfDefault(input.defaultModel);
  const connections = connectionsOf(input);
  if (!connections[provider]) throw new HttpError(400, 'Give ' + whatToGive(provider) + ': the default model is one of its models.');
  const results: ModelTestResults = {};
  await Promise.all(
    MODEL_PROVIDERS.filter((p) => connections[p]).map(async (p) => {
      const connection = connections[p]!;
      try {
        const model = await modelToTry(p, provider, input, connection);
        const adapter = adapterFor(p, { ...connection, defaultModel: model, refusalFallback: false });
        const res = await adapter.complete<{ ok: boolean }>(KEY_CHECK_REQUEST);
        results[p] = { ok: true, model: res.model };
      } catch (err) {
        results[p] = { ok: false, error: err instanceof Error ? err.message : String(err), keyRefused: keyRefused(connection.apiKey) };
      }
    }),
  );
  return results;
}

/** Ask the providers for their latest main models, with the keys and addresses typed or saved, and keep the list. No setting changes. */
export async function fetchModelList(body: unknown): Promise<FetchedModels> {
  const given = (body ?? {}) as { apiKeys?: unknown; addresses?: unknown };
  const apiKeys = ModelSettingsSchema.shape.apiKeys.parse(given.apiKeys ?? {});
  const addresses = ModelSettingsSchema.shape.addresses.parse(given.addresses ?? {});
  const connections = connectionsOf({ apiKeys, addresses });
  if (!Object.keys(connections).length) throw new HttpError(400, "Give an API key, or a server's address, first: the list of models is asked for with it.");
  return refreshModelList(connections);
}

/** Forget what was saved for a group and use the server's environment again. */
export async function resetSection(actor: Actor, section: Section): Promise<void> {
  await db.transaction(async (tx) => {
    await deleteSection(tx, section);
    await audit(tx, { actor, action: 'settings.' + section + '_cleared' });
  });
  await refreshSettings();
}
