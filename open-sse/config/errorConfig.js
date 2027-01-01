// OpenAI-compatible error types mapping (client-facing)
export const ERROR_TYPES = {
  400: { type: "invalid_request_error", code: "bad_request" },
  401: { type: "authentication_error", code: "invalid_api_key" },
  402: { type: "billing_error", code: "payment_required" },
  403: { type: "permission_error", code: "insufficient_quota" },
  404: { type: "invalid_request_error", code: "model_not_found" },
  406: { type: "invalid_request_error", code: "model_not_supported" },
  429: { type: "rate_limit_error", code: "rate_limit_exceeded" },
  500: { type: "server_error", code: "internal_server_error" },
  502: { type: "server_error", code: "bad_gateway" },
  503: { type: "server_error", code: "service_unavailable" },
  504: { type: "server_error", code: "gateway_timeout" }
};

// Default error messages per status code (client-facing)
export const DEFAULT_ERROR_MESSAGES = {
  400: "Bad request",
  401: "Invalid API key provided",
  402: "Payment required",
  403: "You exceeded your current quota",
  404: "Model not found",
  406: "Model not supported",
  429: "Rate limit exceeded",
  500: "Internal server error",
  502: "Bad gateway - upstream provider error",
  503: "Service temporarily unavailable",
  504: "Gateway timeout"
};

// In-band error sent when a 2xx upstream stream delivers no payload at all (the
// status line is already committed, so the client gets an error frame instead).
// `claudeType` is the Anthropic error type used for /v1/messages clients.
export const EMPTY_STREAM_ERROR = {
  message: "Upstream returned an empty stream — no content was produced. The provider connection may be unauthenticated or unavailable.",
  type: "upstream_empty_response",
  code: "empty_stream",
  claudeType: "api_error",
};

// Exponential backoff config for rate limits
export const BACKOFF_CONFIG = {
  base: 2000,
  max: 5 * 60 * 1000,
  maxLevel: 15
};

// Default cooldown for transient/unknown errors
export const TRANSIENT_COOLDOWN_MS = 30 * 1000;

// Hard cap for provider-reported rate limit cooldown (e.g. codex resets_at can be 5-6h)
export const MAX_RATE_LIMIT_COOLDOWN_MS = 30 * 60 * 1000;

// Cooldown durations (ms)
const COOLDOWN = {
  long: 2 * 60 * 1000,
  short: 5 * 1000,
  // Billing exhaustion (402) is account-wide and does not self-heal within
  // minutes; holding the key in rotation for only the 2-minute long cooldown
  // meant the router kept re-picking exhausted accounts. Lock it out for a
  // full day instead. A successful call (credit restored) still clears the
  // state immediately via clearAccountError.
  billing: 24 * 60 * 60 * 1000,
};

/**
 * Unified error classification rules.
 * Checked top-to-bottom: text rules first (by order), then status rules.
 * Each rule: { text?, status?, cooldownMs?, backoff?, lock? }
 *   - text: substring match (case-insensitive) on error message
 *   - status: HTTP status code match
 *   - cooldownMs: fixed cooldown duration
 *   - backoff: true = use exponential backoff (rate limit)
 * - lock: false = never cool down or lock the account (caller-side bad request)
 */
export const ERROR_RULES = [
  // --- Antigravity fatal account state rules ---
  { provider: "antigravity", text: "TOS_VIOLATION", cooldownMs: COOLDOWN.long, lock: true },
  { provider: "antigravity", text: "ACCOUNT_STATE_INVALID", cooldownMs: COOLDOWN.long, lock: true },
  { provider: "antigravity", text: "RESTRICTED_AGE", cooldownMs: COOLDOWN.long, lock: true },
  { provider: "antigravity", text: "VALIDATION_REQUIRED", cooldownMs: COOLDOWN.long, lock: true },
  { provider: "antigravity", text: "User location is not supported", cooldownMs: COOLDOWN.long, lock: true },

  // --- OpenCode Free Tier Quota Classification (Ported from PR #5120) ---
  { provider: "opencode", text: "FreeUsageLimitError", backoff: true },
  { provider: "opencode", text: "free usage limit reached", backoff: true },
  { provider: "opencode", text: "AI_APICallError", backoff: true },

  // --- Text-based rules (checked first, order = priority) ---
  // FreePI specific rules: model refusal & conversation ownership are request-scoped, not fatal to the account
  // Wrong account for this conversation, not a bad credential: try another account
  // (the owner is found by elimination) without cooling anything down.
  { provider: "freepi", text: "belongs to another free-pi account", cooldownMs: 0, lock: false, retryOther: true },
  { provider: "freepi", text: "model_requires_credits", cooldownMs: 0, lock: false },
  { provider: "freepi", text: "daily_cap", cooldownMs: COOLDOWN.billing },
  { provider: "freepi", text: "hourly_ceiling", backoff: true },
  { provider: "freepi", text: "insufficient_credits", cooldownMs: COOLDOWN.billing },
  // This free-pi account has no vision. The 403 is about the shape of THIS request,
  // not the health of the token: locking the (single) account turned one image in a
  // prompt into a two-minute outage for the whole model. Fail the request, keep the
  // account. Image parts are stripped before the call in executors/freepi.js.
  { provider: "freepi", text: "image_input_not_allowed", cooldownMs: 0, lock: false },
  // Our own admission control. A full queue or an expired wait says nothing about
  // the account: locking it here turned a client-side backpressure signal into a
  // 503 "provider down" plus a 2s cooldown on a perfectly healthy token. Rotate to
  // another account (or fail as 429) and leave the account alone.
  { provider: "freepi", text: "queue_overflow", cooldownMs: 0, lock: false },
  { provider: "freepi", text: "queue_timeout", cooldownMs: 0, lock: false },
  // Single-concurrency upstream overlap ("one request at a time") is transient contention,
  // not quota exhaustion: rotate unpinned turns to another account without locking this one.
  { provider: "freepi", text: "one request at a time", cooldownMs: 0, lock: false, retryOther: true },
  { provider: "freepi", text: "\"code\":\"concurrent\"", cooldownMs: 0, lock: false, retryOther: true },
  // Upstream intrusion heuristics flag a whole ACCOUNT (not the credential, not the
  // request shape) with 403 intrusion_blocked, while its siblings keep answering.
  // The generic 403 rule locked all three accounts and turned a one-account flag
  // into a 503 for the model. Keep the account, rotate to another one.
  { provider: "freepi", text: "intrusion_blocked", cooldownMs: 0, lock: false, retryOther: true },
  // --- Freecode specific rules ---
  // Version/onboarding gates are not revoked credentials: avoid long dead-auth lockouts or auto-prune.
  { provider: "freecode", text: "desktop_client_required", cooldownMs: 15 * 1000 },
  { provider: "freecode", text: "client_update_required", cooldownMs: 15 * 1000 },
  { provider: "freecode", text: "starter_prompt", cooldownMs: COOLDOWN.long },
  { provider: "freecode", text: "starter prompt", cooldownMs: COOLDOWN.long },
  { provider: "freecode", text: "daily_limit", cooldownMs: COOLDOWN.long },
  { provider: "freecode", text: "daily limit", cooldownMs: COOLDOWN.long },
  { provider: "freecode", text: "model_at_capacity", backoff: true },
  { provider: "freecode", text: "model_rate_limited", backoff: true },
  { provider: "codex", text: "model is not supported when using codex with a chatgpt account", cooldownMs: MAX_RATE_LIMIT_COOLDOWN_MS },
  // Intl gateway blocks affect the account/IP, so let the connection back off.
  { provider: "codebuddy-intl", text: "request illegal", backoff: true },
  { provider: "codebuddy-intl", text: "conversation id missing", backoff: true },
  // --- Alysis Code specific rules ---
  // Admission control backpressure must never penalize or lock a healthy Alysis account.
  { provider: "alysis", text: "queue_overflow", cooldownMs: 0, lock: false },
  { provider: "alysis", text: "queue_timeout", cooldownMs: 0, lock: false },
  // Upstream Anthropic key balance exhaustion happens server-side on Alysis backend;
  // keep cooldown short and model-scoped without escalating the account's shared backoffLevel.
  { provider: "alysis", text: "account_restricted", cooldownMs: COOLDOWN.billing },
  { provider: "alysis", text: "free_outside_program", cooldownMs: COOLDOWN.long },
  { provider: "alysis", text: "model_not_found", cooldownMs: 0, lock: false },
  { provider: "alysis", text: "credit balance is too low", cooldownMs: 15 * 1000 },
  { provider: "alysis", text: "hosted request limit", cooldownMs: 2 * 1000 },
  { provider: "alysis", text: "too many requests", cooldownMs: 2 * 1000 },
  // --- Agentastic specific rules ---
  // Admission control, entitlement mismatches, and oversized prompts must never penalize healthy accounts.
  { provider: "agentastic", text: "queue_overflow", cooldownMs: 0, lock: false, retryOther: true },
  { provider: "agentastic", text: "queue_timeout", cooldownMs: 0, lock: false, retryOther: true },
  { provider: "agentastic", text: "model_not_entitled", cooldownMs: 0, lock: false },
  { provider: "agentastic", text: "is not included in this plan", cooldownMs: 0, lock: false, retryOther: true },
  { provider: "agentastic", text: "on the free plan", cooldownMs: 0, lock: false, retryOther: true },
  { provider: "agentastic", text: "context_length_exceeded", cooldownMs: 0, lock: false },
  { provider: "agentastic", text: "insufficient_quota", cooldownMs: MAX_RATE_LIMIT_COOLDOWN_MS },
  { provider: "agentastic", text: "free amount", cooldownMs: MAX_RATE_LIMIT_COOLDOWN_MS },
  { provider: "agentastic", text: "other than particle", cooldownMs: MAX_RATE_LIMIT_COOLDOWN_MS },
  { provider: "agentastic", text: "free coding credit", cooldownMs: MAX_RATE_LIMIT_COOLDOWN_MS },
  { provider: "agentastic", text: "included usage is exhausted", cooldownMs: MAX_RATE_LIMIT_COOLDOWN_MS },
  { provider: "agentastic", text: "usage limit reached", cooldownMs: MAX_RATE_LIMIT_COOLDOWN_MS },
  { provider: "agentastic", text: "reached today's", cooldownMs: MAX_RATE_LIMIT_COOLDOWN_MS },
  { provider: "agentastic", text: "concurrency_limit_exceeded", cooldownMs: 4 * 1000 },
  { provider: "agentastic", text: "as many requests running", cooldownMs: 4 * 1000 },
  { provider: "agentastic", text: "concurrency limit", cooldownMs: 4 * 1000 },
  { text: "no credentials",           cooldownMs: COOLDOWN.long },
  { text: "request not allowed",      cooldownMs: COOLDOWN.short },
  { text: "improperly formed request", cooldownMs: COOLDOWN.long },
  { text: "rate limit",               backoff: true },
  { text: "too many requests",        backoff: true },
  // Groq reports a per-minute token quota (TPM) as HTTP 413 with its own
  // `rate_limit_exceeded` code in the body (#5981). Without these rules the 413
  // fell through to the request-scoped branch: no model lock, no backoff, so the
  // fallback strategy retried the same groq member first on every new request
  // for the whole quota window. The provider's own classification is authoritative.
  { text: "rate_limit_exceeded",      backoff: true },
  { text: "tokens per minute",        backoff: true },
  { text: "requests per minute",      backoff: true },
  // Canonical Gemini/OpenAI quota wording (#5982) — "quota exceeded" never
  // matches "You exceeded your current quota", so a quota error surfacing
  // through the all-accounts-locked 503 envelope only got the generic
  // transient cooldown instead of rate-limit backoff.
  { text: "exceeded your current quota", backoff: true },
  { text: "concurrency limit",        cooldownMs: COOLDOWN.short },
  { text: "quota exceeded",           backoff: true },
  { text: "insufficient credit",      backoff: true },
  { text: "credit balance is too low", backoff: true },
  { text: "capacity",                 backoff: true },
  { text: "overloaded",               backoff: true },

  // Upstream shape mismatch (wrong content-type, unreadable stream): the transport
  // is quirky, the credential is not. Locking here puts a working account behind a
  // cooldown while the client retries blindly, so keep the chain rotating but never
  // penalise the account.
  { text: "invalid sse response", lock: false },
  { text: "invalid json response", lock: false },
  { text: "returned non-sse", lock: false },
  { text: "failed to convert streaming response", lock: false },

  // --- Status-based rules (fallback when text doesn't match) ---
  { provider: "agentastic", status: 429, cooldownMs: 4 * 1000 },
  { status: 401, cooldownMs: COOLDOWN.long },
  { status: 402, cooldownMs: COOLDOWN.billing },
  { status: 403, cooldownMs: COOLDOWN.long },
  { status: 404, cooldownMs: COOLDOWN.long },
  { status: 429, backoff: true },

  // --- Client mistakes, checked last so any signal above still wins ---
  // A rejected request says nothing about account health: locking here hides a
  // working credential behind a cooldown and makes the client retry blindly.
  // `lock: false` keeps the combo chain rotating while skipping account penalty.
  { status: 400, lock: false },
  { status: 406, lock: false },
  { status: 422, lock: false },
];

// Backward compat: COOLDOWN_MS object (used by index.js re-export)
export const COOLDOWN_MS = {
  unauthorized: COOLDOWN.long,
  paymentRequired: COOLDOWN.long,
  notFound: COOLDOWN.long,
  transient: TRANSIENT_COOLDOWN_MS,
  requestNotAllowed: COOLDOWN.short,
};
