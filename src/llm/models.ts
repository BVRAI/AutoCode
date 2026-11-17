// Single source of truth for "models autocode knows about." Two layers:
//
//  1) KNOWN_MODELS_FALLBACK: hardcoded list built from pricing.RATES +
//     EXTRA_METADATA. Used standalone (no proxy token) so the open-source
//     CLI works out of the box with BYO keys.
//  2) Proxy overlay: when running inside Automax (AUTOMAX_PROXY_TOKEN set),
//     cli.ts calls setProxyCatalog() with the live /v1/catalog payload. The
//     overlay then replaces the fallback as the catalog source. Models with
//     status "deprecated" or "model_not_verified" are filtered out.
//
// The picker reads via getKnownModels(); cost tracking reads from pricing.ts
// (which has its own setProxyRates() overlay). Adding a new bundled model
// is still a one-stop edit: append to RATES in pricing.ts AND drop a line
// in EXTRA_METADATA below.

import { RATES } from '../util/pricing.js';
import { isAuthenticatingViaAutomaxCloud, type AuthResolver } from '../auth/AuthResolver.js';
import type { CatalogModelRef, FullCatalog } from './CatalogClient.js';
import type { EffortLevel, ThinkingRequest } from './types.js';
import { HOUSE_PROVIDER } from './houseModels.js';

export const FREE_TIER_PICKER_LABEL = 'Automax Coding AI (Free Tier)';
export const DEFAULT_FREE_CODING_MODEL: CatalogModelRef = {
  provider: 'google',
  id: 'gemini-3-flash-preview',
};
export const ALLOWED_FREE_CODING_MODELS: readonly CatalogModelRef[] = [
  { provider: 'google', id: 'gemini-3-flash-preview' },
  { provider: 'xai', id: 'grok-code-fast-1' },
  { provider: 'openai', id: 'gpt-5-mini' },
];

export interface ModelInfo {
  provider: string;
  model: string;
  label: string;       // e.g. "Claude Sonnet 4.6"
  notes?: string;      // e.g. "balanced default" — shown in picker
  inputPerM: number;
  outputPerM: number;
  cacheReadPerM?: number;
  /** Max context window in tokens, when known. Populated from the proxy
   *  catalog; undefined for bundled BYOK models (callers fall back to a
   *  family heuristic in contextWindow.ts). */
  contextWindow?: number;
  /** Model accepts an explicit extended-thinking/reasoning request param.
   *  False/undefined for models that either don't reason or reason
   *  unconditionally with no param (e.g. grok-code-fast). */
  supportsThinking?: boolean;
  /** Provider-recommended thinking budget (tokens), when the catalog has one. */
  thinkingBudgetDefault?: number | null;
  /** Accepts image input (catalog `vision`). */
  vision?: boolean;
  /** Largest `max_tokens` the model accepts (catalog `max_output_tokens`). */
  maxOutputTokens?: number;
  /** Supports tool calling (catalog `tools`); undefined = assume yes. */
  supportsTools?: boolean;
  /** No source knows this model's price; the rate in use is a conservative cap (see ProviderDiscovery). */
  priceUnknown?: boolean;
  /** The provider serves this id as an alias of another model. */
  aliasOf?: string;
  /** Sold as uncensored or abliterated (catalog `uncensored`). Never given web search. */
  uncensored?: boolean;
}

/**
 * The free plan's coding models as the host names them, first one the default:
 * AUTOMAX_FREE_MODELS="automax/hbv1,automax/hbv1-fast". Automax sets it on its free plan, where a
 * free account picks HBV1 or HBV1-FAST and nothing else. When set, it replaces the built-in Free
 * list below (which stays for the Terminal). Empty when the host names none.
 */
export function hostFreeModels(): CatalogModelRef[] {
  const raw = process.env.AUTOMAX_FREE_MODELS?.trim();
  if (!raw) return [];
  const out: CatalogModelRef[] = [];
  for (const part of raw.split(',')) {
    const slash = part.indexOf('/');
    if (slash <= 0 || slash === part.length - 1) continue;
    out.push({ provider: part.slice(0, slash).trim(), id: part.slice(slash + 1).trim() });
  }
  return out;
}

export interface ModelMeta {
  label: string;
  notes?: string;
  thinking?: boolean;
}

export type ModelCatalogSource = 'bundled' | 'proxy';

// Friendly labels + tags per model. Keys must match a model prefix in
// RATES (or a catalog id). Missing entries fall back to the raw model id
// as the label.
const EXTRA_METADATA: Record<string, ModelMeta> = {
  // anthropic — the Claude 4 and 5 families accept the extended-thinking param.
  'claude-fable-5-1': { label: 'Claude Fable 5.1',  notes: 'frontier · Mythos-class', thinking: true },
  'claude-fable-5':   { label: 'Claude Fable 5',    notes: 'frontier', thinking: true },
  'claude-opus-5':    { label: 'Claude Opus 5',     notes: 'frontier · highest quality', thinking: true },
  'claude-sonnet-5':  { label: 'Claude Sonnet 5',   notes: 'balanced · great for code', thinking: true },
  'claude-opus-4-8':  { label: 'Claude Opus 4.8',   notes: 'prior frontier', thinking: true },
  'claude-opus-4-7':  { label: 'Claude Opus 4.7',   notes: 'prior frontier', thinking: true },
  'claude-sonnet-4-6': { label: 'Claude Sonnet 4.6', notes: 'balanced default · great for code', thinking: true },
  'claude-haiku-4-5': { label: 'Claude Haiku 4.5',  notes: 'cheap & fast', thinking: true },
  'claude-opus-4':    { label: 'Claude Opus 4',     notes: 'prior frontier', thinking: true },
  'claude-sonnet-4':  { label: 'Claude Sonnet 4',   notes: 'prior balanced', thinking: true },
  'claude-haiku-4':   { label: 'Claude Haiku 4',    notes: 'prior cheap & fast' },

  // xai — grok reasoning models reason unconditionally; there is no request
  // param to arm (they return reasoning_content on their own).
  'grok-build':       { label: 'Grok Build',        notes: 'coding-tuned (current default)' },
  'grok-code-fast-1': { label: 'Grok Code Fast 1',  notes: 'old name · alias of grok-build-0.1' },
  'grok-4.6':         { label: 'Grok 4.6',          notes: 'frontier' },
  'grok-4.5':         { label: 'Grok 4.5',          notes: 'frontier' },
  'grok-4.3':         { label: 'Grok 4.3',          notes: 'mid-tier' },
  'grok-4.20':        { label: 'Grok 4.20',         notes: 'mid-tier' },
  'grok-4-fast':      { label: 'Grok 4 Fast',       notes: 'mid-tier' },
  'grok-4':           { label: 'Grok 4',            notes: 'prior frontier' },

  // openai — o-series and the gpt-5 family accept reasoning_effort.
  'gpt-6-astra':   { label: 'GPT-6 Astra',   notes: 'frontier · highest quality', thinking: true },
  'gpt-5.6-sol':   { label: 'GPT-5.6 Sol',   notes: 'frontier', thinking: true },
  'gpt-5.6-terra': { label: 'GPT-5.6 Terra', notes: 'balanced', thinking: true },
  'gpt-5.6-luna':  { label: 'GPT-5.6 Luna',  notes: 'cheap & fast', thinking: true },
  'gpt-5.5':       { label: 'GPT-5.5',       notes: 'prior frontier', thinking: true },
  'gpt-5.4-mini':  { label: 'GPT-5.4 mini',  notes: 'mid-tier', thinking: true },
  'gpt-5.4-nano':  { label: 'GPT-5.4 nano',  notes: 'cheap & fast', thinking: true },
  'gpt-5.4':       { label: 'GPT-5.4',       notes: 'prior frontier', thinking: true },
  'gpt-5.2':       { label: 'GPT-5.2',       notes: 'prior', thinking: true },
  'gpt-5.1':  { label: 'GPT-5.1',  notes: 'prior', thinking: true },
  'gpt-5-mini': { label: 'GPT-5 mini', notes: 'cheap', thinking: true },
  'gpt-5-nano': { label: 'GPT-5 nano', notes: 'cheapest', thinking: true },
  'gpt-5':    { label: 'GPT-5',    notes: 'prior', thinking: true },
  'gpt-4.1':  { label: 'GPT-4.1',  notes: 'mid-tier' },
  'o3':       { label: 'o3',       notes: 'reasoning · slow & expensive', thinking: true },
  'o4-mini':  { label: 'o4-mini',  notes: 'reasoning · cheaper', thinking: true },

  // google — Gemini 3 takes thinking_level, 2.5 takes a budget (see thinkingFor);
  // the flash-lite tiers do not expose a thinking control.
  'gemini-3.1-pro-preview': { label: 'Gemini 3.1 Pro Preview', notes: 'frontier · 1M context (current default)', thinking: true },
  'gemini-3.8-flash':       { label: 'Gemini 3.8 Flash',       notes: 'newest flash · fast', thinking: true },
  'gemini-3.7-flash':       { label: 'Gemini 3.7 Flash',       thinking: true },
  'gemini-3.6-flash':       { label: 'Gemini 3.6 Flash',       thinking: true },
  'gemini-3.5-flash':       { label: 'Gemini 3.5 Flash',       thinking: true },
  'gemini-3.5-flash-lite':  { label: 'Gemini 3.5 Flash Lite',  notes: 'cheap', thinking: true },
  'gemini-3.1-flash-lite':  { label: 'Gemini 3.1 Flash Lite',  notes: 'cheapest' },
  'gemini-3-flash-preview': { label: 'Gemini 3 Flash Preview', thinking: true },
  'gemini-2.5-pro':         { label: 'Gemini 2.5 Pro',         notes: 'prior', thinking: true },
  'gemini-2.5-flash':       { label: 'Gemini 2.5 Flash',       notes: 'prior', thinking: true },
  'gemini-2.5-flash-lite':  { label: 'Gemini 2.5 Flash-Lite',  notes: 'prior · cheap' },

  // openrouter — the unified `reasoning: { effort }` param reaches these upstreams.
  'anthropic/claude-opus-4-7':  { label: 'OpenRouter → Claude Opus 4.7',     notes: 'frontier via OR', thinking: true },
  'openai/gpt-5.1':              { label: 'OpenRouter → GPT-5.1',             notes: 'frontier via OR', thinking: true },
  'meta-llama/llama-3.3-70b':    { label: 'OpenRouter → Llama 3.3 70B',       notes: 'open-weights · very cheap' },
};

// Flatten RATES into a typed catalog. Order preserved from RATES so the
// picker shows providers in a sensible order.
export const KNOWN_MODELS_FALLBACK: ModelInfo[] = (() => {
  const out: ModelInfo[] = [];
  for (const [provider, models] of Object.entries(RATES)) {
    for (const [model, rate] of Object.entries(models)) {
      const meta = EXTRA_METADATA[model] ?? { label: model };
      out.push({
        provider,
        model,
        label: meta.label,
        notes: meta.notes,
        inputPerM: rate.inputPerM,
        outputPerM: rate.outputPerM,
        cacheReadPerM: rate.cacheReadPerM,
        supportsThinking: meta.thinking === true,
      });
    }
  }
  return out;
})();

// Mutable overlay populated at startup by cli.ts when running inside
// Automax. When non-null, getKnownModels() returns this list instead of
// the fallback.
let proxyOverlay: ModelInfo[] | null = null;
// Where the overlay came from, for the picker's header ("Automax catalog ·
// cached 5h ago").
let proxyDetail: string | null = null;
let proxyTier: string | null = null;
let proxyModelPickerLocked = false;
let proxyDefaultCodingModel: CatalogModelRef | null = null;
// Per-provider lists discovered straight from the providers (BYOK sessions,
// see llm/ProviderDiscovery.ts). Layered over the bundled fallback when no
// proxy catalog is active.
const discoveredOverlay = new Map<string, ModelInfo[]>();

// Longest-prefix match against EXTRA_METADATA at a family boundary, so catalog
// id "claude-opus-4-7-20251001" picks up the "claude-opus-4-7" label while
// "gpt-5.3-codex" does not pass as "gpt-5". `key` is the matched entry (equal
// to the id on an exact match).
export function labelFor(modelId: string): ModelMeta & { key?: string } {
  let best: { key: string; meta: ModelMeta } | null = null;
  for (const [key, meta] of Object.entries(EXTRA_METADATA)) {
    if (!modelId.startsWith(key)) continue;
    if (modelId.length > key.length && modelId[key.length] !== '-' && modelId[key.length] !== ':') continue;
    if (!best || key.length > best.key.length) best = { key, meta };
  }
  return best ? { ...best.meta, key: best.key } : { label: modelId };
}

// Called by cli.ts at startup. Pass null to clear the overlay (back to
// fallback). Entries with status "deprecated" or "model_not_verified" are
// dropped so the picker only shows usable models.
export function setProxyCatalog(catalog: FullCatalog | null, opts: { source?: 'fresh' | 'cache'; ageMs?: number } = {}): void {
  if (catalog === null) {
    proxyOverlay = null;
    proxyDetail = null;
    proxyTier = null;
    proxyModelPickerLocked = false;
    proxyDefaultCodingModel = null;
    return;
  }
  proxyTier = typeof catalog.tier === 'string' && catalog.tier ? catalog.tier : null;
  proxyModelPickerLocked = catalog.model_picker_locked === true || proxyTier === 'free';
  proxyDefaultCodingModel =
    hostFreeModels()[0] ??
    catalog.default_coding_model ??
    (proxyTier === 'free' ? DEFAULT_FREE_CODING_MODEL : null);
  proxyDetail = opts.source === 'cache' ? `Automax catalog · cached ${formatAge(opts.ageMs ?? 0)} ago` : 'Automax catalog';
  const out: ModelInfo[] = [];
  for (const [provider, providerCatalog] of Object.entries(catalog.providers)) {
    for (const entry of providerCatalog.models) {
      // Same rule as Automax's chat picker (ModelPickability): deprecated is
      // out, and so is anything with no price — a $0 row would cost turns at
      // nothing. An unverified entry with a real price stays offerable: the
      // proxy's probe fails for reasons that say nothing about the model
      // (its key out of credit, throttling).
      if (entry.status === 'deprecated') continue;
      if (!(entry.input_price_per_million > 0 || entry.output_price_per_million > 0)) continue;
      const meta = labelFor(entry.id);
      const inputPerM = entry.input_price_per_million;
      const outputPerM = entry.output_price_per_million;
      const cacheReadPerM =
        entry.supports_caching && typeof entry.cache_read_multiplier === 'number'
          ? inputPerM * entry.cache_read_multiplier
          : undefined;
      out.push({
        provider,
        model: entry.id,
        // The house models' names come from the proxy (HBV1, HBV1-FAST); a guess from the id
        // would read "Hbv1".
        label: provider === HOUSE_PROVIDER && entry.display_name?.trim() ? entry.display_name.trim() : meta.label,
        notes: entry.status === 'model_not_verified' ? [meta.notes, 'unverified by the proxy'].filter(Boolean).join(' · ') : meta.notes,
        inputPerM,
        outputPerM,
        cacheReadPerM,
        contextWindow: entry.context_window,
        supportsThinking: entry.supports_thinking === true,
        thinkingBudgetDefault: entry.thinking_budget_default,
        vision: entry.vision === true,
        maxOutputTokens: typeof entry.max_output_tokens === 'number' && entry.max_output_tokens > 0 ? entry.max_output_tokens : undefined,
        supportsTools: entry.tools !== false,
        ...(entry.uncensored === true || provider === 'abliteration' ? { uncensored: true } : {}),
      });
    }
  }
  proxyOverlay = out;
}

export function getCatalogTier(): string | null {
  return proxyTier;
}

export function isFreeTierCatalog(): boolean {
  return proxyTier === 'free';
}

export function isCatalogModelPickerLocked(): boolean {
  return proxyModelPickerLocked;
}

export function getDefaultCodingModel(): CatalogModelRef | null {
  return proxyDefaultCodingModel;
}

/**
 * True for an abliterated or uncensored model: every Abliteration model, and any the catalog
 * marks. Such a model is never offered the web search tool, and a call to it is refused
 * (AgentLoop): search results are outside text, and these models are easier to steer with prompt
 * injection.
 */
export function isUncensoredModel(provider: string, model: string): boolean {
  if (provider === 'abliteration') return true;
  return findModel(provider, model)?.uncensored === true;
}

/** The tool an abliterated or uncensored model never gets (Automax, 2026-11-17). */
export const UNCENSORED_BLOCKED_TOOL = 'web_search';

/** The tools offered to a model: everything, except web search for an uncensored model. */
export function toolsForModel<T extends { name: string }>(tools: T[], provider: string, model: string): T[] {
  return isUncensoredModel(provider, model) ? tools.filter((t) => t.name !== UNCENSORED_BLOCKED_TOOL) : tools;
}

/** True when (provider, model) is an allowed Free-tier coding model on Automax Cloud. */
export function isAllowedFreeCodingModel(provider: string, model: string): boolean {
  // The host's own Free list, when it names one, is the whole list, matched exactly ("hbv1" must
  // not admit "hbv1-fast" by prefix).
  const host = hostFreeModels();
  if (host.length > 0) return host.some((m) => m.provider === provider && m.id === model);
  const def = proxyDefaultCodingModel ?? DEFAULT_FREE_CODING_MODEL;
  if (provider === def.provider && (model === def.id || model.startsWith(def.id + '-'))) {
    return true;
  }
  for (const allowed of ALLOWED_FREE_CODING_MODELS) {
    if (provider === allowed.provider && (model === allowed.id || model.startsWith(allowed.id + '-'))) {
      return true;
    }
  }
  return false;
}

/**
 * True when the user is on the Automax Free tier (or `model_picker_locked` is
 * set in the catalog) AND authenticating via Automax Cloud rather than a BYOK
 * API key or local Ollama/vLLM endpoint.
 */
export function isCloudModelPickerLocked(provider?: string, resolver?: AuthResolver): boolean {
  if (!isFreeTierCatalog() && !proxyModelPickerLocked) return false;
  return isAuthenticatingViaAutomaxCloud(provider, resolver);
}

/**
 * Resolves the active coding/tool-calling model for a session turn.
 * When `tier === "free"` and authenticating via Automax Cloud, defaults any
 * non-allowed cloud model to `default_coding_model.provider` and `default_coding_model.id`
 * (or preserves the model if it is one of the allowed Free coding models).
 */
export function resolveCodingModelForSession(
  provider: string,
  model: string,
  resolver?: AuthResolver,
): { provider: string; model: string } {
  if (isFreeTierCatalog() && isAuthenticatingViaAutomaxCloud(provider, resolver)) {
    const def = proxyDefaultCodingModel ?? DEFAULT_FREE_CODING_MODEL;
    if (!isAllowedFreeCodingModel(provider, model)) {
      return { provider: def.provider, model: def.id };
    }
  }
  return { provider, model };
}

// True when the proxy overlay is the active source.
export function modelCatalogSource(): ModelCatalogSource {
  return proxyOverlay ? 'proxy' : 'bundled';
}

/** One line for pickers: where the list comes from and how fresh it is. */
export function modelCatalogDetail(): string {
  if (proxyOverlay) return proxyDetail ?? 'Automax catalog';
  const live = [...discoveredOverlay.keys()];
  if (live.length === 0) return 'bundled list';
  const bundledProviders = new Set(KNOWN_MODELS_FALLBACK.map((m) => m.provider));
  const allLive = [...bundledProviders].every((p) => discoveredOverlay.has(p));
  return allLive ? 'live provider lists' : `live from ${live.join(', ')} · bundled for the rest`;
}

/** Install a provider's live model list; it replaces that provider's bundled rows (null removes it). */
export function setDiscoveredModels(provider: string, models: ModelInfo[] | null): void {
  if (models === null || models.length === 0) discoveredOverlay.delete(provider);
  else discoveredOverlay.set(provider, models);
}

export function discoveredProviders(): string[] {
  return [...discoveredOverlay.keys()];
}

export function getKnownModels(): ModelInfo[] {
  if (proxyOverlay) return proxyOverlay;
  if (discoveredOverlay.size === 0) return KNOWN_MODELS_FALLBACK;
  // Bundled provider order, each provider's rows swapped for its live list
  // when there is one; providers only the live side knows come last.
  const out: ModelInfo[] = [];
  const placed = new Set<string>();
  for (const m of KNOWN_MODELS_FALLBACK) {
    const live = discoveredOverlay.get(m.provider);
    if (!live) {
      out.push(m);
      continue;
    }
    if (!placed.has(m.provider)) {
      placed.add(m.provider);
      out.push(...live);
    }
  }
  for (const [provider, live] of discoveredOverlay) {
    if (!placed.has(provider)) out.push(...live);
  }
  return out;
}

function formatAge(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} d`;
}

export function getKnownProviders(): string[] {
  return Array.from(new Set(getKnownModels().map((m) => m.provider)));
}

/** Capability badges for pickers: "200k ctx", "think", "vision". */
export function modelBadges(m: ModelInfo): string[] {
  const out: string[] = [];
  if (m.contextWindow) out.push(`${Math.round(m.contextWindow / 1000)}k ctx`);
  if (m.supportsThinking) out.push('think');
  if (m.vision) out.push('vision');
  return out;
}

// Cheap same-provider models for internal summarization work (compaction,
// reflection). Summarizing a long transcript with the flagship session model
// is pure waste — the summary quality difference is negligible. Falls back
// to the session model when the provider has no cheaper bundled option
// (the user's key always works for their own provider).
const CHEAP_SUMMARIZER: Record<string, string> = {
  anthropic: 'claude-haiku-4-5',
  openai: 'gpt-4.1',
  xai: 'grok-build-0.1',
  google: 'gemini-3.1-flash-lite',
};

export function summarizerModelFor(provider: string, sessionModel: string): string {
  if (isFreeTierCatalog() && isAuthenticatingViaAutomaxCloud(provider)) {
    const def = proxyDefaultCodingModel ?? DEFAULT_FREE_CODING_MODEL;
    if (isAllowedFreeCodingModel(provider, sessionModel)) return sessionModel;
    if (def.provider === provider) return def.id;
  }
  return CHEAP_SUMMARIZER[provider] ?? sessionModel;
}

// The model a fresh session gets for a provider. Prefer the catalog when it
// is loaded so proxy users get a model that exists there: the hardcoded
// preference when the catalog lists it, else the catalog's first entry for
// the provider, else the hardcoded name.
export function defaultModelFor(provider: string): string {
  if (isFreeTierCatalog() && isAuthenticatingViaAutomaxCloud(provider)) {
    const def = proxyDefaultCodingModel ?? DEFAULT_FREE_CODING_MODEL;
    if (def.provider === provider) return def.id;
    const host = hostFreeModels();
    const allowed = (host.length > 0 ? host : ALLOWED_FREE_CODING_MODELS).find((m) => m.provider === provider);
    if (allowed) return allowed.id;
  }
  const hardcoded = hardcodedDefaultModelFor(provider);
  if (findModel(provider, hardcoded)) return hardcoded;
  for (const m of getKnownModels()) {
    if (m.provider === provider) return m.model;
  }
  return hardcoded;
}

function hardcodedDefaultModelFor(provider: string): string {
  switch (provider) {
    case 'anthropic':
      return 'claude-opus-4-7';
    case 'xai':
      return 'grok-build-0.1';
    case 'openai':
      return 'gpt-5.1';
    case 'google':
      return 'gemini-3.1-pro-preview';
    case 'openrouter':
      return 'anthropic/claude-opus-4-7';
    default:
      return 'claude-opus-4-7';
  }
}

// Default extended-thinking budget when the catalog doesn't recommend one.
// Anthropic's floor is 1024; 8K is enough for multi-step code reasoning
// without dominating the output budget.
const DEFAULT_THINKING_BUDGET = 8_192;

// ── Effort policy ────────────────────────────────────────────────────────────
// One setting, per session (and remembered per model): how hard the model
// thinks. 'auto' = the provider's recommended default for the model, 'off' =
// no thinking request, or an explicit level. Resolved into a ThinkingRequest
// by thinkingFor(); each provider maps that natively.

export type EffortSetting = 'auto' | 'off' | EffortLevel;
export const EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'max'];
export const EFFORT_SETTINGS: readonly EffortSetting[] = ['auto', 'off', ...EFFORT_LEVELS];

/** Token budgets an effort level maps to on providers that take a budget. */
export const EFFORT_BUDGETS: Record<EffortLevel, number> = {
  low: 2_048,
  medium: 8_192,
  high: 16_384,
  max: 32_768,
};

export function parseEffortSetting(raw: string | undefined | null): EffortSetting | null {
  const v = (raw ?? '').trim().toLowerCase();
  return (EFFORT_SETTINGS as readonly string[]).includes(v) ? (v as EffortSetting) : null;
}

// Anthropic's modern request shape (Opus 4.7+, Sonnet 5, Opus 5, Fable/Mythos 5):
// no sampling params, adaptive thinking, effort via output_config. Prefix
// match so dated variants (claude-opus-4-7-20251001) and an `anthropic/`
// prefix still resolve. Shared with AnthropicProvider.
const MODERN_ANTHROPIC_SHAPE = /^(?:anthropic\/)?claude-(?:fable-5|mythos-5|opus-5|opus-4-8|opus-4-7|sonnet-5)\b/;

export function isModernAnthropicShape(model: string): boolean {
  return MODERN_ANTHROPIC_SHAPE.test(model.trim());
}

// Gemini thinking is armed: GeminiProvider replays thoughtSignatures on the
// parts they arrived with, which is what keeps tool use working with thoughts on.
const GEMINI_THINKING_ARMED = true;

// Resolve whether (and how) to arm extended thinking for a model. Returns
// undefined when the model has no thinking param, when the user turned it
// off (`/effort off`, AUTOCODE_NO_THINKING=1), or for providers whose echo
// path can't sustain it yet. This is what AgentLoop passes as
// CompletionRequest.thinking.
export function thinkingFor(
  provider: string,
  model: string,
  setting: EffortSetting = 'auto',
): ThinkingRequest | undefined {
  if (process.env.AUTOCODE_NO_THINKING === '1' || setting === 'off') return undefined;
  const level: EffortLevel | null = setting === 'auto' ? null : setting;
  const m = findModel(provider, model);
  switch (provider) {
    case 'anthropic': {
      // Modern shape: adaptive thinking paces itself; effort is the knob.
      if (isModernAnthropicShape(model)) return { mode: 'effort', effort: level ?? 'high' };
      if (!m?.supportsThinking) return undefined;
      return {
        mode: 'budget',
        budgetTokens: level ? EFFORT_BUDGETS[level] : (m.thinkingBudgetDefault ?? DEFAULT_THINKING_BUDGET),
      };
    }
    case 'openai':
      if (!m?.supportsThinking) return undefined;
      return { mode: 'effort', effort: level ?? 'medium', summary: true };
    case 'google': {
      if (!GEMINI_THINKING_ARMED) return undefined;
      if (/^gemini-3/.test(model)) return { mode: 'effort', effort: level ?? 'high', summary: true };
      if (/^gemini-2\.5/.test(model)) {
        return {
          mode: 'budget',
          budgetTokens: level ? EFFORT_BUDGETS[level] : (m?.thinkingBudgetDefault ?? DEFAULT_THINKING_BUDGET),
          summary: true,
        };
      }
      return undefined;
    }
    case 'xai':
      // xAI accepts `reasoning_effort` on the grok-3-mini family; the other
      // Groks reason on their own and answer 400 to the parameter whatever a
      // catalog says (grok-build-0.1 is flagged thinking-capable upstream).
      // XaiProvider still retries without the parameter if a model rejects it.
      if (!/^grok-3-mini/.test(model)) return undefined;
      return { mode: 'effort', effort: level ?? 'medium' };
    case 'openrouter':
      if (!m?.supportsThinking) return undefined;
      return { mode: 'effort', effort: level ?? 'medium' };
    default:
      return undefined;
  }
}

/** Short label for the status line and `/effort`: "high effort", "8k budget", or null. */
export function describeThinking(t: ThinkingRequest | undefined): string | null {
  if (!t) return null;
  if (t.mode === 'effort') return `${t.effort ?? 'medium'} effort`;
  const b = t.budgetTokens ?? 0;
  return b >= 1000 ? `${Math.round(b / 1024)}k budget` : `${b} budget`;
}

// Lookup helper: returns the catalog entry matching a (provider, model)
// pair via the same longest-prefix-wins rule pricing uses.
export function findModel(provider: string, model: string): ModelInfo | null {
  let best: ModelInfo | null = null;
  for (const m of getKnownModels()) {
    if (m.provider !== provider) continue;
    if (model.startsWith(m.model) && (!best || m.model.length > best.model.length)) {
      best = m;
    }
  }
  return best;
}
