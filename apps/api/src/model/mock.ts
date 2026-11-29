import type { CompleteRequest, CompleteResult, ModelAdapter } from './adapter';
import { parseStructured } from './validate';

export type MockResponder = (request: CompleteRequest) => unknown;

/** A plausible value for a JSON Schema: first enum value, first alternative, "sample", 1. */
export function sampleFor(schema: unknown): unknown {
  const s = (schema ?? {}) as Record<string, unknown>;
  if ('const' in s) return s.const;
  if (Array.isArray(s.enum)) return s.enum[0];
  if (Array.isArray(s.anyOf)) return sampleFor(s.anyOf[0]);
  const type = Array.isArray(s.type) ? s.type[0] : s.type;
  switch (type) {
    case 'object':
      return Object.fromEntries(
        Object.entries((s.properties ?? {}) as Record<string, unknown>).map(([k, v]) => [k, sampleFor(v)]),
      );
    case 'array':
      // One item, so a sample result carries a sample evidence entry like a real one.
      return s.items ? [sampleFor(s.items)] : [];
    case 'string':
      return 'sample';
    case 'number':
    case 'integer':
      return 1;
    case 'boolean':
      return true;
    default:
      return null;
  }
}

/**
 * A model that returns canned answers. Used by automated tests and dry runs,
 * so they need no API key and cost nothing.
 */
export class MockAdapter implements ModelAdapter {
  readonly provider = 'mock';
  readonly calls: CompleteRequest[] = [];

  /** With no responder, answers every request with a sample that fits its schema. */
  constructor(private responder: MockResponder = (request) => sampleFor(request.jsonSchema)) {}

  respondWith(responder: MockResponder): void {
    this.responder = responder;
  }

  async complete<T = unknown>(request: CompleteRequest): Promise<CompleteResult<T>> {
    this.calls.push(request);
    const value = this.responder(request);
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return {
      // Validated like a real response, so tests exercise the same checks.
      structured: parseStructured<T>(text, request.jsonSchema),
      model: request.model ?? 'mock',
      usage: { inputTokens: 0, outputTokens: 0 },
      latencyMs: 0,
      raw: { text },
    };
  }
}
