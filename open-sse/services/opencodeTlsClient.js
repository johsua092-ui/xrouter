// Hardened TLS-impersonating HTTP client for OpenCode AI free tier.
// Combines Chrome 133+ Post-Quantum TLS 1.3 with BoringSSL / Bun cipher suite
// via wreq-js, with proxy awareness and native fetch fail-open resilience.

import {
  createWreqSessionPool,
  wrapStreamWithErrorCleanup,
} from "./wreqSessionPool.js";

// BoringSSL/Chrome-family cipher list the upstream accepts, in the order Bun sends it.
const OPENCODE_CIPHER_LIST = [
  "TLS_AES_128_GCM_SHA256",
  "TLS_AES_256_GCM_SHA384",
  "TLS_CHACHA20_POLY1305_SHA256",
  "ECDHE-ECDSA-AES128-GCM-SHA256",
  "ECDHE-RSA-AES128-GCM-SHA256",
  "ECDHE-ECDSA-AES256-GCM-SHA384",
  "ECDHE-RSA-AES256-GCM-SHA384",
  "ECDHE-ECDSA-CHACHA20-POLY1305",
  "ECDHE-RSA-CHACHA20-POLY1305",
  "ECDHE-ECDSA-AES128-SHA",
  "ECDHE-RSA-AES128-SHA",
  "ECDHE-ECDSA-AES256-SHA",
  "ECDHE-RSA-AES256-SHA",
  "AES128-GCM-SHA256",
  "AES256-GCM-SHA384",
  "AES128-SHA",
  "AES256-SHA",
].join(":");

const DEFAULT_TIMEOUT_MS = 120000;
const MAX_TLS_SESSIONS = 16;
const SESSION_IDLE_TTL_MS = 3 * 60 * 1000;
const SESSION_SWEEP_INTERVAL_MS = 60 * 1000;

export class OpencodeTlsUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = "OpencodeTlsUnavailableError";
  }
}

/** Accept both "host:port" and a full URL; the cache key is always the normalized form. */
function normalizeProxyUrl(proxyUrl = "") {
  const trimmed = proxyUrl ? String(proxyUrl).trim() : "";
  if (trimmed && !/^[a-zA-Z0-9+.-]+:\/\//.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return trimmed;
}

/** The session-cache key for a proxy. One definition, so every delete hits the right entry. */
function sessionKeyFor(proxyUrl = "") {
  return normalizeProxyUrl(proxyUrl) || "direct";
}

function isRelayProxy(proxyUrl = "") {
  return /workers\.dev|vercel\.app|pages\.dev|deno\.dev/i.test(proxyUrl);
}

const opencodePool = createWreqSessionPool({
  namespace: "opencode",
  maxSessions: MAX_TLS_SESSIONS,
  idleTtlMs: SESSION_IDLE_TTL_MS,
  sweepIntervalMs: SESSION_SWEEP_INTERVAL_MS,
  buildSessionOptions: (normalizedProxy) => {
    const opts = {
      profile: "chrome_133",
      emulation: {
        tlsOptions: { cipherList: OPENCODE_CIPHER_LIST },
      },
    };
    if (normalizedProxy && !isRelayProxy(normalizedProxy)) {
      opts.proxy = normalizedProxy;
    }
    return opts;
  },
});

const sessionCache = opencodePool.sessionCache;

/** Close and drop every session except `keepKey`, oldest-first (Map is ordered). */
function evictTlsSessionsOverCap(keepKey) {
  while (sessionCache.size > MAX_TLS_SESSIONS) {
    let victimKey = null;
    for (const key of sessionCache.keys()) {
      if (key !== keepKey) {
        victimKey = key;
        break;
      }
    }
    if (victimKey === null) break;
    const victim = sessionCache.get(victimKey);
    sessionCache.delete(victimKey);
    if (victim) {
      victim.pendingClose = true;
      if ((victim.activeCount || 0) <= 0) {
        victim.closed = true;
        victim.promise?.then((s) => s?.close?.()).catch(() => {});
      }
    }
  }
}

async function getSession(proxyUrl = "") {
  const normalizedProxy = normalizeProxyUrl(proxyUrl);
  const cacheKey = sessionKeyFor(proxyUrl);
  const now = Date.now();
  const hit = sessionCache.get(cacheKey);
  if (hit) {
    if ((hit.activeCount || 0) <= 0 && now - (hit.lastUsedAt || 0) >= SESSION_IDLE_TTL_MS) {
      opencodePool.retire(cacheKey, hit);
    } else {
      // Refresh LRU position so a hot proxy is not evicted ahead of a cold one.
      sessionCache.delete(cacheKey);
      sessionCache.set(cacheKey, hit);
      hit.lastUsedAt = now;
      hit.activeCount = (hit.activeCount || 0) + 1;
      const session = await hit.promise;
      return { cacheKey, entry: hit, session };
    }
  }

  const entry = opencodePool.createEntry(cacheKey, normalizedProxy);
  evictTlsSessionsOverCap(cacheKey);
  try {
    const session = await entry.promise;
    return { cacheKey, entry, session };
  } catch (err) {
    opencodePool.release(entry);
    throw err;
  }
}

export function sweepIdleOpencodeTlsSessions(now = Date.now(), idleTtlMs = SESSION_IDLE_TTL_MS) {
  return opencodePool.sweepIdle(now, idleTtlMs);
}

export function resetOpencodeTlsSession() {
  opencodePool.resetAll();
}

/**
 * Fetch through the impersonated-TLS session. Returns a native Response so
 * downstream `.body` / `.text()` / `.json()` consumers keep working unchanged.
 */
export async function opencodeTlsFetch(url, init = {}, { signal, timeoutMs = DEFAULT_TIMEOUT_MS, proxy, proxyUrl: proxyUrlOpt, onStreamError } = {}) {
  const proxyUrl = proxy || proxyUrlOpt || init.proxy || "";
  let cacheKey;
  let entry;
  let session;

  try {
    ({ cacheKey, entry, session } = await getSession(proxyUrl));
  } catch (error) {
    // Fail-open to native fetch if wreq-js is uninstalled or broken
    console.warn(`[OpenCodeTLS] wreq-js unavailable (${error?.message || error}), failing open to native fetch`);
    return fetch(url, {
      method: init.method || "GET",
      headers: init.headers,
      body: init.body,
      signal,
    });
  }

  let released = false;
  const releaseOnce = () => {
    if (released) return;
    released = true;
    opencodePool.release(entry);
  };

  const options = {
    method: init.method || "GET",
    headers: init.headers,
    redirect: "follow",
    timeout: timeoutMs,
  };
  if (init.body !== undefined) options.body = init.body;
  if (signal) options.signal = signal;

  try {
    const res = await session.fetch(url, options);
    if (res.status === 429) {
      opencodePool.retire(cacheKey, entry);
    }
    const headers = {};
    res.headers?.forEach?.((value, key) => {
      headers[key] = value;
    });
    const wrappedBody = wrapStreamWithErrorCleanup(
      res.body,
      (streamErr) => {
        opencodePool.retire(cacheKey, entry);
        onStreamError?.(streamErr);
      },
      releaseOnce
    );
    return new Response(wrappedBody, { status: res.status, statusText: res.statusText, headers });
  } catch (fetchErr) {
    opencodePool.retire(cacheKey, entry);
    releaseOnce();
    console.warn(`[OpenCodeTLS] Session fetch failed (${fetchErr.message})`);

    // Strict proxy mode: if a proxy was requested and failed, propagate the error so the router
    // can rotate accounts/proxies rather than silently exposing the direct VPS IP
    if (proxyUrl) {
      throw fetchErr;
    }

    return fetch(url, {
      method: init.method || "GET",
      headers: init.headers,
      body: init.body,
      signal,
    });
  }
}

export const __test__ = {
  OPENCODE_CIPHER_LIST,
  MAX_TLS_SESSIONS,
  SESSION_IDLE_TTL_MS,
  getSessionCacheSize: () => opencodePool.sessionCache.size,
  sweepIdleOpencodeTlsSessions,
  clearAllSessions: () => opencodePool.resetAll(),
};
