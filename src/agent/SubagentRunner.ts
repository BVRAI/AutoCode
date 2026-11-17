import type { ContentBlock, Message } from '../llm/types.js';
import type { LlmRouter, ProviderName } from '../llm/Router.js';
import type { TranscriptStore } from '../session/TranscriptStore.js';
import type { SessionContext } from '../session/SessionContext.js';
import type { ToolExecutionContext, SubagentType } from '../tools/types.js';
import { ToolRegistry } from './ToolRegistry.js';
import { buildSubagentSystemPrompt } from './SubagentPromptBuilder.js';
import { defaultMaxOutputTokens } from '../util/contextWindow.js';
import { UNCENSORED_BLOCKED_TOOL, isUncensoredModel, resolveCodingModelForSession, thinkingFor, toolsForModel } from '../llm/models.js';
import { blockingReason } from './HookRunner.js';
import type { HookHub } from './HookHub.js';

const MAX_EXPLORE_ITERATIONS = 16;
const MAX_LOCALIZE_ITERATIONS = 20;
const MAX_REVIEW_ITERATIONS = 12;
const MAX_COMPUTER_USE_ITERATIONS = 10;
const LOOP_DETECT_WINDOW = 10;
const LOOP_DETECT_THRESHOLD = 3;

export interface SubagentRunInput {
  type: SubagentType;
  prompt: string;
  description: string;
  parent: SessionContext;
  parentDepth: number;
}

export interface SubagentRunResult {
  text: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
  iterations: number;
  /** Tool calls the subagent made (the transcript's "N tool uses"). */
  toolCalls: number;
  error?: string;
}

// Runs a sub-loop with a constrained tool registry. Non-streaming —
// subagent work is opaque to the user beyond a spinner label set by
// the caller. Tool calls are still logged to tool_log.jsonl for audit,
// tagged with the [subagent] prefix.
export class SubagentRunner {
  constructor(
    private readonly router: LlmRouter,
    private readonly store: TranscriptStore,
    private readonly hooks?: HookHub,
  ) {}

  async run(input: SubagentRunInput): Promise<SubagentRunResult> {
    await this.hooks?.fire('SubagentStart', { subagent_type: input.type, prompt: input.prompt.slice(0, 4_000) });
    const result = await this.runInner(input);
    const stopOutcomes = (await this.hooks?.fire('SubagentStop', { subagent_type: input.type, subagent_result: result.text.slice(0, 8_000) })) ?? [];
    const reason = blockingReason(stopOutcomes);
    if (reason) result.text = `${result.text}\n\n[SubagentStop hook] ${reason}`;
    return result;
  }

  private async runInner(input: SubagentRunInput): Promise<SubagentRunResult> {
    const registry = ToolRegistry.forSubagent(input.type);
    const systemPrompt = buildSubagentSystemPrompt(input.type, input.parent);
    const messages: Message[] = [{ role: 'user', content: input.prompt }];
    const maxIterations =
      input.type === 'ComputerUse'
        ? MAX_COMPUTER_USE_ITERATIONS
        : input.type === 'Localize'
          ? MAX_LOCALIZE_ITERATIONS
          : input.type === 'Review'
            ? MAX_REVIEW_ITERATIONS
            : MAX_EXPLORE_ITERATIONS;

    const totalUsage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    let lastText = '';
    let toolCalls = 0;
    const recentSigs: string[] = [];

    for (let iter = 0; iter < maxIterations; iter++) {
      // The last iteration is answer-only: the tools go away and the model
      // is told to deliver its verdict/list from what it has. Without this a
      // budget model keeps exploring until the cap and a Review or Localize
      // run ends with no parsable result (smoke c: "review unavailable"
      // after 178 s of reads).
      const finalIteration = iter === maxIterations - 1;
      if (finalIteration) messages.push({ role: 'user', content: [{ type: 'text', text: finalIterationNotice(input.type) }] });
      const resolvedCoding = resolveCodingModelForSession(input.parent.model.provider, input.parent.model.model);
      if (resolvedCoding.provider !== input.parent.model.provider || resolvedCoding.model !== input.parent.model.model) {
        input.parent.model.provider = resolvedCoding.provider;
        input.parent.model.model = resolvedCoding.model;
      }
      const response = await this.router.complete(
        input.parent.model.provider as ProviderName,
        {
          model: input.parent.model.model,
          system: systemPrompt,
          messages,
          tools: finalIteration ? [] : toolsForModel(registry.schemas(), input.parent.model.provider, input.parent.model.model),
          maxTokens: defaultMaxOutputTokens(input.parent.model.model, input.parent.model.provider),
          temperature: input.parent.sampling?.temperature ?? 0,
          thinking: thinkingFor(input.parent.model.provider, input.parent.model.model, input.parent.effort),
        },
      );
      if (response.rewrittenModel) {
        input.parent.model.model = response.rewrittenModel;
      }

      totalUsage.inputTokens += response.usage.inputTokens;
      totalUsage.outputTokens += response.usage.outputTokens;
      totalUsage.cacheReadTokens += response.usage.cacheReadTokens ?? 0;
      totalUsage.cacheWriteTokens += response.usage.cacheWriteTokens ?? 0;

      messages.push({ role: 'assistant', content: response.content });

      const textBlocks = response.content.filter((b) => b.type === 'text');
      const turnText = textBlocks
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('\n')
        .trim();
      if (turnText.length > 0) lastText = turnText;

      const toolUses = response.content.filter((b) => b.type === 'tool_use');
      if (toolUses.length === 0 || response.stopReason === 'end_turn') {
        return { text: lastText, usage: totalUsage, iterations: iter + 1, toolCalls };
      }

      const results: ContentBlock[] = [];
      const images: ContentBlock[] = [];
      for (const tu of toolUses) {
        if (tu.type !== 'tool_use') continue;
        toolCalls += 1;
        const sig = `${tu.name}:${stableStringify(tu.input)}`;
        recentSigs.push(sig);
        if (recentSigs.length > LOOP_DETECT_WINDOW) recentSigs.shift();

        const subCtx: ToolExecutionContext = {
          session: input.parent,
          depth: input.parentDepth + 1,
          // No subagentFactory passed in — defense-in-depth against recursion.
        };
        const t0 = Date.now();
        // Web search is never run for an abliterated or uncensored model (AgentLoop.toolsForModel).
        const result = tu.name === UNCENSORED_BLOCKED_TOOL && isUncensoredModel(input.parent.model.provider, input.parent.model.model)
          ? { content: 'Web search is not available on abliterated models.', summary: 'not available on this model', isError: true as const }
          : await registry.execute(tu.name, tu.input, subCtx);
        const dt = Date.now() - t0;
        this.store.appendToolLog({
          tool: `[subagent:${input.type}] ${tu.name}`,
          arguments: tu.input,
          status: result.isError ? 'error' : 'success',
          durationMs: dt,
          summary: result.summary,
          error: result.isError ? result.content.slice(0, 500) : undefined,
        });
        results.push({
          type: 'tool_result',
          toolUseId: tu.id,
          content: result.content,
          isError: result.isError,
        });
        const img = (result.metadata as { image?: unknown } | undefined)?.image;
        if (img && typeof img === 'object' && (img as { type?: string }).type === 'image') {
          images.push(img as ContentBlock);
        }
      }

      messages.push({ role: 'user', content: results });

      // Loop detection — same pattern as parent. The advisory rides in a
      // separate text-only user message (NOT a tool_result with a synthetic
      // id, which providers reject as referencing a nonexistent tool call).
      const loop = detectLoop(recentSigs, LOOP_DETECT_THRESHOLD);
      if (loop) {
        messages.push({
          role: 'user',
          content: [
            {
              type: 'text',
              text:
                `[harness advisory] You called \`${loop}\` with the same arguments ${LOOP_DETECT_THRESHOLD}+ times recently. ` +
                `Stop calling tools and write your final answer with what you have.`,
            },
          ],
        });
        recentSigs.length = 0;
      }
      if (images.length > 0) {
        messages.push({
          role: 'user',
          content: [...images, { type: 'text', text: '(images returned by the computer-use host above)' }],
        });
      }
    }

    return {
      text: lastText || '(subagent did not produce a final answer within iteration cap)',
      usage: totalUsage,
      iterations: maxIterations,
      toolCalls,
      error: 'iteration cap reached',
    };
  }
}

export function finalIterationNotice(type: SubagentType): string {
  const base = '[harness] This is your last step: tools are no longer available. ';
  switch (type) {
    case 'Review':
      return base + 'Write the review verdict now as the JSON object described in your instructions, from what you have read. JSON only.';
    case 'Localize':
      return base + 'Write your ranked candidates now as the JSON object described in your instructions, from what you have found. JSON only.';
    default:
      return base + 'Write your final answer now from what you have found.';
  }
}

function detectLoop(window: string[], threshold: number): string | null {
  const counts = new Map<string, number>();
  for (const s of window) counts.set(s, (counts.get(s) ?? 0) + 1);
  for (const [sig, n] of counts.entries()) {
    if (n >= threshold) {
      const colon = sig.indexOf(':');
      return colon >= 0 ? sig.slice(0, colon) : sig;
    }
  }
  return null;
}

function stableStringify(o: unknown): string {
  try {
    if (o === null || typeof o !== 'object') return JSON.stringify(o);
    const keys = Object.keys(o as Record<string, unknown>).sort();
    const norm: Record<string, unknown> = {};
    for (const k of keys) {
      const v = (o as Record<string, unknown>)[k];
      norm[k] = typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : v;
    }
    return JSON.stringify(norm);
  } catch {
    return String(o);
  }
}
