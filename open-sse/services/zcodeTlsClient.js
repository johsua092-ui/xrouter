// Hardened TLS-impersonating HTTP client for ZCode start-plan.
// Emulates Chrome 133 BoringSSL / Post-Quantum TLS 1.3 ClientHello via wreq-js,
// matching the Ciii-ATM/zcode-gateway and desktop Electron signature with proxy awareness.

import {
  createWreqSessionPool,
  wrapStreamWithErrorCleanup,
} from "./wreqSessionPool.js";

const MAX_TLS_SESSIONS = 16;
const SESSION_IDLE_TTL_MS = 3 * 60 * 1000;
const SESSION_SWEEP_INTERVAL_MS = 60 * 1000;

const ZCODE_CIPHER_LIST = [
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

function normalizeProxyUrl(proxyUrl = "") {
  return typeof proxyUrl === "string" ? proxyUrl.trim() : "";
}

function sessionKeyFor(proxyUrl = "") {
  return normalizeProxyUrl(proxyUrl) || "direct";
}

const zcodePool = createWreqSessionPool({
  namespace: "zcode",
  maxSessions: MAX_TLS_SESSIONS,
  idleTtlMs: SESSION_IDLE_TTL_MS,
  sweepIntervalMs: SESSION_SWEEP_INTERVAL_MS,
  buildSessionOptions: (proxyUrl) => {
    const opts = {
      profile: "chrome_133",
      emulation: {
        tlsOptions: {
          cipherList: ZCODE_CIPHER_LIST,
        },
      },
    };
    if (proxyUrl) {
      opts.proxy = proxyUrl;
    }
    return opts;
  },
});

export function sweepIdleZcodeTlsSessions(now = Date.now(), idleTtlMs = SESSION_IDLE_TTL_MS) {
  return zcodePool.sweepIdle(now, idleTtlMs);
}

export function resetZcodeTlsSession() {
  zcodePool.resetAll();
}

export const __test__ = {
  MAX_TLS_SESSIONS,
  SESSION_IDLE_TTL_MS,
  getSessionCacheSize: () => zcodePool.sessionCache.size,
  sweepIdleZcodeTlsSessions,
  resetZcodeTlsSession,
};

export async function zcodeTlsFetch(url, init = {}, { signal, timeoutMs = 300000, proxy, onStreamError } = {}) {
  const proxyUrl = normalizeProxyUrl(proxy || init.proxy || "");
  const cacheKey = sessionKeyFor(proxyUrl);
  let entry;
  let session;

  try {
    ({ entry, session } = await zcodePool.acquire(cacheKey, proxyUrl));
  } catch (error) {
    console.warn(`[ZcodeTLS] wreq-js unavailable (${error?.message || error}), failing open to native fetch`);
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
    zcodePool.release(entry);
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
      zcodePool.retire(cacheKey, entry);
    }
    const headers = {};
    res.headers?.forEach?.((value, key) => {
      headers[key] = value;
    });
    const wrappedBody = wrapStreamWithErrorCleanup(
      res.body,
      (streamErr) => {
        zcodePool.retire(cacheKey, entry);
        onStreamError?.(streamErr);
      },
      releaseOnce
    );
    return new Response(wrappedBody, { status: res.status, statusText: res.statusText, headers });
  } catch (fetchErr) {
    zcodePool.retire(cacheKey, entry);
    releaseOnce();
    console.warn(`[ZcodeTLS] Session fetch failed (${fetchErr.message})`);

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
