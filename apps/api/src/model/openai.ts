import OpenAI from 'openai';
import {
  ModelError,
  NO_AI_MODEL,
  type CompleteRequest,
  type CompleteResult,
  type JsonSchema,
  type ModelAdapter,
  type ModelFile,
} from './adapter';
import { noteKeyRefused, noteKeyWorks } from './key-check';
import { listingFailure, type Listing } from './listing';
import { parseStructured } from './validate';

export interface OpenAIAdapterOptions {
  apiKey?: string;
  defaultModel: string;
  /** Replaces the HTTP client, for tests. */
  fetch?: typeof fetch;
}

const DEFAULT_MAX_TOKENS = 16_000;
/**
 * OpenAI counts a model's reasoning against the output limit, while the
 * limits the platform asks for are sized for the answer alone. Below this,
 * a reasoning model can spend the whole limit thinking and answer nothing.
 */
const MIN_OUTPUT_TOKENS = 4_000;

/** GPT, through the Responses API with structured outputs. */
export class OpenAIAdapter implements ModelAdapter {
  readonly provider = 'openai';
  private readonly client: OpenAI;

  constructor(private readonly options: OpenAIAdapterOptions) {
    // Without an explicit key the SDK reads OPENAI_API_KEY from the environment.
    // A placeholder keeps the constructor from throwing; `complete` refuses first.
    this.client = new OpenAI({
      apiKey: this.key() ?? 'missing',
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  /** The key this adapter calls with: its own, else the one in the environment. */
  private key(): string | undefined {
    return this.options.apiKey || process.env.OPENAI_API_KEY || undefined;
  }

  async complete<T = unknown>(request: CompleteRequest): Promise<CompleteResult<T>> {
    // Without a key every call fails; say so plainly rather than with the SDK's error.
    if (!this.key()) throw new ModelError('provider', NO_AI_MODEL);
    const started = Date.now();
    const format = responseFormat(request.jsonSchema);
    let response: OpenAI.Responses.Response;
    try {
      // `temperature` is deliberately not sent: OpenAI's reasoning models reject it.
      response = await this.client.responses.create({
        model: request.model ?? this.options.defaultModel,
        max_output_tokens: Math.max(request.maxTokens ?? DEFAULT_MAX_TOKENS, MIN_OUTPUT_TOKENS),
        ...(request.system ? { instructions: request.system } : {}),
        input: withFiles(request),
        text: { format: { type: 'json_schema', name: 'response', schema: format.schema, strict: format.strict } },
        // The platform keeps its own trace; nothing needs to stay with OpenAI.
        store: false,
      });
    } catch (err) {
      if (err instanceof OpenAI.AuthenticationError) noteKeyRefused(this.key());
      throw toModelError(err);
    }
    noteKeyWorks(this.key());

    const refusal = response.output
      .flatMap((item) => (item.type === 'message' ? item.content : []))
      .find((part) => part.type === 'refusal');
    if (refusal) throw new ModelError('refusal', `The model declined this request${refusal.refusal ? `: ${refusal.refusal}` : '.'}`);
    if (response.status === 'incomplete') {
      const reason = response.incomplete_details?.reason;
      if (reason === 'content_filter') throw new ModelError('refusal', 'The model declined this request (content filter).');
      throw new ModelError('truncated', 'The model response was cut off at the token limit.');
    }

    const structured = parseStructured<unknown>(response.output_text, format.schema);
    return {
      structured: (format.wrapped ? (structured as { value: unknown }).value : structured) as T,
      model: response.model,
      usage: { inputTokens: response.usage?.input_tokens ?? 0, outputTokens: response.usage?.output_tokens ?? 0 },
      latencyMs: Date.now() - started,
      raw: response,
    };
  }
}

/**
 * OpenAI wants an object at the top of the schema, so any other value is
 * asked for as the `value` of one. Strict mode, which guarantees the schema,
 * accepts only schemas in which every object lists all its properties as
 * required and allows no others; other schemas are sent without it, and the
 * answer is checked against the schema here either way.
 */
export function responseFormat(schema: JsonSchema): { schema: JsonSchema; strict: boolean; wrapped: boolean } {
  const wrapped = schema.type !== 'object';
  const sent = wrapped ? { type: 'object', properties: { value: schema }, required: ['value'], additionalProperties: false } : schema;
  return { schema: sent, strict: strictCompatible(sent), wrapped };
}

function strictCompatible(node: unknown): boolean {
  if (Array.isArray(node)) return node.every(strictCompatible);
  if (!node || typeof node !== 'object') return true;
  const s = node as Record<string, unknown>;
  const isObject = s.type === 'object' || (Array.isArray(s.type) && s.type.includes('object')) || 'properties' in s;
  if (isObject) {
    const keys = Object.keys((s.properties ?? {}) as object);
    const required = Array.isArray(s.required) ? s.required : [];
    if (s.additionalProperties !== false || !keys.every((k) => required.includes(k))) return false;
  }
  return Object.entries(s).every(([key, value]) =>
    key === 'properties' || key === '$defs' || key === 'definitions'
      ? Object.values((value ?? {}) as object).every(strictCompatible)
      : typeof value === 'object'
        ? strictCompatible(value)
        : true,
  );
}

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

/** PDFs go to GPT as files and images as images, placed before the text of the last message. */
function filePart(file: ModelFile): OpenAI.Responses.ResponseInputContent | null {
  const url = `data:${file.mediaType};base64,${file.data.toString('base64')}`;
  if (file.mediaType === 'application/pdf') return { type: 'input_file', filename: file.filename, file_data: url };
  if (IMAGE_TYPES.includes(file.mediaType)) return { type: 'input_image', image_url: url, detail: 'auto' };
  return null;
}

function withFiles(request: CompleteRequest): OpenAI.Responses.ResponseInputItem[] {
  const parts = (request.files ?? []).map(filePart).filter((p): p is OpenAI.Responses.ResponseInputContent => p !== null);
  return request.messages.map((message, i) =>
    parts.length && i === request.messages.length - 1 && message.role === 'user'
      ? { role: 'user' as const, content: [...parts, { type: 'input_text' as const, text: message.content }] }
      : { role: message.role, content: message.content },
  );
}

/** What went wrong in a call made with OpenAI's SDK, to OpenAI or to another provider that speaks its API. */
export function toModelError(err: unknown, provider = 'OpenAI'): ModelError {
  if (err instanceof OpenAI.AuthenticationError) {
    return new ModelError('provider', `The ${provider} API key is missing or invalid.`, false, { cause: err });
  }
  if (err instanceof OpenAI.RateLimitError) {
    return new ModelError('provider', 'The model provider is rate limiting requests.', true, { cause: err });
  }
  if (err instanceof OpenAI.APIConnectionError) {
    return new ModelError('provider', 'Could not reach the model provider.', true, { cause: err });
  }
  if (err instanceof OpenAI.APIError) {
    const status = typeof err.status === 'number' ? err.status : 0;
    return new ModelError('provider', `Model provider error ${status || ''}: ${err.message}`.trim(), status >= 500, {
      cause: err,
    });
  }
  const message = err instanceof Error ? err.message : String(err);
  return new ModelError('provider', `Model call failed: ${message}`, false, { cause: err });
}

/* ---------- The models offered ---------- */

/** Kinds of OpenAI model an AI step cannot use, or dated copies of one that can. */
const OPENAI_SKIP = /(audio|realtime|transcribe|tts|image|dall-e|embedding|search|moderation|instruct|computer-use|codex|deep-research|-\d{4}-\d{2}-\d{2}$|-\d{4}$|preview|chat-latest)/;

/** "gpt-6.2-astra" as "GPT-6.2 Astra", "o3-pro" as "o3 Pro". */
function openaiLabel(id: string): string {
  const [first, ...rest] = id.split('-');
  const name = /^\d/.test(rest[0] ?? '') ? first!.toUpperCase() + '-' + rest.shift() : first!.replace(/^gpt$/, 'GPT');
  return [name, ...rest.map((w) => w.charAt(0).toUpperCase() + w.slice(1))].join(' ');
}

/** GPT and o-series models for text. The list also has every other kind of OpenAI model, which are left out. */
export async function listOpenAIModels(apiKey: string, fetchFn: typeof fetch): Promise<Listing> {
  const res = await fetchFn('https://api.openai.com/v1/models', { headers: { authorization: 'Bearer ' + apiKey }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(await listingFailure(res));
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
