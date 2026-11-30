import { ApiError, FinishReason, GoogleGenAI, type Content, type GenerateContentResponse, type Part } from '@google/genai';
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

export interface GeminiAdapterOptions {
  apiKey?: string;
  defaultModel: string;
  /** Replaces the HTTP client, for tests. */
  fetch?: typeof fetch;
}

const DEFAULT_MAX_TOKENS = 16_000;
/**
 * Gemini counts a model's thinking against the output limit, while the
 * limits the platform asks for are sized for the answer alone. Below this,
 * a thinking model can spend the whole limit thinking and answer nothing.
 */
const MIN_OUTPUT_TOKENS = 4_000;

/** Why a response may stop, other than finishing, that means the model declined. */
const DECLINED: string[] = [
  FinishReason.SAFETY,
  FinishReason.RECITATION,
  FinishReason.BLOCKLIST,
  FinishReason.PROHIBITED_CONTENT,
  FinishReason.SPII,
  FinishReason.IMAGE_SAFETY,
  FinishReason.IMAGE_PROHIBITED_CONTENT,
];

/**
 * Gemini, through the generateContent API with structured output. Google
 * also offers the newer Interactions API, but it keeps each conversation on
 * Google's side by default and is made for agents that take many turns;
 * the platform makes one call at a time and keeps its own trace.
 */
export class GeminiAdapter implements ModelAdapter {
  readonly provider = 'gemini';
  private readonly client: GoogleGenAI;

  constructor(private readonly options: GeminiAdapterOptions) {
    this.client = new GoogleGenAI({
      // A placeholder keeps the constructor from failing; `complete` refuses first.
      apiKey: this.key() ?? 'missing',
      ...(options.fetch ? { httpOptions: { fetch: options.fetch } } : {}),
    });
  }

  /** The key this adapter calls with: its own, else the one in the environment. */
  private key(): string | undefined {
    return this.options.apiKey || process.env.GEMINI_API_KEY || undefined;
  }

  async complete<T = unknown>(request: CompleteRequest): Promise<CompleteResult<T>> {
    // Without a key every call fails; say so plainly rather than with the SDK's error.
    if (!this.key()) throw new ModelError('provider', NO_AI_MODEL);
    const started = Date.now();
    const format = responseFormat(request.jsonSchema);
    let response: GenerateContentResponse;
    try {
      response = await this.client.models.generateContent({
        model: request.model ?? this.options.defaultModel,
        contents: withFiles(request),
        config: {
          ...(request.system ? { systemInstruction: request.system } : {}),
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          maxOutputTokens: Math.max(request.maxTokens ?? DEFAULT_MAX_TOKENS, MIN_OUTPUT_TOKENS),
          responseMimeType: 'application/json',
          responseJsonSchema: format.schema,
          // The platform keeps its own trace; Google need not log the request.
          store: false,
        },
      });
    } catch (err) {
      if (refusedKey(err)) noteKeyRefused(this.key());
      throw toModelError(err);
    }
    noteKeyWorks(this.key());

    const blocked = response.promptFeedback?.blockReason;
    if (blocked) throw new ModelError('refusal', `The model declined this request (${blocked}).`);
    const reason = response.candidates?.[0]?.finishReason;
    if (reason === FinishReason.MAX_TOKENS) throw new ModelError('truncated', 'The model response was cut off at the token limit.');
    if (reason && DECLINED.includes(reason)) throw new ModelError('refusal', `The model declined this request (${reason}).`);

    const structured = parseStructured<unknown>(response.text ?? '', format.schema);
    const usage = response.usageMetadata;
    return {
      structured: (format.wrapped ? (structured as { value: unknown }).value : structured) as T,
      model: response.modelVersion ?? request.model ?? this.options.defaultModel,
      // Thinking is billed as output.
      usage: { inputTokens: usage?.promptTokenCount ?? 0, outputTokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0) },
      latencyMs: Date.now() - started,
      raw: response,
    };
  }
}

/** Gemini's examples all ask for an object, so any other value is asked for as the `value` of one. */
export function responseFormat(schema: JsonSchema): { schema: JsonSchema; wrapped: boolean } {
  if (schema.type === 'object') return { schema, wrapped: false };
  return { schema: { type: 'object', properties: { value: schema }, required: ['value'], additionalProperties: false }, wrapped: true };
}

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

/** PDFs and images go to Gemini as inline data, placed before the text of the last message. */
function filePart(file: ModelFile): Part | null {
  if (file.mediaType !== 'application/pdf' && !IMAGE_TYPES.includes(file.mediaType)) return null;
  return { inlineData: { mimeType: file.mediaType, data: file.data.toString('base64') } };
}

function withFiles(request: CompleteRequest): Content[] {
  const parts = (request.files ?? []).map(filePart).filter((p): p is Part => p !== null);
  return request.messages.map((message, i) => {
    const role = message.role === 'assistant' ? 'model' : 'user';
    const text = { text: message.content };
    return { role, parts: parts.length && i === request.messages.length - 1 && role === 'user' ? [...parts, text] : [text] };
  });
}

/** Gemini answers a key it does not know with 400 API_KEY_INVALID, and a blocked one with 401 or 403. */
function refusedKey(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  return err.status === 401 || err.status === 403 || (err.status === 400 && /API_KEY_INVALID|API key not valid/i.test(err.message));
}

function toModelError(err: unknown): ModelError {
  if (refusedKey(err)) return new ModelError('provider', 'The Gemini API key is missing or invalid.', false, { cause: err });
  if (err instanceof ApiError) {
    if (err.status === 429) return new ModelError('provider', 'The model provider is rate limiting requests.', true, { cause: err });
    return new ModelError('provider', `Model provider error ${err.status || ''}: ${apiMessage(err)}`.replace(/\s+:/, ':'), err.status >= 500, { cause: err });
  }
  // fetch failing outright: no answer came back.
  if (err instanceof TypeError) return new ModelError('provider', 'Could not reach the model provider.', true, { cause: err });
  const message = err instanceof Error ? err.message : String(err);
  return new ModelError('provider', `Model call failed: ${message}`, false, { cause: err });
}

/** The SDK puts the whole JSON error body in the message; keep only what it says. */
function apiMessage(err: ApiError): string {
  const json = /\{[\s\S]*\}/.exec(err.message)?.[0];
  try {
    return (JSON.parse(json ?? '') as { error?: { message?: string } }).error?.message || err.message;
  } catch {
    return err.message;
  }
}

/* ---------- The models offered ---------- */

/**
 * Gemini models for text, such as gemini-4-carbon or gemini-3.5-flash-lite:
 * "gemini-", a version, then the family. Previews, dated copies and moving
 * aliases are left out, like models for speech, images or embeddings.
 */
const GEMINI_MODEL = /^gemini-(\d+(?:\.\d+)?)-([a-z]+(?:-[a-z]+)*)$/;
const GEMINI_SKIP = /(preview|exp|latest|tts|live|audio|image|embedding|robotics|computer-use|thinking)/;

/** Gemini models: the list names each one for people. It gives no dates, so the version says which is newest. */
export async function listGeminiModels(apiKey: string, fetchFn: typeof fetch): Promise<Listing> {
  type Model = { name: string; displayName?: string; supportedGenerationMethods?: string[]; supportedActions?: string[] };
  const data: Model[] = [];
  let pageToken = '';
  // A few pages at most: one is enough today.
  for (let page = 0; page < 5; page++) {
    const url = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000' + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
    const res = await fetchFn(url, { headers: { 'x-goog-api-key': apiKey }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(res.status === 400 ? await keyFailure(res) : await listingFailure(res));
    const body = (await res.json()) as { models?: Model[]; nextPageToken?: string };
    data.push(...(body.models ?? []));
    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }
  const ids = data.map((m) => ({ ...m, id: m.name.replace(/^models\//, '') }));
  const models = ids.flatMap((m) => {
    const methods = m.supportedGenerationMethods ?? m.supportedActions;
    if (methods && !methods.includes('generateContent')) return [];
    if (GEMINI_SKIP.test(m.id)) return [];
    const match = GEMINI_MODEL.exec(m.id);
    if (!match) return [];
    return [{ id: m.id, label: m.displayName || m.id, provider: 'gemini' as const, family: match[2]!, created: Number(match[1]) }];
  });
  return { models, offered: ids.map((m) => m.id) };
}

/** Gemini refuses an unknown key with 400, where the others use 401. */
async function keyFailure(res: Response): Promise<string> {
  const text = await res.clone().text().catch(() => '');
  return /API_KEY_INVALID|API key not valid/i.test(text) ? 'The provider refused the API key.' : listingFailure(res);
}
