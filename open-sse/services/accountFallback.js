import { ERROR_RULES, BACKOFF_CONFIG, TRANSIENT_COOLDOWN_MS } from "../config/errorConfig.js";
import freepiRegistry from "../providers/registry/freepi.js";
import agentasticRegistry from "../providers/registry/agentastic.js";

const FREEPI_PROVIDER_IDS = new Set(
  [freepiRegistry.id, freepiRegistry.alias, ...(freepiRegistry.aliases || [])]
    .filter(Boolean)
    .map((id) => String(id).toLowerCase()),
);

const FREEPI_FREE_MODEL_IDS = new Set(
  (freepiRegistry.models || [])
    .filter((m) => m?.isFree === true && typeof m.id === "string")
    .map((m) => m.id.toLowerCase()),
);

const FREEPI_CREDIT_ERROR_RE = /insufficient|credit|daily_cap|hourly_ceiling|quota|balance|allowance|402/i;
const FREECODE_NON_FATAL_403_RE = /desktop_client_required|client_update_required|starter_prompt|starter prompt|model_not_allowed|model_at_capacity|daily_limit|daily limit|quota|rate_limit/i;
const FREECODE_ACCOUNT_GATE_RE = /desktop_client_required|client_update_required|starter_prompt|starter prompt/i;
const FREECODE_DAILY_QUOTA_RE = /daily_limit|daily limit|daily_allowance|daily allowance|quota_exceeded|quota exceeded|insufficient_quota|usage_limit/i;
const FREECODE_UPSTREAM_OUTAGE_RE = /queue timed out|envelope stream ended/i;

export function isFreecodeNonFatalForbidden(status, errorText) {
  return Number(status) === 403 && FREECODE_NON_FATAL_403_RE.test(String(errorText || ""));
}

export function isFreecodeAccountGate(errorText) {
  return FREECODE_ACCOUNT_GATE_RE.test(String(errorText || ""));
}

export function isFreecodeDailyQuotaError(status, errorText) {
  return Number(status) === 402 || FREECODE_DAILY_QUOTA_RE.test(String(errorText || ""));
}

export function isFreecodeUpstreamOutage(status, errorText) {
  const code = Number(status);
  return code === 502 || code === 503 || code === 504 || code === 524 || code === 529
    || FREECODE_UPSTREAM_OUTAGE_RE.test(String(errorText || ""));
}

export function isFreePiFreeModel(provider, model) {
  const p = String(provider || "").trim().toLowerCase();
  if (!FREEPI_PROVIDER_IDS.has(p) || !model || typeof model !== "string") return false;
  const normalized = model.trim().toLowerCase().replace(/^(?:freepi|fp|free-pi)\//, "");
  return FREEPI_FREE_MODEL_IDS.has(normalized);
}

export function isFreePiCreditOrCapError(status, errorText) {
  return Number(status) === 402 || FREEPI_CREDIT_ERROR_RE.test(String(errorText || ""));
}

export function isFreePiAuthDead(connection) {
  if (!connection) return false;
  const code = Number(connection.errorCode);
  if (code === 401 || connection.testStatus === "needs_reauth" || connection.testStatus === "expired") return true;
  if (code === 403 && !isFreePiCreditOrCapError(code, connection.lastError)) return true;
  return false;
}

export function isFreePiFreeBypass(connection, provider, model) {
  return isFreePiFreeModel(provider, model) && !isFreePiAuthDead(connection);
}

const AGENTASTIC_PROVIDER_IDS = new Set(
  [agentasticRegistry.id, agentasticRegistry.alias, ...(agentasticRegistry.aliases || [])]
    .filter(Boolean)
    .map((id) => String(id).toLowerCase()),
);

const AGENTASTIC_FREE_MODEL_IDS = new Set(
  (agentasticRegistry.models || [])
    .filter((m) => m?.isFree === true && typeof m.id === "string")
    .map((m) => m.id.toLowerCase()),
);

const AGENTASTIC_QUOTA_MODEL_IDS = (agentasticRegistry.models || [])
  .filter((m) => m?.isFree !== true && typeof m.id === "string")
  .map((m) => m.id);

const AGENTASTIC_DAILY_QUOTA_RE =
  /insufficient_quota|free amount|other than particle|free coding credit|reached today's|usage limit reached|included usage is exhausted|\bper day\b|daily_quota|daily_limit/i;
const AGENTASTIC_NON_FATAL_403_RE =
  /is not included in this plan|on the free plan|switch to one of them|use this model in the agentastic app|upgrade at https:\/\/www\.agentastic\.com/i;

export function getAgentasticQuotaModelIds() {
  return AGENTASTIC_QUOTA_MODEL_IDS;
}

export function isAgentasticFreeModel(provider, model) {
  const p = String(provider || "").trim().toLowerCase();
  if (!AGENTASTIC_PROVIDER_IDS.has(p) || !model || typeof model !== "string") return false;
  const clean = model.trim().toLowerCase().replace(/^(?:agentastic|agt|agentastic-dev)\//, "");
  const normalized = clean.includes(":") ? clean : `agentastic:${clean}`;
  return AGENTASTIC_FREE_MODEL_IDS.has(normalized);
}

export function isAgentasticDailyQuotaError(status, errorText) {
  return Number(status) === 402 || AGENTASTIC_DAILY_QUOTA_RE.test(String(errorText || ""));
}

export function isAgentasticNonFatalForbidden(status, errorText) {
  return Number(status) === 403 && AGENTASTIC_NON_FATAL_403_RE.test(String(errorText || ""));
}

export function isAgentasticAuthDead(connection) {
  if (!connection) return false;
  const code = Number(connection.errorCode);
  if (code === 401 || connection.testStatus === "needs_reauth" || connection.testStatus === "expired") return true;
  if (code === 403 && !isAgentasticDailyQuotaError(code, connection.lastError) && !isAgentasticNonFatalForbidden(code, connection.lastError)) {
    return true;
  }
  return false;
}

export function isAgentasticFreeBypass(connection, provider, model) {
  return (
    isAgentasticFreeModel(provider, model) &&
    !isAgentasticAuthDead(connection) &&
    isAgentasticDailyQuotaError(connection?.errorCode, connection?.lastError)
  );
}

/**
 * Calculate exponential backoff cooldown for rate limits (429)
 * Level 1: 1s, Level 2: 2s, Level 3: 4s... → max 4 min
 * @param {number} backoffLevel - Current backoff level
 * @returns {number} Cooldown in milliseconds
 */
export function getQuotaCooldown(backoffLevel = 0) {
  const level = Math.max(0, backoffLevel - 1);
  const cooldown = BACKOFF_CONFIG.base * Math.pow(2, level);
  return Math.min(cooldown, BACKOFF_CONFIG.max);
}

/**
 * Check if error should trigger account fallback (switch to next account)
 * Config-driven: matches ERROR_RULES top-to-bottom (text rules first, then status)
 * A rule with `lock: false` is a client mistake (bad request, unsupported model):
 * the combo chain still moves on, but no account is penalised or cooled down.
 * @param {number} status - HTTP status code
 * @param {string} errorText - Error message text
 * @param {number} backoffLevel - Current backoff level for exponential backoff
 * @returns {{ shouldFallback: boolean, cooldownMs: number, shouldLock?: boolean, newBackoffLevel?: number }}
 */
export function checkFallbackError(status, errorText, backoffLevel = 0, provider = null) {
  const lowerError = errorText
    ? (typeof errorText === "string" ? errorText : JSON.stringify(errorText)).toLowerCase()
    : "";

  for (const rule of ERROR_RULES) {
    // Per-provider rules only apply to their own provider.
    if (rule.provider && rule.provider !== provider) continue;
    // A rule hits on message text (substring) or on the HTTP status code.
    const textHit = rule.text && lowerError && lowerError.includes(rule.text);
    const statusHit = rule.status && rule.status === status;
    if (!textHit && !statusHit) continue;

    // `lock: false` = the caller's request was wrong, not the account's.
    // `retryOther` = no cooldown, but this account is the wrong one for the request,
    // so the caller should try another account (FreePI conversation pinning).
    if (rule.lock === false) {
      return { shouldFallback: true, cooldownMs: 0, shouldLock: false, retryOther: Boolean(rule.retryOther) };
    }

    if (rule.backoff) {
      const newLevel = Math.min(backoffLevel + 1, BACKOFF_CONFIG.maxLevel);
      return { shouldFallback: true, cooldownMs: getQuotaCooldown(newLevel), newBackoffLevel: newLevel };
    }
    return { shouldFallback: true, cooldownMs: rule.cooldownMs };
  }

  // Request-scoped client errors that matched no rule above: a 400 caused by the
  // request itself (context overflow, malformed body, unsupported parameter) says
  // nothing about the credential, so cooling the account down only removes a
  // healthy connection from rotation. With a single connection it is worse: every
  // later request in the window fails with a copy of this very error
  // ("all 1 accounts locked for <model> | lastError=[400]: ..."), which hides the
  // real cause from the caller and makes unrelated sessions look like they hit the
  // same limit. Hand the upstream error back for this request instead.
  // Account-scoped statuses keep their rules above (401/402/403/404/429), and the
  // text rules still win for rate-limit / quota / capacity wording.
  if (status >= 400 && status < 500 && status !== 401 && status !== 402 && status !== 403 && status !== 429) {
    return { shouldFallback: false, cooldownMs: 0 };
  }

  // Default: transient cooldown for any unmatched error
  return { shouldFallback: true, cooldownMs: TRANSIENT_COOLDOWN_MS };
}

/**
 * Check if account is currently unavailable (cooldown not expired)
 */
export function isAccountUnavailable(unavailableUntil) {
  if (!unavailableUntil) return false;
  return new Date(unavailableUntil).getTime() > Date.now();
}

/**
 * Calculate unavailable until timestamp
 */
export function getUnavailableUntil(cooldownMs) {
  return new Date(Date.now() + cooldownMs).toISOString();
}

/**
 * Get the earliest rateLimitedUntil from a list of accounts
 * @param {Array} accounts - Array of account objects with rateLimitedUntil
 * @returns {string|null} Earliest rateLimitedUntil ISO string, or null
 */
export function getEarliestRateLimitedUntil(accounts) {
  let earliest = null;
  const now = Date.now();
  for (const acc of accounts) {
    if (!acc.rateLimitedUntil) continue;
    const until = new Date(acc.rateLimitedUntil).getTime();
    if (until <= now) continue;
    if (!earliest || until < earliest) earliest = until;
  }
  if (!earliest) return null;
  return new Date(earliest).toISOString();
}

/**
 * Format rateLimitedUntil to human-readable "reset after Xm Ys"
 * @param {string} rateLimitedUntil - ISO timestamp
 * @returns {string} e.g. "reset after 2m 30s"
 */
export function formatRetryAfter(rateLimitedUntil) {
  if (!rateLimitedUntil) return "";
  const diffMs = new Date(rateLimitedUntil).getTime() - Date.now();
  if (diffMs <= 0) return "reset after 0s";
  const totalSec = Math.ceil(diffMs / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const parts = [];
  if (h > 0) parts.push(`${h}h`);
  if (m > 0) parts.push(`${m}m`);
  if (s > 0 || parts.length === 0) parts.push(`${s}s`);
  return `reset after ${parts.join(" ")}`;
}

/** Prefix for model lock flat fields on connection record */
export const MODEL_LOCK_PREFIX = "modelLock_";

/** Special key used when no model is known (account-level lock) */
export const MODEL_LOCK_ALL = `${MODEL_LOCK_PREFIX}__all`;

/** Build the flat field key for a model lock */
export function getModelLockKey(model) {
  return model ? `${MODEL_LOCK_PREFIX}${model}` : MODEL_LOCK_ALL;
}

/**
 * Check if a model lock on a connection is still active.
 * Reads flat field `modelLock_${model}` (or `modelLock___all` when model=null).
 * FreePI `isFree` unlimited models bypass account-wide locks (`modelLock___all`)
 * unless the connection itself failed auth (401/expired/non-credit 403).
 */
export function isModelLockActive(connection, model, provider = null) {
  const key = getModelLockKey(model);
  const bypassAccountLock =
    provider && (isFreePiFreeBypass(connection, provider, model) || isAgentasticFreeBypass(connection, provider, model));
  const expiry = bypassAccountLock
    ? (model ? connection[key] : connection[MODEL_LOCK_ALL])
    : (connection[key] || connection[MODEL_LOCK_ALL]);
  if (!expiry) return false;
  return new Date(expiry).getTime() > Date.now();
}

/**
 * Get earliest active model lock expiry across all modelLock_* fields.
 * Used for UI cooldown display.
 */
export function getEarliestModelLockUntil(connection) {
  if (!connection) return null;
  let earliest = null;
  const now = Date.now();
  for (const [key, val] of Object.entries(connection)) {
    if (!key.startsWith(MODEL_LOCK_PREFIX) || !val) continue;
    const t = new Date(val).getTime();
    if (t <= now) continue;
    if (!earliest || t < earliest) earliest = t;
  }
  return earliest ? new Date(earliest).toISOString() : null;
}

/**
 * Build update object to set a model lock on a connection.
 */
export function buildModelLockUpdate(model, cooldownMs) {
  const key = getModelLockKey(model);
  return { [key]: new Date(Date.now() + cooldownMs).toISOString() };
}

/**
 * Build update object to clear all model locks on a connection.
 */
export function buildClearModelLocksUpdate(connection) {
  const cleared = {};
  for (const key of Object.keys(connection)) {
    if (key.startsWith(MODEL_LOCK_PREFIX)) cleared[key] = null;
  }
  return cleared;
}

/**
 * Filter available accounts (not in cooldown)
 */
export function filterAvailableAccounts(accounts, excludeId = null) {
  const now = Date.now();
  return accounts.filter(acc => {
    if (excludeId && acc.id === excludeId) return false;
    if (acc.rateLimitedUntil) {
      const until = new Date(acc.rateLimitedUntil).getTime();
      if (until > now) return false;
    }
    return true;
  });
}

/**
 * Reset account state when request succeeds
 * Clears cooldown and resets backoff level to 0
 * @param {object} account - Account object
 * @returns {object} Updated account with reset state
 */
export function resetAccountState(account) {
  if (!account) return account;
  return {
    ...account,
    rateLimitedUntil: null,
    backoffLevel: 0,
    lastError: null,
    status: "active"
  };
}

/**
 * Apply error state to account
 * @param {object} account - Account object
 * @param {number} status - HTTP status code
 * @param {string} errorText - Error message
 * @returns {object} Updated account with error state
 */
export function applyErrorState(account, status, errorText) {
  if (!account) return account;

  const backoffLevel = account.backoffLevel || 0;
  const { cooldownMs, newBackoffLevel } = checkFallbackError(status, errorText, backoffLevel);

  return {
    ...account,
    rateLimitedUntil: cooldownMs > 0 ? getUnavailableUntil(cooldownMs) : null,
    backoffLevel: newBackoffLevel ?? backoffLevel,
    lastError: { status, message: errorText, timestamp: new Date().toISOString() },
    status: "error"
  };
}
