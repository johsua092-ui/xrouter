// Gemini Web (cookie) executor.
//
// Combines XRouter's proxy-pool / IPv4-fallback / thinking / SAPISIDHASH
// support with StreamGenerate protocol hardening:
//   1. FdrFJe (f.sid) session param & CARBON_SLOTS (4 Carbon / Argon).
//   2. Authoritative otAQ7b live model picker discovery & hex caching.
//   3. BardErrorInfo (1037/1052/1060/1095) + refusal + 23 canned HTTP-200 failure
//      texts detected before committing SSE 200.
//   4. RotateCookies + Set-Cookie persistence back to SQLite (bounded caches).
//   5. Real-time incremental SSE streaming with tool-call / failure prefix hold.

import { BaseExecutor } from "./base.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { estimateInputTokens, estimateOutputTokens } from "../utils/usageTracking.js";
import { FORMATS } from "../translator/formats.js";
import {
  buildToolInstructions,
  buildToolReminder,
  emitToolCallChunks,
  extractText,
  hasTools,
  heldFromToolBridge,
  parseToolCallReply,
  renderToolTranscript,
  selectableTools,
} from "./webCookieToolBridge.js";
import {
  BATCH_URL,
  CARBON_SLOTS,
  DEFAULT_BL,
  DEFAULT_MODEL,
  GEMINI_ERROR_CODES,
  GEMINI_FAILURE_TEXTS,
  GEMINI_ORIGIN,
  GEMINI_URL,
  GEMINI_USER_AGENT,
  GEMINI_WEB_MODELS,
  HEX,
  HEX_TO_MODEL,
  LEGACY_HEX,
  MAX_GEMINI_WEB_PROMPT,
  MODEL_ALIASES,
  ROTATE_COOKIES_URL,
  SEC_CH_UA,
  STREAM_URL,
  THINKING_EXTENDED,
  THINKING_NORMAL,
  GeminiStreamFrames,
  buildInnerPayload,
  buildModelHeader,
  cleanGeminiText,
  cookieCacheKey,
  cookieValue,
  diagnoseNoGeminiModels,
  extractGeminiErrorCode,
  extractPageTokens,
  extractSetCookieHeaders,
  heldFromCodeArtifact,
  isGeminiFailureText,
  makeSapisidHash,
  mayBeGeminiFailureText,
  mergeSetCookieHeaders,
  normalizeGeminiCookieInput,
  parseCookies,
  parseGeminiModelsFromBatch,
  resolveGeminiWebModel,
  slugifyGeminiModel,
} from "./geminiWebProtocol.js";

export {
  CARBON_SLOTS,
  DEFAULT_MODEL,
  GEMINI_ERROR_CODES,
  GEMINI_FAILURE_TEXTS,
  GEMINI_WEB_MODELS,
  HEX,
  HEX_TO_MODEL,
  LEGACY_HEX,
  MAX_GEMINI_WEB_PROMPT,
  MODEL_ALIASES,
  GeminiStreamFrames,
  buildInnerPayload,
  buildModelHeader,
  cleanGeminiText,
  diagnoseNoGeminiModels,
  extractGeminiErrorCode,
  extractPageTokens,
  isGeminiFailureText,
  makeSapisidHash,
  mayBeGeminiFailureText,
  mergeSetCookieHeaders,
  normalizeGeminiCookieInput,
  parseCookies,
  parseGeminiModelsFromBatch,
  resolveGeminiWebModel,
  slugifyGeminiModel,
};

const SESSION_TTL_MS = 15 * 60 * 1000;
const CATALOG_TTL_MS = 15 * 60 * 1000;
const ROTATE_AFTER_MS = 10 * 60 * 1000;
const COOKIE_JAR_TTL_MS = 30 * 60 * 1000;
const MAX_SESSION_CACHE = 128;
const MAX_CATALOG_CACHE = 64;
const MAX_COOKIE_JAR = 128;

const sessionCache = new Map(); // cacheKey -> { at, bl, sid, email, expiresAt }
const catalogCache = new Map(); // cacheKey -> { byId, list, expiresAt }
const cookieJarCache = new Map(); // cacheKey -> { cookieString, rotatedAt, lastPersistedHash, expiresAt }
const inflightRotations = new Map(); // cacheKey -> Promise

function setBoundedMap(map, key, value, maxEntries) {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
  map.set(key, value);
}

function getFreshCookie(cookie, cacheKey) {
  const entry = cookieJarCache.get(cacheKey);
  if (!entry) return cookie;
  if (entry.expiresAt <= Date.now()) {
    cookieJarCache.delete(cacheKey);
    return cookie;
  }
  return entry.cookieString || cookie;
}

function touchCookieJar(cacheKey, cookieString, rotatedAt = null) {
  const now = Date.now();
  const prev = cookieJarCache.get(cacheKey);
  setBoundedMap(
    cookieJarCache,
    cacheKey,
    {
      cookieString,
      rotatedAt: rotatedAt ?? prev?.rotatedAt ?? now,
      lastPersistedHash: prev?.lastPersistedHash ?? "",
      expiresAt: now + COOKIE_JAR_TTL_MS,
    },
    MAX_COOKIE_JAR
  );
}

async function persistRotatedCookie(connectionId, updatedCookie, cacheKey, log) {
  if (!connectionId || !updatedCookie) return;
  const hash = cookieCacheKey(updatedCookie, "");
  const jar = cookieJarCache.get(cacheKey);
  if (jar?.lastPersistedHash === hash) return;
  if (jar) jar.lastPersistedHash = hash;

  try {
    const { updateProviderConnection } = await import("@/lib/localDb.js");
    await updateProviderConnection(connectionId, { apiKey: updatedCookie });
    log?.debug?.("GEMINI-WEB", `Persisted renewed cookies for connection ${String(connectionId).slice(0, 8)}`);
  } catch {
    // No-op outside Next.js server / unit test context
  }
}

function applyResponseCookies(res, currentCookie, cacheKey, connectionId, log) {
  const setCookies = extractSetCookieHeaders(res?.headers);
  if (!setCookies.length) return currentCookie;
  const { cookieString, changed } = mergeSetCookieHeaders(currentCookie, setCookies);
  if (!changed) return currentCookie;
  touchCookieJar(cacheKey, cookieString);
  // Also migrate cacheKey if connectionId wasn't set; when connectionId is set cacheKey is stable.
  persistRotatedCookie(connectionId, cookieString, cacheKey, log).catch(() => {});
  return cookieString;
}

function uuid4() {
  return crypto.randomUUID();
}

export function buildGeminiPrompt(messages) {
  const textMessages = (messages || [])
    .map((m) => {
      const content = extractText(m?.content ?? "");
      return { role: m?.role || "user", content };
    })
    .filter((m) => m.content.trim().length > 0);
  const userMessages = textMessages.filter((m) => m.role === "user");
  const lastUser = userMessages[userMessages.length - 1];
  const lastUserContent = lastUser?.content ?? "";
  const lastUserIdx = lastUser ? textMessages.lastIndexOf(lastUser) : -1;
  const priorTurns = textMessages.filter(
    (m, i) => i < lastUserIdx && (m.role === "user" || m.role === "assistant")
  );
  const systemText = textMessages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n\n");
  if (priorTurns.length === 0 && !systemText) return lastUserContent;
  if (priorTurns.length === 0) return `System:\n${systemText}\n\n${lastUserContent}`;
  const historyLines = priorTurns.map(
    (m) => `${m.role === "assistant" ? "Assistant" : "User"}: ${m.content}`
  );
  const parts = [];
  if (systemText) parts.push(`System:\n${systemText}`);
  parts.push(`Previous conversation:\n${historyLines.join("\n\n")}`);
  parts.push(`Current user message:\n${lastUserContent}`);
  return parts.join("\n\n");
}

export function buildPromptWithTools(messages, body, options = {}) {
  const toolMode = options.disableToolCalling ? false : hasTools(body);
  if (!toolMode) return { prompt: buildGeminiPrompt(messages), toolMode: false };
  const instructions = buildToolInstructions(body, "fenced");
  const { mode, forced } = selectableTools(body);
  const reminder = buildToolReminder("fenced", { mode, forced });
  const transcript = renderToolTranscript(messages, "fenced");
  const base = buildGeminiPrompt(messages);
  const parts = [];
  if (instructions) parts.push(instructions);
  parts.push(base);
  for (const t of transcript) parts.push(t.text);
  if (reminder) parts.push(reminder);
  return { prompt: parts.join("\n\n"), toolMode: true };
}

export function parseStreamResponse(raw) {
  const frames = new GeminiStreamFrames();
  frames.push(String(raw || ""));
  frames.end();
  return frames.text;
}

export function parseStreamReasoning(raw) {
  const frames = new GeminiStreamFrames();
  frames.push(String(raw || ""));
  frames.end();
  return frames.reasoning;
}

function browserHeaders(cookie) {
  const h = {
    Accept: "*/*",
    "Accept-Language": "en-US,en;q=0.9",
    "User-Agent": GEMINI_USER_AGENT,
    "Sec-CH-UA": SEC_CH_UA,
    "Sec-CH-UA-Mobile": "?0",
    "Sec-CH-UA-Platform": `"Windows"`,
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
    Origin: GEMINI_ORIGIN,
    Referer: `${GEMINI_URL}`,
    "X-Same-Domain": "1",
    "X-Goog-AuthUser": "0",
    "x-goog-ext-73010989-jspb": "[0]",
    "x-goog-ext-73010990-jspb": "[0,0,0]",
  };
  if (cookie) h.Cookie = cookie;
  return h;
}

function errorResponse(status, message, code = "upstream_error") {
  return new Response(
    JSON.stringify({ error: { message, type: code, code } }),
    { status, headers: { "Content-Type": "application/json" } }
  );
}

function describeFetchError(err) {
  if (!(err instanceof Error)) return "unknown";
  const cause = err.cause;
  const detail = cause?.code || cause?.message;
  if (!detail) return err.message;
  return `${err.message} (${detail})`;
}

const IPV4_RETRY_CODES = new Set([
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EAI_AGAIN",
  "ENOTFOUND",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
]);
let ipv4Dispatcher = null;

async function ipv4Fetch(url, options) {
  if (!ipv4Dispatcher) {
    const { Agent } = await import("undici");
    ipv4Dispatcher = new Agent({ connect: { family: 4 } });
  }
  return fetch(url, { ...options, dispatcher: ipv4Dispatcher });
}

async function geminiFetch(url, options, proxyOptions) {
  try {
    return await proxyAwareFetch(url, options, proxyOptions);
  } catch (err) {
    const code = err?.cause?.code || err?.code;
    if (!IPV4_RETRY_CODES.has(code)) throw err;
    const proxied = proxyOptions?.connectionProxyUrl || proxyOptions?.url;
    if (proxied) throw err;
    return ipv4Fetch(url, options);
  }
}

/**
 * Rotate short-lived __Secure-1PSIDTS via accounts.google.com/RotateCookies.
 * Fails gracefully for DBSC-bound Chrome sessions without mutating existing cookies.
 */
export async function rotateGeminiCookies(
  cookie,
  { proxyOptions = null, signal = null, connectionId = "", log = null, fetchImpl = null } = {}
) {
  const psid = cookieValue(cookie, "__Secure-1PSID");
  if (!psid) return { ok: false, cookieString: cookie, changed: false };

  const key = cookieCacheKey(cookie, connectionId);
  if (inflightRotations.has(key)) return inflightRotations.get(key);

  const p = (async () => {
    const pair = [`__Secure-1PSID=${psid}`];
    const psidts = cookieValue(cookie, "__Secure-1PSIDTS");
    if (psidts) pair.push(`__Secure-1PSIDTS=${psidts}`);

    const doFetch = fetchImpl || ((u, opts) => geminiFetch(u, opts, proxyOptions));
    try {
      const res = await doFetch(ROTATE_COOKIES_URL, {
        method: "POST",
        headers: {
          "User-Agent": GEMINI_USER_AGENT,
          "Content-Type": "application/json",
          Origin: "https://accounts.google.com",
          Cookie: pair.join("; "),
        },
        body: '[000,"-0000000000000000000"]',
        signal: signal ?? AbortSignal.timeout(10_000),
      });
      if (!res?.ok) return { ok: false, cookieString: cookie, changed: false };
      const updated = applyResponseCookies(res, cookie, key, connectionId, log);
      touchCookieJar(key, updated, Date.now());
      return { ok: true, cookieString: updated, changed: updated !== cookie };
    } catch {
      return { ok: false, cookieString: cookie, changed: false };
    }
  })().finally(() => {
    inflightRotations.delete(key);
  });

  inflightRotations.set(key, p);
  return p;
}

function maybeBackgroundRotate(cookie, cacheKey, { proxyOptions, connectionId, log }) {
  if (!cookieValue(cookie, "__Secure-1PSID")) return;
  const jar = cookieJarCache.get(cacheKey);
  const lastRotated = jar?.rotatedAt ?? 0;
  if (lastRotated && Date.now() - lastRotated <= ROTATE_AFTER_MS) return;
  touchCookieJar(cacheKey, cookie, Date.now());
  rotateGeminiCookies(cookie, { proxyOptions, connectionId, log }).catch(() => {});
}

async function fetchAppPage(cookie, cacheKey, { proxyOptions, signal, connectionId, log, fetchImpl }) {
  let targetUrl = GEMINI_URL;
  let activeCookie = cookie;
  const doFetch = fetchImpl || ((u, opts) => geminiFetch(u, opts, proxyOptions));

  for (let hop = 0; hop < 3; hop++) {
    const res = await doFetch(targetUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        Cookie: activeCookie,
        "User-Agent": GEMINI_USER_AGENT,
        "Sec-CH-UA": SEC_CH_UA,
        "Sec-CH-UA-Mobile": "?0",
        "Sec-CH-UA-Platform": `"Windows"`,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: signal ?? undefined,
    });

    activeCookie = applyResponseCookies(res, activeCookie, cacheKey, connectionId, log);

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.("location") || "";
      if (/\/sorry\//i.test(location)) {
        return { blocked: true, status: 503, error: "Google blocked this egress IP (/sorry). Switch proxy pool or try later.", cookieString: activeCookie };
      }
      if (/accounts\.google\.com/i.test(location)) {
        return { signedOut: true, cookieString: activeCookie };
      }
      try {
        const nextUrl = new URL(location, targetUrl);
        if (nextUrl.hostname === "gemini.google.com") {
          targetUrl = nextUrl.toString();
          continue;
        }
      } catch {}
      return { signedOut: true, cookieString: activeCookie };
    }

    if (!res.ok) {
      return { httpStatus: res.status, cookieString: activeCookie };
    }

    const html = await res.text();
    const tokens = extractPageTokens(html);
    return { ...tokens, cookieString: activeCookie };
  }

  return { signedOut: true, cookieString: activeCookie };
}

export async function fetchSessionParams(cookie, forceOrOpts = false, proxyOptionsArg = null) {
  const opts = typeof forceOrOpts === "object" && forceOrOpts !== null
    ? forceOrOpts
    : { force: Boolean(forceOrOpts), proxyOptions: proxyOptionsArg };

  const {
    force = false,
    proxyOptions = null,
    signal = null,
    connectionId = "",
    log = null,
    fetchImpl = null,
  } = opts;

  const cacheKey = cookieCacheKey(cookie, connectionId);
  let activeCookie = getFreshCookie(cookie, cacheKey);

  const hit = sessionCache.get(cacheKey);
  const now = Date.now();
  if (!force && hit && hit.expiresAt > now) {
    return { at: hit.at, bl: hit.bl, sid: hit.sid, email: hit.email, cookieString: activeCookie };
  }

  let page = await fetchAppPage(activeCookie, cacheKey, { proxyOptions, signal, connectionId, log, fetchImpl });
  activeCookie = page.cookieString || activeCookie;
  if (page.blocked) return page;

  // If signed-in cookie got rejected (no SNlM0e or redirected to accounts.google.com), attempt one RotateCookies + re-read.
  if ((!page.at || page.signedOut) && cookieValue(activeCookie, "__Secure-1PSID")) {
    const rot = await rotateGeminiCookies(activeCookie, { proxyOptions, signal, connectionId, log, fetchImpl });
    if (rot.ok) {
      activeCookie = rot.cookieString || activeCookie;
      page = await fetchAppPage(activeCookie, cacheKey, { proxyOptions, signal, connectionId, log, fetchImpl });
      activeCookie = page.cookieString || activeCookie;
      if (page.blocked) return page;
    }
  }

  if (!page.at) return null;

  const session = {
    at: page.at,
    bl: page.bl || DEFAULT_BL,
    sid: page.sid || "",
    email: page.email || "",
  };
  setBoundedMap(sessionCache, cacheKey, { ...session, expiresAt: Date.now() + SESSION_TTL_MS }, MAX_SESSION_CACHE);
  return { ...session, cookieString: activeCookie };
}

/**
 * Fetch live account model catalog from Gemini Web picker (batchexecute?rpcids=otAQ7b).
 */
export async function fetchGeminiWebModels(
  rawCookie,
  { proxyOptions = null, signal = null, connectionId = "", force = false, log = null, fetchImpl = null } = {}
) {
  const cookie = normalizeGeminiCookieInput(rawCookie);
  if (!cookie) return { error: "Missing Gemini cookies", status: 401, models: [] };

  const cacheKey = cookieCacheKey(cookie, connectionId);
  const cached = !force ? catalogCache.get(cacheKey) : null;
  if (cached && cached.expiresAt > Date.now()) {
    return { models: cached.list, byId: cached.byId, cached: true };
  }

  const doFetch = fetchImpl || ((u, opts) => geminiFetch(u, opts, proxyOptions));

  for (let attempt = 0; attempt < 2; attempt++) {
    const session = await fetchSessionParams(cookie, {
      force: force || attempt > 0,
      proxyOptions,
      signal,
      connectionId,
      log,
      fetchImpl,
    });
    if (session?.blocked) {
      return { error: session.error, status: session.status || 503, models: [] };
    }
    if (!session?.at) {
      return { error: "Gemini cookie expired or invalid (SNlM0e missing)", status: 401, models: [] };
    }

    const activeCookie = session.cookieString || cookie;
    const reqId = Math.floor(Math.random() * 90000) + 10000;
    const query = new URLSearchParams({
      rpcids: "otAQ7b",
      "source-path": "/app",
      bl: session.bl,
      ...(session.sid ? { "f.sid": session.sid } : {}),
      hl: "en",
      _reqid: String(reqId),
      rt: "c",
    });

    const form = new URLSearchParams();
    form.set("f.req", JSON.stringify([[["otAQ7b", "[]", null, "generic"]]]));
    if (session.at) form.set("at", session.at);

    const headers = {
      ...browserHeaders(activeCookie),
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
    };
    const sapisid = cookieValue(activeCookie, "SAPISID");
    if (sapisid) headers.Authorization = makeSapisidHash(Math.floor(Date.now() / 1000), sapisid);

    const res = await doFetch(`${BATCH_URL}?${query.toString()}`, {
      method: "POST",
      headers,
      body: form.toString(),
      signal: signal ?? AbortSignal.timeout(15_000),
    });

    applyResponseCookies(res, activeCookie, cacheKey, connectionId, log);

    if (attempt === 0 && (res.status === 400 || res.status === 401 || res.status === 403)) {
      continue;
    }
    if (!res.ok) {
      return { error: `otAQ7b returned HTTP ${res.status}`, status: res.status, models: [] };
    }

    const raw = await res.text();
    const list = parseGeminiModelsFromBatch(raw);
    if (!list.length) {
      return {
        models: [],
        warning: `Gemini otAQ7b returned no models (${diagnoseNoGeminiModels(raw)})`,
        email: session.email || undefined,
      };
    }

    const byId = Object.fromEntries(list.map((m) => [m.id, m]));
    setBoundedMap(catalogCache, cacheKey, { byId, list, expiresAt: Date.now() + CATALOG_TTL_MS }, MAX_CATALOG_CACHE);
    return { models: list, byId, email: session.email || undefined };
  }

  return { error: "Failed to fetch Gemini Web models", status: 502, models: [] };
}

const END_FRAME_RE = /\[\["e",\d+/;

async function readWithIdleTimeout(reader, timeoutMs, abortSignal) {
  if (abortSignal?.aborted) return { done: true, aborted: true };
  let timer = null;
  let onAbort = null;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ done: true, timedOut: true }), Math.max(100, timeoutMs));
        if (abortSignal) {
          onAbort = () => resolve({ done: true, aborted: true });
          abortSignal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (abortSignal && onAbort) abortSignal.removeEventListener("abort", onAbort);
  }
}

export async function readGeminiStream(res, externalSignal) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let chunks = 0;
  const t0 = Date.now();
  const HARD_MS = 150000;
  const IDLE_MS = 45000;
  let lastData = Date.now();
  let gotFirst = false;
  try {
    while (true) {
      if (externalSignal?.aborted) break;
      const elapsed = Date.now() - t0;
      if (elapsed >= HARD_MS) break;
      const waitMs = gotFirst && chunks > 1 ? Math.min(IDLE_MS, HARD_MS - elapsed) : HARD_MS - elapsed;
      const r = await readWithIdleTimeout(reader, waitMs, externalSignal);
      if (r.done) break;
      chunks++;
      lastData = Date.now();
      gotFirst = true;
      buf += decoder.decode(r.value, { stream: true });
      if (END_FRAME_RE.test(buf)) break;
    }
  } catch {
    // Return accumulated buffer on timeout/abort
  } finally {
    try { reader.cancel(); } catch {}
  }
  return buf;
}

function buildUsage(body, content, reasoning, calls) {
  const outputLen =
    (content ? content.length : 0) +
    (reasoning ? reasoning.length : 0) +
    (calls?.length ? JSON.stringify(calls).length : 0);
  const promptTokens = estimateInputTokens(body);
  const completionTokens = estimateOutputTokens(outputLen);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    estimated: true,
  };
}

/**
 * Compute the safe character boundary in frames.text that can be emitted
 * incrementally without leaking canned failure text prefixes, unclosed
 * internal code artifacts, or tool-call markers.
 */
function safeStreamPrefixLength(text, toolMode) {
  if (!text || mayBeGeminiFailureText(text)) return 0;
  let safeEnd = heldFromCodeArtifact(text);
  if (toolMode) safeEnd = Math.min(safeEnd, heldFromToolBridge(text));
  return safeEnd;
}

export class GeminiWebExecutor extends BaseExecutor {
  constructor() {
    super("gemini-web", { baseUrl: GEMINI_URL });
  }

  async testConnection(credentials) {
    try {
      const raw = credentials?.apiKey || credentials?.cookie || "";
      const cookie = normalizeGeminiCookieInput(raw);
      if (!cookie) return false;
      return parseCookies(cookie).some((p) => p.value.length > 0);
    } catch {
      return false;
    }
  }

  async execute({ model, body, stream, credentials, signal, log, proxyOptions = null, fetchImpl = null }) {
    const bodyObj = body || {};
    const rawCreds = credentials || {};
    const connectionId = rawCreds.connectionId || rawCreds.id || "";
    const rawCookie = normalizeGeminiCookieInput(rawCreds.apiKey || rawCreds.cookie || "");
    if (!rawCookie) {
      return {
        response: errorResponse(401, "Missing Gemini cookies (__Secure-1PSID)"),
        url: GEMINI_URL,
        headers: {},
        transformedBody: body,
      };
    }

    const doFetch = fetchImpl || ((u, opts) => geminiFetch(u, opts, proxyOptions));

    const cacheKey = cookieCacheKey(rawCookie, connectionId);
    let activeCookie = getFreshCookie(rawCookie, cacheKey);

    const cachedCat = catalogCache.get(cacheKey);
    const dynamicCatalog = cachedCat && cachedCat.expiresAt > Date.now() ? cachedCat.byId : null;
    const modelCfg = resolveGeminiWebModel(model || bodyObj.model, dynamicCatalog);
    const modelId = modelCfg.id;

    let prompt;
    let toolMode = false;
    let messages = Array.isArray(bodyObj.messages) ? [...bodyObj.messages] : [];
    if (messages.length === 0 && (typeof bodyObj.prompt === "string" || Array.isArray(bodyObj.prompt))) {
      const promptText = typeof bodyObj.prompt === "string" ? bodyObj.prompt : extractText(bodyObj.prompt);
      if (promptText.trim().length > 0) {
        messages = [{ role: "user", content: promptText }];
      }
    }

    try {
      let disableToolCalling = false;
      try {
        const { getSettings } = await import("@/lib/localDb.js");
        const settings = await getSettings();
        if (settings?.webCookieToolCalling?.["gemini-web"] === false) {
          disableToolCalling = true;
        }
      } catch {
        // fail-open
      }
      const built = buildPromptWithTools(messages, bodyObj, { disableToolCalling });
      prompt = built.prompt;
      toolMode = built.toolMode;
    } catch (err) {
      return {
        response: errorResponse(400, err instanceof Error ? err.message : "Invalid Gemini Web request"),
        url: GEMINI_URL,
        headers: {},
        transformedBody: body,
      };
    }

    const hasUser = messages.some(
      (m) => m.role === "user" && extractText(m.content).trim().length > 0
    );
    if (!prompt || !prompt.trim() || (!hasUser && messages.length === 0)) {
      return {
        response: errorResponse(400, "No user message found"),
        url: GEMINI_URL,
        headers: {},
        transformedBody: body,
      };
    }

    if (prompt.length > MAX_GEMINI_WEB_PROMPT) {
      return {
        response: errorResponse(
          413,
          `Prompt length (${prompt.length} chars) exceeds Gemini Web reliable limit (${MAX_GEMINI_WEB_PROMPT} chars). Compact context and retry.`,
          "context_length_exceeded"
        ),
        url: GEMINI_URL,
        headers: {},
        transformedBody: body,
      };
    }

    maybeBackgroundRotate(activeCookie, cacheKey, { proxyOptions, connectionId, log, fetchImpl });

    let session;
    try {
      session = await fetchSessionParams(activeCookie, {
        force: false,
        proxyOptions,
        signal,
        connectionId,
        log,
        fetchImpl,
      });
    } catch (err) {
      return {
        response: errorResponse(502, `Gemini session fetch failed: ${describeFetchError(err)}`),
        url: GEMINI_URL,
        headers: {},
        transformedBody: body,
      };
    }
    if (session?.blocked) {
      return {
        response: errorResponse(session.status || 503, session.error, "gemini_blocked"),
        url: GEMINI_URL,
        headers: {},
        transformedBody: body,
      };
    }
    if (!session?.at) {
      return {
        response: errorResponse(401, "Gemini cookie expired or invalid, re-copy __Secure-1PSID from gemini.google.com cookies"),
        url: GEMINI_URL,
        headers: {},
        transformedBody: body,
      };
    }
    activeCookie = session.cookieString || activeCookie;

    let isThinking = !!modelCfg.thinking;
    if (bodyObj.thinking?.type === "disabled" || bodyObj.reasoning_effort === "none") {
      isThinking = false;
    } else if (
      bodyObj.thinking?.type === "enabled" ||
      (typeof bodyObj.reasoning_effort === "string" && bodyObj.reasoning_effort !== "none") ||
      (typeof bodyObj.thinking_budget === "number" && bodyObj.thinking_budget > 0) ||
      (typeof bodyObj.budget_tokens === "number" && bodyObj.budget_tokens > 0)
    ) {
      isThinking = true;
    }

    const reqUuid = uuid4();
    const thinkVal = isThinking ? THINKING_EXTENDED : THINKING_NORMAL;
    const innerJson = buildInnerPayload(prompt, {
      mode: modelCfg.mode ?? 1,
      thinking: isThinking,
      uuid: reqUuid,
      temporaryChat: true,
      hexID: modelCfg.hexID,
    });
    const outerJson = JSON.stringify([null, innerJson]);

    const sendGenerate = async (sess, cookieStr) => {
      const hdrs = browserHeaders(cookieStr);
      const modelHeader = buildModelHeader(modelCfg.hexID, modelCfg.mode ?? 1, thinkVal, reqUuid);
      if (modelHeader) hdrs["x-goog-ext-525001261-jspb"] = modelHeader;
      hdrs["x-goog-ext-525005358-jspb"] = `["${uuid4()}",1]`;

      const sapisid = cookieValue(cookieStr, "SAPISID");
      if (sapisid) hdrs.Authorization = makeSapisidHash(Math.floor(Date.now() / 1000), sapisid);

      const reqId = Math.floor(Math.random() * 900000) + 100000;
      const params = new URLSearchParams({
        bl: sess.bl,
        ...(sess.sid ? { "f.sid": sess.sid } : {}),
        hl: "en",
        _reqid: String(reqId),
        rt: "c",
      });
      const form = new URLSearchParams();
      form.set("f.req", outerJson);
      if (sess.at) form.set("at", sess.at);

      return doFetch(`${STREAM_URL}?${params.toString()}`, {
        method: "POST",
        headers: {
          ...hdrs,
          "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        },
        body: form.toString(),
        signal: signal ?? undefined,
      });
    };

    let upstream;
    try {
      upstream = await sendGenerate(session, activeCookie);
    } catch (err) {
      return {
        response: errorResponse(502, `Gemini fetch failed: ${describeFetchError(err)}`),
        url: GEMINI_URL,
        headers: {},
        transformedBody: body,
      };
    }

    activeCookie = applyResponseCookies(upstream, activeCookie, cacheKey, connectionId, log);

    if (!upstream.ok && (upstream.status === 400 || upstream.status === 401 || upstream.status === 403)) {
      log?.warn?.("GEMINI-WEB", `Upstream HTTP ${upstream.status}, attempting session refresh`);
      try {
        if (upstream.status !== 400) {
          const rot = await rotateGeminiCookies(activeCookie, { proxyOptions, signal, connectionId, log, fetchImpl });
          if (rot.ok) activeCookie = rot.cookieString || activeCookie;
        }
        const freshSession = await fetchSessionParams(activeCookie, {
          force: true,
          proxyOptions,
          signal,
          connectionId,
          log,
          fetchImpl,
        });
        if (freshSession?.at) {
          session = freshSession;
          activeCookie = freshSession.cookieString || activeCookie;
          upstream = await sendGenerate(session, activeCookie);
          activeCookie = applyResponseCookies(upstream, activeCookie, cacheKey, connectionId, log);
        }
      } catch (retryErr) {
        log?.warn?.("GEMINI-WEB", `Session refresh retry failed: ${describeFetchError(retryErr)}`);
      }
    }

    if (!upstream.ok) {
      const errText = await upstream.text().catch(() => "");
      log?.error?.("GEMINI-WEB", `Upstream HTTP ${upstream.status}`);
      return {
        response: errorResponse(upstream.status, `Gemini error: ${errText.slice(0, 300)}`),
        url: GEMINI_URL,
        headers: {},
        transformedBody: body,
      };
    }

    if (stream) {
      return await this.handleStreamingResponse({
        upstream,
        modelId,
        toolMode,
        body,
        signal,
        log,
      });
    }

    const raw = await readGeminiStream(upstream, signal);
    const frames = new GeminiStreamFrames();
    frames.push(raw);
    frames.end();

    const outcome = frames.evaluateOutcome(modelId);
    if (!outcome.ok) {
      log?.error?.("GEMINI-WEB", `${outcome.code} (${raw.length} bytes) for ${modelId}: ${outcome.message}`);
      return {
        response: errorResponse(outcome.status, outcome.message, outcome.code),
        url: GEMINI_URL,
        headers: {},
        transformedBody: body,
      };
    }

    const parsed = toolMode ? parseToolCallReply(outcome.text, { multiple: true }) : { content: outcome.text, calls: [] };
    const content = parsed.content || "";
    const calls = parsed.calls || [];
    const calculatedUsage = buildUsage(body, content, outcome.reasoning, calls);

    const message = { role: "assistant", content: content || null };
    if (outcome.reasoning) message.reasoning_content = outcome.reasoning;
    if (calls.length) {
      message.tool_calls = calls.map((call) => ({
        id: `call_${call.name}_${Date.now().toString(36)}`,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
      }));
    }

    return {
      response: new Response(
        JSON.stringify({
          id: `chatcmpl-${Date.now()}`,
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: modelId,
          choices: [
            {
              index: 0,
              message,
              finish_reason: calls.length ? "tool_calls" : "stop",
            },
          ],
          usage: calculatedUsage,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      ),
      url: GEMINI_URL,
      headers: {},
      transformedBody: body,
      responseFormat: FORMATS.OPENAI,
    };
  }

  async handleStreamingResponse({ upstream, modelId, toolMode, body, signal, log }) {
    const encoder = new TextEncoder();
    const id = `chatcmpl-gwe-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);
    const base = { id, object: "chat.completion.chunk", created, model: modelId };

    const abortCtl = new AbortController();
    const combinedSignal = signal ? AbortSignal.any([signal, abortCtl.signal]) : abortCtl.signal;

    const frames = new GeminiStreamFrames();
    const pendingChunks = [];
    let controller = null;
    let streamClosed = false;
    let pumpDone = false;
    let begun = false;
    let earlyFailure = null;
    let resolveFirst;
    const firstReady = new Promise((r) => { resolveFirst = r; });

    const pushBytes = (bytes) => {
      if (streamClosed) return;
      if (controller) controller.enqueue(bytes);
      else pendingChunks.push(bytes);
    };

    const pushDelta = (delta, finishReason = null, usage = null) => {
      pushBytes(
        encoder.encode(
          `data: ${JSON.stringify({
            ...base,
            choices: [{ index: 0, delta, ...(finishReason ? { finish_reason: finishReason } : {}) }],
            ...(usage ? { usage } : {}),
          })}\n\n`
        )
      );
    };

    const markBegun = () => {
      if (!begun) {
        begun = true;
        resolveFirst();
      }
    };

    let shownReasoningLen = 0;
    let shownTextLen = 0;
    let sentRole = false;

    const flushProgress = () => {
      if (frames.reasoning.length > shownReasoningLen && frames.reasoning.startsWith(frames.reasoning.slice(0, shownReasoningLen))) {
        const deltaReasoning = frames.reasoning.slice(shownReasoningLen);
        if (deltaReasoning) {
          if (!sentRole) {
            pushDelta({ role: "assistant", content: "" });
            sentRole = true;
          }
          markBegun();
          pushDelta({ reasoning_content: deltaReasoning });
          shownReasoningLen = frames.reasoning.length;
        }
      }

      const safeEnd = safeStreamPrefixLength(frames.text, toolMode);
      if (safeEnd > shownTextLen) {
        const deltaText = frames.text.slice(shownTextLen, safeEnd);
        if (deltaText) {
          if (!sentRole) {
            pushDelta({ role: "assistant", content: "" });
            sentRole = true;
          }
          markBegun();
          pushDelta({ content: deltaText });
          shownTextLen = safeEnd;
        }
      }
    };

    (async () => {
      const reader = upstream.body?.getReader?.();
      const decoder = new TextDecoder();
      const t0 = Date.now();
      const HARD_MS = 150000;
      const IDLE_MS = 45000;
      let chunks = 0;
      let gotFirst = false;

      try {
        if (reader) {
          while (true) {
            if (combinedSignal.aborted) break;
            const elapsed = Date.now() - t0;
            if (elapsed >= HARD_MS) break;
            const waitMs = gotFirst && chunks > 1 ? Math.min(IDLE_MS, HARD_MS - elapsed) : HARD_MS - elapsed;
            const r = await readWithIdleTimeout(reader, waitMs, combinedSignal);
            if (r.done) break;
            chunks++;
            gotFirst = true;
            const textChunk = decoder.decode(r.value, { stream: true });
            if (frames.push(textChunk)) flushProgress();
            if (frames.done) break;
          }
        }
        const tail = decoder.decode();
        if (frames.push(tail) || frames.end()) flushProgress();

        const outcome = frames.evaluateOutcome(modelId);
        if (!outcome.ok) {
          log?.error?.("GEMINI-WEB", `${outcome.code} for ${modelId}: ${outcome.message}`);
          if (!begun) {
            earlyFailure = outcome;
            return;
          }
          if (!combinedSignal.aborted) {
            pushBytes(
              encoder.encode(
                `data: ${JSON.stringify({ error: { message: outcome.message, type: outcome.code, code: outcome.code } })}\n\n`
              )
            );
            pushBytes(encoder.encode("data: [DONE]\n\n"));
          }
          return;
        }

        const parsed = toolMode ? parseToolCallReply(outcome.text, { multiple: true }) : { content: outcome.text, calls: [] };
        const finalContent = parsed.content || "";
        const calls = parsed.calls || [];
        const calculatedUsage = buildUsage(body, finalContent, outcome.reasoning, calls);

        if (!sentRole) {
          pushDelta({ role: "assistant", content: "" });
          sentRole = true;
        }
        markBegun();

        if (outcome.reasoning && outcome.reasoning.length > shownReasoningLen) {
          const restReasoning = outcome.reasoning.slice(shownReasoningLen);
          if (restReasoning) pushDelta({ reasoning_content: restReasoning });
        }

        if (finalContent) {
          const emittedPrefix = frames.text.slice(0, shownTextLen);
          const remaining = shownTextLen > 0 && finalContent.startsWith(emittedPrefix)
            ? finalContent.slice(shownTextLen)
            : (shownTextLen === 0 ? finalContent : "");
          if (remaining) pushDelta({ content: remaining });
        }

        let sentCalls = false;
        if (calls.length) {
          sentCalls = emitToolCallChunks(
            (delta, finishReason) => pushDelta(delta, finishReason),
            () => {},
            calls
          );
        }

        if (!sentCalls) pushDelta({}, "stop", calculatedUsage);
        else pushDelta({}, null, calculatedUsage);
        pushBytes(encoder.encode("data: [DONE]\n\n"));
      } catch (err) {
        const msg = describeFetchError(err);
        if (!begun) {
          earlyFailure = { status: 502, code: "stream_error", message: `Gemini stream failed: ${msg}` };
        } else if (!combinedSignal.aborted) {
          pushBytes(
            encoder.encode(
              `data: ${JSON.stringify({ error: { message: msg, type: "stream_error" } })}\n\n`
            )
          );
          pushBytes(encoder.encode("data: [DONE]\n\n"));
        }
      } finally {
        pumpDone = true;
        if (reader) {
          try { await reader.cancel(); } catch {}
        }
        resolveFirst();
        if (controller && !streamClosed) {
          streamClosed = true;
          try { controller.close(); } catch {}
        }
      }
    })();

    await firstReady;

    if (earlyFailure && !begun) {
      return {
        response: errorResponse(earlyFailure.status, earlyFailure.message, earlyFailure.code),
        url: GEMINI_URL,
        headers: {},
        transformedBody: body,
      };
    }

    const readable = new ReadableStream({
      start(ctl) {
        controller = ctl;
        for (const chunkBytes of pendingChunks.splice(0)) ctl.enqueue(chunkBytes);
        if (pumpDone && !streamClosed) {
          streamClosed = true;
          try { ctl.close(); } catch {}
        }
      },
      cancel() {
        streamClosed = true;
        abortCtl.abort();
      },
    });

    return {
      response: new Response(readable, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      }),
      url: GEMINI_URL,
      headers: {},
      transformedBody: body,
      responseFormat: FORMATS.OPENAI,
    };
  }
}
