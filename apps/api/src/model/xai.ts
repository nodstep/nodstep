import OpenAI from 'openai';
import { ModelError, NO_AI_MODEL, type CompleteRequest, type CompleteResult, type ModelAdapter, type ModelFile } from './adapter';
import { noteKeyRefused, noteKeyWorks } from './key-check';
import { listingFailure, type Listing } from './listing';
import { responseFormat, toModelError } from './openai';
import { parseStructured } from './validate';

export interface XaiAdapterOptions {
  apiKey?: string;
  defaultModel: string;
  /** Replaces the HTTP client, for tests. */
  fetch?: typeof fetch;
}

/** Where xAI's API is served. Its older address, api.x.ai, answers the same. */
const XAI_API = 'https://api.grok.com/v1';
const DEFAULT_MAX_TOKENS = 16_000;

/** Said when a step gives a Grok model a PDF. */
export const NO_PDF =
  'Grok models are sent text and images only, not PDF files: xAI reads a PDF only after it is stored in its file service. Choose a Claude, GPT or Gemini model for a step that reads PDFs.';

/**
 * Grok, through xAI's Responses API with structured outputs. xAI speaks
 * OpenAI's API, so OpenAI's SDK is used, pointed at xAI's address.
 */
export class XaiAdapter implements ModelAdapter {
  readonly provider = 'xai';
  private readonly client: OpenAI;

  constructor(private readonly options: XaiAdapterOptions) {
    // Every setting the SDK would otherwise read from the environment is given,
    // so that the OpenAI key, organization and project are never sent to xAI.
    // A placeholder key keeps the constructor from throwing; `complete` refuses first.
    this.client = new OpenAI({
      baseURL: XAI_API,
      apiKey: this.key() ?? 'missing',
      adminAPIKey: null,
      organization: null,
      project: null,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }

  /** The key this adapter calls with: its own, else the one in the environment. */
  private key(): string | undefined {
    return this.options.apiKey || process.env.XAI_API_KEY || undefined;
  }

  async complete<T = unknown>(request: CompleteRequest): Promise<CompleteResult<T>> {
    // Without a key every call fails; say so plainly rather than with the SDK's error.
    if (!this.key()) throw new ModelError('provider', NO_AI_MODEL);
    if ((request.files ?? []).some((f) => f.mediaType === 'application/pdf')) throw new ModelError('provider', NO_PDF);
    const started = Date.now();
    const format = responseFormat(request.jsonSchema);
    let response: OpenAI.Responses.Response;
    try {
      // `temperature` is not sent, as with OpenAI: the answer is held to a schema either way.
      response = await this.client.responses.create({
        model: request.model ?? this.options.defaultModel,
        // xAI counts only the answer against this limit, not the model's reasoning.
        max_output_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
        ...(request.system ? { instructions: request.system } : {}),
        input: withImages(request),
        text: { format: { type: 'json_schema', name: 'response', schema: format.schema, strict: format.strict } },
        // The platform keeps its own trace; nothing needs to stay with xAI for later retrieval.
        store: false,
      });
    } catch (err) {
      if (err instanceof OpenAI.AuthenticationError) noteKeyRefused(this.key());
      throw toModelError(err, 'xAI');
    }
    noteKeyWorks(this.key());

    const refusal = response.output
      .flatMap((item) => (item.type === 'message' ? item.content : []))
      .find((part) => part.type === 'refusal');
    if (refusal) throw new ModelError('refusal', `The model declined this request${refusal.refusal ? `: ${refusal.refusal}` : '.'}`);
    if (response.status === 'incomplete') {
      if (response.incomplete_details?.reason === 'content_filter') throw new ModelError('refusal', 'The model declined this request (content filter).');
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

/** The kinds of image Grok reads. */
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

const imagePart = (file: ModelFile): OpenAI.Responses.ResponseInputImage => ({
  type: 'input_image',
  image_url: `data:${file.mediaType};base64,${file.data.toString('base64')}`,
  detail: 'auto',
});

/** Images are placed before the text of the last message. Other files are left out. */
function withImages(request: CompleteRequest): OpenAI.Responses.ResponseInputItem[] {
  const parts = (request.files ?? []).filter((f) => IMAGE_TYPES.includes(f.mediaType)).map(imagePart);
  return request.messages.map((message, i) =>
    parts.length && i === request.messages.length - 1 && message.role === 'user'
      ? { role: 'user' as const, content: [...parts, { type: 'input_text' as const, text: message.content }] }
      : { role: message.role, content: message.content },
  );
}

/* ---------- The models offered ---------- */

/**
 * Grok models an AI step cannot use (images, video), and those that are not
 * a main model: previews, moving names such as grok-4.7-latest, and copies
 * named with a date, such as grok-4.20-0309-reasoning.
 */
const XAI_SKIP = /(imagine|image|video|vision|beta|preview|latest|multi-agent|-\d{4}(-|$))/;

/** "grok-4.7" as "Grok 4.7". */
const xaiLabel = (id: string): string =>
  id
    .split('-')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');

/**
 * Grok models for text. Their names tell versions apart and nothing else
 * (grok-4.7, grok-4.3), and an older one may be kept on as the cheaper
 * choice, so each is listed, newest first.
 */
export async function listXaiModels(apiKey: string, fetchFn: typeof fetch): Promise<Listing> {
  const res = await fetchFn(XAI_API + '/models', { headers: { authorization: 'Bearer ' + apiKey }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(await listingFailure(res));
  const body = (await res.json()) as { data?: { id: string; created?: number }[] };
  const data = body.data ?? [];
  const models = data.flatMap((m) =>
    /^grok-\d/.test(m.id) && !XAI_SKIP.test(m.id) ? [{ id: m.id, label: xaiLabel(m.id), provider: 'xai' as const, family: m.id, created: m.created ?? 0 }] : [],
  );
  return { models, offered: data.map((m) => m.id) };
}
