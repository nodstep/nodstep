/**
 * Any server that speaks OpenAI's Chat Completions API: Ollama or LM Studio
 * on the company's own computers, or a service such as OpenRouter, DeepSeek,
 * Mistral or Groq. One server at a time, at the address the admin gives.
 *
 * In Nodstep its models are named "compatible/" and the server's own name, so
 * that a step can name one beside the other providers' models; the prefix is
 * taken off before the server is asked.
 */
import OpenAI from 'openai';
import { PROVIDERS } from '@nodstep/shared';
import { StepError } from '../engine/types';
import { ModelError, type CompleteRequest, type CompleteResult, type ModelAdapter, type ModelFile } from './adapter';
import { noteKeyRefused, noteKeyWorks } from './key-check';
import { listingFailure, type Listing } from './listing';
import { responseFormat } from './openai';
import { parseStructured } from './validate';

export interface CompatibleAdapterOptions {
  baseUrl?: string;
  apiKey?: string;
  defaultModel: string;
  /** Replaces the HTTP client, for tests. */
  fetch?: typeof fetch;
}

const PREFIX = PROVIDERS.compatible.modelPrefix;
const DEFAULT_MAX_TOKENS = 16_000;
/** Said when the server's address is not given. */
export const NO_SERVER = 'No address is saved for the OpenAI-compatible server. A system admin gives it under Settings, in AI model.';

/** The server's own name of a model: without "compatible/". */
export const serverModel = (model: string): string => (model.startsWith(PREFIX) ? model.slice(PREFIX.length) : model);

/**
 * Servers and models that do not accept a JSON schema for the answer, so
 * that they are asked for plain JSON at once next time. In memory: a restart
 * finds out again.
 */
const noSchema = new Set<string>();

export class CompatibleAdapter implements ModelAdapter {
  readonly provider = 'compatible';
  private readonly client: OpenAI | null;

  constructor(private readonly options: CompatibleAdapterOptions) {
    // Every setting the SDK would otherwise read from the environment is given,
    // so that the OpenAI key, organization and project are never sent to another server.
    this.client = options.baseUrl
      ? new OpenAI({
          baseURL: options.baseUrl,
          // Ollama and LM Studio need no key, but the SDK wants one.
          apiKey: options.apiKey || 'none',
          adminAPIKey: null,
          organization: null,
          project: null,
          ...(options.fetch ? { fetch: options.fetch } : {}),
        })
      : null;
  }

  async complete<T = unknown>(request: CompleteRequest): Promise<CompleteResult<T>> {
    if (!this.client) throw new ModelError('provider', NO_SERVER);
    const files = request.files ?? [];
    if (files.some((f) => f.mediaType === 'application/pdf')) {
      throw new ModelError(
        'provider',
        'The models of an OpenAI-compatible server are sent text and images only, not PDF files. Choose a Claude, GPT or Gemini model for a step that reads PDFs.',
      );
    }
    const started = Date.now();
    const model = serverModel(request.model ?? this.options.defaultModel);
    const format = responseFormat(request.jsonSchema);
    const memo = this.options.baseUrl + '\n' + model;

    const ask = (withSchema: boolean) =>
      this.client!.chat.completions.create({
        model,
        messages: messages(request, withSchema ? undefined : JSON.stringify(format.schema)),
        max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        response_format: withSchema
          ? { type: 'json_schema', json_schema: { name: 'response', schema: format.schema, strict: format.strict } }
          : { type: 'json_object' },
      });

    let response: OpenAI.Chat.Completions.ChatCompletion;
    try {
      if (noSchema.has(memo)) response = await ask(false);
      else {
        try {
          response = await ask(true);
        } catch (err) {
          // Some servers or models take no schema (DeepSeek's own API, for one). Ask for plain JSON, with the schema in the instructions.
          if (!schemaRefused(err)) throw err;
          noSchema.add(memo);
          response = await ask(false);
        }
      }
    } catch (err) {
      if (err instanceof OpenAI.AuthenticationError) noteKeyRefused(this.options.apiKey);
      throw toModelError(err, this.options.baseUrl!);
    }
    noteKeyWorks(this.options.apiKey);

    const choice = response.choices[0];
    if (choice?.message.refusal) throw new ModelError('refusal', `The model declined this request: ${choice.message.refusal}`);
    if (choice?.finish_reason === 'content_filter') throw new ModelError('refusal', 'The model declined this request (content filter).');
    if (choice?.finish_reason === 'length') throw new ModelError('truncated', 'The model response was cut off at the token limit.');

    const structured = parseStructured<unknown>(answerText(choice?.message.content ?? ''), format.schema);
    return {
      structured: (format.wrapped ? (structured as { value: unknown }).value : structured) as T,
      model: PREFIX + (response.model || model),
      usage: { inputTokens: response.usage?.prompt_tokens ?? 0, outputTokens: response.usage?.completion_tokens ?? 0 },
      latencyMs: Date.now() - started,
      raw: response,
    };
  }
}

/** A server that does not take a JSON schema answers 400 (or 422) and says so. */
function schemaRefused(err: unknown): boolean {
  return err instanceof OpenAI.APIError && (err.status === 400 || err.status === 422) && /response_format|json_schema|schema|structured/i.test(err.message);
}

/**
 * The answer, without what some models put around it: the thinking of a
 * reasoning model run on Ollama (<think>…</think>), or a Markdown code block.
 */
export function answerText(text: string): string {
  return text
    .replace(/^\s*<think>[\s\S]*?<\/think>/, '')
    .trim()
    .replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, '$1');
}

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];

function imagePart(file: ModelFile): OpenAI.Chat.Completions.ChatCompletionContentPartImage | null {
  if (!IMAGE_TYPES.includes(file.mediaType)) return null;
  return { type: 'image_url', image_url: { url: `data:${file.mediaType};base64,${file.data.toString('base64')}` } };
}

/** The messages, with the instructions first and the images before the text of the last one. */
function messages(request: CompleteRequest, schemaText?: string): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  // Asked for plain JSON, the model is told the schema; JSON mode also needs the word "JSON" in the messages.
  const system = [request.system, schemaText && 'Reply with one JSON value that matches this JSON Schema, and nothing else:\n' + schemaText].filter(Boolean).join('\n\n');
  const images = (request.files ?? []).map(imagePart).filter((p) => p !== null);
  return [
    ...(system ? [{ role: 'system' as const, content: system }] : []),
    ...request.messages.map((message, i): OpenAI.Chat.Completions.ChatCompletionMessageParam =>
      message.role === 'user' && images.length && i === request.messages.length - 1
        ? { role: 'user', content: [...images, { type: 'text', text: message.content }] }
        : { role: message.role, content: message.content },
    ),
  ];
}

/** Where to look when the server cannot be reached at a local address: in Docker, localhost is Nodstep's own container. */
function unreachable(baseUrl: string): string {
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(baseUrl);
  return (
    'Could not reach the AI server at ' +
    baseUrl +
    '.' +
    (local ? ' If Nodstep runs in Docker, localhost is Nodstep itself: use host.docker.internal in place of localhost.' : '')
  );
}

function toModelError(err: unknown, baseUrl: string): ModelError {
  if (err instanceof OpenAI.AuthenticationError) {
    return new ModelError('provider', 'The AI server refused the API key, or it needs one.', false, { cause: err });
  }
  if (err instanceof OpenAI.RateLimitError) return new ModelError('provider', 'The AI server is rate limiting requests.', true, { cause: err });
  // An address Nodstep does not connect to: said as it is, and trying again would not help.
  if (err instanceof OpenAI.APIConnectionError && err.cause instanceof StepError) return new ModelError('provider', err.cause.message, false, { cause: err });
  if (err instanceof OpenAI.APIConnectionError) return new ModelError('provider', unreachable(baseUrl), true, { cause: err });
  if (err instanceof OpenAI.APIError) {
    const status = typeof err.status === 'number' ? err.status : 0;
    return new ModelError('provider', `AI server error ${status || ''}: ${err.message}`.replace(/\s+:/, ':'), status >= 500, { cause: err });
  }
  const message = err instanceof Error ? err.message : String(err);
  return new ModelError('provider', `Model call failed: ${message}`, false, { cause: err });
}

/* ---------- The models offered ---------- */

/** Models for speech, images, embeddings and the like, which an AI step cannot use. */
const COMPATIBLE_SKIP = /(embed|whisper|tts|speech|transcri|rerank|moderation|dall-e|image-gen|stable-diffusion)/i;

/** The server's models, each one kept: a server lists what it runs, not old versions of it. */
export async function listCompatibleModels(connection: { baseUrl?: string; apiKey?: string }, fetchFn: typeof fetch): Promise<Listing> {
  if (!connection.baseUrl) throw new Error(NO_SERVER);
  let res: Response;
  try {
    res = await fetchFn(connection.baseUrl + '/models', {
      headers: connection.apiKey ? { authorization: 'Bearer ' + connection.apiKey } : {},
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err instanceof StepError)) throw err;
    throw new Error(unreachable(connection.baseUrl));
  }
  if (!res.ok) throw new Error(await listingFailure(res));
  const body = (await res.json()) as { data?: { id: string; name?: string; created?: number }[] };
  const data = body.data ?? [];
  const models = data.flatMap((m) =>
    COMPATIBLE_SKIP.test(m.id) ? [] : [{ id: PREFIX + m.id, label: m.name || m.id, provider: 'compatible' as const, family: m.id, created: m.created ?? 0 }],
  );
  return { models, offered: data.map((m) => PREFIX + m.id) };
}
