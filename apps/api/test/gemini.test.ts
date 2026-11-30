/** The Gemini adapter: what it sends, and how it reads what comes back. No real calls are made. */
import { describe, expect, it } from 'vitest';
import { GeminiAdapter, ModelError, NO_AI_MODEL } from '../src/model';
import { costOf } from '../src/model/pricing';

const SCHEMA = {
  type: 'object',
  properties: { amount: { type: 'number' }, supplier: { type: 'string' } },
  required: ['amount', 'supplier'],
  additionalProperties: false,
};

/** A fake Gemini server: records each request and answers with `reply`. */
function fakeServer(reply: (body: Record<string, unknown>) => { status?: number; json: unknown }) {
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    sent.push({ url: String(url instanceof Request ? url.url : url), body });
    const { status = 200, json } = reply(body);
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return { sent, fetch };
}

const answer = (text: string, extra: Record<string, unknown> = {}, finishReason = 'STOP') => ({
  candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason, index: 0 }],
  usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30, thoughtsTokenCount: 50, totalTokenCount: 200 },
  modelVersion: 'gemini-4-carbon',
  responseId: 'r1',
  ...extra,
});

const adapter = (fetch: typeof globalThis.fetch, defaultModel = 'gemini-4-carbon') => new GeminiAdapter({ apiKey: 'AIza-test', defaultModel, fetch });
const ask = { messages: [{ role: 'user' as const, content: 'x' }], jsonSchema: SCHEMA };

describe('the Gemini adapter', () => {
  it('asks for structured output and returns the parsed answer', async () => {
    const server = fakeServer(() => ({ json: answer('{"amount": 3480, "supplier": "Brother Direct"}') }));
    const res = await adapter(server.fetch).complete({
      system: 'Extract the request.',
      messages: [{ role: 'user', content: 'Two printers, HKD 3,480.' }],
      files: [{ filename: 'quote.pdf', mediaType: 'application/pdf', data: Buffer.from('%PDF') }],
      jsonSchema: SCHEMA,
      maxTokens: 200,
      temperature: 0,
    });
    expect(res.structured).toEqual({ amount: 3480, supplier: 'Brother Direct' });
    // Thinking is billed as output, so it is counted with the answer.
    expect(res.usage).toEqual({ inputTokens: 120, outputTokens: 80 });
    expect(res.model).toBe('gemini-4-carbon');
    expect(costOf(res.model, res.usage)).toBeCloseTo((120 * 4 + 80 * 20) / 1e6);

    const { url, body } = server.sent[0]!;
    expect(url).toContain('models/gemini-4-carbon:generateContent');
    expect(url).not.toContain('AIza');
    expect(body).toMatchObject({
      systemInstruction: { parts: [{ text: 'Extract the request.' }] },
      generationConfig: { responseMimeType: 'application/json', responseJsonSchema: SCHEMA, temperature: 0, maxOutputTokens: 4000 },
      store: false,
    });
    const [message] = body.contents as { role: string; parts: Record<string, unknown>[] }[];
    expect(message!.role).toBe('user');
    expect(message!.parts).toEqual([{ inlineData: { mimeType: 'application/pdf', data: Buffer.from('%PDF').toString('base64') } }, { text: 'Two printers, HKD 3,480.' }]);
  });

  it('sends earlier answers as the model’s, and the model a request names', async () => {
    const server = fakeServer(() => ({ json: answer('{"amount": 1, "supplier": "A"}') }));
    await adapter(server.fetch).complete({
      messages: [
        { role: 'user', content: 'a' },
        { role: 'assistant', content: 'b' },
        { role: 'user', content: 'c' },
      ],
      jsonSchema: SCHEMA,
      model: 'gemini-3.8-flash',
    });
    expect(server.sent[0]!.url).toContain('models/gemini-3.8-flash:generateContent');
    expect((server.sent[0]!.body.contents as { role: string }[]).map((c) => c.role)).toEqual(['user', 'model', 'user']);
  });

  it('asks for a value that is not an object inside one, and unwraps it', async () => {
    const server = fakeServer(() => ({ json: answer('{"value": ["a", "b"]}') }));
    const res = await adapter(server.fetch).complete({ messages: [{ role: 'user', content: 'List.' }], jsonSchema: { type: 'array', items: { type: 'string' } } });
    expect(res.structured).toEqual(['a', 'b']);
    expect((server.sent[0]!.body.generationConfig as { responseJsonSchema: { required: string[] } }).responseJsonSchema.required).toEqual(['value']);
  });

  it('checks the answer against the schema itself', async () => {
    const server = fakeServer(() => ({ json: answer('{"amount": "lots"}') }));
    await expect(adapter(server.fetch).complete(ask)).rejects.toMatchObject({ kind: 'invalid_output' });
  });

  it('reports refusals, truncation and a refused key plainly', async () => {
    const blocked = fakeServer(() => ({ json: { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' }, usageMetadata: { promptTokenCount: 5 } } }));
    await expect(adapter(blocked.fetch).complete(ask)).rejects.toMatchObject({ kind: 'refusal', message: expect.stringContaining('PROHIBITED_CONTENT') });

    const unsafe = fakeServer(() => ({ json: answer('', {}, 'SAFETY') }));
    await expect(adapter(unsafe.fetch).complete(ask)).rejects.toMatchObject({ kind: 'refusal' });

    const cut = fakeServer(() => ({ json: answer('{"amount": 1', {}, 'MAX_TOKENS') }));
    await expect(adapter(cut.fetch).complete(ask)).rejects.toMatchObject({ kind: 'truncated' });

    const badKey = fakeServer(() => ({
      status: 400,
      json: { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } },
    }));
    const err = await adapter(badKey.fetch).complete(ask).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect((err as ModelError).message).toContain('Gemini API key');
    expect((err as ModelError).retryable).toBe(false);

    const busy = fakeServer(() => ({ status: 429, json: { error: { code: 429, message: 'Resource exhausted.', status: 'RESOURCE_EXHAUSTED' } } }));
    await expect(adapter(busy.fetch).complete(ask)).rejects.toMatchObject({ kind: 'provider', retryable: true });

    const wrong = fakeServer(() => ({ status: 404, json: { error: { code: 404, message: 'models/gemini-9 is not found.', status: 'NOT_FOUND' } } }));
    await expect(adapter(wrong.fetch, 'gemini-9').complete(ask)).rejects.toMatchObject({ kind: 'provider', message: 'Model provider error 404: models/gemini-9 is not found.' });
  });

  it('says plainly that no key is given', async () => {
    const saved = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      await expect(new GeminiAdapter({ defaultModel: 'gemini-4-carbon' }).complete(ask)).rejects.toThrow(NO_AI_MODEL);
    } finally {
      if (saved !== undefined) process.env.GEMINI_API_KEY = saved;
    }
  });
});
