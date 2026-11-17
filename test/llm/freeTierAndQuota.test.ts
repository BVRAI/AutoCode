import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateCatalog, refreshCatalogInBackground, type FullCatalog } from '../../src/llm/CatalogClient.js';
import {
  DEFAULT_FREE_CODING_MODEL,
  FREE_TIER_PICKER_LABEL,
  defaultModelFor,
  getCatalogTier,
  getDefaultCodingModel,
  isAllowedFreeCodingModel,
  isCatalogModelPickerLocked,
  isCloudModelPickerLocked,
  isFreeTierCatalog,
  resolveCodingModelForSession,
  setProxyCatalog,
} from '../../src/llm/models.js';
import { applyRewrittenModelHeader } from '../../src/llm/types.js';
import { isRetryableLlmError } from '../../src/llm/Router.js';
import {
  QUOTA_RECOVERY_OPTIONS,
  TOPUP_CREDITS_URL,
  UPGRADE_PRO_URL,
  fetchUsagePeriodEndIso,
  formatQuotaOrCapNotice,
  handleQuotaOrCapError,
  parseQuotaOrCapError,
} from '../../src/llm/quotaError.js';
import { AuthResolver } from '../../src/auth/AuthResolver.js';
import { ConfigStore } from '../../src/auth/ConfigStore.js';
import { GeminiProvider } from '../../src/llm/providers/GeminiProvider.js';
import { OpenAIProvider } from '../../src/llm/providers/OpenAIProvider.js';
import { BridgeStore } from '../../src/repl/ink/store.js';
import { createBridgeEventEmitter } from '../../src/repl/ink/bridge.js';

function makeFreeCatalog(overrides: Partial<FullCatalog> = {}): FullCatalog {
  return {
    schema_version: 1,
    fetched_at: '2026-10-15T00:00:00Z',
    run_id: 'run_1',
    tier: 'free',
    model_picker_locked: true,
    default_coding_model: { provider: 'google', id: 'gemini-3-flash-preview' },
    providers: {
      google: {
        models: [
          {
            id: 'gemini-3-flash-preview',
            input_price_per_million: 0.15,
            output_price_per_million: 0.6,
            status: 'verified',
          },
          {
            id: 'gemini-3.1-pro-preview',
            input_price_per_million: 1.25,
            output_price_per_million: 5.0,
            status: 'verified',
          },
        ],
      },
      xai: {
        models: [
          {
            id: 'grok-code-fast-1',
            input_price_per_million: 0.2,
            output_price_per_million: 1.5,
            status: 'verified',
          },
        ],
      },
      openai: {
        models: [
          {
            id: 'gpt-5-mini',
            input_price_per_million: 0.25,
            output_price_per_million: 2.0,
            status: 'verified',
          },
        ],
      },
      anthropic: {
        models: [
          {
            id: 'claude-opus-4-7',
            input_price_per_million: 15,
            output_price_per_million: 75,
            status: 'verified',
          },
        ],
      },
    },
    ...overrides,
  };
}

describe('Free-Tier Catalog & default_coding_model', () => {
  const savedEnv: Record<string, string | undefined> = {};
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'autocode-free-tier-test-'));
    for (const k of [
      'AUTOMAX_PROXY_TOKEN',
      'AUTOMAX_PROXY_URL',
      'ANTHROPIC_API_KEY',
      'OPENAI_API_KEY',
      'GOOGLE_API_KEY',
      'XAI_API_KEY',
    ]) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    setProxyCatalog(null);
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    setProxyCatalog(null);
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('validates tier, model_picker_locked, and default_coding_model in GET /v1/catalog', () => {
    const raw = makeFreeCatalog();
    const parsed = validateCatalog(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.tier).toBe('free');
    expect(parsed?.model_picker_locked).toBe(true);
    expect(parsed?.default_coding_model).toEqual({
      provider: 'google',
      id: 'gemini-3-flash-preview',
    });
  });

  it('invokes callback on refreshCatalogInBackground with refreshed catalog', async () => {
    const raw = makeFreeCatalog();
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = vi.fn(async () => new Response(JSON.stringify(raw), { status: 200 })) as unknown as typeof fetch;
      let callbackCatalog: FullCatalog | null = null;
      const res = await refreshCatalogInBackground(
        {
          baseUrl: 'https://proxy.example.com',
          token: 'tok-free',
          cachePath: join(tempDir, 'catalog.json'),
        },
        (cat) => {
          callbackCatalog = cat;
        },
      );
      expect(res?.tier).toBe('free');
      expect(callbackCatalog?.default_coding_model).toEqual({
        provider: 'google',
        id: 'gemini-3-flash-preview',
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('defaults coding turns to default_coding_model for Free-tier Automax Cloud users while allowing permitted Free models', () => {
    process.env.AUTOMAX_PROXY_TOKEN = 'jwt-free-user';
    const catalog = makeFreeCatalog();
    setProxyCatalog(catalog, { source: 'fresh' });

    expect(getCatalogTier()).toBe('free');
    expect(isFreeTierCatalog()).toBe(true);
    expect(isCatalogModelPickerLocked()).toBe(true);
    expect(getDefaultCodingModel()).toEqual(DEFAULT_FREE_CODING_MODEL);
    expect(FREE_TIER_PICKER_LABEL).toBe('Automax Coding AI (Free Tier)');

    const cfgStore = new ConfigStore(join(tempDir, 'config.json'));
    const resolver = new AuthResolver(cfgStore);

    // Cloud model picker is locked when authenticating via Automax Cloud on Free tier
    expect(isCloudModelPickerLocked('anthropic', resolver)).toBe(true);
    expect(isCloudModelPickerLocked('google', resolver)).toBe(true);

    // Non-allowed cloud models default to default_coding_model (google / gemini-3-flash-preview)
    expect(resolveCodingModelForSession('anthropic', 'claude-opus-4-7', resolver)).toEqual({
      provider: 'google',
      model: 'gemini-3-flash-preview',
    });
    expect(resolveCodingModelForSession('google', 'gemini-3.1-pro-preview', resolver)).toEqual({
      provider: 'google',
      model: 'gemini-3-flash-preview',
    });

    // Allowed Free coding models (google/gemini-3-flash-preview, xai/grok-code-fast-1, openai/gpt-5-mini) are permitted
    expect(isAllowedFreeCodingModel('google', 'gemini-3-flash-preview')).toBe(true);
    expect(isAllowedFreeCodingModel('xai', 'grok-code-fast-1')).toBe(true);
    expect(isAllowedFreeCodingModel('openai', 'gpt-5-mini')).toBe(true);
    expect(isAllowedFreeCodingModel('anthropic', 'claude-opus-4-7')).toBe(false);

    expect(resolveCodingModelForSession('xai', 'grok-code-fast-1', resolver)).toEqual({
      provider: 'xai',
      model: 'grok-code-fast-1',
    });
    expect(resolveCodingModelForSession('openai', 'gpt-5-mini', resolver)).toEqual({
      provider: 'openai',
      model: 'gpt-5-mini',
    });

    expect(defaultModelFor('google')).toBe('gemini-3-flash-preview');
  });

  it('keeps BYOK API key and local Ollama/vLLM model configuration unlocked on Free tier', () => {
    process.env.AUTOMAX_PROXY_TOKEN = 'jwt-free-user';
    process.env.ANTHROPIC_API_KEY = 'sk-ant-byok-key-12345';
    setProxyCatalog(makeFreeCatalog(), { source: 'fresh' });

    const cfgStore = new ConfigStore(join(tempDir, 'config.json'));
    cfgStore.save({
      preferByok: true,
      localEndpoint: { baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5-coder:32b' },
    });
    const resolver = new AuthResolver(cfgStore);

    // BYOK provider is unlocked because preferByok routes anthropic via the user's BYOK key
    expect(resolver.resolve('anthropic')).toEqual({
      kind: 'byok',
      apiKey: 'sk-ant-byok-key-12345',
    });
    expect(isCloudModelPickerLocked('anthropic', resolver)).toBe(false);
    expect(resolveCodingModelForSession('anthropic', 'claude-opus-4-7', resolver)).toEqual({
      provider: 'anthropic',
      model: 'claude-opus-4-7',
    });

    // Local provider is always unlocked even when AUTOMAX_PROXY_TOKEN is set
    expect(resolver.resolve('local')).toEqual({
      kind: 'byok',
      apiKey: 'local',
      baseOverride: 'http://localhost:11434/v1',
    });
    expect(isCloudModelPickerLocked('local', resolver)).toBe(false);
    expect(resolveCodingModelForSession('local', 'qwen2.5-coder:32b', resolver)).toEqual({
      provider: 'local',
      model: 'qwen2.5-coder:32b',
    });
  });
});

describe('x-automax-model-rewritten header handling', () => {
  it('extracts and applies x-automax-model-rewritten to CompletionResponse', () => {
    const res = new Response('{}', {
      status: 200,
      headers: { 'x-automax-model-rewritten': 'gemini-3-flash-preview' },
    });
    const updated = applyRewrittenModelHeader(
      {
        model: 'claude-opus-4-7',
        stopReason: 'end_turn',
        content: [{ type: 'text', text: 'hi' }],
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      res,
    );
    expect(updated.rewrittenModel).toBe('gemini-3-flash-preview');
    expect(updated.model).toBe('gemini-3-flash-preview');
    expect(updated.accountingModel).toBe('gemini-3-flash-preview');
  });

  it('captures x-automax-model-rewritten in GeminiProvider and OpenAIProvider and updates BridgeStore on model_rewritten', async () => {
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'hello' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4 },
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'x-automax-model-rewritten': 'gemini-3-flash-preview',
            },
          },
        ),
      ) as unknown as typeof fetch;

      const gemini = new GeminiProvider({
        kind: 'automax',
        token: 'jwt-free',
        baseOverride: 'https://automax-proxy.fly.dev/v1/google',
      });
      const resp = await gemini.complete({
        model: 'gemini-3.1-pro-preview',
        system: 'sys',
        messages: [{ role: 'user', content: 'ping' }],
        tools: [],
      });
      expect(resp.rewrittenModel).toBe('gemini-3-flash-preview');
      expect(resp.model).toBe('gemini-3-flash-preview');

      // Local endpoint via OpenAIProvider uses chat/completions and baseOverride
      let calledUrl = '';
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        calledUrl = String(input);
        return new Response(
          JSON.stringify({
            model: 'qwen2.5-coder:32b',
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'pong' } }],
            usage: { prompt_tokens: 8, completion_tokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const localProvider = new OpenAIProvider({
        kind: 'byok',
        apiKey: 'local',
        baseOverride: 'http://localhost:11434/v1',
      });
      const localResp = await localProvider.complete({
        model: 'qwen2.5-coder:32b',
        system: 'sys',
        messages: [{ role: 'user', content: 'ping' }],
        tools: [],
      });
      expect(calledUrl).toBe('http://localhost:11434/v1/chat/completions');
      expect(localResp.model).toBe('qwen2.5-coder:32b');

      // BridgeStore updates active session displayed model ID when model_rewritten is emitted
      const store = new BridgeStore();
      store.setModel('google', 'gemini-3.1-pro-preview');
      const emitter = createBridgeEventEmitter(store);
      emitter.emit('model_rewritten', {
        provider: 'google',
        from: 'gemini-3.1-pro-preview',
        to: 'gemini-3-flash-preview',
        model: 'gemini-3-flash-preview',
      });
      expect(store.get().model).toEqual({
        provider: 'google',
        name: 'gemini-3-flash-preview',
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('Weekly Credit & Cap Error Handling (402 & 429)', () => {
  it('does not retry 402 quota_exhausted_credit_zero or 429 weekly_feature_cap_exceeded in LlmRouter', () => {
    expect(
      isRetryableLlmError(
        new Error('google 402: {"error":{"code":"quota_exhausted_credit_zero","message":"Weekly credit exhausted"}}'),
      ),
    ).toBe(false);
    expect(
      isRetryableLlmError(
        new Error('google 429: {"error":{"code":"weekly_feature_cap_exceeded","message":"Weekly cap reached"}}'),
      ),
    ).toBe(false);
    // Standard 429 rate-limit remains retryable
    expect(isRetryableLlmError(new Error('google 429: Too Many Requests'))).toBe(true);
  });

  it('parses 402 quota_exhausted_credit_zero and 429 weekly_feature_cap_exceeded errors cleanly', () => {
    const err402 = new Error(
      'google 402: {"error":{"code":"quota_exhausted_credit_zero","message":"$5/week credit allowance used"}}',
    );
    const parsed402 = parseQuotaOrCapError(err402);
    expect(parsed402).toEqual({
      status: 402,
      code: 'quota_exhausted_credit_zero',
      message: '$5/week credit allowance used',
    });

    const err429 = new Error(
      'xai 429: {"code":"weekly_feature_cap_exceeded","message":"Weekly coding cap reached"}',
    );
    const parsed429 = parseQuotaOrCapError(err429);
    expect(parsed429).toEqual({
      status: 429,
      code: 'weekly_feature_cap_exceeded',
      message: 'Weekly coding cap reached',
    });

    expect(parseQuotaOrCapError(new Error('google 429: rate limit exceeded'))).toBeNull();
  });

  it('fetches periodEndIso from GET /v1/usage/me and offers top-up, Pro upgrade ($30/mo), and local/BYOK options', async () => {
    const fakeFetch = vi.fn(async (url: RequestInfo | URL) => {
      expect(String(url)).toBe('https://proxy.example.com/v1/usage/me');
      return new Response(
        JSON.stringify({
          tier: 'free',
          periodEndIso: '2026-10-22T00:00:00.000Z',
          allowanceUsd: 5,
          usedUsd: 5,
          remainingUsd: 0,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const periodEnd = await fetchUsagePeriodEndIso({
      proxyBaseUrl: 'https://proxy.example.com',
      proxyToken: 'tok-free',
      fetchImpl: fakeFetch,
    });
    expect(periodEnd).toBe('2026-10-22T00:00:00.000Z');

    const notices: string[] = [];
    const openedUrls: string[] = [];
    let switchedToByok = false;

    const err402 = new Error(
      'google 402: {"error":{"code":"quota_exhausted_credit_zero","message":"Weekly allowance reached"}}',
    );
    const result = await handleQuotaOrCapError(err402, {
      proxyBaseUrl: 'https://proxy.example.com',
      proxyToken: 'tok-free',
      fetchImpl: fakeFetch,
      onNotice: (msg) => notices.push(msg),
      choose: async (_title, options) => {
        expect(options).toEqual(QUOTA_RECOVERY_OPTIONS);
        return 1; // "Upgrade to Automax Pro ($30/mo)"
      },
      openUrl: (u) => openedUrls.push(u),
      onSwitchToByokOrLocal: () => {
        switchedToByok = true;
      },
    });

    expect(result).not.toBeNull();
    expect(result?.periodEndIso).toBe('2026-10-22T00:00:00.000Z');
    expect(result?.selectedOption).toBe('Upgrade to Automax Pro ($30/mo)');
    expect(openedUrls).toEqual([UPGRADE_PRO_URL]);
    expect(switchedToByok).toBe(false);

    const formatted = notices[0]!;
    expect(formatted).toContain('2026-10-22T00:00:00.000Z');
    expect(formatted).toContain('Top up credits');
    expect(formatted).toContain(TOPUP_CREDITS_URL);
    expect(formatted).toContain('Upgrade to Automax Pro ($30/mo)');
    expect(formatted).toContain(UPGRADE_PRO_URL);
    expect(formatted).toContain('Switch to a local or BYOK API key');

    // Also verify "Switch to a local/BYOK API key" option callback
    const err429 = new Error('google 429: {"code":"weekly_feature_cap_exceeded"}');
    await handleQuotaOrCapError(err429, {
      proxyBaseUrl: 'https://proxy.example.com',
      proxyToken: 'tok-free',
      fetchImpl: fakeFetch,
      choose: async () => 2, // "Switch to a local/BYOK API key"
      onSwitchToByokOrLocal: () => {
        switchedToByok = true;
      },
    });
    expect(switchedToByok).toBe(true);
  });

  it('formats notice cleanly when periodEndIso is passed directly', () => {
    const notice = formatQuotaOrCapNotice(
      { status: 429, code: 'weekly_feature_cap_exceeded' },
      '2026-10-22T12:00:00Z',
    );
    expect(notice).toContain('429 weekly_feature_cap_exceeded');
    expect(notice).toContain('2026-10-22T12:00:00Z');
    expect(notice).toContain('Automax Pro ($30/mo)');
  });
});
