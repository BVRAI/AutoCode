import { applyRewrittenModelHeader, type CompletionRequest, type CompletionResponse, type LlmProvider, type StreamEvent } from '../types.js';
import { isProxyAuth, type AuthMode } from '../../auth/AuthResolver.js';
import { buildBody, parseResponse, streamOpenAiCompat, type OpenAiChatResponse } from './openaiCompat.js';

const DEFAULT_BASE = 'https://openrouter.ai/api/v1';

export class OpenRouterProvider implements LlmProvider {
  readonly name = 'openrouter';

  constructor(private readonly auth: AuthMode) {}

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    if (this.auth.kind === 'missing') {
      throw new Error('openrouter credentials missing — set OPENROUTER_API_KEY or AUTOMAX_PROXY_TOKEN');
    }
    const base = isProxyAuth(this.auth) ? this.auth.baseOverride : DEFAULT_BASE;
    const url = `${base}/chat/completions`;

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'http-referer': 'https://github.com/BVRAI/AutoCode',
      'x-title': 'autocode',
    };
    if (this.auth.kind === 'byok') {
      headers['authorization'] = `Bearer ${this.auth.apiKey}`;
    } else if (isProxyAuth(this.auth)) {
      headers['authorization'] = `Bearer ${this.auth.token}`;
    }

    const res = await fetch(url, {
      method: 'POST',
      headers,
      // OpenRouter's docs require reasoning_details passed back unmodified
      // for reasoning continuity across tool calls (Anthropic/Gemini upstreams).
      body: JSON.stringify(buildBody(req, { reasoningEcho: 'reasoning_details', effortStyle: 'openrouter' })),
      signal: req.signal,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`openrouter ${res.status}: ${text.slice(0, 500)}`);
    }
    const json = (await res.json()) as OpenAiChatResponse;
    return applyRewrittenModelHeader(parseResponse(json), res);
  }

  async *completeStream(req: CompletionRequest): AsyncIterable<StreamEvent> {
    if (this.auth.kind === 'missing') {
      throw new Error('openrouter credentials missing — set OPENROUTER_API_KEY or AUTOMAX_PROXY_TOKEN');
    }
    const base = isProxyAuth(this.auth) ? this.auth.baseOverride : DEFAULT_BASE;
    const url = `${base}/chat/completions`;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'http-referer': 'https://github.com/BVRAI/AutoCode',
      'x-title': 'autocode',
    };
    if (this.auth.kind === 'byok') headers['authorization'] = `Bearer ${this.auth.apiKey}`;
    else if (isProxyAuth(this.auth)) headers['authorization'] = `Bearer ${this.auth.token}`;
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ...buildBody(req, { reasoningEcho: 'reasoning_details', effortStyle: 'openrouter' }),
        stream: true,
        stream_options: { include_usage: true },
      }),
      signal: req.signal,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`openrouter ${res.status}: ${text.slice(0, 500)}`);
    }
    yield* streamOpenAiCompat(res, req.model);
  }
}
