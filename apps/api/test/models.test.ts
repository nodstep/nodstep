/** Choosing models: each request goes to its model's provider, and the allocator uses its own model. */
import { bestModel, MODEL_PROVIDERS, MODELS, PROVIDERS, providerOfModel, tierOf, type ProviderInfo } from '@nodstep/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { config } from '../src/config';
import { allocate } from '../src/gateway/allocator';
import { MockAdapter, ModelError, PROVIDER_BACKENDS, ProviderRouter, type ModelAdapter } from '../src/model';
import { fetchModels } from '../src/model/catalog';

const SCHEMA = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
const ask = (model?: string) => ({ messages: [{ role: 'user' as const, content: 'x' }], jsonSchema: SCHEMA, ...(model ? { model } : {}) });

const saved = { anthropic: config.ANTHROPIC_API_KEY, openai: config.OPENAI_API_KEY, allocator: config.ALLOCATOR_MODEL, tiers: config.MODEL_TIERS, env: process.env.OPENAI_API_KEY };
afterEach(() => {
  config.ANTHROPIC_API_KEY = saved.anthropic;
  config.OPENAI_API_KEY = saved.openai;
  config.ALLOCATOR_MODEL = saved.allocator;
  config.MODEL_TIERS = saved.tiers;
  if (saved.env !== undefined) process.env.OPENAI_API_KEY = saved.env;
});

/** A router over two mock adapters, one per provider, recording which was asked. */
function router() {
  const adapters = { anthropic: new MockAdapter(), openai: new MockAdapter(), gemini: new MockAdapter(), xai: new MockAdapter(), compatible: new MockAdapter() };
  const built: string[] = [];
  const route = new ProviderRouter('anthropic', (p) => (built.push(p), adapters[p] as ModelAdapter));
  return { route, adapters, built };
}

describe('each provider', () => {
  it.each(MODEL_PROVIDERS)('%s is described in full', (p) => {
    const info: ProviderInfo = PROVIDERS[p];
    expect(PROVIDER_BACKENDS[p]).toBeDefined();
    expect(providerOfModel(info.modelPrefix + 'x')).toBe(p);
    expect(MODELS.filter((m) => m.provider === p)).toHaveLength(info.models.length);
    if (info.server) {
      // A server: no model is known before it is asked, and its address can be chosen from presets.
      expect(info.defaultModel).toBe('');
      expect(info.server.presets.length).toBeGreaterThan(0);
    } else {
      // Its default and built-in models are known as its own.
      expect(info.models.map((m) => m.id)).toContain(info.defaultModel);
      for (const m of info.models) expect(providerOfModel(m.id)).toBe(p);
    }
    // Its key is a setting of its own.
    expect(MODEL_PROVIDERS.filter((q) => PROVIDERS[q].keySetting === info.keySetting)).toEqual([p]);
  });
});

describe('the provider of a model', () => {
  it('is known from its name', () => {
    expect(providerOfModel('claude-sonnet-5-5')).toBe('anthropic');
    expect(providerOfModel('gpt-6-luna')).toBe('openai');
    expect(providerOfModel('gpt-6.2-astra-2026-10-01')).toBe('openai');
    expect(providerOfModel('o3')).toBe('openai');
    expect(providerOfModel('grok-4.7')).toBe('xai');
    expect(providerOfModel('llama-4')).toBeNull();
  });
});

describe('routing each request to its provider', () => {
  it('sends a step naming a GPT model to OpenAI while Claude is the provider in use', async () => {
    config.ANTHROPIC_API_KEY = 'sk-ant-test';
    config.OPENAI_API_KEY = 'sk-openai-test';
    const { route, adapters, built } = router();
    await route.complete(ask());
    await route.complete(ask('claude-haiku-5-5'));
    await route.complete(ask('gpt-6-luna'));
    // A name neither provider uses goes to the provider in use.
    await route.complete(ask('some-model'));
    expect(adapters.anthropic.calls.map((c) => c.model)).toEqual([undefined, 'claude-haiku-5-5', 'some-model']);
    expect(adapters.openai.calls.map((c) => c.model)).toEqual(['gpt-6-luna']);
    // Each provider's adapter is built once.
    expect(built).toEqual(['anthropic', 'openai']);
  });

  it('says plainly when the provider of a step model has no key', async () => {
    config.ANTHROPIC_API_KEY = 'sk-ant-test';
    config.OPENAI_API_KEY = undefined;
    delete process.env.OPENAI_API_KEY;
    const { route, adapters } = router();
    const err = await route.complete(ask('gpt-6-luna')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect((err as ModelError).message).toContain('the OpenAI API key is not saved');
    expect(adapters.openai.calls).toHaveLength(0);
  });
});

describe('model tiers', () => {
  it('sends a step on a tier to the model set for it, and one on an unset tier to the default model', async () => {
    config.ANTHROPIC_API_KEY = 'sk-ant-test';
    config.OPENAI_API_KEY = 'sk-openai-test';
    config.MODEL_TIERS = 'claude-opus-5-5,gpt-6-luna,,,';
    const { route, adapters } = router();
    await route.complete(ask('tier-1'));
    await route.complete(ask('tier-2'));
    await route.complete(ask('tier-3'));
    expect(adapters.anthropic.calls.map((c) => c.model)).toEqual(['claude-opus-5-5', undefined]);
    expect(adapters.openai.calls.map((c) => c.model)).toEqual(['gpt-6-luna']);
    expect(tierOf('tier-5')).toBe(5);
    expect(tierOf('tier-6')).toBeNull();
    expect(tierOf('claude-opus-5-5')).toBeNull();
  });
});

describe('fetching the models of the providers', () => {
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('keeps the newest main model of each family, and says which provider could not be asked', async () => {
    const asked: string[] = [];
    const fake = (async (url: string | URL, init?: RequestInit) => {
      asked.push(String(url) + ' ' + JSON.stringify(init?.headers));
      if (String(url).includes('anthropic')) {
        return reply({
          data: [
            { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', created_at: '2026-09-01T00:00:00Z' },
            { id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6', created_at: '2026-02-01T00:00:00Z' },
            { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', created_at: '2026-09-01T00:00:00Z' },
            { id: 'claude-3-5-haiku-20241022', display_name: 'Claude Haiku 3.5', created_at: '2024-10-22T00:00:00Z' },
          ],
        });
      }
      return reply({ error: { message: 'Incorrect API key provided' } }, 401);
    }) as typeof fetch;
    const result = await fetchModels({ anthropic: { apiKey: 'sk-ant-test' }, openai: { apiKey: 'sk-bad' } }, fake);
    expect(result.models).toEqual([
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', provider: 'anthropic' },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', provider: 'anthropic' },
      { id: 'claude-3-5-haiku-20241022', label: 'Claude Haiku 3.5', provider: 'anthropic' },
    ]);
    expect(result.errors).toEqual([{ provider: 'openai', error: 'The provider refused the API key.' }]);
    expect(asked.find((a) => a.includes('anthropic'))).toContain('sk-ant-test');
  });

  it('leaves out OpenAI models an AI step cannot use, and dated copies', async () => {
    const at = (id: string, created: number) => ({ id, created });
    const fake = (async () =>
      reply({
        data: [
          at('gpt-6.2-astra', 300), at('gpt-6.2-astra-2026-10-01', 300), at('gpt-6.1-astra', 200), at('gpt-6.2-sol', 300), at('gpt-6-luna', 250),
          at('gpt-5.5', 100), at('o3-pro', 90), at('text-embedding-3-large', 400), at('gpt-6-realtime', 400), at('gpt-image-2', 400),
          at('whisper-1', 1), at('gpt-6-mini-tts', 400),
        ],
      })) as unknown as typeof fetch;
    const result = await fetchModels({ openai: { apiKey: 'sk-test' } }, fake);
    expect(result.models.map((m) => m.id)).toEqual(['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-luna', 'gpt-5.5', 'o3-pro']);
    expect(result.models[0]!.label).toBe('GPT-6.2 Astra');
    expect(result.models.at(-1)!.label).toBe('o3 Pro');
    expect(result.errors).toEqual([]);
  });
});

describe('the Gemini models listed', () => {
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('are the newest text models of each family, asked for with the key in a header', async () => {
    const asked: { url: string; headers: unknown }[] = [];
    const model = (id: string, displayName: string, methods = ['generateContent', 'countTokens']) => ({ name: 'models/' + id, displayName, supportedGenerationMethods: methods });
    const fake = (async (url: string | URL, init?: RequestInit) => {
      asked.push({ url: String(url), headers: init?.headers });
      if (!String(url).includes('pageToken')) {
        return reply({
          models: [
            model('gemini-4-carbon', 'Gemini 4 Carbon'),
            model('gemini-3.8-flash', 'Gemini 3.8 Flash'),
            model('gemini-3.6-flash', 'Gemini 3.6 Flash'),
            model('gemini-3.1-pro-preview', 'Gemini 3.1 Pro Preview'),
            model('gemini-3.8-flash-tts', 'Gemini 3.8 Flash TTS'),
          ],
          nextPageToken: 'next',
        });
      }
      return reply({ models: [model('gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite'), model('gemini-embedding-2', 'Embedding', ['embedContent']), model('gemini-flash-latest', 'Latest')] });
    }) as typeof fetch;
    const result = await fetchModels({ gemini: { apiKey: 'AIza-test' } }, fake);
    expect(result.models).toEqual([
      { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', provider: 'gemini' },
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', provider: 'gemini' },
      { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite', provider: 'gemini' },
    ]);
    expect(result.offered.gemini).toContain('gemini-3.1-pro-preview');
    expect(bestModel(result.models, 'gemini')).toBe('gemini-4-carbon');
    expect(asked).toHaveLength(2);
    // The key goes in a header, never in the address, which may be logged.
    expect(asked.every((a) => !a.url.includes('AIza') && JSON.stringify(a.headers).includes('AIza-test'))).toBe(true);
  });

  it('says plainly that Gemini refused the key', async () => {
    const fake = (async () =>
      reply({ error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } }, 400)) as unknown as typeof fetch;
    const result = await fetchModels({ gemini: { apiKey: 'AIza-bad' } }, fake);
    expect(result.errors).toEqual([{ provider: 'gemini', error: 'The provider refused the API key.' }]);
  });
});

describe('the Grok models listed', () => {
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('are the main text models, newest first, without dated copies, previews or image models', async () => {
    const asked: { url: string; headers: unknown }[] = [];
    const at = (id: string, created: number) => ({ id, created, object: 'model', owned_by: 'xai' });
    const fake = (async (url: string | URL, init?: RequestInit) => {
      asked.push({ url: String(url), headers: init?.headers });
      return reply({
        object: 'list',
        data: [
          at('grok-4.3', 200), at('grok-4.7', 400), at('grok-4.6', 300), at('grok-5-beta', 500), at('grok-4.7-latest', 400),
          at('grok-4.20-0309-reasoning', 100), at('grok-4.20-multi-agent-0309', 100), at('grok-imagine-image', 450), at('grok-imagine-video', 450),
        ],
      });
    }) as typeof fetch;
    const result = await fetchModels({ xai: { apiKey: 'xai-test' } }, fake);
    expect(result.models).toEqual([
      { id: 'grok-4.7', label: 'Grok 4.7', provider: 'xai' },
      { id: 'grok-4.6', label: 'Grok 4.6', provider: 'xai' },
      { id: 'grok-4.3', label: 'Grok 4.3', provider: 'xai' },
    ]);
    // A step may still name one that is not listed.
    expect(result.offered.xai).toContain('grok-5-beta');
    expect(bestModel(result.models, 'xai')).toBe('grok-4.7');
    expect(asked).toHaveLength(1);
    expect(asked[0]!.url).toBe('https://api.grok.com/v1/models');
    expect(JSON.stringify(asked[0]!.headers)).toContain('xai-test');
  });

  it('says plainly that xAI refused the key', async () => {
    const fake = (async () => reply({ code: 'unauthenticated:bad-credentials', error: 'Incorrect API key provided.' }, 401)) as unknown as typeof fetch;
    const result = await fetchModels({ xai: { apiKey: 'xai-bad' } }, fake);
    expect(result.errors).toEqual([{ provider: 'xai', error: 'The provider refused the API key.' }]);
  });
});

describe('the default model suggested from a list', () => {
  it('is the newest of the most capable family the provider offers', () => {
    const m = (id: string, provider: 'anthropic' | 'openai') => ({ id, label: id, provider });
    // Newest first, as fetched.
    const list = [m('claude-sonnet-6', 'anthropic'), m('claude-opus-5-5', 'anthropic'), m('claude-opus-4-6', 'anthropic'), m('gpt-6.3-sol', 'openai'), m('gpt-6.2-astra', 'openai')];
    expect(bestModel(list, 'anthropic')).toBe('claude-opus-5-5');
    expect(bestModel(list, 'openai')).toBe('gpt-6.2-astra');
    // No family known: the newest.
    expect(bestModel([m('claude-nova-1', 'anthropic')], 'anthropic')).toBe('claude-nova-1');
    expect(bestModel(list.slice(0, 3), 'openai')).toBeUndefined();
  });
});

describe('the allocator', () => {
  const input = {
    subject: 'Printers',
    text: 'Please buy two label printers.',
    quoted: '',
    attachments: [],
    workflows: [{ id: 'purchase', name: 'Purchase', description: 'Buy things', triggerExamples: [] }],
  };

  it('uses the allocator model when one is set, and the default model otherwise', async () => {
    const model = new MockAdapter(() => ({ decision: 'start_workflow', workflow_id: 'purchase', confidence: 0.9, question: '', interpretation: 'a purchase' }));
    config.ALLOCATOR_MODEL = 'gpt-6-luna';
    await allocate(model, input);
    config.ALLOCATOR_MODEL = '';
    await allocate(model, input);
    expect(model.calls.map((c) => c.model)).toEqual(['gpt-6-luna', undefined]);
  });
});
