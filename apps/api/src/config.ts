import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_DESCRIPTION_CHARS, DEFAULT_PROVIDER, MAX_DESCRIPTION_CHARS, MIN_DESCRIPTION_CHARS, MODEL_PROVIDERS, PROVIDERS, SERVER_PROVIDERS, type ProviderAddressSetting, type ProviderKeySetting } from '@nodstep/shared';
import { z } from 'zod';
import { currentTenant, isMultiTenant, setTenants, type Tenant } from './tenancy';

// Load a .env file for local development. Variables already set win.
for (const candidate of ['.env', '../../.env']) {
  const file = resolve(process.cwd(), candidate);
  if (existsSync(file)) {
    process.loadEnvFile(file);
    break;
  }
}

/* ---------- Private files ---------- */

/**
 * Where the program keeps the few things that must not live in the database:
 * the key that encrypts stored passwords, and the one-time setup code. In
 * Docker this is a volume shared by the app and the worker.
 */
export const dataDir = resolve(
  process.env.DATA_DIR?.trim() ||
    // From the repository root when run from a workspace package, as in development.
    (existsSync(resolve(process.cwd(), '../../pnpm-workspace.yaml')) ? resolve(process.cwd(), '../../data') : resolve(process.cwd(), 'data')),
);

/**
 * Read a private file from the data directory, creating it with `create()`
 * the first time. Only the program's own user can read it. Null when the
 * directory cannot be written to.
 */
export function privateFile(name: string, create: () => string): string | null {
  const file = join(dataDir, name);
  const read = () => {
    try {
      return readFileSync(file, 'utf8').trim() || null;
    } catch {
      return null;
    }
  };
  const existing = read();
  if (existing) return existing;
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const value = create();
    // "wx": never overwrite. If another process got there first, use what it wrote.
    writeFileSync(file, value + '\n', { mode: 0o600, flag: 'wx' });
    return value;
  } catch {
    return read();
  }
}

export function removePrivateFile(name: string): void {
  rmSync(join(dataDir, name), { force: true });
}

// The key that encrypts stored passwords. If none is given, the program
// makes one and keeps it in the data directory: outside the database, so a
// copy of the database alone does not reveal the passwords in it.
if (!process.env.CONNECTOR_SECRET_KEY?.trim() && process.env.NODE_ENV !== 'test') {
  const key = privateFile('secret.key', () => randomBytes(32).toString('hex'));
  if (key) process.env.CONNECTOR_SECRET_KEY = key;
  else console.warn('No encryption key: ' + dataDir + ' cannot be written to. Passwords cannot be saved until it can, or until CONNECTOR_SECRET_KEY is set.');
}

/** The length of a generated setup code without its hyphens, and the least a code of one's own may have. */
export const MIN_SETUP_CODE_CHARS = 16;

// A key someone chose is turned into the encryption key in one step, so a short or memorable
// one could be guessed by whoever holds a copy of the database. The key made above cannot.
if (process.env.NODE_ENV !== 'test' && process.env.CONNECTOR_SECRET_KEY && process.env.CONNECTOR_SECRET_KEY.trim().length < 32) {
  console.warn('CONNECTOR_SECRET_KEY is shorter than 32 characters. Use a long random one, such as the output of "openssl rand -hex 32". Changing it means entering stored passwords and keys again.');
}

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const optional = <T extends z.ZodTypeAny>(schema: T) => z.preprocess(emptyToUndefined, schema.optional());

/** Each AI provider's API key, such as ANTHROPIC_API_KEY. The providers are listed in packages/shared/src/providers.ts. */
const apiKeySettings = Object.fromEntries(MODEL_PROVIDERS.map((p) => [PROVIDERS[p].keySetting, optional(z.string())])) as Record<
  ProviderKeySetting,
  ReturnType<typeof optional<z.ZodString>>
>;
/** The address of each provider that is a server of the admin's choosing, such as OPENAI_COMPATIBLE_BASE_URL. */
const addressSettings = Object.fromEntries(SERVER_PROVIDERS.map((p) => [PROVIDERS[p].server.setting, optional(z.string())])) as Record<
  ProviderAddressSetting,
  ReturnType<typeof optional<z.ZodString>>
>;

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  HOST: z.string().default('0.0.0.0'),
  /**
   * Which proxies to believe about the client's address (X-Forwarded-For).
   * Unset: none, so a client cannot pose as many addresses to get round the
   * sign-in limits. Behind a reverse proxy, give the number of proxies in
   * front of Nodstep (usually 1), or their addresses, for example
   * 127.0.0.1,10.0.0.0/8.
   */
  TRUST_PROXY: optional(z.string().trim()),
  DATABASE_URL: z.string().default('postgres://localhost:5432/nodstep_dev'),
  /** Public URL of the web UI; used in links inside emails. */
  APP_URL: z.string().url().default('http://localhost:5173'),
  /** For example smtp://user:pass@mail.example.com:587. Unset: emails are printed to the log. */
  SMTP_URL: optional(z.string()),
  MAIL_FROM: z.string().default('Nodstep <ai@localhost>'),
  /** "mock" gives fixed sample answers, for the automated tests. */
  MODEL_PROVIDER: z.enum([...MODEL_PROVIDERS, 'mock']).default(DEFAULT_PROVIDER),
  /** Unset: the provider's most capable model (claude-opus-5-5, gpt-6.2-astra, gemini-4-carbon, grok-4.7). */
  DEFAULT_MODEL: optional(z.string()),
  ...apiKeySettings,
  ...addressSettings,
  /** The model that reads requests and picks the workflow. Unset: DEFAULT_MODEL. */
  ALLOCATOR_MODEL: optional(z.string()),
  /** The model that writes workflows and the changes asked of them. Unset: DEFAULT_MODEL. */
  BUILDER_MODEL: optional(z.string()),
  /** The models of tiers 1 to 5 that AI steps can choose, separated by commas, for example "claude-opus-5-5,claude-sonnet-5-5". An empty or missing one: DEFAULT_MODEL. */
  MODEL_TIERS: optional(z.string()),
  /** Re-run a request on a fallback model when a safety classifier declines it. */
  ANTHROPIC_REFUSAL_FALLBACK: z.enum(['on', 'off']).default('on'),
  /** Time zone used to count working days, for example Europe/London. */
  TIMEZONE: z.string().default('UTC'),
  /** Comma-separated company email domains. Mail to these is internal. */
  COMPANY_EMAIL_DOMAINS: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((d) => d.trim().toLowerCase()).filter(Boolean)),
  /**
   * Comma-separated single addresses that may instruct the AI although their
   * domain is not a company domain, for example a personal Gmail address
   * used for work. The rest of that domain stays outside the company.
   */
  COMPANY_EMAIL_ADDRESSES: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((a) => a.trim().toLowerCase()).filter(Boolean)),
  /**
   * "on" lets Nodstep email people outside the company, such as customers
   * and suppliers, after an approval. Off by default: every email then goes
   * only to users and to company addresses.
   */
  OUTSIDE_EMAIL: z.enum(['on', 'off']).default('off'),
  /**
   * "on": ask GitHub once a day whether a newer version of Nodstep has been
   * released, and tell system admins. Nothing is sent about this server.
   * With several companies hosted, the server log says so instead.
   */
  UPDATE_CHECK: z.enum(['on', 'off']).default('on'),
  /** The largest file, in MB, a job keeps from another system, such as a PDF a connector action returns. */
  FILE_MAX_MB: z.coerce.number().int().min(1).max(100).default(25),
  /** All the files one job keeps from other systems together, in MB. */
  JOB_FILES_MAX_MB: z.coerce.number().int().min(1).max(500).default(100),
  /** Days after which the contents of those files are removed, once their job is finished. 0 keeps them. */
  JOB_FILES_KEEP_DAYS: z.coerce.number().int().min(0).max(3650).default(0),
  /** The longest description of a new workflow, or of a change asked of one, in characters. */
  WORKFLOW_DESCRIPTION_MAX_CHARS: z.coerce.number().int().min(MIN_DESCRIPTION_CHARS).max(MAX_DESCRIPTION_CHARS).default(DEFAULT_DESCRIPTION_CHARS),
  /** The mailbox staff write to. Leave IMAP_HOST empty to run without inbound email. */
  IMAP_HOST: optional(z.string()),
  IMAP_PORT: z.coerce.number().int().default(993),
  /** "true" for TLS from the start (port 993); "false" for STARTTLS or plain. */
  IMAP_SECURE: z.enum(['true', 'false']).default('true'),
  IMAP_USER: optional(z.string()),
  IMAP_PASSWORD: optional(z.string()),
  IMAP_MAILBOX: z.string().default('INBOX'),
  IMAP_POLL_SECONDS: z.coerce.number().int().positive().default(30),
  /**
   * The name your receiving mail server puts at the start of the
   * Authentication-Results header it adds, for example mx.google.com.
   * Only that server's DMARC verdict is trusted. Unset: all inbound mail is quarantined.
   */
  TRUSTED_AUTHSERV_ID: optional(z.string()),
  /**
   * Who checks that the sender of an email is genuine. "nodstep": Nodstep
   * checks the sender's DKIM signature itself, which works with any mailbox.
   * "server": the receiving mail server's verdict is read, as named in
   * TRUSTED_AUTHSERV_ID. Unset: "server" when TRUSTED_AUTHSERV_ID is given,
   * "nodstep" otherwise.
   */
  SENDER_CHECK: optional(z.enum(['nodstep', 'server'])),
  /**
   * Slack, as a second way to reach Nodstep. The bot's token (xoxb-...) and
   * the app's signing secret, both from the Slack app's pages. Usually saved
   * in the web UI instead, which also fills in the workspace.
   */
  SLACK_BOT_TOKEN: optional(z.string()),
  SLACK_SIGNING_SECRET: optional(z.string()),
  /** The one Slack workspace whose messages are accepted. */
  SLACK_TEAM_ID: optional(z.string()),
  SLACK_TEAM_NAME: optional(z.string()),
  /** Below this confidence the allocator asks instead of guessing. */
  ALLOCATOR_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.7),
  /**
   * The key that encrypts connector credentials in the database. Any long
   * random string. Without it, connectors that need credentials cannot be saved.
   */
  CONNECTOR_SECRET_KEY: optional(z.string().min(16)),
  SESSION_DAYS: z.coerce.number().int().positive().default(30),
  LOGIN_LINK_MINUTES: z.coerce.number().int().positive().default(15),
  INVITE_LINK_DAYS: z.coerce.number().int().positive().default(7),
  /** Directory of the built web UI, served by the API in production. */
  WEB_DIST: optional(z.string()),
  /**
   * Set by Docker Compose, which ships a mail catcher for trying the product
   * out: the catcher's SMTP address, and where a person can read what it
   * caught. While mail goes there, nothing reaches a real inbox, and the
   * sign-in page says so.
   */
  MAIL_CATCHER_SMTP: optional(z.string()),
  MAIL_CATCHER_URL: optional(z.string()),
  /** Where the encryption key and the setup code are kept when not given here. Default: ./data. */
  DATA_DIR: optional(z.string()),
  /**
   * Where chat channel packages are loaded from, once, at start-up: one
   * folder each. Nodstep loads them only while it cannot change anything in
   * this folder itself, so it must belong to root. Default: /app/channels,
   * inside the Docker image.
   */
  CHANNELS_DIR: z.string().default('/app/channels'),
  /**
   * The code the first-run setup page asks for. Unset: one is made at first
   * start and written to the server log. "off": no code is asked for; use
   * only where nobody else can reach the server before setup is done. A code
   * of one's own needs as many characters as a generated one, not counting
   * spaces and hyphens: the setup page is limited per address only, so a
   * short code could be guessed from many addresses.
   */
  SETUP_CODE: optional(
    z
      .string()
      .refine((v) => v === 'off' || v.replace(/[\s-]/g, '').length >= MIN_SETUP_CODE_CHARS, {
        message:
          'Use at least ' +
          MIN_SETUP_CODE_CHARS +
          ' characters, not counting spaces and hyphens, or leave it empty to have a code made. It is needed only until setup is finished: an installation already set up can drop it.',
      }),
  ),
  /**
   * With several companies hosted: the names or addresses inside the server's
   * own network that a company's connectors and AI server address may reach,
   * separated by commas, for example host.docker.internal for an AI server
   * on the same computer. Unset: none, so a company's system admin cannot
   * make the server call what is next to it. Set here for every company, or
   * for one in the tenants file; it cannot be changed in the web UI. With
   * one company it is not used: its system admin chooses such addresses.
   */
  INSIDE_HOSTS: z
    .string()
    .default('')
    .transform((v) => v.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)),
  /**
   * Hosting several companies: the path of a JSON file that lists them, each
   * with its own database and settings. Unset: one company, set up here.
   */
  TENANTS_FILE: optional(z.string()),
});

export type Settings = z.infer<typeof EnvSchema>;
type Key = keyof Settings;

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  console.error('Invalid configuration:\n' + z.prettifyError(parsed.error));
  process.exit(1);
}

/** The settings of the process itself: the one company's, when only one is hosted. */
export const baseConfig: Settings = parsed.data;
export const isProduction = baseConfig.NODE_ENV === 'production';
export const isTest = baseConfig.NODE_ENV === 'test';

/* ---------- Several companies ---------- */

/** Belong to the process. A company cannot set them. */
const PROCESS_KEYS: Key[] = ['NODE_ENV', 'PORT', 'HOST', 'WEB_DIST', 'IMAP_POLL_SECONDS', 'TENANTS_FILE', 'DATA_DIR', 'CHANNELS_DIR', 'MAIL_CATCHER_SMTP', 'MAIL_CATCHER_URL', 'UPDATE_CHECK'];

/**
 * Say who a company is: its data, its address, its mail and its sign-on.
 * These are never taken from the shared environment, so one company cannot
 * end up reading another's mailbox or trusting another's email domain.
 */
const COMPANY_KEYS: Key[] = [
  'DATABASE_URL',
  'APP_URL',
  'MAIL_FROM',
  'IMAP_HOST',
  'IMAP_PORT',
  'IMAP_SECURE',
  'IMAP_USER',
  'IMAP_PASSWORD',
  'IMAP_MAILBOX',
  'COMPANY_EMAIL_DOMAINS',
  'COMPANY_EMAIL_ADDRESSES',
  'OUTSIDE_EMAIL',
  'FILE_MAX_MB',
  'JOB_FILES_MAX_MB',
  'JOB_FILES_KEEP_DAYS',
  'TRUSTED_AUTHSERV_ID',
  'SENDER_CHECK',
  'SETUP_CODE',
  'SLACK_BOT_TOKEN',
  'SLACK_SIGNING_SECRET',
  'SLACK_TEAM_ID',
  'SLACK_TEAM_NAME',
];

const TenantsFileSchema = z
  .object({
    tenants: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'Use lower-case letters, digits and hyphens, starting with a letter.'),
            name: z.string().trim().min(1).max(120),
            /** Extra web addresses, besides the one in APP_URL. */
            hosts: z.array(z.string().trim().min(1)).default([]),
            settings: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
          })
          .strict(),
      )
      .min(1, 'List at least one company.'),
  })
  .strict();

/**
 * Turn the contents of a tenants file into the companies to host. Every
 * company needs its own DATABASE_URL and APP_URL. Other settings it does not
 * give come from the shared environment, except those that say who a company
 * is. Throws an Error that lists everything wrong.
 */
export function buildTenants(input: unknown, env: Record<string, string | undefined> = process.env): Tenant[] {
  const file = TenantsFileSchema.safeParse(input);
  if (!file.success) throw new Error('The tenants file is not valid:\n' + z.prettifyError(file.error));
  const known = Object.keys(EnvSchema.shape) as Key[];
  const shared = Object.fromEntries(known.filter((k) => !COMPANY_KEYS.includes(k)).map((k) => [k, env[k]]));
  const issues: string[] = [];
  const tenants: Tenant[] = [];

  for (const entry of file.data.tenants) {
    const where = 'Company "' + entry.id + '": ';
    for (const key of Object.keys(entry.settings)) {
      if (!known.includes(key as Key)) issues.push(where + key + ' is not a setting.');
      else if (PROCESS_KEYS.includes(key as Key)) issues.push(where + key + ' belongs to the whole deployment and cannot be set for one company.');
    }
    for (const key of ['DATABASE_URL', 'APP_URL'] as const) {
      if (!entry.settings[key]) issues.push(where + key + ' is required.');
    }
    const given = Object.fromEntries(Object.entries(entry.settings).map(([k, v]) => [k, String(v)]));
    const result = EnvSchema.safeParse({ ...shared, ...given, ...Object.fromEntries(PROCESS_KEYS.map((k) => [k, env[k]])) });
    if (!result.success) {
      issues.push(where + z.prettifyError(result.error).replace(/\n/g, ' '));
      continue;
    }
    const hosts = [...new Set([new URL(result.data.APP_URL).host, ...entry.hosts].map((h) => h.toLowerCase()))];
    tenants.push({ id: entry.id, name: entry.name, hosts, settings: result.data });
  }

  // Nothing may be shared between two companies: not an id, not an address, and above all not a database.
  const unique = (what: string, values: (t: Tenant) => string[]) => {
    const seen = new Map<string, string>();
    for (const tenant of tenants) {
      for (const value of values(tenant)) {
        const other = seen.get(value);
        if (other && other !== tenant.id) issues.push('Companies "' + other + '" and "' + tenant.id + '" have the same ' + what + '.');
        else if (other) issues.push('Company "' + tenant.id + '" is listed twice.');
        seen.set(value, tenant.id);
      }
    }
  };
  unique('id', (t) => [t.id]);
  if (!issues.some((i) => i.includes('listed twice'))) {
    unique('web address', (t) => t.hosts);
    unique('DATABASE_URL', (t) => [databaseIdentity(String(t.settings.DATABASE_URL))]);
  }
  if (issues.length) throw new Error('The tenants file is not valid:\n- ' + [...new Set(issues)].join('\n- '));
  return tenants;
}

/** Which database a URL points at, whoever signs in to it: host, port and database name. */
function databaseIdentity(url: string): string {
  try {
    const u = new URL(url);
    return (u.hostname || 'localhost').toLowerCase() + ':' + (u.port || '5432') + u.pathname;
  } catch {
    return url;
  }
}

if (baseConfig.TENANTS_FILE) {
  try {
    setTenants(buildTenants(JSON.parse(readFileSync(resolve(baseConfig.TENANTS_FILE), 'utf8'))));
  } catch (err) {
    console.error('Could not load ' + baseConfig.TENANTS_FILE + ':\n' + (err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }
}

/**
 * Settings a system admin saved in the web UI, per company ('' for the single
 * company). They are kept in the company's database and loaded into memory,
 * and they win over the environment and the tenants file.
 */
const overrides = new Map<string, Partial<Settings>>();

/** Replace what the web UI overrides for the current company. */
export function setSettingOverrides(values: Partial<Settings>): void {
  overrides.set(currentTenant()?.id ?? '', values);
}

/**
 * A setting as whoever runs the server gave it, in the environment or the tenants file,
 * whatever was saved in the web UI since.
 */
export const environmentSetting = <K extends Key>(key: K): Settings[K] => ((currentTenant()?.settings as Settings | undefined) ?? baseConfig)[key];

/**
 * The settings in force right now: the current company's when several are
 * hosted, the process's otherwise. With several companies, reading a company
 * setting outside any company's context is a bug, and throws instead of
 * quietly answering with someone else's value.
 */
export const config: Settings = new Proxy(baseConfig, {
  get(target, prop) {
    const tenant = currentTenant();
    if (tenant || !isMultiTenant()) {
      const saved = overrides.get(tenant?.id ?? '') as Record<string | symbol, unknown> | undefined;
      if (saved && saved[prop] !== undefined) return saved[prop];
    }
    if (tenant) return tenant.settings[prop as string];
    if (isMultiTenant() && typeof prop === 'string' && prop in target && !PROCESS_KEYS.includes(prop as Key)) {
      throw new Error('The setting ' + prop + ' was read outside any company\'s context.');
    }
    return Reflect.get(target, prop);
  },
  set(target, prop, value) {
    const tenant = currentTenant();
    if (tenant) tenant.settings[prop as string] = value;
    else Reflect.set(target, prop, value);
    return true;
  },
});
