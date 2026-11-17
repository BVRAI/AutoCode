// The labs Automax's proxy (Conduit) serves as OpenAI-shaped Chat Completions routes beside the
// big four: Automax's house models (HBV1, HBV1-FAST), Venice, Mistral, Cohere and Abliteration.
// One class with a small options record, because the five differ only in a few request details;
// each lab's options are built in Router.ts.
//
// All of them are reached through the proxy with the person's Automax sign-in (the route is
// `/v1/<lab>`, from AuthResolver). Mistral alone also takes a key of the person's own, against its
// public API.

import { applyRewrittenModelHeader, type CompletionRequest, type CompletionResponse, type EffortLevel, type LlmProvider, type StreamEvent } from '../types.js';
import { isProxyAuth, type AuthMode } from '../../auth/AuthResolver.js';
import { buildBody, effortLevelOf, parseResponse, streamOpenAiCompat, type OpenAiChatResponse } from './openaiCompat.js';

export interface ConduitLabOptions {
  /** The provider id: the route, the error prefix, the accounting key. */
  name: string;
  /** Where a key of the person's own goes. Absent: the lab is proxy only. */
  directBase?: string;
  /** Mistral answers 422 to `stream_options`; every other lab gets the usage chunk it asks for. */
  sendStreamOptions: boolean;
  /** The `reasoning_effort` value to send for a requested level (null: thinking off). Undefined
   *  return: send none. */
  effort?: (level: EffortLevel | null) => string | undefined;
  /** Rewrites the system prompt (the house models' identity line). */
  system?: (system: string) => string;
  /** The error for a failed request. Default: the lab's own status and text, as the other providers do. */
  error?: (status: number, bodyText: string) => Error;
  /** Shown when the lab cannot be reached at all (no sign-in, no route). */
  unavailable?: string;
  /** False when the lab is not usable in this process (the house lab without its route). */
  available?: () => boolean;
}

export class ConduitLabProvider implements LlmProvider {
  readonly name: string;

  constructor(
    private readonly auth: AuthMode,
    private readonly opts: ConduitLabOptions,
  ) {
    this.name = opts.name;
  }

  private endpoint(): { url: string; headers: Record<string, string> } {
    const unavailable =
      this.opts.unavailable ?? `${this.opts.name} is available when you are signed in to Automax.`;
    if (this.opts.available && !this.opts.available()) throw new Error(unavailable);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (isProxyAuth(this.auth)) {
      headers['authorization'] = `Bearer ${this.auth.token}`;
      return { url: `${this.auth.baseOverride}/chat/completions`, headers };
    }
    if (this.auth.kind === 'byok' && this.opts.directBase) {
      headers['authorization'] = `Bearer ${this.auth.apiKey}`;
      return { url: `${this.opts.directBase}/chat/completions`, headers };
    }
    throw new Error(unavailable);
  }

  private body(req: CompletionRequest): Record<string, unknown> {
    const shaped = this.opts.system ? { ...req, system: this.opts.system(req.system) } : req;
    // Reasoning echo stays off: some of the models these labs serve reject reasoning_content in
    // the input.
    const body: Record<string, unknown> = { ...buildBody({ ...shaped, thinking: undefined }) };
    const effort = this.opts.effort?.(effortLevelOf(req.thinking));
    if (effort !== undefined) body.reasoning_effort = effort;
    return body;
  }

  private async post(req: CompletionRequest, stream: boolean): Promise<Response> {
    const { url, headers } = this.endpoint();
    const extra: Record<string, unknown> = stream ? { stream: true } : {};
    if (stream && this.opts.sendStreamOptions) extra.stream_options = { include_usage: true };
    const res = await fetch(url, {
      method: 'POST',
      headers: stream ? { ...headers, accept: 'text/event-stream' } : headers,
      body: JSON.stringify({ ...this.body(req), ...extra }),
      signal: req.signal,
    });
    if (!res.ok) {
      const text = await res.text();
      throw this.opts.error ? this.opts.error(res.status, text) : new Error(`${this.opts.name} ${res.status}: ${text.slice(0, 500)}`);
    }
    return res;
  }

  async complete(req: CompletionRequest): Promise<CompletionResponse> {
    const res = await this.post(req, false);
    const json = (await res.json()) as OpenAiChatResponse;
    return applyRewrittenModelHeader(parseResponse(json), res);
  }

  async *completeStream(req: CompletionRequest): AsyncIterable<StreamEvent> {
    const res = await this.post(req, true);
    yield* streamOpenAiCompat(res, req.model);
  }
}
