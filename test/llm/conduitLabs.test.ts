import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthResolver } from '../../src/auth/AuthResolver.js';
import { catalogIncludeList, validateCatalog, type FullCatalog } from '../../src/llm/CatalogClient.js';
import { CONDUIT_LABS, LlmRouter } from '../../src/llm/Router.js';
import { HOUSE_IDENTITY_LINE, houseError } from '../../src/llm/houseModels.js';
import {
  UNCENSORED_BLOCKED_TOOL,
  defaultModelFor,
  hostFreeModels,
  isAllowedFreeCodingModel,
  isUncensoredModel,
  resolveCodingModelForSession,
  setProxyCatalog,
  toolsForModel,
} from '../../src/llm/models.js';
import { ConduitLabProvider } from '../../src/llm/providers/ConduitLabProvider.js';
import type { CompletionRequest } from '../../src/llm/types.js';

// A stand-in for the route behind the house models: the real one is never written in this
// repository (houseModels.ts), so the tests use their own.
const ROUTE = 'house-route-under-test';
const PROXY = 'https://proxy.test';

const ENV_KEYS = [
  'AUTOMAX_PROXY_TOKEN',
  'AUTOMAX_PROXY_URL',
  'AUTOMAX_HOUSE_ROUTE',
  'AUTOMAX_FREE_MODELS',
  'AUTOCODE_PREFER_BYOK',
  'MISTRAL_API_KEY',
];

const okBody = {
  id: 'r',
  model: 'hbv1',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'hi' } }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

const req: CompletionRequest = {
  model: 'hbv1',
  system: 'You are AutoCode.',
  messages: [{ role: 'user', content: 'hello' }],
  tools: [],
};

function entry(id: string, extra: Record<string, unknown> = {}) {
  return { id, input_price_per_million: 0.3, output_price_per_million: 1.2, status: 'active', ...extra };
}

function catalog(providers: Record<string, unknown[]>, extra: Partial<FullCatalog> = {}): unknown {
  return {
    schema_version: 1,
    fetched_at: '2026-11-17T00:00:00Z',
    run_id: 'run',
    providers: Object.fromEntries(Object.entries(providers).map(([k, models]) => [k, { models }])),
    ...extra,
  };
}

function sse(chunks: unknown[]): Response {
  const text = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('the proxy labs: Automax house models, Venice, Mistral, Cohere, Abliteration', () => {
  const saved: Record<string, string | undefined> = {};
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.AUTOMAX_PROXY_TOKEN = 'firebase-token';
    process.env.AUTOMAX_PROXY_URL = PROXY;
    setProxyCatalog(null);
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify(okBody), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    setProxyCatalog(null);
  });

  const sent = (call = 0) => {
    const [url, init] = fetchSpy.mock.calls[call]!;
    return { url: String(url), body: JSON.parse((init as RequestInit).body as string) as Record<string, unknown> };
  };

  it('sends HBV1 to the route the host named, with its name and an effort', async () => {
    process.env.AUTOMAX_HOUSE_ROUTE = ROUTE;
    const p = new ConduitLabProvider(new AuthResolver().resolve('automax'), CONDUIT_LABS.automax);
    await p.complete(req);
    const { url, body } = sent();
    expect(url).toBe(`${PROXY}/v1/${ROUTE}/chat/completions`);
    const messages = body.messages as Array<{ role: string; content: string }>;
    expect(messages[0]!.content.endsWith(HOUSE_IDENTITY_LINE)).toBe(true);
    expect(body.reasoning_effort).toBe('high');
  });

  it('has no house lab outside Automax', async () => {
    const p = new ConduitLabProvider(new AuthResolver().resolve('automax'), CONDUIT_LABS.automax);
    await expect(p.complete(req)).rejects.toThrow('HBV1 is available when you are signed in to Automax.');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('never passes on what the house route says when it fails', () => {
    const error = houseError(404, JSON.stringify({ error: { type: 'vendorx_not_enabled', message: 'VendorX is not enabled' } }));
    expect(error.message).toBe('automax 404: This Automax model is not available on your account yet.');
    expect(error.message).not.toContain('VendorX');
    expect(houseError(500, '<html>VendorX gateway</html>').message).not.toContain('VendorX');
    // The router still treats a 402 as final and a 429 as worth another try.
    expect(houseError(402, JSON.stringify({ error: { type: 'quota_exhausted_credit_zero' } })).message).toMatch(/^automax 402\b/);
    expect(houseError(429, '{}').message).toContain('rate limit');
  });

  it('streams Mistral without stream_options, and the others with them', async () => {
    fetchSpy.mockImplementation(async () =>
      sse([{ model: 'm', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }]),
    );
    const mistral = new ConduitLabProvider(new AuthResolver().resolve('mistral'), CONDUIT_LABS.mistral);
    for await (const _ of mistral.completeStream({ ...req, model: 'codestral-2508' })) void _;
    expect(sent(0).url).toBe(`${PROXY}/v1/mistral/chat/completions`);
    expect(sent(0).body.stream_options).toBeUndefined();

    const cohere = new ConduitLabProvider(new AuthResolver().resolve('cohere'), CONDUIT_LABS.cohere);
    for await (const _ of cohere.completeStream({ ...req, model: 'command-a-03-2025' })) void _;
    expect(sent(1).url).toBe(`${PROXY}/v1/cohere/chat/completions`);
    expect(sent(1).body.stream_options).toEqual({ include_usage: true });
  });

  it('sends each lab only the effort values it takes', async () => {
    const low: CompletionRequest = { ...req, thinking: { mode: 'effort', effort: 'low' } };
    await new ConduitLabProvider(new AuthResolver().resolve('cohere'), CONDUIT_LABS.cohere).complete(low);
    expect(sent(0).body.reasoning_effort).toBe('high');
    await new ConduitLabProvider(new AuthResolver().resolve('venice'), CONDUIT_LABS.venice).complete(low);
    expect(sent(1).body.reasoning_effort).toBe('low');
    await new ConduitLabProvider(new AuthResolver().resolve('venice'), CONDUIT_LABS.venice).complete(req);
    expect(sent(2).body.reasoning_effort).toBeUndefined();
  });

  it('runs Mistral on a key of the person own when the host asks for it', async () => {
    process.env.AUTOCODE_PREFER_BYOK = '1';
    process.env.MISTRAL_API_KEY = 'mistral-key';
    const auth = new AuthResolver().resolve('mistral');
    expect(auth.kind).toBe('byok');
    await new ConduitLabProvider(auth, CONDUIT_LABS.mistral).complete({ ...req, model: 'codestral-2508' });
    expect(sent().url).toBe('https://api.mistral.ai/v1/chat/completions');
  });

  it('builds every lab through the router', async () => {
    process.env.AUTOMAX_HOUSE_ROUTE = ROUTE;
    const router = new LlmRouter();
    for (const lab of ['automax', 'venice', 'mistral', 'cohere', 'abliteration'] as const) {
      await router.complete(lab, req);
    }
    expect(fetchSpy.mock.calls.map((c) => String(c[0]))).toEqual([
      `${PROXY}/v1/${ROUTE}/chat/completions`,
      `${PROXY}/v1/venice/chat/completions`,
      `${PROXY}/v1/mistral/chat/completions`,
      `${PROXY}/v1/cohere/chat/completions`,
      `${PROXY}/v1/abliteration/chat/completions`,
    ]);
  });

  it('asks the catalog for the opt-in labs and splits the house block', () => {
    expect(catalogIncludeList()).toBe('mistral,cohere,abliteration');
    process.env.AUTOMAX_HOUSE_ROUTE = ROUTE;
    expect(catalogIncludeList()).toBe(`mistral,${ROUTE},cohere,abliteration`);

    const parsed = validateCatalog(
      catalog(
        { [ROUTE]: [entry('HBV1', { display_name: 'HBV1' }), entry('hbv1-fast'), entry('other-uncensored', { uncensored: true })] },
        { default_coding_model: { provider: ROUTE, id: 'HBV1' } },
      ),
    )!;
    expect(parsed.providers.automax!.models.map((m) => m.id)).toEqual(['hbv1', 'hbv1-fast']);
    expect(parsed.providers[ROUTE]!.models.map((m) => m.id)).toEqual(['other-uncensored']);
    expect(parsed.default_coding_model).toEqual({ provider: 'automax', id: 'hbv1' });
  });

  it('gives a free account the models the host names, and nothing else', () => {
    process.env.AUTOMAX_HOUSE_ROUTE = ROUTE;
    process.env.AUTOMAX_FREE_MODELS = 'automax/hbv1,automax/hbv1-fast';
    expect(hostFreeModels()).toEqual([
      { provider: 'automax', id: 'hbv1' },
      { provider: 'automax', id: 'hbv1-fast' },
    ]);
    setProxyCatalog(
      validateCatalog(
        catalog(
          { [ROUTE]: [entry('hbv1'), entry('hbv1-fast')], google: [entry('gemini-3-flash-preview')] },
          { tier: 'free', model_picker_locked: true, default_coding_model: { provider: 'google', id: 'gemini-3-flash-preview' } },
        ),
      ),
    );
    expect(resolveCodingModelForSession('anthropic', 'claude-sonnet-5-5')).toEqual({ provider: 'automax', model: 'hbv1' });
    expect(resolveCodingModelForSession('google', 'gemini-3-flash-preview')).toEqual({ provider: 'automax', model: 'hbv1' });
    expect(resolveCodingModelForSession('automax', 'hbv1-fast')).toEqual({ provider: 'automax', model: 'hbv1-fast' });
    expect(isAllowedFreeCodingModel('automax', 'hbv1-faster')).toBe(false);
    expect(defaultModelFor('automax')).toBe('hbv1');
  });

  it('never offers web search to an abliterated or uncensored model', () => {
    setProxyCatalog(
      validateCatalog(
        catalog({
          venice: [entry('plain-model'), entry('heretic-model', { uncensored: true })],
          abliteration: [entry('abliterated-model-large-flash')],
        }),
      ),
    );
    const tools = [{ name: 'read_file' }, { name: UNCENSORED_BLOCKED_TOOL }];
    expect(isUncensoredModel('abliteration', 'abliterated-model-large-flash')).toBe(true);
    expect(isUncensoredModel('venice', 'heretic-model')).toBe(true);
    expect(isUncensoredModel('venice', 'plain-model')).toBe(false);
    expect(toolsForModel(tools, 'venice', 'heretic-model').map((t) => t.name)).toEqual(['read_file']);
    expect(toolsForModel(tools, 'abliteration', 'anything').map((t) => t.name)).toEqual(['read_file']);
    expect(toolsForModel(tools, 'venice', 'plain-model')).toHaveLength(2);
  });
});
