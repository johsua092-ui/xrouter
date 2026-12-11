// ChatGPT Web (cookie) executor.
//
// Combines XRouter's wreq-js Chrome 133 TLS impersonation pool & proxy routing
// with ChatGPT Web's HTTP protocol:
//   1. /api/auth/session exchange -> Bearer accessToken, NextAuth Set-Cookie rotation
//      persisted to SQLite (bounded caches), and plan/challenge diagnostics.
//   2. /backend-api/models live per-account catalog discovery.
//   3. /backend-api/sentinel/chat-requirements + SHA3-512 PoW solver (gAAAAAB...).
//   4. /backend-api/f/conversation delta_encoding:v1 incremental SSE streaming,
//      thoughts reasoning support, pre-200 failure detection, and webCookieToolBridge.

import { BaseExecutor } from "./base.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { createWreqSessionPool, wrapStreamWithErrorCleanup } from "../services/wreqSessionPool.js";
import { estimateInputTokens, estimateOutputTokens } from "../utils/usageTracking.js";
import { FORMATS } from "../translator/formats.js";
import {
  extractText,
  emitToolCallChunks,
  hasTools,
  heldFromToolBridge,
  parseToolCallReply,
} from "./webCookieToolBridge.js";
import {
  CHATGPT_CONVERSATION_URL,
  CHATGPT_SESSION_URL,
  MAX_CHATGPT_WEB_PROMPT,
  ChatGptStreamReader,
  buildChatGptApiHeaders,
  buildChatGptConversationBody,
  buildChatGptPrompt,
  cookieCacheKey,
  detectCloudflareChallenge,
  extractSetCookieHeaders,
  fetchChatGptWebModels as fetchModelsProtocol,
  fetchSentinelRequirements,
  mergeSetCookieHeaders,
  normalizeChatGptCredential,
  probeChatGptAccount as probeAccountProtocol,
  resolveChatGptModelSpec,
  solveChatGptPow,
} from "./chatgptWebProtocol.js";

export {
  CHATGPT_CONVERSATION_URL,
  CHATGPT_SESSION_URL,
  ChatGptStreamReader,
  buildChatGptPrompt,
  normalizeChatGptCredential,
  solveChatGptPow,
};

const SESSION_TTL_MS = 10 * 60 * 1000;
const COOKIE_JAR_TTL_MS = 30 * 60 * 1000;
const CATALOG_TTL_MS = 15 * 60 * 1000;
const CONVERSATION_TTL_MS = 6 * 3600 * 1000;

const MAX_SESSION_CACHE = 128;
const MAX_COOKIE_JAR = 128;
const MAX_CATALOG_CACHE = 64;
const MAX_CONVERSATION_CACHE = 128;

const MAX_TLS_SESSIONS = 16;
const TLS_IDLE_TTL_MS = 3 * 60 * 1000;
const TLS_SWEEP_INTERVAL_MS = 60 * 1000;

const sessionCache = new Map();
const cookieJarCache = new Map();
const catalogCache = new Map();
const conversationCache = new Map();
const inflightSessions = new Map();

function isRelayProxy(proxyUrl = "") {
  return /workers\.dev|vercel\.app|pages\.dev|deno\.dev/i.test(String(proxyUrl || ""));
}

const chatgptPool = createWreqSessionPool({
  namespace: "chatgpt-web",
  maxSessions: MAX_TLS_SESSIONS,
  idleTtlMs: TLS_IDLE_TTL_MS,
  sweepIntervalMs: TLS_SWEEP_INTERVAL_MS,
  buildSessionOptions: (proxyUrl) => {
    const opts = { profile: "chrome_133" };
    if (proxyUrl && !isRelayProxy(proxyUrl)) {
      opts.proxy = proxyUrl;
    }
    return opts;
  },
});

function setBoundedMap(map, key, value, maxEntries) {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
  map.set(key, value);
}

function pruneExpired(map, now = Date.now()) {
  for (const [k, v] of map) {
    if (v?.expiresAt && v.expiresAt <= now) map.delete(k);
  }
}

export const __test__ = {
  clearCaches: () => {
    sessionCache.clear();
    cookieJarCache.clear();
    catalogCache.clear();
    conversationCache.clear();
    inflightSessions.clear();
  },
  resetAllTlsSessions: () => chatgptPool.resetAll(),
  getCacheSizes: () => ({
    session: sessionCache.size,
    cookieJar: cookieJarCache.size,
    catalog: catalogCache.size,
    conversation: conversationCache.size,
    tls: chatgptPool.sessionCache.size,
  }),
};

function errorResponse(status, message, code = "upstream_error") {
  return new Response(
    JSON.stringify({ error: { message, type: code, code } }),
    { status, headers: { "Content-Type": "application/json" } }
  );
}

function describeFetchError(err) {
  if (!(err instanceof Error)) return "unknown";
  const detail = err.cause?.code || err.cause?.message;
  return detail ? `${err.message} (${detail})` : err.message;
}

function getEffectiveProxyUrl(proxyOptions) {
  if (!proxyOptions || proxyOptions.connectionProxyEnabled === false) return "";
  return String(proxyOptions.connectionProxyUrl || proxyOptions.url || "").trim();
}

function toResponseHeadersPreserveSetCookie(rawHeaders) {
  const out = new Headers();
  if (!rawHeaders) return out;
  if (typeof rawHeaders.getSetCookie === "function") {
    for (const cookieLine of rawHeaders.getSetCookie()) {
      if (cookieLine) out.append("set-cookie", cookieLine);
    }
  }
  rawHeaders.forEach?.((value, key) => {
    if (key.toLowerCase() === "set-cookie" && typeof rawHeaders.getSetCookie === "function") return;
    out.append(key, value);
  });
  return out;
}

/**
 * Perform HTTP request using Chrome 133 BoringSSL TLS impersonation when available,
 * falling open cleanly to proxyAwareFetch in tests or environments without wreq-js.
 */
export async function chatgptTlsFetch(
  url,
  init = {},
  { proxyOptions = null, fetchImpl = null, timeoutMs = 120_000 } = {}
) {
  if (typeof fetchImpl === "function") {
    return fetchImpl(url, init);
  }

  const proxyUrl = getEffectiveProxyUrl(proxyOptions);
  if (proxyOptions?.vercelRelayUrl || isRelayProxy(proxyUrl)) {
    return proxyAwareFetch(url, init, proxyOptions);
  }

  const cacheKey = proxyUrl || "direct";
  let entry;
  let session;
  try {
    ({ entry, session } = await chatgptPool.acquire(cacheKey, proxyUrl));
  } catch {
    return proxyAwareFetch(url, init, proxyOptions);
  }

  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    chatgptPool.release(entry);
  };

  const options = {
    method: init.method || "GET",
    headers: init.headers,
    redirect: "follow",
    timeout: timeoutMs,
  };
  if (init.body !== undefined) options.body = init.body;
  if (init.signal) options.signal = init.signal;

  try {
    const res = await session.fetch(url, options);
    if (res.status === 429) {
      chatgptPool.retire(cacheKey, entry);
    }
    const headers = toResponseHeadersPreserveSetCookie(res.headers);
    const nullBody = res.status === 204 || res.status === 205 || res.status === 304;
    if (nullBody) {
      await res.body?.cancel?.().catch(() => {});
      releaseOnce();
      return new Response(null, { status: res.status, statusText: res.statusText, headers });
    }
    const wrappedBody = wrapStreamWithErrorCleanup(
      res.body,
      () => chatgptPool.retire(cacheKey, entry),
      releaseOnce
    );
    return new Response(wrappedBody, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  } catch (err) {
    chatgptPool.retire(cacheKey, entry);
    releaseOnce();
    if (init.signal?.aborted) throw err;
    return proxyAwareFetch(url, init, proxyOptions);
  }
}

function getFreshCookie(cookieString, cacheKey) {
  const jar = cookieJarCache.get(cacheKey);
  if (!jar) return cookieString;
  if (jar.expiresAt <= Date.now()) {
    cookieJarCache.delete(cacheKey);
    return cookieString;
  }
  return jar.cookieString || cookieString;
}

function touchCookieJar(cacheKey, cookieString) {
  const now = Date.now();
  const prev = cookieJarCache.get(cacheKey);
  pruneExpired(cookieJarCache, now);
  setBoundedMap(
    cookieJarCache,
    cacheKey,
    {
      cookieString,
      lastPersistedHash: prev?.lastPersistedHash || "",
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
    log?.debug?.("CHATGPT-WEB", `Persisted rotated cookies for connection ${String(connectionId).slice(0, 8)}`);
  } catch {
    // No-op in unit tests or non-Next contexts
  }
}

function applyCookieUpdate(updatedCookie, cacheKey, connectionId, log) {
  if (!updatedCookie) return updatedCookie;
  touchCookieJar(cacheKey, updatedCookie);
  persistRotatedCookie(connectionId, updatedCookie, cacheKey, log).catch(() => {});
  return updatedCookie;
}

function applyResponseCookies(res, currentCookie, cacheKey, connectionId, log) {
  const setCookies = extractSetCookieHeaders(res?.headers);
  if (!setCookies.length || !currentCookie) return currentCookie;
  const merged = mergeSetCookieHeaders(currentCookie, setCookies);
  if (!merged.changed) return currentCookie;
  return applyCookieUpdate(merged.cookieString, cacheKey, connectionId, log);
}

export async function probeChatGptAccount(
  rawCredential,
  { proxyOptions = null, signal = null, connectionId = "", fetchImpl = null, log = null } = {}
) {
  const normalized = normalizeChatGptCredential(rawCredential);
  const cacheKey = cookieCacheKey(normalized.cookieString || normalized.accessToken || rawCredential, connectionId);
  const activeCookie = normalized.cookieString ? getFreshCookie(normalized.cookieString, cacheKey) : "";
  const effectiveInput = activeCookie || rawCredential;

  const result = await probeAccountProtocol(effectiveInput, {
    fetchFn: (url, opts) => chatgptTlsFetch(url, opts, { proxyOptions, fetchImpl }),
    signal,
    oaiDeviceId: normalized.oaiDeviceId,
  });

  if (result.valid && result.cookieString && result.changed) {
    applyCookieUpdate(result.cookieString, cacheKey, connectionId, log);
  }
  return result;
}

export async function ensureChatGptSession(
  rawCredential,
  { force = false, proxyOptions = null, signal = null, connectionId = "", fetchImpl = null, log = null } = {}
) {
  const normalized = normalizeChatGptCredential(rawCredential);
  const cacheKey = cookieCacheKey(normalized.cookieString || normalized.accessToken || rawCredential, connectionId);
  let activeCookie = normalized.cookieString ? getFreshCookie(normalized.cookieString, cacheKey) : "";

  const now = Date.now();
  if (!force) {
    const cached = sessionCache.get(cacheKey);
    if (cached && cached.expiresAt > now && cached.accessToken) {
      return {
        ...cached,
        cookieString: activeCookie || cached.cookieString,
        cacheKey,
      };
    }
    sessionCache.delete(cacheKey);
  } else {
    sessionCache.delete(cacheKey);
  }

  // If credential is a bare 3-part Bearer JWT without cookies, return immediately
  if (!activeCookie && normalized.accessToken) {
    return {
      valid: true,
      accessToken: normalized.accessToken,
      cookieString: "",
      oaiDeviceId: normalized.oaiDeviceId,
      planType: "",
      planLabel: "",
      isDelinquent: false,
      cacheKey,
      expiresAt: now + SESSION_TTL_MS,
    };
  }

  const inflightKey = `${cacheKey}:${force ? "1" : "0"}`;
  if (inflightSessions.has(inflightKey)) {
    return inflightSessions.get(inflightKey);
  }

  const work = (async () => {
    const probe = await probeChatGptAccount(activeCookie || rawCredential, {
      proxyOptions,
      signal,
      connectionId,
      fetchImpl,
      log,
    });
    if (!probe.valid) {
      return { ...probe, cacheKey };
    }
    const nextCookie = probe.cookieString || activeCookie;
    if (nextCookie) touchCookieJar(cacheKey, nextCookie);

    const record = {
      valid: true,
      accessToken: probe.accessToken,
      cookieString: nextCookie,
      oaiDeviceId: probe.oaiDeviceId || normalized.oaiDeviceId,
      planType: probe.planType || "",
      planLabel: probe.planLabel || "",
      isDelinquent: probe.isDelinquent === true,
      accountId: probe.accountId || "",
      email: probe.email || "",
      cacheKey,
      expiresAt: Date.now() + SESSION_TTL_MS,
    };
    pruneExpired(sessionCache);
    setBoundedMap(sessionCache, cacheKey, record, MAX_SESSION_CACHE);
    return record;
  })().finally(() => {
    inflightSessions.delete(inflightKey);
  });

  inflightSessions.set(inflightKey, work);
  return work;
}

export async function fetchChatGptWebModels(
  rawCredential,
  { force = false, proxyOptions = null, signal = null, connectionId = "", fetchImpl = null, log = null } = {}
) {
  const normalized = normalizeChatGptCredential(rawCredential);
  const cacheKey = cookieCacheKey(normalized.cookieString || normalized.accessToken || rawCredential, connectionId);
  const now = Date.now();

  if (!force) {
    const cached = catalogCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return { models: cached.models };
    }
    catalogCache.delete(cacheKey);
  }

  const session = await ensureChatGptSession(rawCredential, {
    force,
    proxyOptions,
    signal,
    connectionId,
    fetchImpl,
    log,
  });
  if (!session?.valid) {
    return {
      models: [],
      blocked: session?.blocked === true,
      status: session?.status || 401,
      error: session?.error || "ChatGPT Web session invalid",
    };
  }

  const res = await fetchModelsProtocol(session.cookieString || rawCredential, {
    fetchFn: (url, opts) => chatgptTlsFetch(url, opts, { proxyOptions, fetchImpl }),
    signal,
    accessToken: session.accessToken,
    oaiDeviceId: session.oaiDeviceId,
  });

  if (res.models?.length) {
    pruneExpired(catalogCache, now);
    setBoundedMap(catalogCache, cacheKey, { models: res.models, expiresAt: now + CATALOG_TTL_MS }, MAX_CATALOG_CACHE);
  }
  return res;
}

function buildUsage(body, content, reasoning, calls = []) {
  const promptTokens = estimateInputTokens(body);
  const callText = calls.map((c) => `${c.name}${JSON.stringify(c.arguments ?? {})}`).join(" ");
  const completionTokens = estimateOutputTokens(
    `${reasoning || ""}${content || ""}${callText}`
  );
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
}

function safeStreamPrefixLength(text, toolMode) {
  if (!toolMode) return String(text || "").length;
  return heldFromToolBridge(text);
}

async function readWithIdleTimeout(reader, ms, signal) {
  let timer = null;
  let onAbort = null;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Stream chunk timeout (${ms}ms)`)), ms);
        if (signal) {
          onAbort = () => reject(new Error("Stream aborted"));
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export class ChatGptWebExecutor extends BaseExecutor {
  constructor() {
    super("chatgpt-web");
  }

  async execute({
    model,
    body,
    stream,
    credentials,
    signal,
    log,
    proxyOptions = null,
    fetchImpl = null,
  }) {
    const rawCred = credentials?.apiKey || credentials?.cookie || credentials?.accessToken || "";
    const normalized = normalizeChatGptCredential(rawCred);
    if (!normalized.cookieString && !normalized.accessToken) {
      return {
        response: errorResponse(
          401,
          "Missing ChatGPT Web cookie (__Secure-next-auth.session-token) or session token",
          "missing_credential"
        ),
        url: CHATGPT_CONVERSATION_URL,
        headers: {},
        transformedBody: body,
      };
    }

    const bodyObj = body || {};
    const connectionId = String(credentials?.connectionId || credentials?.id || "");
    const modelSpec = resolveChatGptModelSpec(model, bodyObj);
    const modelId = modelSpec.requestedModel;

    let messages = Array.isArray(bodyObj.messages) ? [...bodyObj.messages] : [];
    if (messages.length === 0 && (typeof bodyObj.prompt === "string" || Array.isArray(bodyObj.prompt))) {
      const promptText = typeof bodyObj.prompt === "string" ? bodyObj.prompt : extractText(bodyObj.prompt);
      if (promptText.trim()) messages = [{ role: "user", content: promptText }];
    }

    let disableToolCalling = false;
    try {
      const { getSettings } = await import("@/lib/localDb.js");
      const settings = await getSettings();
      if (settings?.webCookieToolCalling?.["chatgpt-web"] === false) {
        disableToolCalling = true;
      }
    } catch {
      // fail-open
    }

    const persistSession = Boolean(
      bodyObj.persistSession ?? credentials?.providerSpecificData?.persistSession
    );
    const cacheKey = cookieCacheKey(normalized.cookieString || normalized.accessToken || rawCred, connectionId);
    const sessionScope = String(
      bodyObj.conversationId ||
        bodyObj.sessionId ||
        bodyObj.user ||
        credentials?.sessionId ||
        "default"
    );
    const convCacheKey = `${cacheKey}:${modelId}:${sessionScope}`;

    let cachedConv = null;
    let deltaMessages = messages;
    if (persistSession && !hasTools(bodyObj)) {
      pruneExpired(conversationCache);
      const existing = conversationCache.get(convCacheKey);
      if (
        existing &&
        existing.expiresAt > Date.now() &&
        existing.conversationId &&
        existing.parentMessageId &&
        messages.length > existing.historyLen &&
        existing.lastUserSig === JSON.stringify(messages[existing.historyLen - 2]?.content ?? "")
      ) {
        cachedConv = existing;
        deltaMessages = messages.slice(existing.historyLen);
      }
    }

    const built = buildChatGptPrompt(deltaMessages, bodyObj, { disableToolCalling });
    const prompt = built.prompt;
    const toolMode = built.toolMode;

    if (!prompt || !prompt.trim()) {
      return {
        response: errorResponse(400, "No user message found", "invalid_request"),
        url: CHATGPT_CONVERSATION_URL,
        headers: {},
        transformedBody: body,
      };
    }

    if (prompt.length > MAX_CHATGPT_WEB_PROMPT) {
      return {
        response: errorResponse(
          413,
          `Prompt length (${prompt.length} chars) exceeds ChatGPT Web limit (${MAX_CHATGPT_WEB_PROMPT} chars). Compact context and retry.`,
          "context_length_exceeded"
        ),
        url: CHATGPT_CONVERSATION_URL,
        headers: {},
        transformedBody: body,
      };
    }

    const fetchFn = (url, opts) => chatgptTlsFetch(url, opts, { proxyOptions, fetchImpl });

    let session;
    try {
      session = await ensureChatGptSession(rawCred, {
        force: false,
        proxyOptions,
        signal,
        connectionId,
        fetchImpl,
        log,
      });
    } catch (err) {
      return {
        response: errorResponse(502, `ChatGPT session failed: ${describeFetchError(err)}`, "session_error"),
        url: CHATGPT_SESSION_URL,
        headers: {},
        transformedBody: body,
      };
    }

    if (!session?.valid) {
      return {
        response: errorResponse(session?.status || 401, session?.error || "ChatGPT Web session invalid", session?.code || "expired"),
        url: CHATGPT_SESSION_URL,
        headers: {},
        transformedBody: body,
      };
    }

    const sendTurn = async (activeSession) => {
      const sentinel = await fetchSentinelRequirements({
        cookieString: activeSession.cookieString,
        accessToken: activeSession.accessToken,
        oaiDeviceId: activeSession.oaiDeviceId,
        fetchFn,
        signal,
      });

      let updatedCookie = sentinel.cookieString || activeSession.cookieString;
      if (sentinel.changed && updatedCookie) {
        updatedCookie = applyCookieUpdate(updatedCookie, cacheKey, connectionId, log);
      }

      if (!sentinel.ok) {
        return { ok: false, stage: "sentinel", ...sentinel, cookieString: updatedCookie };
      }

      const { payload } = buildChatGptConversationBody({
        modelSpec,
        prompt,
        parentMessageId: cachedConv?.parentMessageId || "",
        conversationId: cachedConv?.conversationId || "",
        persistSession,
      });

      const hdrs = buildChatGptApiHeaders({
        cookieString: updatedCookie,
        accessToken: activeSession.accessToken,
        oaiDeviceId: activeSession.oaiDeviceId,
        sentinelToken: sentinel.sentinelToken,
        powToken: sentinel.powToken,
        acceptSse: true,
      });

      const upstream = await fetchFn(CHATGPT_CONVERSATION_URL, {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify(payload),
        signal: signal ?? undefined,
      });

      updatedCookie = applyResponseCookies(upstream, updatedCookie, cacheKey, connectionId, log);
      return { ok: true, upstream, payload, headers: hdrs, cookieString: updatedCookie };
    };

    let attempt;
    try {
      attempt = await sendTurn(session);
    } catch (err) {
      return {
        response: errorResponse(502, `ChatGPT request failed: ${describeFetchError(err)}`, "upstream_error"),
        url: CHATGPT_CONVERSATION_URL,
        headers: {},
        transformedBody: body,
      };
    }

    // Retry once on non-Cloudflare 401/403 (accessToken expired mid-cache)
    const needsRetry =
      (!attempt.ok && !attempt.blocked && (attempt.status === 401 || attempt.status === 403)) ||
      (attempt.ok && (attempt.upstream.status === 401 || attempt.upstream.status === 403));

    if (needsRetry && session.cookieString) {
      if (attempt.ok && attempt.upstream) {
        const errBody = await attempt.upstream.text().catch(() => "");
        const cf = detectCloudflareChallenge(attempt.upstream.status, attempt.upstream.headers, errBody);
        if (cf) {
          return {
            response: errorResponse(cf.status, cf.message, cf.code),
            url: CHATGPT_CONVERSATION_URL,
            headers: {},
            transformedBody: body,
          };
        }
      }

      log?.warn?.("CHATGPT-WEB", "Access token or session rejected, forcing /api/auth/session refresh");
      try {
        const freshSession = await ensureChatGptSession(attempt.cookieString || rawCred, {
          force: true,
          proxyOptions,
          signal,
          connectionId,
          fetchImpl,
          log,
        });
        if (freshSession?.valid) {
          session = freshSession;
          attempt = await sendTurn(freshSession);
        }
      } catch (retryErr) {
        log?.warn?.("CHATGPT-WEB", `Session retry failed: ${describeFetchError(retryErr)}`);
      }
    }

    if (!attempt.ok) {
      return {
        response: errorResponse(
          attempt.status || 502,
          attempt.error || "ChatGPT Sentinel request failed",
          attempt.code || "sentinel_error"
        ),
        url: CHATGPT_CONVERSATION_URL,
        headers: {},
        transformedBody: body,
      };
    }

    const { upstream, payload } = attempt;
    if (!upstream.ok) {
      const errText = await upstream.text().catch(() => "");
      const cf = detectCloudflareChallenge(upstream.status, upstream.headers, errText);
      if (cf) {
        return {
          response: errorResponse(cf.status, cf.message, cf.code),
          url: CHATGPT_CONVERSATION_URL,
          headers: {},
          transformedBody: payload,
        };
      }
      log?.error?.("CHATGPT-WEB", `Upstream HTTP ${upstream.status}: ${errText.slice(0, 200)}`);
      return {
        response: errorResponse(
          upstream.status,
          `ChatGPT Web upstream HTTP ${upstream.status}: ${errText.slice(0, 300)}`,
          upstream.status === 401 || upstream.status === 403
            ? "expired"
            : upstream.status === 429
              ? "rate_limited"
              : "upstream_error"
        ),
        url: CHATGPT_CONVERSATION_URL,
        headers: {},
        transformedBody: payload,
      };
    }

    const saveConvIfNeeded = (outcome) => {
      if (!persistSession || !outcome?.conversationId || !outcome?.assistantMessageId) return;
      pruneExpired(conversationCache);
      setBoundedMap(
        conversationCache,
        convCacheKey,
        {
          conversationId: outcome.conversationId,
          parentMessageId: outcome.assistantMessageId,
          historyLen: messages.length + 1,
          lastUserSig: JSON.stringify(messages[messages.length - 1]?.content ?? ""),
          expiresAt: Date.now() + CONVERSATION_TTL_MS,
        },
        MAX_CONVERSATION_CACHE
      );
    };

    if (stream) {
      return await this.handleStreamingResponse({
        upstream,
        modelId,
        toolMode,
        body,
        transformedPayload: payload,
        signal,
        log,
        onComplete: saveConvIfNeeded,
      });
    }

    const raw = await upstream.text();
    const reader = new ChatGptStreamReader();
    reader.push(raw);
    reader.end();

    const outcome = reader.evaluateOutcome(modelId);
    if (!outcome.ok) {
      log?.error?.("CHATGPT-WEB", `${outcome.code} for ${modelId}: ${outcome.message}`);
      return {
        response: errorResponse(outcome.status, outcome.message, outcome.code),
        url: CHATGPT_CONVERSATION_URL,
        headers: {},
        transformedBody: payload,
      };
    }

    saveConvIfNeeded(outcome);

    const parsed = toolMode
      ? parseToolCallReply(outcome.text, { multiple: true })
      : { content: outcome.text, calls: [] };
    const content = parsed.content || "";
    const calls = parsed.calls || [];
    const usage = buildUsage(body, content, outcome.reasoning, calls);

    const message = { role: "assistant", content: content || null };
    if (outcome.reasoning) message.reasoning_content = outcome.reasoning;
    if (calls.length) {
      message.tool_calls = calls.map((call, i) => ({
        id: `call_${call.name}_${Date.now().toString(36)}_${i}`,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
      }));
    }

    return {
      response: new Response(
        JSON.stringify({
          id: `chatcmpl-cgw-${Date.now()}`,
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
          usage,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      ),
      url: CHATGPT_CONVERSATION_URL,
      headers: {},
      transformedBody: payload,
      responseFormat: FORMATS.OPENAI,
    };
  }

  async handleStreamingResponse({
    upstream,
    modelId,
    toolMode,
    body,
    transformedPayload,
    signal,
    log,
    onComplete,
  }) {
    const encoder = new TextEncoder();
    const id = `chatcmpl-cgw-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);
    const base = { id, object: "chat.completion.chunk", created, model: modelId };

    const abortCtl = new AbortController();
    const combinedSignal = signal ? AbortSignal.any([signal, abortCtl.signal]) : abortCtl.signal;

    const frames = new ChatGptStreamReader();
    const pendingChunks = [];
    let controller = null;
    let streamClosed = false;
    let pumpDone = false;
    let begun = false;
    let earlyFailure = null;
    let resolveFirst;
    const firstReady = new Promise((r) => {
      resolveFirst = r;
    });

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
      if (frames.reasoning.length > shownReasoningLen) {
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
      const HARD_MS = 180_000;
      const IDLE_MS = 45_000;
      const t0 = Date.now();
      let chunks = 0;

      try {
        if (reader) {
          while (true) {
            if (combinedSignal.aborted) break;
            const elapsed = Date.now() - t0;
            if (elapsed >= HARD_MS) break;
            const waitMs = chunks > 0 ? Math.min(IDLE_MS, HARD_MS - elapsed) : HARD_MS - elapsed;
            const r = await readWithIdleTimeout(reader, waitMs, combinedSignal);
            if (r.done) break;
            chunks++;
            const chunkText = decoder.decode(r.value, { stream: true });
            if (frames.push(chunkText)) flushProgress();
            if (frames.complete || frames.upstreamError) break;
          }
        }
        const tail = decoder.decode();
        if (frames.push(tail) || frames.end()) flushProgress();

        const outcome = frames.evaluateOutcome(modelId);
        if (!outcome.ok) {
          log?.error?.("CHATGPT-WEB", `${outcome.code} for ${modelId}: ${outcome.message}`);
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

        onComplete?.(outcome);

        const parsed = toolMode
          ? parseToolCallReply(outcome.text, { multiple: true })
          : { content: outcome.text, calls: [] };
        const finalContent = parsed.content || "";
        const calls = parsed.calls || [];
        const usage = buildUsage(body, finalContent, outcome.reasoning, calls);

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
          const remaining =
            shownTextLen > 0 && finalContent.startsWith(emittedPrefix)
              ? finalContent.slice(shownTextLen)
              : shownTextLen === 0
                ? finalContent
                : "";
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

        if (!sentCalls) pushDelta({}, "stop", usage);
        else pushDelta({}, null, usage);
        pushBytes(encoder.encode("data: [DONE]\n\n"));
      } catch (err) {
        const msg = describeFetchError(err);
        if (!begun) {
          earlyFailure = { status: 502, code: "stream_error", message: `ChatGPT Web stream failed: ${msg}` };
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
          try {
            await reader.cancel();
          } catch {}
        }
        resolveFirst();
        if (controller && !streamClosed) {
          streamClosed = true;
          try {
            controller.close();
          } catch {}
        }
      }
    })();

    await firstReady;

    if (earlyFailure && !begun) {
      return {
        response: errorResponse(earlyFailure.status, earlyFailure.message, earlyFailure.code),
        url: CHATGPT_CONVERSATION_URL,
        headers: {},
        transformedBody: transformedPayload,
      };
    }

    const readable = new ReadableStream({
      start(ctl) {
        controller = ctl;
        for (const chunkBytes of pendingChunks.splice(0)) ctl.enqueue(chunkBytes);
        if (pumpDone && !streamClosed) {
          streamClosed = true;
          try {
            ctl.close();
          } catch {}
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
      url: CHATGPT_CONVERSATION_URL,
      headers: {},
      transformedBody: transformedPayload,
      responseFormat: FORMATS.OPENAI,
    };
  }
}

export default ChatGptWebExecutor;
