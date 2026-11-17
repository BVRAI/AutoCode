import { ConfigStore } from './ConfigStore.js';
import { getSecret } from './SecretStore.js';
import { HOUSE_PROVIDER, houseRoute } from '../llm/houseModels.js';

export type AuthMode =
  // V6-embedded path: short-lived Firebase ID token injected via
  // AUTOMAX_PROXY_TOKEN env var. Highest precedence.
  | { kind: 'automax'; token: string; baseOverride: string }
  // Standalone-authenticated path: long-lived `sk_amx_*` key from /login,
  // persisted in ConfigStore.amxKey. Used when AutoCode runs in any
  // terminal outside V6 and the user has authenticated via Plan 8's flow.
  | { kind: 'amxkey'; token: string; baseOverride: string }
  // BYOK fallback (or local Ollama/vLLM endpoint): user's own per-provider API key
  // or local OpenAI-compatible server.
  | { kind: 'byok'; apiKey: string; baseOverride?: string }
  // No usable credential anywhere — caller decides whether to launch the
  // first-run wizard, error, or fall through to stub mode.
  | { kind: 'missing'; provider: string };

const DEFAULT_AUTOMAX_PROXY_URL = 'https://automax-proxy.fly.dev';
const DEFAULT_OLLAMA_BASE_URL = 'http://localhost:11434/v1';
const DEFAULT_VLLM_BASE_URL = 'http://localhost:8000/v1';

export function isLocalProvider(provider: string | undefined | null): boolean {
  if (!provider) return false;
  const p = provider.trim().toLowerCase();
  return p === 'local' || p === 'ollama' || p === 'vllm';
}

export function resolveLocalBaseUrl(provider?: string): string | null {
  const fromEnv =
    process.env.AUTOCODE_LOCAL_BASE_URL?.trim() ||
    process.env.VLLM_BASE_URL?.trim() ||
    (process.env.OLLAMA_HOST?.trim()
      ? `${process.env.OLLAMA_HOST.trim().replace(/\/$/, '')}${process.env.OLLAMA_HOST.trim().endsWith('/v1') ? '' : '/v1'}`
      : undefined);
  if (fromEnv) return fromEnv.replace(/\/$/, '');
  try {
    const cfg = new ConfigStore().load();
    if (cfg.localEndpoint?.baseUrl?.trim()) {
      return cfg.localEndpoint.baseUrl.trim().replace(/\/$/, '');
    }
  } catch {
    /* ignore config read errors */
  }
  if (provider && isLocalProvider(provider)) {
    return provider.trim().toLowerCase() === 'vllm' ? DEFAULT_VLLM_BASE_URL : DEFAULT_OLLAMA_BASE_URL;
  }
  return null;
}

export class AuthResolver {
  // ConfigStore was the credential source pre-SecretStore; now everything
  // routes through SecretStore.getSecret() (which loads from keyring or
  // plaintext-config fallback). The constructor still accepts a
  // ConfigStore for tests that want to inject a stub, but the resolver
  // doesn't actually call it anymore — it reads from SecretStore's cache.
  constructor(_config = new ConfigStore()) {
    void _config;
  }

  resolve(provider: string): AuthMode {
    // 0. Local Ollama / vLLM endpoints never route through Automax Cloud.
    if (isLocalProvider(provider)) {
      const baseOverride = resolveLocalBaseUrl(provider) ?? DEFAULT_OLLAMA_BASE_URL;
      let apiKey = process.env.OPENAI_API_KEY?.trim() || 'local';
      try {
        const cfgKey = new ConfigStore().load().localEndpoint?.apiKey?.trim();
        if (cfgKey) apiKey = cfgKey;
      } catch {
        /* ignore */
      }
      return { kind: 'byok', apiKey, baseOverride };
    }

    // If the user explicitly switched to BYOK (e.g. via quota dialog or /keys on Free tier)
    // and has a BYOK key configured for this provider, honor it directly. A host can ask the
    // same with AUTOCODE_PREFER_BYOK=1 (Automax does on its free plan, where a lab the person
    // holds a key for runs on that key).
    try {
      const cfg = process.env.AUTOCODE_PREFER_BYOK === '1' ? { preferByok: true } : new ConfigStore().load();
      if (cfg.preferByok === true) {
        const directKey = byokKeyFor(provider);
        if (directKey) {
          const openaiBase = provider === 'openai' ? process.env.OPENAI_BASE_URL?.trim()?.replace(/\/$/, '') : undefined;
          return openaiBase ? { kind: 'byok', apiKey: directKey, baseOverride: openaiBase } : { kind: 'byok', apiKey: directKey };
        }
      }
    } catch {
      /* ignore */
    }

    // 1. AUTOMAX_PROXY_TOKEN env var (V6-embedded). Always wins when set —
    //    a freshly-injected Firebase token is by definition the right
    //    identity for the V6-spawned session.
    const proxyToken = process.env.AUTOMAX_PROXY_TOKEN;
    if (proxyToken && proxyToken.length > 0) {
      return {
        kind: 'automax',
        token: proxyToken,
        baseOverride: this.proxyBase(provider),
      };
    }
    // 2. Persisted `sk_amx_*` key from /login. Long-lived; user revokes
    //    via the bvrai.ca dashboard if needed. SecretStore returns from
    //    OS keyring when available, plaintext config when not.
    const amxKey = getSecret('amx');
    if (amxKey && amxKey.length > 0) {
      return {
        kind: 'amxkey',
        token: amxKey,
        baseOverride: this.proxyBase(provider),
      };
    }
    // 3. BYOK: env var beats stored key (matches every CLI's "env wins"
    //    convention); fall back to SecretStore's per-provider slot.
    const envKey = envVarFor(provider);
    const fromEnv = envKey ? process.env[envKey] : undefined;
    if (fromEnv && fromEnv.length > 0) {
      const openaiBase = provider === 'openai' ? process.env.OPENAI_BASE_URL?.trim()?.replace(/\/$/, '') : undefined;
      return openaiBase ? { kind: 'byok', apiKey: fromEnv, baseOverride: openaiBase } : { kind: 'byok', apiKey: fromEnv };
    }
    const storedKey = getSecret(`byok-${provider}` as 'byok-anthropic');
    if (storedKey && storedKey.length > 0) {
      const openaiBase = provider === 'openai' ? process.env.OPENAI_BASE_URL?.trim()?.replace(/\/$/, '') : undefined;
      return openaiBase ? { kind: 'byok', apiKey: storedKey, baseOverride: openaiBase } : { kind: 'byok', apiKey: storedKey };
    }
    // 4. Local OpenAI-compatible base URL fallback when OPENAI_BASE_URL / OLLAMA_HOST / VLLM_BASE_URL is set.
    if (provider === 'openai') {
      const localBase = process.env.OPENAI_BASE_URL?.trim()?.replace(/\/$/, '') || resolveLocalBaseUrl();
      if (localBase) {
        return { kind: 'byok', apiKey: 'local', baseOverride: localBase };
      }
    }
    // 5. Nothing usable.
    return { kind: 'missing', provider };
  }

  // Single source for the proxy base URL — env override or compiled-in
  // default. Returns the per-provider sub-path the existing providers
  // expect (e.g. `https://automax-proxy.fly.dev/v1/anthropic`). The house
  // lab's route is the one the host named (houseModels.ts).
  private proxyBase(provider: string): string {
    const base = process.env.AUTOMAX_PROXY_URL ?? DEFAULT_AUTOMAX_PROXY_URL;
    const route = provider === HOUSE_PROVIDER ? (houseRoute() ?? provider) : provider;
    return `${base.replace(/\/$/, '')}/v1/${route}`;
  }
}

// Map provider id → env-var name. Mirrors ConfigStore.envKeyFor but kept
// local so AuthResolver doesn't reach back into ConfigStore for what's
// now SecretStore-owned key resolution.
function envVarFor(provider: string): string | undefined {
  switch (provider) {
    case 'anthropic': return 'ANTHROPIC_API_KEY';
    case 'openai': return 'OPENAI_API_KEY';
    case 'google': return 'GOOGLE_API_KEY';
    case 'xai': return 'XAI_API_KEY';
    case 'openrouter': return 'OPENROUTER_API_KEY';
    case 'mistral': return 'MISTRAL_API_KEY';
    case 'brave': return 'BRAVE_API_KEY';
    default: return undefined;
  }
}

/** The user's own key for a provider — env var, then the secret store — ignoring the proxy paths. */
export function byokKeyFor(provider: string): string | null {
  const envKey = envVarFor(provider);
  const fromEnv = envKey ? process.env[envKey] : undefined;
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  const stored = getSecret(`byok-${provider}` as 'byok-anthropic');
  return stored && stored.length > 0 ? stored : null;
}

// Exported for `/login` and other callers that need the same proxy-base
// derivation without instantiating an AuthResolver. Returns the root proxy
// URL (no `/v1/<provider>` suffix) since callers like `/login` hit
// non-provider endpoints (e.g. `/v1/usage/me`).
export function proxyRootUrl(): string {
  const base = process.env.AUTOMAX_PROXY_URL ?? DEFAULT_AUTOMAX_PROXY_URL;
  return base.replace(/\/$/, '');
}

export const resolveProxyBaseUrl = proxyRootUrl;

// True when the auth is a proxy-routed mode — both `automax` (Firebase ID
// token via env var) and `amxkey` (`sk_amx_*` from /login) share the same
// `{ token, baseOverride }` shape and identical downstream handling
// (Bearer header + override the provider's base URL with the proxy's).
// Providers should use this rather than duplicating the discriminator
// check across both kinds. The type narrowing here gives callers safe
// access to `.token` / `.baseOverride` without extra casts.
export function isProxyAuth(
  auth: AuthMode,
): auth is { kind: 'automax' | 'amxkey'; token: string; baseOverride: string } {
  return auth.kind === 'automax' || auth.kind === 'amxkey';
}

/**
 * True when the given provider (or the session generally) is authenticating via
 * Automax Cloud rather than the user's own BYOK API key or a local Ollama/vLLM endpoint.
 */
export function isAuthenticatingViaAutomaxCloud(
  provider = 'google',
  resolver: { resolve(p: string): AuthMode } = new AuthResolver(),
): boolean {
  if (isLocalProvider(provider)) return false;
  const auth = resolver.resolve(provider);
  return isProxyAuth(auth);
}

/**
 * Active proxy bearer token (from AUTOMAX_PROXY_TOKEN, SecretStore 'amx', or ConfigStore.amxKey),
 * or null if none is configured.
 */
export function activeProxyToken(): string | null {
  const envTok = process.env.AUTOMAX_PROXY_TOKEN?.trim();
  if (envTok) return envTok;
  const secretTok = getSecret('amx')?.trim();
  if (secretTok) return secretTok;
  try {
    const cfgTok = new ConfigStore().load().amxKey?.trim();
    if (cfgTok) return cfgTok;
  } catch {
    /* ignore */
  }
  return null;
}
