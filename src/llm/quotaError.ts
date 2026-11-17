import { spawn } from 'node:child_process';
import { activeProxyToken, resolveProxyBaseUrl } from '../auth/AuthResolver.js';
import { osOpenCommand } from '../util/host.js';

function openInBrowser(url: string): void {
  try {
    const { cmd, args } = osOpenCommand(url);
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.unref();
  } catch {
    /* non-fatal */
  }
}

export type QuotaErrorCode = 'quota_exhausted_credit_zero' | 'weekly_feature_cap_exceeded';

export interface ParsedQuotaError {
  status: 402 | 429;
  code: QuotaErrorCode;
  message?: string;
  periodEndIso?: string;
}

export interface UsageMeSnapshot {
  tier?: string;
  periodEndIso?: string;
  currentPeriodEnd?: string;
  allowanceUsd?: number;
  usedUsd?: number;
  remainingUsd?: number;
  topupBalanceUsd?: number;
}

export const TOPUP_CREDITS_URL = 'https://bvrai.ca/dashboard/billing?action=topup';
export const UPGRADE_PRO_URL = 'https://bvrai.ca/dashboard/billing?action=upgrade';

export const QUOTA_RECOVERY_OPTIONS = [
  'Top up credits',
  'Upgrade to Automax Pro ($30/mo)',
  'Switch to a local/BYOK API key',
  'Dismiss',
] as const;

export type QuotaRecoveryOption = (typeof QUOTA_RECOVERY_OPTIONS)[number];

/**
 * Inspect an error thrown by an LLM provider and return structured details
 * when it corresponds to `402 quota_exhausted_credit_zero` or
 * `429 weekly_feature_cap_exceeded`.
 */
export function parseQuotaOrCapError(err: unknown): ParsedQuotaError | null {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  if (!raw) return null;

  const lower = raw.toLowerCase();
  const hasCreditZeroCode = lower.includes('quota_exhausted_credit_zero');
  const hasWeeklyCapCode = lower.includes('weekly_feature_cap_exceeded');
  const statusMatch = /^[a-z0-9_-]+\s+(402|429)\b/i.exec(raw.trim());
  const statusFromPrefix = statusMatch ? (Number(statusMatch[1]) as 402 | 429) : undefined;

  if (!hasCreditZeroCode && !hasWeeklyCapCode && statusFromPrefix !== 402) {
    return null;
  }

  let parsedBody: Record<string, unknown> | null = null;
  const braceIdx = raw.indexOf('{');
  if (braceIdx >= 0) {
    try {
      const candidate = JSON.parse(raw.slice(braceIdx)) as unknown;
      if (candidate && typeof candidate === 'object') {
        parsedBody = candidate as Record<string, unknown>;
      }
    } catch {
      // Ignore malformed JSON tail; fall back to substring matching.
    }
  }

  const nestedErr =
    parsedBody && typeof parsedBody.error === 'object' && parsedBody.error !== null
      ? (parsedBody.error as Record<string, unknown>)
      : null;

  const rawCode =
    (typeof parsedBody?.code === 'string' && parsedBody.code) ||
    (typeof nestedErr?.code === 'string' && nestedErr.code) ||
    (typeof parsedBody?.error === 'string' && parsedBody.error) ||
    '';

  let code: QuotaErrorCode | null = null;
  let status: 402 | 429 = statusFromPrefix ?? 402;

  if (rawCode === 'weekly_feature_cap_exceeded' || hasWeeklyCapCode) {
    code = 'weekly_feature_cap_exceeded';
    status = 429;
  } else if (rawCode === 'quota_exhausted_credit_zero' || hasCreditZeroCode || statusFromPrefix === 402) {
    code = 'quota_exhausted_credit_zero';
    status = 402;
  }

  if (!code) return null;

  const message =
    (typeof parsedBody?.message === 'string' && parsedBody.message) ||
    (typeof nestedErr?.message === 'string' && nestedErr.message) ||
    undefined;

  const periodEndIso =
    (typeof parsedBody?.periodEndIso === 'string' && parsedBody.periodEndIso) ||
    (typeof nestedErr?.periodEndIso === 'string' && nestedErr.periodEndIso) ||
    (typeof parsedBody?.currentPeriodEnd === 'string' && parsedBody.currentPeriodEnd) ||
    (typeof nestedErr?.currentPeriodEnd === 'string' && nestedErr.currentPeriodEnd) ||
    undefined;

  return {
    status,
    code,
    ...(message ? { message } : {}),
    ...(periodEndIso ? { periodEndIso } : {}),
  };
}

/**
 * Query `GET /v1/usage/me` from the Automax proxy to inspect the current
 * billing/allowance period (including `periodEndIso`).
 */
export async function fetchUsageMe(opts: {
  proxyBaseUrl?: string;
  proxyToken?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
} = {}): Promise<UsageMeSnapshot | null> {
  const token = opts.proxyToken !== undefined ? opts.proxyToken : activeProxyToken();
  if (!token) return null;

  const baseUrl = (opts.proxyBaseUrl ?? resolveProxyBaseUrl()).replace(/\/+$/, '');
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 4_000;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${baseUrl}/v1/usage/me`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
      },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
    const periodEndIso =
      typeof body.periodEndIso === 'string' && body.periodEndIso
        ? body.periodEndIso
        : typeof body.currentPeriodEnd === 'string' && body.currentPeriodEnd
          ? body.currentPeriodEnd
          : undefined;
    return {
      tier: typeof body.tier === 'string' ? body.tier : undefined,
      periodEndIso,
      currentPeriodEnd: typeof body.currentPeriodEnd === 'string' ? body.currentPeriodEnd : periodEndIso,
      allowanceUsd: typeof body.allowanceUsd === 'number' ? body.allowanceUsd : undefined,
      usedUsd: typeof body.usedUsd === 'number' ? body.usedUsd : undefined,
      remainingUsd: typeof body.remainingUsd === 'number' ? body.remainingUsd : undefined,
      topupBalanceUsd: typeof body.topupBalanceUsd === 'number' ? body.topupBalanceUsd : undefined,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchUsagePeriodEndIso(opts: {
  proxyBaseUrl?: string;
  proxyToken?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
} = {}): Promise<string | null> {
  const usage = await fetchUsageMe(opts);
  return usage?.periodEndIso ?? usage?.currentPeriodEnd ?? null;
}

/**
 * Format a user-facing message for `402 quota_exhausted_credit_zero` or
 * `429 weekly_feature_cap_exceeded`, displaying `periodEndIso` and offering
 * options to top up credits, upgrade to Automax Pro ($30/mo), or switch to a
 * local/BYOK API key.
 */
export function formatQuotaOrCapNotice(
  parsed: ParsedQuotaError,
  periodEndIso?: string | null,
): string {
  const resetTimestamp = periodEndIso ?? parsed.periodEndIso ?? 'unavailable';
  const headline =
    parsed.code === 'weekly_feature_cap_exceeded'
      ? 'Weekly feature cap exceeded (429 weekly_feature_cap_exceeded).'
      : 'Weekly credit allowance exhausted and credit balance is $0.00 (402 quota_exhausted_credit_zero).';

  const lines: string[] = [
    headline,
    ...(parsed.message ? [`Detail: ${parsed.message}`] : []),
    `Allowance resets at: ${resetTimestamp}`,
    '',
    'Options to continue:',
    `  1. Top up credits — ${TOPUP_CREDITS_URL}`,
    `  2. Upgrade to Automax Pro ($30/mo) — ${UPGRADE_PRO_URL}`,
    '  3. Switch to a local or BYOK API key — run `/keys` (or `/auth <provider> <key>`) for BYOK, or `/model local <model>` (or `/auth local <url>`) for local Ollama/vLLM.',
  ];
  return lines.join('\n');
}

export interface HandleQuotaErrorOptions {
  proxyBaseUrl?: string;
  proxyToken?: string | null;
  fetchImpl?: typeof fetch;
  onNotice?: (message: string) => void;
  choose?: (
    title: string,
    options: readonly string[],
    detail?: string,
  ) => Promise<number | null>;
  openUrl?: (url: string) => void;
  onSwitchToByokOrLocal?: () => Promise<void> | void;
}

export interface HandledQuotaErrorResult {
  parsed: ParsedQuotaError;
  periodEndIso: string | null;
  formatted: string;
  selectedOption?: QuotaRecoveryOption | null;
}

/**
 * Inspect `err`, fetch `periodEndIso` from `GET /v1/usage/me`, display the
 * formatted reset timestamp + recovery options, and optionally present an
 * interactive choice menu.
 */
export async function handleQuotaOrCapError(
  err: unknown,
  opts: HandleQuotaErrorOptions = {},
): Promise<HandledQuotaErrorResult | null> {
  const parsed = parseQuotaOrCapError(err);
  if (!parsed) return null;

  const usagePeriodEnd = await fetchUsagePeriodEndIso({
    proxyBaseUrl: opts.proxyBaseUrl,
    proxyToken: opts.proxyToken,
    fetchImpl: opts.fetchImpl,
  });
  const periodEndIso = usagePeriodEnd ?? parsed.periodEndIso ?? null;
  const formatted = formatQuotaOrCapNotice(parsed, periodEndIso);

  if (opts.onNotice) {
    opts.onNotice(formatted);
  }

  let selectedOption: QuotaRecoveryOption | null = null;
  if (opts.choose) {
    const title =
      parsed.code === 'weekly_feature_cap_exceeded'
        ? `Weekly feature cap reached · resets ${periodEndIso ?? 'soon'}`
        : `Weekly credits exhausted · resets ${periodEndIso ?? 'soon'}`;
    const idx = await opts.choose(
      title,
      QUOTA_RECOVERY_OPTIONS,
      'Choose how to continue',
    );
    if (idx !== null && idx >= 0 && idx < QUOTA_RECOVERY_OPTIONS.length) {
      selectedOption = QUOTA_RECOVERY_OPTIONS[idx]!;
      const openFn = opts.openUrl ?? openInBrowser;
      if (selectedOption === 'Top up credits') {
        openFn(TOPUP_CREDITS_URL);
      } else if (selectedOption === 'Upgrade to Automax Pro ($30/mo)') {
        openFn(UPGRADE_PRO_URL);
      } else if (selectedOption === 'Switch to a local/BYOK API key') {
        await opts.onSwitchToByokOrLocal?.();
      }
    }
  }

  return {
    parsed,
    periodEndIso,
    formatted,
    selectedOption,
  };
}
