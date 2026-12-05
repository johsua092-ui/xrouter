// TLS-impersonating HTTP client for Kilo Free (kilo-free / kf) via wreq-js.
// Combines Chrome 133 BoringSSL TLS impersonation with strict proxy awareness,
// fail-fast proxy connect timeout, and stream error cleanup.

import { loadRuntimeDep } from "./lazyRuntime.js";

const DEFAULT_TIMEOUT_MS = 120000;
const PROXY_CONNECT_TIMEOUT_MS = 12000;
const MAX_TLS_SESSIONS = 64;
const sessionCache = new Map();

let cachedWreq = null;

function isValidWreq(mod) {
  return mod && (typeof mod.createSession === "function" || typeof mod.default?.createSession === "function");
}

function normalizeWreq(mod) {
  if (!mod) return null;
  return typeof mod.createSession === "function" ? mod : mod.default;
}

async function getWreqModule() {
  if (cachedWreq) return cachedWreq;

  if (typeof globalThis !== "undefined" && isValidWreq(globalThis.__xrouter_wreq__)) {
    cachedWreq = normalizeWreq(globalThis.__xrouter_wreq__);
    return cachedWreq;
  }

  try {
    const mod = await loadRuntimeDep("wreq-js");
    if (isValidWreq(mod)) {
      cachedWreq = normalizeWreq(mod);
      return cachedWreq;
    }
  } catch {}

  throw new Error("wreq-js runtime unavailable");
}

function normalizeProxyUrl(proxyUrl = "") {
  return typeof proxyUrl === "string" ? proxyUrl.trim() : "";
}

function isRelayProxy(proxyUrl = "") {
  return /workers\.dev|vercel\.app|pages\.dev|deno\.dev/i.test(proxyUrl);
}

function sessionKeyFor(proxyUrl = "") {
  const normalized = normalizeProxyUrl(proxyUrl);
  return !normalized || isRelayProxy(normalized) ? "direct" : normalized;
}

function evictTlsSessionsOverCap(justInsertedKey) {
  while (sessionCache.size > MAX_TLS_SESSIONS) {
    let victimKey = null;
    for (const k of sessionCache.keys()) {
      if (k !== justInsertedKey) {
        victimKey = k;
        break;
      }
    }
    if (victimKey === null) break;
    const promise = sessionCache.get(victimKey);
    sessionCache.delete(victimKey);
    promise?.then((s) => s?.close?.()).catch(() => {});
  }
}

async function getSession(proxyUrl = "") {
  const normalizedProxy = normalizeProxyUrl(proxyUrl);
  const cacheKey = sessionKeyFor(normalizedProxy);
  if (sessionCache.has(cacheKey)) {
    const hit = sessionCache.get(cacheKey);
    sessionCache.delete(cacheKey);
    sessionCache.set(cacheKey, hit);
    return hit;
  }

  const promise = (async () => {
    const wreq = await getWreqModule();
    if (!wreq || typeof wreq.createSession !== "function") {
      throw new Error("wreq-js runtime missing createSession");
    }

    const sessionOpts = {
      profile: "chrome_133",
    };

    if (normalizedProxy && !isRelayProxy(normalizedProxy)) {
      sessionOpts.proxy = normalizedProxy;
    }

    return await wreq.createSession(sessionOpts);
  })().catch((err) => {
    sessionCache.delete(cacheKey);
    throw err;
  });

  sessionCache.set(cacheKey, promise);
  evictTlsSessionsOverCap(cacheKey);
  return promise;
}

/**
 * Pull-based stream wrapper with zero extra buffering that triggers cleanup on mid-stream errors
 * (e.g. broken pipe) and properly forwards downstream cancellation.
 */
function wrapStreamWithErrorCleanup(body, onStreamError) {
  if (!body || typeof body.getReader !== "function" || typeof onStreamError !== "function") {
    return body;
  }
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          try { reader.releaseLock(); } catch {}
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        try { reader.releaseLock(); } catch {}
        try { onStreamError(err); } catch {}
        controller.error(err);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } catch {}
      try { reader.releaseLock(); } catch {}
    },
  });
}

/**
 * Fetch through Chrome 133 BoringSSL TLS session (wreq-js).
 * When `proxy` is specified, enforces a 12s connect/headers timeout and propagates errors
 * so the caller can rotate proxies instead of falling back to the host IP.
 */
export async function kiloTlsFetch(
  url,
  init = {},
  { signal, timeoutMs = DEFAULT_TIMEOUT_MS, connectTimeoutMs = PROXY_CONNECT_TIMEOUT_MS, proxy, onStreamError } = {}
) {
  const proxyUrl = normalizeProxyUrl(proxy || init.proxy || "");
  const cacheKey = sessionKeyFor(proxyUrl);
  let session;

  try {
    session = await getSession(proxyUrl);
  } catch (error) {
    if (proxyUrl) {
      throw error;
    }
    console.warn(`[KiloTLS] wreq-js unavailable (${error?.message || error}), failing open to native fetch`);
    return fetch(url, {
      method: init.method || "GET",
      headers: init.headers,
      body: init.body,
      signal,
    });
  }

  const connectCtrl = proxyUrl && connectTimeoutMs > 0 ? new AbortController() : null;
  const connectTimer = connectCtrl
    ? setTimeout(() => connectCtrl.abort(new Error(`Proxy connect timeout (${connectTimeoutMs}ms)`)), connectTimeoutMs)
    : null;

  let mergedSignal = signal || undefined;
  if (connectCtrl) {
    mergedSignal = signal ? AbortSignal.any([signal, connectCtrl.signal]) : connectCtrl.signal;
  }

  const options = {
    method: init.method || "GET",
    headers: init.headers,
    redirect: "follow",
    timeout: timeoutMs,
  };
  if (init.body !== undefined) options.body = init.body;
  if (mergedSignal) options.signal = mergedSignal;

  try {
    const res = await session.fetch(url, options);
    if (connectTimer) clearTimeout(connectTimer);
    if (res.status === 429) {
      sessionCache.delete(cacheKey);
    }
    const headers = {};
    res.headers?.forEach?.((value, key) => {
      headers[key] = value;
    });
    const wrappedBody = wrapStreamWithErrorCleanup(res.body, (streamErr) => {
      sessionCache.delete(cacheKey);
      onStreamError?.(streamErr);
    });
    return new Response(wrappedBody, { status: res.status, statusText: res.statusText, headers });
  } catch (fetchErr) {
    if (connectTimer) clearTimeout(connectTimer);
    sessionCache.delete(cacheKey);
    if (proxyUrl) {
      if (connectCtrl?.signal.aborted && !signal?.aborted) {
        throw new Error(`Proxy connect/headers timeout (${connectTimeoutMs}ms)`);
      }
      throw fetchErr;
    }
    console.warn(`[KiloTLS] Session fetch failed (${fetchErr.message}), falling back to native fetch`);
    return fetch(url, {
      method: init.method || "GET",
      headers: init.headers,
      body: init.body,
      signal,
    });
  }
}
