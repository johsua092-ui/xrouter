import crypto from "node:crypto";
import { DefaultExecutor } from "./default.js";
import { isAgentasticDailyQuotaError } from "../services/accountFallback.js";
import {
  AGENTASTIC_AUTH_BASE,
  AGENTASTIC_SUPABASE_ANON_KEY,
  AGENTASTIC_TOKEN_URL,
  AGENTASTIC_USER_AGENT,
  refreshAgentasticToken,
} from "../services/tokenRefresh/providers.js";

/**
 * Agentastic native executor.
 *
 * Authenticates with a Supabase PKCE JWT (`auth.agentastic.ai/auth/v1/token`)
 * and calls the OpenAI Responses lane (`POST https://api.agentastic.ai/v1/responses`)
 * with `User-Agent: Agentastic/0.25.1 (macOS; arm64)`.
 *
 * Enforces strict per-account FIFO single-concurrency admission (`N = 1`) across
 * all models so burst traffic never hits the Hobby tier's global concurrency limit
 * (`429 concurrency_limit_exceeded`), and automatically retries short 429 windows.
 */

export const AGENTASTIC_API_BASE = "https://api.agentastic.ai/v1";
export const AGENTASTIC_RESPONSES_URL = `${AGENTASTIC_API_BASE}/responses`;
export const AGENTASTIC_MODELS_URL = `${AGENTASTIC_API_BASE}/models`;
export const AGENTASTIC_USER_URL = `${AGENTASTIC_API_BASE}/user`;
export const AGENTASTIC_USAGE_URL = `${AGENTASTIC_API_BASE}/usage`;
export const AGENTASTIC_USAGE_SUMMARY_URL = `${AGENTASTIC_API_BASE}/usage/summary?period=current&meter=customer_spend_nanos`;
export const AGENTASTIC_SIGNUP_URL = "https://www.agentastic.com/signup";
export {
  AGENTASTIC_AUTH_BASE,
  AGENTASTIC_SUPABASE_ANON_KEY,
  AGENTASTIC_TOKEN_URL,
  AGENTASTIC_USER_AGENT,
  refreshAgentasticToken,
};

const DEFAULT_MAX_QUEUE_SIZE = Math.max(1, Number(process.env.AGENTASTIC_MAX_QUEUE_SIZE || 10));
const DEFAULT_QUEUE_MAX_WAIT_MS = Math.max(1000, Number(process.env.AGENTASTIC_QUEUE_MAX_WAIT_MS || 120_000));
const DEFAULT_SETTLING_DELAY_MS = Math.max(0, Number(process.env.AGENTASTIC_SETTLING_DELAY_MS ?? 1200));
const DEFAULT_ABORT_SETTLING_DELAY_MS = Math.max(0, Number(process.env.AGENTASTIC_ABORT_SETTLING_DELAY_MS ?? 8000));
const RESERVATION_TTL_MS = 10_000;
const MAX_TRACKED_KEYS = 500;
const STREAM_INACTIVITY_TIMEOUT_MS = 60 * 1000;
const CONCURRENT_RETRY_DELAYS_MS = [1500, 3000, 5000];
const CONCURRENT_RETRY_JITTER_MS = 300;
const MIN_EXHAUSTED_429_COOLDOWN_MS = 4000;

const AGENTASTIC_STATE_KEY = "__xrouterAgentasticExecutorState";
const agentasticState =
  globalThis[AGENTASTIC_STATE_KEY] && typeof globalThis[AGENTASTIC_STATE_KEY] === "object"
    ? globalThis[AGENTASTIC_STATE_KEY]
    : (globalThis[AGENTASTIC_STATE_KEY] = {
        tokenQueues: new Map(),
        selectionReservations: new Map(),
        counters: {
          requests: 0,
          queueOverflow: 0,
          queueTimeout: 0,
          upstream429: 0,
          pacingWaits: 0,
        },
      });
const { tokenQueues, selectionReservations, counters } = agentasticState;

function agentasticKeyHash(key) {
  return crypto.createHash("sha256").update(String(key)).digest("base64url").slice(0, 22);
}

function pendingReservations(hashedKey) {
  const entry = selectionReservations.get(hashedKey);
  if (!entry) return 0;
  if (entry.expiresAt <= Date.now()) {
    selectionReservations.delete(hashedKey);
    return 0;
  }
  return entry.count;
}

function sleepWithSignal(ms, signal) {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    function onAbort() {
      clearTimeout(timer);
      resolve(false);
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function extractJwtSub(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof payload?.sub === "string" && payload.sub.trim() ? payload.sub.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Resolve bearer token (for HTTP Authorization header).
 */
export function resolveAgentasticToken(credentials) {
  if (!credentials || typeof credentials !== "object") return "";
  const candidates = [
    credentials.accessToken,
    credentials.apiKey,
    credentials.token,
    credentials.providerSpecificData?.accessToken,
  ];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

/**
 * Resolve stable per-account key for FIFO queue / slot affinity across JWT rotations.
 */
export function resolveAgentasticKey(credentials) {
  if (!credentials || typeof credentials !== "object") return "";
  const token = resolveAgentasticToken(credentials);
  const sub = extractJwtSub(token);
  if (sub) return `sub:${sub}`;
  if (typeof credentials.providerSpecificData?.userId === "string" && credentials.providerSpecificData.userId.trim()) {
    return `sub:${credentials.providerSpecificData.userId.trim()}`;
  }
  const connId = credentials.connectionId || credentials.id;
  if (typeof connId === "string" && connId.trim()) {
    return `conn:${connId.trim()}`;
  }
  if (typeof credentials.refreshToken === "string" && credentials.refreshToken.trim()) {
    return `rt:${credentials.refreshToken.trim()}`;
  }
  return token;
}

/**
 * Normalize model ID for api.agentastic.ai/v1/responses (`agentastic:` prefix required).
 */
export function normalizeAgentasticModelId(model) {
  let clean = String(model || "").replace(/\([^()]+\)\s*$/, "").trim();
  clean = clean.replace(/^(?:agentastic|agt|agentastic-dev)\//i, "");
  if (!clean) return "agentastic:free";
  if (clean.includes(":")) return clean;
  return `agentastic:${clean}`;
}

export function isAgentasticRateLimitError(text) {
  if (typeof text !== "string" || !text) return false;
  if (isAgentasticDailyQuotaError(429, text)) return false;
  const lower = text.toLowerCase();
  return (
    lower.includes("concurrency_limit_exceeded") ||
    lower.includes("concurrency limit") ||
    lower.includes("concurrent request") ||
    lower.includes("as many requests running") ||
    lower.includes("rate_limit_exceeded") ||
    lower.includes("too many requests") ||
    /\b(?:re)?try(?:\s+again)?\s+(?:in|after)\s+\d+\s*seconds?\b/.test(lower)
  );
}

function parseAgentasticRetryDelayMs(response, bodyText) {
  const retryHeader = response?.headers?.get?.("retry-after");
  if (retryHeader) {
    const secs = Number(retryHeader);
    if (Number.isFinite(secs) && secs > 0) return Math.min(10_000, secs * 1000);
    const ts = Date.parse(retryHeader);
    if (Number.isFinite(ts) && ts > Date.now()) return Math.min(10_000, ts - Date.now());
  }
  if (typeof bodyText === "string" && bodyText) {
    const m = bodyText.match(/\b(?:re)?try(?:\s+again)?\s+(?:in|after)\s+(\d+)\s*seconds?\b/i);
    if (m) {
      const secs = Number(m[1]);
      if (Number.isFinite(secs) && secs > 0) return Math.min(10_000, secs * 1000);
    }
  }
  return null;
}

async function safeReadAgentasticResponseText(response) {
  if (!response || response.bodyUsed) return "";
  try {
    return await response.clone().text();
  } catch {
    return "";
  }
}

/**
 * Acquire strict single-concurrency FIFO slot (N = 1) for an Agentastic account.
 */
export async function acquireAgentasticQueueLock(accountKey, signal, options = {}) {
  if (!accountKey || typeof accountKey !== "string" || !accountKey.trim()) {
    return () => Promise.resolve();
  }
  const clean = accountKey.trim();
  const key = agentasticKeyHash(clean);
  selectionReservations.delete(key);

  let queue = tokenQueues.get(key);
  if (!queue) {
    if (tokenQueues.size >= MAX_TRACKED_KEYS) sweepAgentasticState();
    queue = { running: false, waiting: [], cooldownUntil: 0 };
    tokenQueues.set(key, queue);
  }

  const maxQueueSize = Number.isFinite(options.maxQueueSize) ? options.maxQueueSize : DEFAULT_MAX_QUEUE_SIZE;
  const maxWaitMs = Number.isFinite(options.maxWaitMs) ? options.maxWaitMs : DEFAULT_QUEUE_MAX_WAIT_MS;
  const settlingDelayMs = Number.isFinite(options.settlingDelayMs) ? options.settlingDelayMs : DEFAULT_SETTLING_DELAY_MS;
  const abortSettlingDelayMs = Number.isFinite(options.abortSettlingDelayMs)
    ? options.abortSettlingDelayMs
    : DEFAULT_ABORT_SETTLING_DELAY_MS;

  const createReleaseFn = () => {
    let released = false;
    return async (opts = {}) => {
      if (released) return;
      released = true;
      const isAbortRelease = Boolean(opts?.aborted || signal?.aborted);
      const gapMs = isAbortRelease ? abortSettlingDelayMs : settlingDelayMs;
      const targetAt = Math.max(queue.cooldownUntil || 0, Date.now() + gapMs);
      if (isAbortRelease && gapMs > 0) {
        queue.cooldownUntil = targetAt;
      }
      const waitMs = targetAt - Date.now();
      if (waitMs > 0) {
        counters.pacingWaits += 1;
        await new Promise((r) => {
          const t = setTimeout(r, waitMs);
          t.unref?.();
        });
      }

      while (queue.waiting.length > 0) {
        const next = queue.waiting.shift();
        if (next && !next.aborted) {
          next.resolve(createReleaseFn());
          return;
        }
      }
      queue.running = false;
    };
  };

  if (!queue.running) {
    queue.running = true;
    const preWait = (queue.cooldownUntil || 0) - Date.now();
    if (preWait > 0) {
      counters.pacingWaits += 1;
      const ok = await sleepWithSignal(preWait, signal);
      if (!ok) {
        while (queue.waiting.length > 0) {
          const next = queue.waiting.shift();
          if (next && !next.aborted) {
            next.resolve(createReleaseFn());
            throw new Error("Request aborted while waiting for Agentastic pacing cooldown");
          }
        }
        queue.running = false;
        throw new Error("Request aborted while waiting for Agentastic pacing cooldown");
      }
    }
    return createReleaseFn();
  }

  if (queue.waiting.length >= maxQueueSize) {
    counters.queueOverflow += 1;
    const err = new Error("Agentastic queue full: too many concurrent requests queued for this account (QUEUE_OVERFLOW)");
    err.code = "QUEUE_OVERFLOW";
    err.retryAfterMs = 2000;
    throw err;
  }

  return new Promise((resolve, reject) => {
    const item = {
      aborted: false,
      resolve: (releaseFn) => {
        clearTimeout(item.timer);
        if (signal && typeof signal.removeEventListener === "function") {
          signal.removeEventListener("abort", onAbort);
        }
        resolve(releaseFn);
      },
      reject,
    };

    function onAbort() {
      item.aborted = true;
      clearTimeout(item.timer);
      const idx = queue.waiting.indexOf(item);
      if (idx !== -1) queue.waiting.splice(idx, 1);
      reject(new Error("Request aborted while in Agentastic queue"));
    }

    if (signal) {
      if (signal.aborted) {
        return reject(new Error("Request aborted before acquiring Agentastic queue slot"));
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    queue.waiting.push(item);

    item.timer = setTimeout(() => {
      item.aborted = true;
      const idx = queue.waiting.indexOf(item);
      if (idx !== -1) queue.waiting.splice(idx, 1);
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbort);
      }
      counters.queueTimeout += 1;
      const err = new Error(`Agentastic queue wait exceeded ${maxWaitMs}ms (QUEUE_TIMEOUT)`);
      err.code = "QUEUE_TIMEOUT";
      err.retryAfterMs = 5000;
      reject(err);
    }, maxWaitMs);
    item.timer.unref?.();
  });
}

export function noteAgentasticCooldown(accountKey, durationMs) {
  const clean = typeof accountKey === "string" ? accountKey.trim() : "";
  if (!clean || !durationMs || durationMs <= 0) return;
  const key = agentasticKeyHash(clean);
  let queue = tokenQueues.get(key);
  if (!queue) {
    queue = { running: false, waiting: [], cooldownUntil: 0 };
    tokenQueues.set(key, queue);
  }
  queue.cooldownUntil = Math.max(queue.cooldownUntil || 0, Date.now() + durationMs);
}

export function getAgentasticQueuePressure(accountKey) {
  const key = accountKey && typeof accountKey === "string" && accountKey.trim() ? agentasticKeyHash(accountKey.trim()) : "";
  const queue = key ? tokenQueues.get(key) : null;
  const running = queue?.running ? 1 : 0;
  const waiting = queue?.waiting?.length || 0;
  const reserved = key ? pendingReservations(key) : 0;
  const cooldownRemainingMs = queue?.cooldownUntil ? Math.max(0, queue.cooldownUntil - Date.now()) : 0;
  const total = running + waiting + reserved;
  return { running, waiting, reserved, cooldownRemainingMs, total, idle: total === 0 && cooldownRemainingMs === 0 };
}

export function reserveAgentasticSlot(accountKey, ttlMs = RESERVATION_TTL_MS) {
  const key = accountKey && typeof accountKey === "string" && accountKey.trim() ? agentasticKeyHash(accountKey.trim()) : "";
  if (!key) return () => {};
  const now = Date.now();
  const entry = selectionReservations.get(key);
  if (!entry || entry.expiresAt <= now) {
    selectionReservations.set(key, { count: 1, expiresAt: now + ttlMs });
  } else {
    entry.count += 1;
    entry.expiresAt = now + ttlMs;
  }
  return () => {
    const current = selectionReservations.get(key);
    if (!current) return;
    current.count -= 1;
    if (current.count <= 0) selectionReservations.delete(key);
  };
}

export function isAgentasticSlotAvailable(accountKey) {
  return getAgentasticQueuePressure(accountKey).idle;
}

export function evictAgentasticSlot(accountKey) {
  const key = accountKey && typeof accountKey === "string" && accountKey.trim() ? agentasticKeyHash(accountKey.trim()) : "";
  if (!key) return;
  const queue = tokenQueues.get(key);
  if (queue) {
    queue.running = false;
    queue.waiting.forEach((item) => {
      item.aborted = true;
      if (item.timer) clearTimeout(item.timer);
      item.reject?.(new Error("Agentastic connection slot evicted"));
    });
    queue.waiting = [];
    tokenQueues.delete(key);
  }
  selectionReservations.delete(key);
}

export function sweepAgentasticState(now = Date.now()) {
  let dropped = 0;
  for (const [key, queue] of tokenQueues) {
    if (!queue.running && queue.waiting.length === 0 && (!queue.cooldownUntil || queue.cooldownUntil <= now)) {
      tokenQueues.delete(key);
      dropped++;
    }
  }
  for (const [key, entry] of selectionReservations) {
    if (!entry || entry.expiresAt <= now) {
      selectionReservations.delete(key);
      dropped++;
    }
  }
  return dropped;
}

export function getAgentasticMetrics() {
  return {
    ...counters,
    trackedQueues: tokenQueues.size,
    reservations: selectionReservations.size,
  };
}

export function wrapAgentasticStreamWithQueueLock(response, releaseLock, signal = null) {
  let released = false;
  let inactivityTimer = null;
  const onAbort = () => safeRelease(true);

  const safeRelease = (aborted = false) => {
    if (released) return;
    released = true;
    if (inactivityTimer) {
      clearTimeout(inactivityTimer);
      inactivityTimer = null;
    }
    signal?.removeEventListener?.("abort", onAbort);
    try {
      Promise.resolve(releaseLock(aborted ? { aborted: true } : undefined)).catch(() => {});
    } catch {}
  };

  const resetInactivityTimer = (controller) => {
    if (inactivityTimer) clearTimeout(inactivityTimer);
    inactivityTimer = setTimeout(() => {
      safeRelease();
      try {
        controller.error(new Error("Agentastic stream inactivity timeout: no chunk received for 60s"));
      } catch {}
    }, STREAM_INACTIVITY_TIMEOUT_MS);
    inactivityTimer.unref?.();
  };

  if (!response?.body || typeof response.body.pipeThrough !== "function") {
    safeRelease();
    return response;
  }

  if (signal) {
    if (signal.aborted) {
      safeRelease(true);
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  const transform = new TransformStream({
    start(controller) {
      resetInactivityTimer(controller);
    },
    transform(chunk, controller) {
      resetInactivityTimer(controller);
      controller.enqueue(chunk);
    },
    flush() {
      safeRelease(false);
    },
    cancel() {
      safeRelease(Boolean(signal?.aborted));
    },
  });

  try {
    const pipedBody = response.body.pipeThrough(transform);
    return new Response(pipedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch (err) {
    safeRelease();
    throw err;
  }
}

export function buildAgentasticApiHeaders(token, stream = true) {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    Accept: stream ? "text/event-stream" : "application/json",
    "User-Agent": AGENTASTIC_USER_AGENT,
    "accept-encoding": "identity",
  };
}

export class AgentasticExecutor extends DefaultExecutor {
  constructor() {
    super("agentastic");
  }

  buildUrl() {
    return AGENTASTIC_RESPONSES_URL;
  }

  buildHeaders(credentials, stream = true) {
    const token = resolveAgentasticToken(credentials);
    if (!token) {
      throw new Error("Agentastic connection has no valid OAuth token. Please reconnect your Agentastic account.");
    }
    return buildAgentasticApiHeaders(token, stream);
  }

  transformRequest(model, body, stream, credentials) {
    const out = super.transformRequest(model, body, stream, credentials);
    if (!out || typeof out !== "object") return out;

    for (const k of Object.keys(out)) {
      if (k.startsWith("_")) delete out[k];
    }
    if (Array.isArray(out.tools) && out.tools.length === 0) {
      delete out.tools;
    }
    out.model = normalizeAgentasticModelId(model || out.model);
    return out;
  }

  parseError(response, bodyText) {
    const status = response?.status || 500;
    const now = Date.now();
    let message = "";
    let code = "";
    let resetsAtMs = null;

    if (bodyText) {
      try {
        const json = JSON.parse(bodyText);
        code = String(json?.code || json?.error?.code || json?.error?.type || "").trim();
        const rawMsg = json?.error?.message || json?.message || (typeof json?.error === "string" ? json.error : "");
        message = String(rawMsg || "").trim();

        const rawReset =
          json?.resetsAt ??
          json?.resetAt ??
          json?.resets_at ??
          json?.error?.resetsAt ??
          json?.error?.resetAt ??
          json?.error?.resets_at;
        if (typeof rawReset === "number" && Number.isFinite(rawReset) && rawReset > 0) {
          const ms = rawReset < 1e12 ? rawReset * 1000 : rawReset;
          if (ms > now) resetsAtMs = ms;
        } else if (typeof rawReset === "string" && rawReset.trim()) {
          const parsedMs = Date.parse(rawReset);
          if (Number.isFinite(parsedMs) && parsedMs > now) resetsAtMs = parsedMs;
        }

        if (!resetsAtMs) {
          const relSecs = Number(
            json?.retryAfter ??
              json?.retry_after ??
              json?.retry_after_seconds ??
              json?.resets_in_seconds ??
              json?.error?.retry_after_seconds ??
              json?.error?.resets_in_seconds,
          );
          if (Number.isFinite(relSecs) && relSecs > 0) {
            resetsAtMs = now + relSecs * 1000;
          }
        }
      } catch {
        // Non-JSON upstream error body
      }
    }

    if (!resetsAtMs) {
      const retryAfter = response?.headers?.get?.("retry-after");
      if (retryAfter) {
        const num = Number(retryAfter);
        if (Number.isFinite(num) && num > 0) {
          resetsAtMs = now + num * 1000;
        } else {
          const parsedMs = Date.parse(retryAfter);
          if (Number.isFinite(parsedMs) && parsedMs > now) resetsAtMs = parsedMs;
        }
      }
    }

    if (!message) {
      message = bodyText || `HTTP ${status}`;
    }
    if (!resetsAtMs && message) {
      // Only parse >=60s windows (e.g. "Try again in 18 hours") so 1s concurrency hints keep the 4s gate rule.
      const m = message.match(/\b(?:re)?try(?:\s+again)?\s+(?:in|after)\s+(\d+)\s*(hours?|minutes?|mins?)\b/i);
      if (m) {
        const n = Number(m[1]);
        const unit = m[2].toLowerCase();
        const mult = unit.startsWith("h") ? 3600_000 : 60_000;
        if (Number.isFinite(n) && n > 0) resetsAtMs = now + n * mult;
      }
    }
    if (code && !message.toLowerCase().includes(code.toLowerCase())) {
      message = `[${code}] ${message}`;
    }

    return {
      status,
      message,
      ...(resetsAtMs ? { resetsAtMs } : {}),
    };
  }

  async execute(params) {
    const { credentials, signal, log } = params || {};
    const accountKey = resolveAgentasticKey(credentials);
    counters.requests += 1;

    let releaseLock = () => Promise.resolve();
    if (accountKey) {
      try {
        releaseLock = await acquireAgentasticQueueLock(accountKey, signal, params?.queueOptions);
      } catch (queueErr) {
        log?.warn?.("AGENTASTIC", `Queue admission error: ${queueErr.message}`);
        return {
          response: new Response(
            JSON.stringify({
              error: {
                message: queueErr.message,
                code: queueErr.code || "QUEUE_OVERFLOW",
              },
            }),
            {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "Retry-After": String(Math.max(1, Math.ceil((queueErr.retryAfterMs || 2000) / 1000))),
              },
            },
          ),
          url: this.buildUrl(params?.model),
          headers: {},
          transformedBody: params?.body,
        };
      }
    }

    let result;
    try {
      result = await super.execute(params);

      if (result?.response?.status === 429 && accountKey && !signal?.aborted) {
        const retryDelays = Array.isArray(params?.concurrentRetryDelaysMs)
          ? params.concurrentRetryDelaysMs
          : CONCURRENT_RETRY_DELAYS_MS;
        let lastErrText = "";
        for (let idx = 0; idx < retryDelays.length; idx++) {
          const errText = await safeReadAgentasticResponseText(result.response);
          if (errText) lastErrText = errText;
          if (!isAgentasticRateLimitError(errText)) break;
          counters.upstream429 += 1;
          const parsedWait = parseAgentasticRetryDelayMs(result.response, errText);
          const jitter = params?.concurrentRetryDelaysMs ? 0 : Math.floor(Math.random() * CONCURRENT_RETRY_JITTER_MS);
          // Never let a short "Try again in 1 second" hint clamp escalating retry backoff down.
          const waitMs = Math.max(parsedWait ?? 0, retryDelays[idx]) + jitter;
          noteAgentasticCooldown(accountKey, waitMs);
          log?.info?.(
            "AGENTASTIC",
            `Upstream 429 concurrency limit (${errText.slice(0, 80)}). Waiting ${waitMs}ms before retry (${idx + 1}/${retryDelays.length})...`,
          );
          const resumed = await sleepWithSignal(waitMs, signal);
          if (!resumed) break;
          try {
            result = await super.execute(params);
            if (result?.response?.ok || result?.response?.status !== 429) {
              break;
            }
          } catch (retryErr) {
            if (signal?.aborted) throw retryErr;
            break;
          }
        }
        if (result?.response?.status === 429) {
          if (signal?.aborted) {
            const abortWait = Number.isFinite(params?.queueOptions?.abortSettlingDelayMs)
              ? params.queueOptions.abortSettlingDelayMs
              : DEFAULT_ABORT_SETTLING_DELAY_MS;
            noteAgentasticCooldown(accountKey, abortWait);
          } else {
            const finalText = (await safeReadAgentasticResponseText(result.response)) || lastErrText;
            const parsedCooldown = parseAgentasticRetryDelayMs(result.response, finalText) || 0;
            noteAgentasticCooldown(accountKey, Math.max(MIN_EXHAUSTED_429_COOLDOWN_MS, parsedCooldown));
            if (result.response.bodyUsed && lastErrText) {
              result.response = new Response(lastErrText, {
                status: 429,
                statusText: result.response.statusText,
                headers: result.response.headers,
              });
            }
          }
        }
      }

      if (result?.response?.ok && result.response.body) {
        result.response = wrapAgentasticStreamWithQueueLock(result.response, releaseLock, signal);
        return result;
      }

      releaseLock(signal?.aborted ? { aborted: true } : undefined);
      return result;
    } catch (err) {
      releaseLock(signal?.aborted ? { aborted: true } : undefined);
      throw err;
    }
  }

  async refreshCredentials(credentials, log, proxyOptions = null) {
    const updated = await refreshAgentasticToken(credentials?.refreshToken, credentials, log, proxyOptions);
    return updated?.accessToken ? updated : null;
  }

  async refreshToken(credentials, log, proxyOptions = null) {
    return this.refreshCredentials(credentials, log, proxyOptions);
  }
}

export default AgentasticExecutor;
