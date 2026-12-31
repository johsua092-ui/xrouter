import crypto from "node:crypto";
import { DefaultExecutor } from "./default.js";
import { resolveSessionId } from "../utils/sessionManager.js";

/**
 * Alysis Code native executor.
 *
 * Authenticates with a long-lived `slk_...` gateway key (minted via Alysis
 * PKCE `desktop-sign-in` or `device-code` with an `alysis-cli @ <host>` client
 * identity) and always sends `User-Agent: alysis-code/0.1.0` so the upstream
 * gateway's `free_outside_program` gate permits requests across all 3 lanes:
 *   - Chat Completions (`/llm/v1/chat/completions`) for GLM / DeepSeek
 *   - OpenAI Responses (`/llm/v1/responses`) for GPT-6 Luna
 *   - Anthropic Messages (`/llm/v1/messages`) for Claude Haiku 5.5
 */

export const ALYSIS_CLOUD_API = "https://vzigujbcjjmpntxhmyvr.supabase.co/functions/v1";
export const ALYSIS_LLM_BASE = `${ALYSIS_CLOUD_API}/llm/v1`;
export const ALYSIS_CHAT_URL = `${ALYSIS_LLM_BASE}/chat/completions`;
export const ALYSIS_RESPONSES_URL = `${ALYSIS_LLM_BASE}/responses`;
export const ALYSIS_MESSAGES_URL = `${ALYSIS_LLM_BASE}/messages`;
export const ALYSIS_MODELS_URL = `${ALYSIS_LLM_BASE}/models`;
export const ALYSIS_ACCOUNT_STATUS_URL = `${ALYSIS_CLOUD_API}/account-status`;
export const ALYSIS_DESKTOP_SIGNIN_URL = `${ALYSIS_CLOUD_API}/desktop-sign-in`;
export const ALYSIS_DEVICE_CODE_URL = `${ALYSIS_CLOUD_API}/device-code`;
export const ALYSIS_DEVICE_TOKEN_URL = `${ALYSIS_CLOUD_API}/device-token`;
export const ALYSIS_CONNECT_URL = "https://alysisai.com/connect";
export const ALYSIS_CONNECT_DONE_URL = "https://alysisai.com/connect/done";
export const ALYSIS_ACTIVATE_URL = "https://alysisai.com/activate";
export const ALYSIS_USER_AGENT = "alysis-code/0.1.0";
export const ALYSIS_ANTHROPIC_VERSION = "2023-06-01";

const DEFAULT_MAX_QUEUE_SIZE = Math.max(1, Number(process.env.ALYSIS_MAX_QUEUE_SIZE || 12));
const DEFAULT_QUEUE_MAX_WAIT_MS = Math.max(1000, Number(process.env.ALYSIS_QUEUE_MAX_WAIT_MS || 120_000));
const DEFAULT_SETTLING_DELAY_MS = Math.max(0, Number(process.env.ALYSIS_SETTLING_DELAY_MS ?? 1200));
const DEFAULT_ABORT_SETTLING_DELAY_MS = Math.max(0, Number(process.env.ALYSIS_ABORT_SETTLING_DELAY_MS ?? 2500));
const RESERVATION_TTL_MS = 5000;
const MAX_TRACKED_KEYS = 500;
const STREAM_INACTIVITY_TIMEOUT_MS = 60 * 1000;
const CONCURRENT_RETRY_DELAYS_MS = [1500, 2500];
const CONCURRENT_RETRY_JITTER_MS = 350;

const ALYSIS_STATE_KEY = "__xrouterAlysisExecutorState";
const alysisState =
  globalThis[ALYSIS_STATE_KEY] && typeof globalThis[ALYSIS_STATE_KEY] === "object"
    ? globalThis[ALYSIS_STATE_KEY]
    : (globalThis[ALYSIS_STATE_KEY] = {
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
const { tokenQueues, selectionReservations, counters } = alysisState;

function alysisKeyHash(key) {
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

export function isAlysisRateLimitError(text) {
  if (typeof text !== "string" || !text) return false;
  const lower = text.toLowerCase();
  return (
    lower.includes("hosted request limit") ||
    lower.includes("too many requests") ||
    lower.includes("rate_limit_exceeded") ||
    /\bretry\s+(?:in|after)\s+\d+\s*seconds?\b/.test(lower)
  );
}

function parseAlysisRetryDelayMs(response, bodyText) {
  const retryHeader = response?.headers?.get?.("retry-after");
  if (retryHeader) {
    const secs = Number(retryHeader);
    if (Number.isFinite(secs) && secs > 0) return Math.min(10_000, secs * 1000);
    const ts = Date.parse(retryHeader);
    if (Number.isFinite(ts) && ts > Date.now()) return Math.min(10_000, ts - Date.now());
  }
  if (typeof bodyText === "string" && bodyText) {
    const m = bodyText.match(/\bRetry\s+(?:in|after)\s+(\d+)\s*seconds?\b/i);
    if (m) {
      const secs = Number(m[1]);
      if (Number.isFinite(secs) && secs > 0) return Math.min(10_000, secs * 1000);
    }
  }
  return null;
}

/**
 * Acquire strict single-concurrency lock (N = 1) for a specific Alysis slk_ key across all models & lanes.
 */
export async function acquireAlysisQueueLock(token, signal, options = {}) {
  if (!token || typeof token !== "string" || !token.trim()) {
    return () => Promise.resolve();
  }
  const clean = token.trim();
  const key = alysisKeyHash(clean);
  selectionReservations.delete(key);

  let queue = tokenQueues.get(key);
  if (!queue) {
    if (tokenQueues.size >= MAX_TRACKED_KEYS) sweepAlysisState();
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
      const gapMs = opts?.aborted || signal?.aborted ? abortSettlingDelayMs : settlingDelayMs;
      const targetAt = Math.max(queue.cooldownUntil || 0, Date.now() + gapMs);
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
            throw new Error("Request aborted while waiting for Alysis pacing cooldown");
          }
        }
        queue.running = false;
        throw new Error("Request aborted while waiting for Alysis pacing cooldown");
      }
    }
    return createReleaseFn();
  }

  if (queue.waiting.length >= maxQueueSize) {
    counters.queueOverflow += 1;
    const err = new Error("Alysis queue full: too many concurrent requests queued for this account (QUEUE_OVERFLOW)");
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
      reject(new Error("Request aborted while in Alysis queue"));
    }

    if (signal) {
      if (signal.aborted) {
        return reject(new Error("Request aborted before acquiring Alysis queue slot"));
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
      const err = new Error(`Alysis queue wait exceeded ${maxWaitMs}ms (QUEUE_TIMEOUT)`);
      err.code = "QUEUE_TIMEOUT";
      err.retryAfterMs = 5000;
      reject(err);
    }, maxWaitMs);
    item.timer.unref?.();
  });
}

export function noteAlysisCooldown(token, durationMs) {
  const clean = typeof token === "string" ? token.trim() : "";
  if (!clean || !durationMs || durationMs <= 0) return;
  const key = alysisKeyHash(clean);
  let queue = tokenQueues.get(key);
  if (!queue) {
    queue = { running: false, waiting: [], cooldownUntil: 0 };
    tokenQueues.set(key, queue);
  }
  queue.cooldownUntil = Math.max(queue.cooldownUntil || 0, Date.now() + durationMs);
}

export function getAlysisQueuePressure(token) {
  const key = token && typeof token === "string" && token.trim() ? alysisKeyHash(token.trim()) : "";
  const queue = key ? tokenQueues.get(key) : null;
  const running = queue?.running ? 1 : 0;
  const waiting = queue?.waiting?.length || 0;
  const reserved = key ? pendingReservations(key) : 0;
  const cooldownRemainingMs = queue?.cooldownUntil ? Math.max(0, queue.cooldownUntil - Date.now()) : 0;
  const total = running + waiting + reserved;
  return { running, waiting, reserved, cooldownRemainingMs, total, idle: total === 0 && cooldownRemainingMs === 0 };
}

export function reserveAlysisSlot(token, ttlMs = RESERVATION_TTL_MS) {
  const key = token && typeof token === "string" && token.trim() ? alysisKeyHash(token.trim()) : "";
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

export function isAlysisSlotAvailable(token) {
  return getAlysisQueuePressure(token).idle;
}

export function evictAlysisSlot(token) {
  const key = token && typeof token === "string" && token.trim() ? alysisKeyHash(token.trim()) : "";
  if (!key) return;
  const queue = tokenQueues.get(key);
  if (queue) {
    queue.running = false;
    queue.waiting.forEach((item) => {
      item.aborted = true;
      if (item.timer) clearTimeout(item.timer);
      item.reject?.(new Error("Alysis connection slot evicted"));
    });
    queue.waiting = [];
    tokenQueues.delete(key);
  }
  selectionReservations.delete(key);
}

export function sweepAlysisState(now = Date.now()) {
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

export function getAlysisMetrics() {
  return {
    ...counters,
    trackedQueues: tokenQueues.size,
    reservations: selectionReservations.size,
  };
}

export function wrapAlysisStreamWithQueueLock(response, releaseLock, signal = null) {
  let released = false;
  let inactivityTimer = null;

  const safeRelease = (aborted = false) => {
    if (released) return;
    released = true;
    if (inactivityTimer) {
      clearTimeout(inactivityTimer);
      inactivityTimer = null;
    }
    try {
      Promise.resolve(releaseLock(aborted ? { aborted: true } : undefined)).catch(() => {});
    } catch {}
  };

  const resetInactivityTimer = (controller) => {
    if (inactivityTimer) clearTimeout(inactivityTimer);
    inactivityTimer = setTimeout(() => {
      safeRelease();
      try {
        controller.error(new Error("Alysis stream inactivity timeout: no chunk received for 60s"));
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
      signal.addEventListener("abort", () => safeRelease(true), { once: true });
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

function baseModelId(model) {
  return String(model || "").replace(/\([^()]+\)\s*$/, "").trim().toLowerCase();
}

export function resolveAlysisKey(credentials) {
  if (!credentials || typeof credentials !== "object") return "";
  const candidates = [
    credentials.apiKey,
    credentials.accessToken,
    credentials.token,
    credentials.providerSpecificData?.apiKey,
  ];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return "";
}

export function getAlysisEndpointKind(model) {
  const clean = baseModelId(model);
  if (clean.includes("claude") || clean.startsWith("anthropic")) return "messages";
  if (clean.includes("luna") || /^gpt-\d/.test(clean)) return "responses";
  return "chat";
}

export function getAlysisUrlForModel(model) {
  const kind = getAlysisEndpointKind(model);
  if (kind === "messages") return ALYSIS_MESSAGES_URL;
  if (kind === "responses") return ALYSIS_RESPONSES_URL;
  return ALYSIS_CHAT_URL;
}

export function computeAlysisCacheAffinity({ key, model, sessionId, baseUrl = ALYSIS_LLM_BASE }) {
  if (!key || !sessionId) return "";
  const scope = JSON.stringify(["alysis-cache-affinity:v1", baseUrl, String(model || ""), String(sessionId)]);
  return crypto.createHmac("sha256", key).update(scope).digest("hex");
}

export function buildAlysisUsageHeaders(key) {
  return {
    Authorization: `Bearer ${key}`,
    Accept: "application/json",
    "User-Agent": ALYSIS_USER_AGENT,
    "accept-encoding": "identity",
  };
}

function stripNonFiveMinCacheTtl(body) {
  const stripBlock = (item) => {
    if (item?.cache_control && typeof item.cache_control === "object" && "ttl" in item.cache_control) {
      const { ttl: _dropped, ...rest } = item.cache_control;
      item.cache_control = rest;
    }
  };
  if (Array.isArray(body.system)) body.system.forEach(stripBlock);
  if (Array.isArray(body.tools)) body.tools.forEach(stripBlock);
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (Array.isArray(msg?.content)) msg.content.forEach(stripBlock);
    }
  }
}

export class AlysisExecutor extends DefaultExecutor {
  constructor() {
    super("alysis");
  }

  buildUrl(model) {
    return getAlysisUrlForModel(model);
  }

  buildHeaders(credentials, stream = true, url = "", model = "") {
    const key = resolveAlysisKey(credentials);
    if (!key) {
      throw new Error("Alysis Code connection has no valid API key or OAuth token. Sign in again or paste your slk_ key.");
    }

    const endpointKind = url.endsWith("/messages")
      ? "messages"
      : url.endsWith("/responses")
        ? "responses"
        : getAlysisEndpointKind(model);

    const headers = {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Accept: stream ? "text/event-stream" : "application/json",
      "User-Agent": ALYSIS_USER_AGENT,
      "accept-encoding": "identity",
    };

    if (endpointKind === "messages") {
      headers["anthropic-version"] = ALYSIS_ANTHROPIC_VERSION;
    }

    const sessionId =
      credentials?.providerSpecificData?.sessionId ||
      resolveSessionId({
        headers: credentials?.rawHeaders,
        connectionId: credentials?.connectionId,
        scope: "alysis",
      });
    if (sessionId) {
      headers["x-alysis-session"] = String(sessionId).slice(0, 128);
    }

    if (endpointKind === "chat") {
      const affinity = computeAlysisCacheAffinity({ key, model, sessionId });
      if (affinity) headers["x-alysis-cache-session"] = affinity;
    }

    return headers;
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
    if (getAlysisEndpointKind(model) === "messages") {
      stripNonFiveMinCacheTtl(out);
    }
    if (model && !out.model) {
      out.model = model;
    }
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
    if (code && !message.toLowerCase().includes(code.toLowerCase())) {
      message = `[${code}] ${message}`;
    }
    if (!resetsAtMs) {
      const match = message.match(/\bRetry\s+(?:in|after)\s+(\d+)\s*seconds?\b/i);
      if (match) {
        const secs = Number(match[1]);
        if (Number.isFinite(secs) && secs > 0) resetsAtMs = now + secs * 1000;
      }
    }

    return {
      status,
      message,
      ...(resetsAtMs ? { resetsAtMs } : {}),
    };
  }

  async execute(params) {
    const { credentials, signal, log } = params || {};
    const cleanKey = resolveAlysisKey(credentials);
    counters.requests += 1;

    let releaseLock = () => Promise.resolve();
    if (cleanKey) {
      try {
        releaseLock = await acquireAlysisQueueLock(cleanKey, signal, params?.queueOptions);
      } catch (queueErr) {
        log?.warn?.("ALYSIS", `Queue admission error: ${queueErr.message}`);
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

      if (result?.response?.status === 429 && cleanKey && !signal?.aborted) {
        const retryDelays = Array.isArray(params?.concurrentRetryDelaysMs)
          ? params.concurrentRetryDelaysMs
          : CONCURRENT_RETRY_DELAYS_MS;
        for (let idx = 0; idx < retryDelays.length; idx++) {
          try {
            const errText = await result.response.clone().text();
            if (!isAlysisRateLimitError(errText)) break;
            counters.upstream429 += 1;
            const parsedWait = parseAlysisRetryDelayMs(result.response, errText);
            const jitter = params?.concurrentRetryDelaysMs ? 0 : Math.floor(Math.random() * CONCURRENT_RETRY_JITTER_MS);
            const waitMs = (parsedWait ?? retryDelays[idx]) + jitter;
            noteAlysisCooldown(cleanKey, waitMs);
            log?.info?.("ALYSIS", `Upstream 429 rate-limit (${errText.slice(0, 80)}). Waiting ${waitMs}ms before retry (${idx + 1}/${retryDelays.length})...`);
            const resumed = await sleepWithSignal(waitMs, signal);
            if (!resumed) break;
            result = await super.execute(params);
            if (result?.response?.ok || result?.response?.status !== 429) {
              break;
            }
          } catch {
            break;
          }
        }
        if (result?.response?.status === 429) {
          const finalText = await result.response.clone().text().catch(() => "");
          const remainingCooldown = parseAlysisRetryDelayMs(result.response, finalText) || 2000;
          noteAlysisCooldown(cleanKey, remainingCooldown);
        }
      }

      if (result?.response?.ok && result.response.body) {
        result.response = wrapAlysisStreamWithQueueLock(result.response, releaseLock, signal);
        return result;
      }

      releaseLock(signal?.aborted ? { aborted: true } : undefined);
      return result;
    } catch (err) {
      releaseLock(signal?.aborted ? { aborted: true } : undefined);
      throw err;
    }
  }

  needsRefresh() {
    return false;
  }

  async refreshToken() {
    return null;
  }
}

export default AlysisExecutor;
