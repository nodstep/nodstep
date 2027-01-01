/** The xAI adapter: what it sends, and how it reads what comes back. No real calls are made. */
import { describe, expect, it } from 'vitest';
import { ModelError, NO_AI_MODEL, XaiAdapter } from '../src/model';
import { costOf } from '../src/model/pricing';

const SCHEMA = {
  type: 'object',
  properties: { amount: { type: 'number' }, supplier: { type: 'string' } },
  required: ['amount', 'supplier'],
  additionalProperties: false,
};

/** A fake xAI server: records each request and answers with `reply`. */
function fakeServer(reply: (body: Record<string, unknown>) => { status?: number; json: unknown }) {
  const sent: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const fetch = (async (url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    sent.push({ url: String(url), headers: new Headers(init?.headers), body });
    const { status = 200, json } = reply(body);
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return { sent, fetch };
}

const answer = (text: string, extra: Record<string, unknown> = {}) => ({
  id: 'resp_1',
  object: 'response',
  model: 'grok-4.7',
  status: 'completed',
  output: [
    { type: 'reasoning', id: 'rs_1', summary: [] },
    { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] },
  ],
  usage: { input_tokens: 120, output_tokens: 30, total_tokens: 150 },
  ...extra,
});

const adapter = (fetch: typeof globalThis.fetch) => new XaiAdapter({ apiKey: 'xai-test', defaultModel: 'grok-4.7', fetch });
const ask = { messages: [{ role: 'user' as const, content: 'x' }], jsonSchema: SCHEMA };

describe('the xAI adapter', () => {
  it('asks xAI for structured output and returns the parsed answer', async () => {
    const server = fakeServer(() => ({ json: answer('{"amount": 3480, "supplier": "Brother Direct"}') }));
    const res = await adapter(server.fetch).complete({
      system: 'Extract the request.',
      messages: [{ role: 'user', content: 'Two printers, HKD 3,480.' }],
      files: [
        { filename: 'quote.png', mediaType: 'image/png', data: Buffer.from('png') },
        { filename: 'notes.docx', mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data: Buffer.from('docx') },
      ],
      jsonSchema: SCHEMA,
      maxTokens: 200,
    });
    expect(res.structured).toEqual({ amount: 3480, supplier: 'Brother Direct' });
    expect(res.model).toBe('grok-4.7');
    expect(res.usage).toEqual({ inputTokens: 120, outputTokens: 30 });
    expect(costOf(res.model, res.usage)).toBeCloseTo((120 * 2 + 30 * 6) / 1e6);

    const { url, headers, body } = server.sent[0]!;
    expect(url).toBe('https://api.grok.com/v1/responses');
    expect(headers.get('authorization')).toBe('Bearer xai-test');
    expect(body).toMatchObject({
      model: 'grok-4.7',
      instructions: 'Extract the request.',
      store: false,
      max_output_tokens: 200,
      text: { format: { type: 'json_schema', name: 'response', schema: SCHEMA, strict: true } },
    });
    expect(body).not.toHaveProperty('temperature');
    const [message] = body.input as { role: string; content: { type: string; image_url?: string }[] }[];
    expect(message!.content.map((p) => p.type)).toEqual(['input_image', 'input_text']);
    expect(message!.content[0]!.image_url).toBe('data:image/png;base64,' + Buffer.from('png').toString('base64'));
  });

  it("never sends OpenAI's own key, organization or project to xAI", async () => {
    const saved = { key: process.env.OPENAI_API_KEY, org: process.env.OPENAI_ORG_ID, project: process.env.OPENAI_PROJECT_ID };
    process.env.OPENAI_API_KEY = 'sk-openai-secret';
    process.env.OPENAI_ORG_ID = 'org-secret';
    process.env.OPENAI_PROJECT_ID = 'proj-secret';
    try {
      const server = fakeServer(() => ({ json: answer('{"amount": 1, "supplier": "a"}') }));
      await adapter(server.fetch).complete(ask);
      const all = JSON.stringify([...server.sent[0]!.headers.entries()]);
      expect(all).not.toContain('secret');
    } finally {
      for (const [name, value] of [['OPENAI_API_KEY', saved.key], ['OPENAI_ORG_ID', saved.org], ['OPENAI_PROJECT_ID', saved.project]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('asks for a value that is not an object inside one, and unwraps it', async () => {
    const server = fakeServer(() => ({ json: answer('{"value": ["a", "b"]}') }));
    const res = await adapter(server.fetch).complete({ messages: [{ role: 'user', content: 'List.' }], jsonSchema: { type: 'array', items: { type: 'string' } } });
    expect(res.structured).toEqual(['a', 'b']);
  });

  it('refuses a PDF before anything is sent', async () => {
    const server = fakeServer(() => ({ json: answer('{}') }));
    const err = await adapter(server.fetch)
      .complete({ ...ask, files: [{ filename: 'quote.pdf', mediaType: 'application/pdf', data: Buffer.from('%PDF') }] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect((err as ModelError).message).toContain('not PDF files');
    expect(server.sent).toHaveLength(0);
  });

  it('reports truncation, a refused key and a wrong model plainly', async () => {
    const cut = fakeServer(() => ({ json: answer('{"amount": 1', { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }) }));
    await expect(adapter(cut.fetch).complete(ask)).rejects.toMatchObject({ kind: 'truncated' });

    const badKey = fakeServer(() => ({ status: 401, json: { code: 'unauthenticated:bad-credentials', error: 'Incorrect API key provided.' } }));
    const err = await adapter(badKey.fetch).complete(ask).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect((err as ModelError).message).toBe('The xAI API key is missing or invalid.');

    const wrong = fakeServer(() => ({ status: 404, json: { code: 'not-found', error: 'The model grok-9 does not exist.' } }));
    await expect(adapter(wrong.fetch).complete({ ...ask, model: 'grok-9' })).rejects.toMatchObject({ kind: 'provider', retryable: false });
  });

  it('says plainly that no key is given', async () => {
    const saved = process.env.XAI_API_KEY;
    delete process.env.XAI_API_KEY;
    try {
      await expect(new XaiAdapter({ defaultModel: 'grok-4.7' }).complete(ask)).rejects.toThrow(NO_AI_MODEL);
    } finally {
      if (saved !== undefined) process.env.XAI_API_KEY = saved;
    }
  });
});
