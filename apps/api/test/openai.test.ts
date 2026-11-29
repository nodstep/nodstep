/** The OpenAI adapter: what it sends, and how it reads what comes back. No real calls are made. */
import { describe, expect, it } from 'vitest';
import { ModelError, NO_AI_MODEL, OpenAIAdapter } from '../src/model';
import { costOf } from '../src/model/pricing';
import { responseFormat } from '../src/model/openai';

const SCHEMA = {
  type: 'object',
  properties: { amount: { type: 'number' }, supplier: { type: 'string' } },
  required: ['amount', 'supplier'],
  additionalProperties: false,
};

/** A fake OpenAI server: records each request body and answers with `reply`. */
function fakeServer(reply: (body: Record<string, unknown>) => { status?: number; json: unknown }) {
  const sent: Record<string, unknown>[] = [];
  const fetch = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    sent.push(body);
    const { status = 200, json } = reply(body);
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return { sent, fetch };
}

const answer = (text: string, extra: Record<string, unknown> = {}) => ({
  id: 'resp_1',
  object: 'response',
  model: 'gpt-6.2-astra-2026-10-01',
  status: 'completed',
  output: [{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }],
  usage: { input_tokens: 120, output_tokens: 30, total_tokens: 150 },
  ...extra,
});

describe('the OpenAI adapter', () => {
  it('asks for structured output and returns the parsed answer', async () => {
    const server = fakeServer(() => ({ json: answer('{"amount": 3480, "supplier": "Brother Direct"}') }));
    const adapter = new OpenAIAdapter({ apiKey: 'sk-test', defaultModel: 'gpt-6.2-astra', fetch: server.fetch });
    const res = await adapter.complete({
      system: 'Extract the request.',
      messages: [{ role: 'user', content: 'Two printers, HKD 3,480.' }],
      files: [{ filename: 'quote.pdf', mediaType: 'application/pdf', data: Buffer.from('%PDF') }],
      jsonSchema: SCHEMA,
      maxTokens: 200,
    });
    expect(res.structured).toEqual({ amount: 3480, supplier: 'Brother Direct' });
    expect(res.usage).toEqual({ inputTokens: 120, outputTokens: 30 });
    expect(costOf(res.model, res.usage)).toBeCloseTo((120 * 8 + 30 * 40) / 1e6);

    const body = server.sent[0]!;
    expect(body).toMatchObject({
      model: 'gpt-6.2-astra',
      instructions: 'Extract the request.',
      store: false,
      text: { format: { type: 'json_schema', name: 'response', schema: SCHEMA, strict: true } },
    });
    // Room for reasoning, above the small limit asked for.
    expect(body.max_output_tokens).toBe(4000);
    expect(body).not.toHaveProperty('temperature');
    const [message] = body.input as { role: string; content: { type: string }[] }[];
    expect(message!.content.map((p) => p.type)).toEqual(['input_file', 'input_text']);
  });

  it('asks for a value that is not an object inside one, and unwraps it', async () => {
    const server = fakeServer(() => ({ json: answer('{"value": ["a", "b"]}') }));
    const adapter = new OpenAIAdapter({ apiKey: 'sk-test', defaultModel: 'gpt-6-luna', fetch: server.fetch });
    const res = await adapter.complete({ messages: [{ role: 'user', content: 'List.' }], jsonSchema: { type: 'array', items: { type: 'string' } } });
    expect(res.structured).toEqual(['a', 'b']);
  });

  it('uses strict mode only for schemas OpenAI accepts in it', () => {
    expect(responseFormat(SCHEMA).strict).toBe(true);
    expect(responseFormat({ type: 'object', properties: { a: { type: 'string' } } }).strict).toBe(false);
    expect(responseFormat({ ...SCHEMA, required: ['amount'] }).strict).toBe(false);
    const nested = { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: { x: { type: 'number' } } } } }, required: ['items'], additionalProperties: false };
    expect(responseFormat(nested).strict).toBe(false);
  });

  it('reports refusals, truncation and a refused key plainly', async () => {
    const refusing = fakeServer(() => ({
      json: answer('', { output: [{ type: 'message', id: 'm', role: 'assistant', status: 'completed', content: [{ type: 'refusal', refusal: 'I cannot help with that.' }] }] }),
    }));
    const call = (fetch: typeof globalThis.fetch) =>
      new OpenAIAdapter({ apiKey: 'sk-test', defaultModel: 'gpt-6.2-astra', fetch }).complete({ messages: [{ role: 'user', content: 'x' }], jsonSchema: SCHEMA });
    await expect(call(refusing.fetch)).rejects.toMatchObject({ kind: 'refusal' });

    const cut = fakeServer(() => ({ json: answer('{"amount": 1', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }) }));
    await expect(call(cut.fetch)).rejects.toMatchObject({ kind: 'truncated' });

    const badKey = fakeServer(() => ({ status: 401, json: { error: { message: 'Incorrect API key provided', type: 'invalid_request_error', code: 'invalid_api_key' } } }));
    const err = await call(badKey.fetch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect((err as ModelError).message).toContain('OpenAI API key');
  });

  it('says plainly that no key is given', async () => {
    const saved = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      const adapter = new OpenAIAdapter({ defaultModel: 'gpt-6.2-astra' });
      await expect(adapter.complete({ messages: [{ role: 'user', content: 'x' }], jsonSchema: SCHEMA })).rejects.toThrow(NO_AI_MODEL);
    } finally {
      if (saved !== undefined) process.env.OPENAI_API_KEY = saved;
    }
  });
});
