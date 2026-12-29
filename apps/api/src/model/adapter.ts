/**
 * Provider-neutral model interface.
 *
 * One call in, one structured object out. No actions, no memory, no loop.
 * Each provider implements `ModelAdapter`; nothing else in the platform
 * imports a provider SDK.
 */

export type JsonSchema = Record<string, unknown>;

export interface ModelMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** A file given to the model alongside the text: a PDF or an image. */
export interface ModelFile {
  filename: string;
  mediaType: string;
  data: Buffer;
}

/** A schema of an object whose fields are listed. */
export type ObjectSchema = JsonSchema & { properties: Record<string, unknown>; required: string[] };

export interface CompleteRequest {
  /** Instructions for the model. Data to work on goes in `messages`. */
  system?: string;
  messages: ModelMessage[];
  /** Files for the model to read, where the provider supports them. Sent with the last message. */
  files?: ModelFile[];
  /** The response must be one JSON value matching this schema. */
  jsonSchema: JsonSchema;
  /**
   * The same answer, described more closely: it is one of these objects, with
   * its fields written in this order. Large models need only `jsonSchema`; an
   * OpenAI-compatible server, which may run a small one, is sent these.
   */
  shapes?: ObjectSchema[];
  /**
   * The most characters a top-level text field may have. An OpenAI-compatible
   * server is asked to hold the model to it, as a small one may otherwise go on
   * writing until it is cut off. The answer is not checked against it.
   */
  textLimits?: Record<string, number>;
  /** Defaults to the platform default model. */
  model?: string;
  maxTokens?: number;
  /** Passed on only to providers that accept it. */
  temperature?: number;
}

export interface CompleteResult<T = unknown> {
  /** The parsed response, already validated against the schema. */
  structured: T;
  /** The model that produced the response. */
  model: string;
  usage: { inputTokens: number; outputTokens: number };
  latencyMs: number;
  /** The provider's raw response, for the step-run trace. */
  raw: unknown;
}

export interface ModelAdapter {
  readonly provider: string;
  complete<T = unknown>(request: CompleteRequest): Promise<CompleteResult<T>>;
}

export type ModelErrorKind =
  /** The provider declined the request. */
  | 'refusal'
  /** The response hit the token limit before it was complete. */
  | 'truncated'
  /** The response was not valid JSON or did not match the schema. */
  | 'invalid_output'
  /** Missing key, bad request, rate limit, outage. */
  | 'provider';

/** Said wherever the AI is needed but no key has been given yet. */
export const NO_AI_MODEL =
  'No AI model is connected yet, so the AI cannot do this. A system admin adds the AI provider\'s API key under Settings, in AI model.';

export const AI_KEY_REFUSED =
  'The AI provider refused the API key, so the AI cannot do this. A system admin enters a working key under Settings, in AI model.';

export class ModelError extends Error {
  constructor(
    public readonly kind: ModelErrorKind,
    message: string,
    /** True when the same request may succeed if tried again later. */
    public readonly retryable = false,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'ModelError';
  }
}
