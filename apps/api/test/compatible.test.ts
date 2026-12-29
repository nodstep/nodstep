/** The adapter for an OpenAI-compatible server, such as Ollama: what it sends, and how it reads what comes back. No real calls are made. */
import { afterEach, describe, expect, it } from 'vitest';
import { CompatibleAdapter, ModelError } from '../src/model';
import { fetchModels } from '../src/model/catalog';
import { answerText, NO_SERVER } from '../src/model/compatible';

const SCHEMA = {
  type: 'object',
  properties: { amount: { type: 'number' }, supplier: { type: 'string' } },
  required: ['amount', 'supplier'],
  additionalProperties: false,
};
const ask = { messages: [{ role: 'user' as const, content: 'Two printers, HKD 3,480.' }], jsonSchema: SCHEMA };

type Sent = { url: string; headers: Headers; body: Record<string, unknown> };
/** A fake server: records each request and answers with `reply`. */
function fakeServer(reply: (body: Record<string, unknown>, n: number) => { status?: number; json: unknown }) {
  const sent: Sent[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    sent.push({ url: String(url), headers: new Headers(init?.headers), body });
    const { status = 200, json } = reply(body, sent.length);
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  return { sent, fetch };
}

const answer = (content: string, finish_reason = 'stop') => ({
  id: 'c1',
  object: 'chat.completion',
  created: 1,
  model: 'llama3.3:70b',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason }],
  usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
});

let address = 0;
/** Each test its own address, since a server that takes no schema is remembered by address and model. */
const adapter = (fetch: typeof globalThis.fetch, apiKey?: string) =>
  new CompatibleAdapter({ baseUrl: `http://ollama-${++address}.test:11434/v1`, apiKey, defaultModel: 'compatible/llama3.3:70b', fetch });

const env = { key: process.env.OPENAI_API_KEY, org: process.env.OPENAI_ORG_ID, project: process.env.OPENAI_PROJECT_ID };
afterEach(() => {
  for (const [name, value] of [['OPENAI_API_KEY', env.key], ['OPENAI_ORG_ID', env.org], ['OPENAI_PROJECT_ID', env.project]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('the OpenAI-compatible adapter', () => {
  it('asks for structured output by the server’s own model name, and never sends the OpenAI key', async () => {
    process.env.OPENAI_API_KEY = 'sk-real-openai-key';
    process.env.OPENAI_ORG_ID = 'org-real';
    process.env.OPENAI_PROJECT_ID = 'proj-real';
    const server = fakeServer(() => ({ json: answer('{"amount": 3480, "supplier": "Brother Direct"}') }));
    const res = await adapter(server.fetch).complete({
      ...ask,
      system: 'Extract the request.',
      files: [{ filename: 'photo.png', mediaType: 'image/png', data: Buffer.from('png') }],
      maxTokens: 300,
    });
    expect(res.structured).toEqual({ amount: 3480, supplier: 'Brother Direct' });
    expect(res.model).toBe('compatible/llama3.3:70b');
    expect(res.usage).toEqual({ inputTokens: 120, outputTokens: 30 });

    const { url, headers, body } = server.sent[0]!;
    expect(url).toMatch(/^http:\/\/ollama-\d+\.test:11434\/v1\/chat\/completions$/);
    expect(body).toMatchObject({
      model: 'llama3.3:70b',
      max_tokens: 300,
      response_format: { type: 'json_schema', json_schema: { name: 'response', schema: SCHEMA, strict: true } },
    });
    const messages = body.messages as { role: string; content: unknown }[];
    expect(messages[0]).toEqual({ role: 'system', content: 'Extract the request.' });
    expect((messages[1]!.content as { type: string }[]).map((p) => p.type)).toEqual(['image_url', 'text']);
    // Ollama needs no key; the OpenAI key and organization stay with OpenAI.
    expect(headers.get('authorization')).toBe('Bearer none');
    expect(JSON.stringify([...headers])).not.toMatch(/sk-real|org-real|proj-real/);
  });

  it('sends the key given', async () => {
    const server = fakeServer(() => ({ json: answer('{"amount": 1, "supplier": "A"}') }));
    await adapter(server.fetch, 'sk-or-test-key').complete(ask);
    expect(server.sent[0]!.headers.get('authorization')).toBe('Bearer sk-or-test-key');
  });

  it('asks for plain JSON, with the schema in the instructions, from a server that takes no schema, and remembers it', async () => {
    const server = fakeServer((body) =>
      (body.response_format as { type: string }).type === 'json_schema'
        ? { status: 400, json: { error: { message: 'This response_format type is unavailable now', type: 'invalid_request_error' } } }
        : { json: answer('```json\n{"amount": 2, "supplier": "B"}\n```') },
    );
    const deepseek = adapter(server.fetch, 'sk-ds-test-key');
    expect((await deepseek.complete(ask)).structured).toEqual({ amount: 2, supplier: 'B' });
    expect(server.sent.map((s) => (s.body.response_format as { type: string }).type)).toEqual(['json_schema', 'json_object']);
    const system = (server.sent[1]!.body.messages as { role: string; content: string }[])[0]!;
    expect(system.role).toBe('system');
    expect(system.content).toContain('JSON Schema');
    expect(system.content).toContain('"supplier"');

    // Next time, plain JSON at once.
    await deepseek.complete(ask);
    expect(server.sent.map((s) => (s.body.response_format as { type: string }).type)).toEqual(['json_schema', 'json_object', 'json_object']);
  });

  it('reads the answer without a reasoning model’s thinking or a code block around it', () => {
    expect(answerText('<think>The total is 3480.</think>\n{"a": 1}')).toBe('{"a": 1}');
    expect(answerText('```json\n{"a": 1}\n```')).toBe('{"a": 1}');
    expect(answerText(' {"a": 1} ')).toBe('{"a": 1}');
  });

  it('checks the answer against the schema itself', async () => {
    const server = fakeServer(() => ({ json: answer('{"amount": "lots"}') }));
    await expect(adapter(server.fetch).complete(ask)).rejects.toMatchObject({ kind: 'invalid_output' });
  });

  it('reports PDFs, truncation, a refused key and a missing address plainly', async () => {
    const server = fakeServer(() => ({ json: answer('{}') }));
    const pdf = { ...ask, files: [{ filename: 'quote.pdf', mediaType: 'application/pdf', data: Buffer.from('%PDF') }] };
    await expect(adapter(server.fetch).complete(pdf)).rejects.toMatchObject({ kind: 'provider', message: expect.stringContaining('not PDF files') });
    expect(server.sent).toHaveLength(0);

    const cut = fakeServer(() => ({ json: answer('{"amount": 1', 'length') }));
    await expect(adapter(cut.fetch).complete(ask)).rejects.toMatchObject({ kind: 'truncated' });

    const badKey = fakeServer(() => ({ status: 401, json: { error: { message: 'Invalid API key' } } }));
    const err = await adapter(badKey.fetch, 'sk-or-bad-key').complete(ask).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect((err as ModelError).message).toContain('refused the API key');

    await expect(new CompatibleAdapter({ defaultModel: 'compatible/x' }).complete(ask)).rejects.toThrow(NO_SERVER);
  });

  describe('an answer of several shapes', () => {
    const shape = (status: string[], result: object) => ({
      type: 'object',
      properties: { status: { type: 'string', enum: status }, result, evidence: { type: 'array', items: { type: 'string' } } },
      required: ['status', 'result', 'evidence'],
      additionalProperties: false,
    });
    const RESULT = { type: 'object', properties: { supplier: { type: 'string' }, amount: { type: 'number' } }, required: ['supplier', 'amount'], additionalProperties: false };
    const STEP = shape(['result', 'needs_human'], { anyOf: [RESULT, { type: 'null' }] });
    const step = { ...ask, jsonSchema: STEP, shapes: [shape(['result'], RESULT), shape(['needs_human'], { type: 'null' })] };
    const good = { status: 'result', result: { supplier: 'A', amount: 1 }, evidence: ['A'] };

    it('is asked for with the fields in order, on a server that sorts them by name', async () => {
      const server = fakeServer((body) => {
        const { schema } = (body.response_format as { json_schema: { schema: { type: string; properties: { answer: { anyOf: (typeof STEP)[] } } } } }).json_schema;
        // No alternatives at the top: OpenAI's API refuses them there.
        expect(schema.type).toBe('object');
        const [done, asks] = schema.properties.answer.anyOf;
        for (const s of [done!, asks!]) {
          expect(Object.keys(s.properties)).toEqual(['f01_status', 'f02_result', 'f03_evidence']);
          expect(s.required).toEqual(['f01_status', 'f02_result', 'f03_evidence']);
        }
        // Fields further down keep their names.
        expect(Object.values(done!.properties)[1]).toEqual(RESULT);
        expect(Object.values(asks!.properties)[1]).toEqual({ type: 'null' });
        return { json: answer(JSON.stringify({ answer: { f01_status: 'result', f02_result: good.result, f03_evidence: ['A'] } })) };
      });
      expect((await adapter(server.fetch).complete(step)).structured).toEqual(good);
    });

    it('may come with the plain names, and is checked against the whole schema', async () => {
      const plain = fakeServer(() => ({ json: answer(JSON.stringify(good)) }));
      expect((await adapter(plain.fetch).complete(step)).structured).toEqual(good);
      const wrong = fakeServer(() => ({ json: answer('{"answer": {"f01_status": "maybe", "f02_result": null, "f03_evidence": []}}') }));
      await expect(adapter(wrong.fetch).complete(step)).rejects.toMatchObject({ kind: 'invalid_output', message: expect.stringContaining('data/status must be equal to one of') });
    });
  });

  it('is asked to keep text within the limits given', async () => {
    const server = fakeServer(() => ({ json: answer('{"amount": 1, "supplier": "A name longer than the limit"}') }));
    const res = await adapter(server.fetch).complete({ ...ask, textLimits: { supplier: 10 } });
    expect(server.sent[0]!.body.response_format).toMatchObject({
      json_schema: { schema: { properties: { amount: { type: 'number' }, supplier: { type: 'string', maxLength: 10 } } }, strict: false },
    });
    // A server that does not hold the model to it still gives a usable answer.
    expect(res.structured).toEqual({ amount: 1, supplier: 'A name longer than the limit' });
  });

  it('says how to raise the context length when the request is too long', async () => {
    const server = fakeServer(() => ({
      status: 400,
      json: { error: { message: 'request (4169 tokens) exceeds the available context size (4096 tokens), try increasing it', type: 'invalid_request_error' } },
    }));
    await expect(adapter(server.fetch).complete(ask)).rejects.toMatchObject({
      kind: 'provider',
      retryable: false,
      message: expect.stringMatching(/it has 4169 tokens, and the server takes 4096\. .*OLLAMA_CONTEXT_LENGTH/),
    });
    expect(server.sent).toHaveLength(1);
  });

  it('gives up on an answer that takes too long, and does not send the request again', async () => {
    let sent = 0;
    const silent = ((_url: unknown, init?: RequestInit) => {
      sent++;
      return new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))));
    }) as typeof fetch;
    const slow = new CompatibleAdapter({ baseUrl: 'http://ollama-slow.test/v1', defaultModel: 'compatible/x', fetch: silent, answerLimitMs: 50 });
    await expect(slow.complete(ask)).rejects.toMatchObject({ kind: 'provider', retryable: false, message: expect.stringContaining('did not finish its answer within') });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(sent).toBe(1);
  });
});

describe('the models of an OpenAI-compatible server', () => {
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('are each one it lists for text, named compatible/…', async () => {
    const asked: { url: string; headers: unknown }[] = [];
    const fake = (async (url: string | URL, init?: RequestInit) => {
      asked.push({ url: String(url), headers: init?.headers });
      return reply({
        data: [
          { id: 'llama3.3:70b', created: 300 },
          { id: 'qwen3:32b', created: 200 },
          { id: 'nomic-embed-text:latest', created: 400 },
          { id: 'mistralai/mistral-large', name: 'Mistral Large', created: 100 },
        ],
      });
    }) as typeof fetch;
    const result = await fetchModels({ compatible: { baseUrl: 'http://ollama.test:11434/v1', apiKey: 'sk-test-key' } }, fake);
    expect(result.models).toEqual([
      { id: 'compatible/llama3.3:70b', label: 'llama3.3:70b', provider: 'compatible' },
      { id: 'compatible/qwen3:32b', label: 'qwen3:32b', provider: 'compatible' },
      { id: 'compatible/mistralai/mistral-large', label: 'Mistral Large', provider: 'compatible' },
    ]);
    expect(result.offered.compatible).toContain('compatible/nomic-embed-text:latest');
    expect(asked).toEqual([{ url: 'http://ollama.test:11434/v1/models', headers: { authorization: 'Bearer sk-test-key' } }]);
  });

  it('says where to look when a server on this computer cannot be reached', async () => {
    const fake = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const result = await fetchModels({ compatible: { baseUrl: 'http://localhost:11434/v1' } }, fake);
    expect(result.errors).toEqual([
      {
        provider: 'compatible',
        error: 'Could not reach the AI server at http://localhost:11434/v1. If Nodstep runs in Docker, localhost is Nodstep itself: use host.docker.internal in place of localhost.',
      },
    ]);
  });
});
