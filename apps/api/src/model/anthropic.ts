import Anthropic from '@anthropic-ai/sdk';
import {
  ModelError,
  NO_AI_MODEL,
  type CompleteRequest,
  type ModelFile,
  type CompleteResult,
  type ModelAdapter,
} from './adapter';
import { noteKeyRefused, noteKeyWorks } from './key-check';
import { listingFailure, type Listing } from './listing';
import { parseStructured } from './validate';

export interface AnthropicAdapterOptions {
  apiKey?: string;
  defaultModel: string;
  /** Re-run on a fallback model when a safety classifier declines a request. */
  refusalFallback: boolean;
}

const DEFAULT_MAX_TOKENS = 16_000;

/** Claude, through the Messages API with structured outputs. */
export class AnthropicAdapter implements ModelAdapter {
  readonly provider = 'anthropic';
  private readonly client: Anthropic;

  constructor(private readonly options: AnthropicAdapterOptions) {
    // Without an explicit key the SDK reads ANTHROPIC_API_KEY from the environment.
    this.client = new Anthropic(options.apiKey ? { apiKey: options.apiKey } : {});
  }

  /** The key this adapter calls with: its own, else the one in the environment. */
  private key(): string | undefined {
    return this.options.apiKey || process.env.ANTHROPIC_API_KEY || undefined;
  }

  async complete<T = unknown>(request: CompleteRequest): Promise<CompleteResult<T>> {
    // Without a key every call fails; say so plainly rather than with the SDK's error.
    if (!this.options.apiKey && !process.env.ANTHROPIC_API_KEY) throw new ModelError('provider', NO_AI_MODEL);
    const started = Date.now();
    let response: Anthropic.Beta.BetaMessage;
    try {
      // `temperature` is deliberately not sent: current Claude models reject it.
      response = await this.client.beta.messages.create({
        model: request.model ?? this.options.defaultModel,
        max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
        ...(request.system ? { system: request.system } : {}),
        messages: withFiles(request),
        output_config: { format: { type: 'json_schema', schema: request.jsonSchema } },
        ...(this.options.refusalFallback
          ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }
          : {}),
      });
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError) noteKeyRefused(this.key());
      throw toModelError(err);
    }
    noteKeyWorks(this.key());

    if (response.stop_reason === 'refusal') {
      const category = response.stop_details?.category;
      throw new ModelError('refusal', `The model declined this request${category ? ` (${category})` : ''}.`);
    }
    if (response.stop_reason === 'max_tokens') {
      throw new ModelError('truncated', 'The model response was cut off at the token limit.');
    }

    const text = response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');
    return {
      structured: parseStructured<T>(text, request.jsonSchema),
      model: response.model,
      usage: { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens },
      latencyMs: Date.now() - started,
      raw: response,
    };
  }
}

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'] as const;
type ImageType = (typeof IMAGE_TYPES)[number];

/** PDFs go to Claude as documents and images as images, placed before the text of the last message. */
function fileBlock(file: ModelFile): Anthropic.Beta.BetaContentBlockParam | null {
  const data = file.data.toString('base64');
  if (file.mediaType === 'application/pdf') {
    return { type: 'document', title: file.filename, source: { type: 'base64', media_type: 'application/pdf', data } };
  }
  if ((IMAGE_TYPES as readonly string[]).includes(file.mediaType)) {
    return { type: 'image', source: { type: 'base64', media_type: file.mediaType as ImageType, data } };
  }
  return null;
}

function withFiles(request: CompleteRequest): Anthropic.Beta.BetaMessageParam[] {
  const blocks = (request.files ?? []).map(fileBlock).filter((b): b is Anthropic.Beta.BetaContentBlockParam => b !== null);
  return request.messages.map((message, i) =>
    blocks.length && i === request.messages.length - 1
      ? { role: message.role, content: [...blocks, { type: 'text' as const, text: message.content }] }
      : message,
  );
}

function toModelError(err: unknown): ModelError {
  if (err instanceof Anthropic.AuthenticationError) {
    return new ModelError('provider', 'The Anthropic API key is missing or invalid.', false, { cause: err });
  }
  if (err instanceof Anthropic.RateLimitError) {
    return new ModelError('provider', 'The model provider is rate limiting requests.', true, { cause: err });
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new ModelError('provider', 'Could not reach the model provider.', true, { cause: err });
  }
  if (err instanceof Anthropic.APIError) {
    const status = typeof err.status === 'number' ? err.status : 0;
    return new ModelError('provider', `Model provider error ${status || ''}: ${err.message}`.trim(), status >= 500, {
      cause: err,
    });
  }
  const message = err instanceof Error ? err.message : String(err);
  return new ModelError('provider', `Model call failed: ${message}`, false, { cause: err });
}

/* ---------- The models offered ---------- */

const ANTHROPIC_FAMILY = /^claude-(?:[\d-]*?-)?([a-z]+)(?:-|$)/;

/** Claude models: the list names each one for people. */
export async function listAnthropicModels(apiKey: string, fetchFn: typeof fetch): Promise<Listing> {
  const res = await fetchFn('https://api.anthropic.com/v1/models?limit=1000', {
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(await listingFailure(res));
  const body = (await res.json()) as { data?: { id: string; display_name?: string; created_at?: string }[] };
  const data = body.data ?? [];
  const models = data.flatMap((m) => {
    const family = ANTHROPIC_FAMILY.exec(m.id)?.[1];
    if (!family) return [];
    return [{ id: m.id, label: m.display_name || m.id, provider: 'anthropic' as const, family, created: Date.parse(m.created_at ?? '') / 1000 || 0 }];
  });
  return { models, offered: data.map((m) => m.id) };
}
