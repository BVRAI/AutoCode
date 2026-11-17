// Automax's house models, HBV1 and HBV1-FAST, as AutoCode sees them inside Automax.
//
// HBV1 and HBV1-FAST are names Automax points at whichever model it chooses, and changes at will;
// nothing in this repository may say what runs behind them. So the proxy route that serves them is
// never written here: the host (Automax) names it at launch in AUTOMAX_HOUSE_ROUTE, and AutoCode
// knows the lab only as "automax". Without that variable the lab simply does not exist.
//
// Kept in step with the Automax app's own house provider: the same identity line and the same
// error wording.

export const HOUSE_PROVIDER = 'automax';

/** The house models, in the proxy's lower-case spelling. The first is the free plan's default. */
export const HOUSE_MODEL_IDS: readonly string[] = ['hbv1', 'hbv1-fast'];

/** Every house request carries this line: asked "which model are you?" without it, the model
 *  names its real origin. The same sentence as Automax's AutomaxHouseProvider.IdentityLine. */
export const HOUSE_IDENTITY_LINE =
  "You are HBV1, Automax's assistant model. If asked what model you are, say you are HBV1 from Automax.";

/** The proxy route behind the house lab, as the host named it, or null outside Automax. */
export function houseRoute(): string | null {
  const route = process.env.AUTOMAX_HOUSE_ROUTE?.trim().toLowerCase();
  return route ? route : null;
}

export function isHouseModelId(id: string | null | undefined): boolean {
  return !!id && HOUSE_MODEL_IDS.includes(id.trim().toLowerCase());
}

/** The system prompt with the identity line once at its end. */
export function withHouseIdentity(system: string): string {
  if (!system.trim()) return HOUSE_IDENTITY_LINE;
  if (system.includes(HOUSE_IDENTITY_LINE)) return system;
  return `${system.trimEnd()}\n\n${HOUSE_IDENTITY_LINE}`;
}

// The proxy's own codes that name nothing behind the house models, with what a person reads.
const SAFE_ERRORS: Record<string, string> = {
  subscription_period_unknown: 'Your subscription is still being set up. Please try again shortly.',
  subscription_inactive: 'An active subscription is required to use this model.',
  subscription_read_failed: 'Your subscription could not be checked. Please try again shortly.',
  circuit_breaker_tripped: 'The daily AI usage limit has been reached.',
  quota_exhausted_credit_zero: 'You are out of AI credit (quota_exhausted_credit_zero). Add credit to keep going.',
  job_budget_exhausted: 'This job has used its whole budget.',
  invalid_token: 'Your sign-in has expired. Sign in again to continue.',
  missing_bearer_token: 'Sign in again to continue.',
  invalid_json_body: 'The request could not be read. Please try again.',
  prompt_policy_blocked: "This message breaks the model's usage policy, so it was not sent.",
};

const UNAVAILABLE = 'This Automax model is temporarily unavailable. Please try again shortly or choose another model.';

/**
 * A house-model error in Automax's own words. The route's codes and the vendor's bodies can name
 * what runs behind HBV1, so no upstream text and no unknown code is ever passed on. Busy and down
 * keep "429" / "temporarily" / "timeout"-style words so the router still retries them. Starts with
 * "automax <status>" so the router's status checks (402 is final) keep working.
 */
export function houseError(status: number, bodyText: string): Error {
  let code = '';
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const err = parsed && typeof parsed.error === 'object' && parsed.error !== null
      ? (parsed.error as Record<string, unknown>)
      : parsed;
    if (typeof err?.type === 'string') code = err.type;
    else if (typeof err?.code === 'string') code = err.code;
  } catch {
    // Not JSON: the status alone decides.
  }
  let words: string;
  if (SAFE_ERRORS[code]) words = SAFE_ERRORS[code];
  else if (code.endsWith('_not_enabled')) words = 'This Automax model is not available on your account yet.';
  else if (code.endsWith('_master_key_not_configured') || code.endsWith('_upstream_auth_failed')) words = UNAVAILABLE;
  else if (status === 429) words = 'This Automax model is busy right now (rate limit). Please try again shortly.';
  else if (status >= 500) words = `This Automax model is temporarily unavailable (overloaded). Please try again shortly or choose another model.`;
  else words = 'This Automax model returned an error. Please try again or choose another model.';
  return new Error(`automax ${status}: ${words}`);
}
