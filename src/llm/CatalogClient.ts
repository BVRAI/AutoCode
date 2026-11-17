// Fetches the proxy's model catalog (GET /v1/catalog) when running with an
// Automax token. Disk-cached at <dataDir>/proxy-catalog.json so subsequent
// launches start instantly with stale-while-revalidate. Never throws: any
// error path returns null so startup keeps moving on the bundled fallback.
//
// The FullCatalog type below mirrors proxy/src/lib/catalog/types.ts. We keep
// a local copy (rather than importing across repos) because the schema is
// frozen at version 1 and evolves additively only — see the comment in the
// proxy's types.ts. If schema_version ever ticks past 1, this client refuses
// the payload and the fallback list takes over.

import { mkdirSync, readFileSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { dataDir } from '../util/paths.js';
import { HOUSE_PROVIDER, houseRoute, isHouseModelId } from './houseModels.js';

export const CATALOG_SCHEMA_VERSION = 1 as const;

export type CatalogStatus =
  | 'active'
  | 'pricing_pending'
  | 'pricing_stale'
  | 'model_not_verified'
  | 'deprecated';

export interface CatalogEntry {
  id: string;
  input_price_per_million: number;
  output_price_per_million: number;
  status: CatalogStatus;
  last_verified_at: string;
  last_priced_at: string;
  supports_thinking: boolean;
  thinking_budget_default: number | null;
  max_output_tokens: number;
  context_window: number;
  vision: boolean;
  tools: boolean;
  supports_caching: boolean;
  max_cache_breakpoints: number;
  cache_read_multiplier: number;
  cache_write_multiplier: number;
  /** The proxy's readable name, when it has one ("HBV1"). Additive. */
  display_name?: string;
  /** Sold as uncensored or abliterated (the proxy's additive flag). Such a model never gets the
   *  web search tool (models.ts isUncensoredModel). */
  uncensored?: boolean;
}

/**
 * The proxy's opt-in labs, asked for as ONE comma list (the proxy reads only the first `include`):
 * Mistral, Cohere, Abliteration, and inside Automax the route behind the house models, which also
 * lists that vendor's own models (houseModels.ts).
 */
export function catalogIncludeList(): string {
  const route = houseRoute();
  return ['mistral', ...(route ? [route] : []), 'cohere', 'abliteration'].join(',');
}

export interface ProviderCatalog {
  last_verified_at: string;
  models: CatalogEntry[];
}

export interface CatalogModelRef {
  provider: string;
  id: string;
}

export interface FullCatalog {
  schema_version: typeof CATALOG_SCHEMA_VERSION;
  fetched_at: string;
  run_id: string;
  providers: Record<string, ProviderCatalog>;
  tier?: 'free' | 'automax' | string;
  model_picker_locked?: boolean;
  default_coding_model?: CatalogModelRef;
  default_chat_model?: CatalogModelRef;
  default_fast_model?: CatalogModelRef;
}

const DEFAULT_TIMEOUT_MS = 4000;
const FRESH_TTL_MS = 24 * 60 * 60 * 1000; // 24h

export interface FetchOptions {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
}

// Network fetch only. Returns the parsed catalog on 200, null on anything
// else (network failure, non-2xx, parse error, schema mismatch). Does not
// touch disk.
export async function fetchProxyCatalog(opts: FetchOptions): Promise<FullCatalog | null> {
  const base = opts.baseUrl.replace(/\/$/, '');
  const url = `${base}/v1/catalog?include=${encodeURIComponent(catalogIncludeList())}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${opts.token}` },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as unknown;
    return validateCatalog(body);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function parseCatalogModelRef(raw: unknown): CatalogModelRef | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.provider !== 'string' || !r.provider.trim()) return undefined;
  if (typeof r.id !== 'string' || !r.id.trim()) return undefined;
  return { provider: r.provider.trim(), id: r.id.trim() };
}

// Defensive shape check — accepts any object that looks like a v1 FullCatalog.
// Tolerates extra fields (additive evolution). Rejects schema_version != 1 so
// a future breaking change can't silently mis-feed cost math.
export function validateCatalog(body: unknown): FullCatalog | null {
  if (!body || typeof body !== 'object') return null;
  const obj = body as Record<string, unknown>;
  if (obj.schema_version !== CATALOG_SCHEMA_VERSION) return null;
  if (typeof obj.fetched_at !== 'string') return null;
  if (!obj.providers || typeof obj.providers !== 'object') return null;
  const providers = obj.providers as Record<string, unknown>;
  const cleanProviders: Record<string, ProviderCatalog> = {};
  for (const [name, pc] of Object.entries(providers)) {
    if (!pc || typeof pc !== 'object') continue;
    const pcObj = pc as Record<string, unknown>;
    if (!Array.isArray(pcObj.models)) continue;
    const models: CatalogEntry[] = [];
    for (const m of pcObj.models) {
      if (!m || typeof m !== 'object') continue;
      const me = m as Record<string, unknown>;
      if (typeof me.id !== 'string') continue;
      if (typeof me.input_price_per_million !== 'number') continue;
      if (typeof me.output_price_per_million !== 'number') continue;
      if (typeof me.status !== 'string') continue;
      models.push(m as CatalogEntry);
    }
    cleanProviders[name] = {
      last_verified_at: typeof pcObj.last_verified_at === 'string' ? pcObj.last_verified_at : '',
      models,
    };
  }
  splitHouseBlock(cleanProviders);
  const tier = typeof obj.tier === 'string' && obj.tier.trim() ? obj.tier.trim() : undefined;
  const modelPickerLocked =
    typeof obj.model_picker_locked === 'boolean' ? obj.model_picker_locked : undefined;
  const defaultCodingModel = houseRef(parseCatalogModelRef(obj.default_coding_model));
  const defaultChatModel = houseRef(parseCatalogModelRef(obj.default_chat_model));
  const defaultFastModel = houseRef(parseCatalogModelRef(obj.default_fast_model));

  return {
    schema_version: CATALOG_SCHEMA_VERSION,
    fetched_at: obj.fetched_at,
    run_id: typeof obj.run_id === 'string' ? obj.run_id : '',
    providers: cleanProviders,
    ...(tier !== undefined ? { tier } : {}),
    ...(modelPickerLocked !== undefined ? { model_picker_locked: modelPickerLocked } : {}),
    ...(defaultCodingModel ? { default_coding_model: defaultCodingModel } : {}),
    ...(defaultChatModel ? { default_chat_model: defaultChatModel } : {}),
    ...(defaultFastModel ? { default_fast_model: defaultFastModel } : {}),
  };
}

/**
 * The house route's block holds HBV1 and HBV1-FAST beside the vendor's own models. The two house
 * models become the `automax` lab; the rest stay in the route's own lab. Outside Automax (no route
 * named) nothing changes. Mutates `providers`.
 */
export function splitHouseBlock(providers: Record<string, ProviderCatalog>): void {
  const route = houseRoute();
  const block = route ? providers[route] : undefined;
  if (!route || !block) return;
  const house = block.models
    .filter((m) => isHouseModelId(m.id))
    .map((m) => ({ ...m, id: m.id.trim().toLowerCase() }));
  const own = block.models.filter((m) => !isHouseModelId(m.id));
  if (house.length > 0) providers[HOUSE_PROVIDER] = { last_verified_at: block.last_verified_at, models: house };
  if (own.length > 0) providers[route] = { ...block, models: own };
  else delete providers[route];
}

/** A default pointing at a house model on the house route points at the `automax` lab. */
function houseRef(ref: CatalogModelRef | undefined): CatalogModelRef | undefined {
  const route = houseRoute();
  if (!ref || !route || ref.provider.toLowerCase() !== route || !isHouseModelId(ref.id)) return ref;
  return { provider: HOUSE_PROVIDER, id: ref.id.trim().toLowerCase() };
}

function cachePath(): string {
  return join(dataDir(), 'proxy-catalog.json');
}

// Reads the cached catalog if present. Returns { catalog, ageMs } or null
// when no usable cache exists. Stale entries are still returned — callers
// decide whether to use them based on ageMs.
export function readCachedCatalog(): { catalog: FullCatalog; ageMs: number } | null {
  const path = cachePath();
  if (!existsSync(path)) return null;
  try {
    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    const catalog = validateCatalog(parsed);
    if (!catalog) return null;
    const stat = statSync(path);
    return { catalog, ageMs: Date.now() - stat.mtimeMs };
  } catch {
    return null;
  }
}

export function writeCachedCatalog(catalog: FullCatalog): void {
  const path = cachePath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(catalog), 'utf8');
  } catch {
    /* cache write failures are non-fatal */
  }
}

export interface LoadResult {
  catalog: FullCatalog | null;
  source: 'fresh' | 'cache' | 'none';
  // True when the caller should kick a background refresh (cache was served
  // but is older than FRESH_TTL_MS, or about to expire).
  refreshInBackground: boolean;
  // Age of the cache file when `source` is 'cache'.
  ageMs?: number;
}

// Startup helper. Three paths:
//   1) Cache exists and is < TTL → return cache, signal background refresh.
//   2) No cache (or cache stale) → await a network fetch; on failure, fall
//      back to whatever cache exists (even if stale).
//   3) Nothing usable → return { catalog: null, source: 'none' }.
export async function loadCatalogForStartup(opts: FetchOptions): Promise<LoadResult> {
  const cached = readCachedCatalog();
  if (cached && cached.ageMs < FRESH_TTL_MS) {
    return { catalog: cached.catalog, source: 'cache', refreshInBackground: true, ageMs: cached.ageMs };
  }
  const fresh = await fetchProxyCatalog(opts);
  if (fresh) {
    writeCachedCatalog(fresh);
    return { catalog: fresh, source: 'fresh', refreshInBackground: false };
  }
  if (cached) {
    return { catalog: cached.catalog, source: 'cache', refreshInBackground: false, ageMs: cached.ageMs };
  }
  return { catalog: null, source: 'none', refreshInBackground: false };
}

// Background refresh: fetch and write cache; optionally notify caller when a
// fresh catalog lands so in-memory overlays and free-tier state stay current.
export async function refreshCatalogInBackground(
  opts: FetchOptions,
  onRefreshed?: (catalog: FullCatalog) => void,
): Promise<FullCatalog | null> {
  const fresh = await fetchProxyCatalog(opts);
  if (fresh) {
    writeCachedCatalog(fresh);
    try {
      onRefreshed?.(fresh);
    } catch {
      /* callback errors must not surface from background refresh */
    }
  }
  return fresh;
}
