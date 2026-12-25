import { Readable } from "stream";
import {
  MEMORY_CONFIG,
  ALLOW_INSECURE_TLS_FALLBACK,
  FRESH_RETRY_KEEPALIVE_TIMEOUT_MS,
  STALE_SOCKET_ERROR_CODES,
  NON_STALE_SOCKET_ERROR_CODES,
  STALE_SOCKET_ERROR_SUBSTRINGS,
  resolveKeepAliveTimeouts,
  isFreshSocketReplayEnabled,
} from "../config/runtimeConfig.js";
import { dbg } from "./debugLog.js";
import { createProxyDispatcher } from "./proxyDispatcher.js";
import { TLS_ECDH_CURVE } from "../config/tlsConfig.js";

const originalFetch = globalThis.fetch;
const proxyDispatchers = new Map();
const directDispatchers = new Map();

const TLS_CERT_ERROR_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_UNTRUSTED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "HOSTNAME_MISMATCH",
  "ERR_SSL_WRONG_VERSION_NUMBER",
  "ERR_OSSL_X509_V_ERR",
  "ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED",
]);

// Union of the 0.1.7 code list and the local proxy-health fix: a broken proxy
// must be classified as a proxy fault (not a stale socket) whichever way the
// upstream reports the certificate problem.
export function isTlsCertError(error) {
  const code = error?.cause?.code || error?.code || "";
  if (TLS_CERT_ERROR_CODES.has(code)) return true;
  const msg = `${error?.message || ""} ${error?.cause?.message || ""}`.toLowerCase();
  if (msg.includes("self signed") || msg.includes("self-signed") || msg.includes("unable to verify")) return true;
  return (
    msg.includes("certificate") &&
    (msg.includes("expired") || msg.includes("unknown authority") || msg.includes("altname"))
  );
}

export function isStaleSocketError(error) {
  if (!error || error.name === "AbortError" || isTlsCertError(error)) return false;
  const code = error?.cause?.code || error?.code || "";
  if (NON_STALE_SOCKET_ERROR_CODES.has(code)) return false;
  if (STALE_SOCKET_ERROR_CODES.has(code)) return true;
  const msg = `${error?.message || ""} ${error?.cause?.message || ""}`.toLowerCase();
  return STALE_SOCKET_ERROR_SUBSTRINGS.some((sub) => msg.includes(sub));
}

async function getOrCreateDirectAgent(key, insecure, keepAliveTimeout, keepAliveMaxTimeout) {
  const cached = directDispatchers.get(key);
  if (cached) return cached;
  const { Agent } = await import("undici");
  if (directDispatchers.size >= (MEMORY_CONFIG.proxyDispatchersMaxSize || 50)) {
    directDispatchers.delete(directDispatchers.keys().next().value);
  }
  const agent = new Agent({
    maxHeaderSize: 64 * 1024,
    connect: { ecdhCurve: TLS_ECDH_CURVE, ...(insecure ? { rejectUnauthorized: false } : {}) },
    keepAliveTimeout,
    keepAliveMaxTimeout,
  });
  directDispatchers.set(key, agent);
  return agent;
}

export function getDirectDispatcher(insecure = false, targetUrl = "") {
  const { keepAliveTimeout, keepAliveMaxTimeout } = resolveKeepAliveTimeouts(targetUrl);
  const key = `direct::${insecure ? "insecure" : "secure"}::${keepAliveTimeout}::${keepAliveMaxTimeout}`;
  return getOrCreateDirectAgent(key, insecure, keepAliveTimeout, keepAliveMaxTimeout);
}

export function getFreshRetryDispatcher(insecure = false) {
  const key = `fresh::${insecure ? "insecure" : "secure"}`;
  return getOrCreateDirectAgent(
    key,
    insecure,
    FRESH_RETRY_KEEPALIVE_TIMEOUT_MS,
    FRESH_RETRY_KEEPALIVE_TIMEOUT_MS
  );
}

export function resetDirectDispatchersForTests() {
  directDispatchers.clear();
  proxyDispatchers.clear();
}


// ─── TLS fingerprinting via got-scraping (browser-like JA3) ───────────────
// Disabled: not in use. Kept commented for future re-enable.
// Restore the original block to re-enable per-host JA3 spoofing.
/*
let _gotScraping = null;
let _gotScrapingChecked = false;
const _gotScrapingLoggedHosts = new Set();

async function getGotScraping() {
  if (_gotScrapingChecked) return _gotScraping;
  _gotScrapingChecked = true;
  try {
    const mod = await import("got-scraping");
    _gotScraping = typeof mod.gotScraping === "function" ? mod.gotScraping : null;
    if (_gotScraping) dbg("TLS", "got-scraping loaded (browser-like JA3 enabled)");
  } catch (e) {
    console.warn(`[ProxyFetch] got-scraping unavailable, falling back to native fetch: ${e.message}`);
    _gotScraping = null;
  }
  return _gotScraping;
}

async function gotScrapingFetch(url, options) {
  const gs = await getGotScraping();
  if (!gs) return null;

  const method = (options.method || "GET").toUpperCase();
  const headersInit = options.headers || {};
  const headers = headersInit instanceof Headers
    ? Object.fromEntries(headersInit.entries())
    : { ...headersInit };

  return new Promise((resolve, reject) => {
    let settled = false;
    const stream = gs.stream({
      url,
      method,
      headers,
      body: method === "GET" || method === "HEAD" ? undefined : options.body,
      throwHttpErrors: false,
      retry: { limit: 0 },
      timeout: { request: undefined },
      followRedirect: false,
      decompress: true,
    });

    if (options.signal) {
      const onAbort = () => { try { stream.destroy(new Error("aborted")); } catch { } };
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    stream.once("response", (res) => {
      if (settled) return;
      settled = true;
      const resHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers || {})) {
        if (Array.isArray(v)) v.forEach((x) => resHeaders.append(k, String(x)));
        else if (v != null) resHeaders.set(k, String(v));
      }
      const body = Readable.toWeb(stream);
      resolve(new Response(body, { status: res.statusCode, statusText: res.statusMessage || "", headers: resHeaders }));
    });

    stream.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function tryGotScrapingFetch(url, options) {
  try {
    const res = await gotScrapingFetch(url, options);
    if (res) {
      try {
        const host = new URL(typeof url === "string" ? url : url.toString()).hostname;
        if (!_gotScrapingLoggedHosts.has(host)) {
          _gotScrapingLoggedHosts.add(host);
          dbg("TLS", `using got-scraping for ${host}`);
        }
      } catch { }
    }
    return res;
  } catch (e) {
    console.warn(`[ProxyFetch] got-scraping request failed, fallback to native fetch: ${e.message}`);
    return null;
  }
}
*/

// DNS cache — use Map to avoid prototype pollution via malformed hostnames
const DNS_CACHE = new Map();
const MITM_BYPASS_HOSTS = [
  "cloudcode-pa.googleapis.com",
  "daily-cloudcode-pa.googleapis.com",
  "api.individual.githubcopilot.com",
  "q.us-east-1.amazonaws.com",
  "codewhisperer.us-east-1.amazonaws.com",
  "api2.cursor.sh",
  // kiro.dev was in TOOL_HOSTS but missing here — same loop class as below:
  // with MITM DNS on, XR's own fetch to the Kiro runtime resolved to 127.0.0.1.
  "runtime.us-east-1.kiro.dev",
  // Google auth endpoints are never MITM targets, but a spoofed/stale hosts entry
  // or DNS hijack pointing them at a local interceptor kills token exchange with
  // Go's "x509: certificate signed by unknown authority" (Antigravity login) or an
  // undici cert error. Resolve them via 8.8.8.8 like the other bypassed hosts so
  // the OAuth flow always reaches real Google.
  "oauth2.googleapis.com",
  "accounts.google.com",
  "www.googleapis.com",
  "openidconnect.googleapis.com",
  // CodeBuddy OAuth: a local/sinkhole DNS answer for www.codebuddy.ai used to
  // kill the device-code flow with "TypeError: fetch failed" before the request
  // ever left the box. Resolve via Google DNS above the hijack like the rest.
  "www.codebuddy.ai",
  "codebuddy.ai",
];
const GOOGLE_DNS_SERVERS = ["8.8.8.8", "8.8.4.4"];
const HTTPS_PORT = 443;
const HTTP_SUCCESS_MIN = 200;
const HTTP_SUCCESS_MAX = 300;

function normalizeString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

const OPENCODE_V6_CACHE = new Map();

/**
 * Resolve OpenCode real AAAA records via DoH (Cloudflare 1.1.1.1 / Google 8.8.8.8)
 * to bypass IPv4 DNS hijacking and 403 FreeTierError (from Ashineqq/opencode2api).
 */
export async function resolveOpencodeIPv6(hostname) {
  const cached = OPENCODE_V6_CACHE.get(hostname);
  if (cached && Date.now() < cached.expiry) return cached.ips;

  const endpoints = [
    `https://1.1.1.1/dns-query?name=${encodeURIComponent(hostname)}&type=AAAA`,
    `https://8.8.8.8/resolve?name=${encodeURIComponent(hostname)}&type=AAAA`,
  ];

  for (const ep of endpoints) {
    try {
      const res = await originalFetch(ep, {
        headers: { "accept": "application/dns-json" },
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) continue;
      const data = await res.json();
      if (data?.Status === 0 && Array.isArray(data.Answer)) {
        const ips = data.Answer.filter((a) => a.type === 28 && a.data).map((a) => a.data);
        if (ips.length > 0) {
          OPENCODE_V6_CACHE.set(hostname, { ips, expiry: Date.now() + 4 * 60 * 1000 });
          return ips;
        }
      }
    } catch {
      // try next
    }
  }
  return null;
}

/**
 * Resolve real IP using Google DNS (bypass system DNS)
 */
async function resolveRealIP(hostname) {
  const cached = DNS_CACHE.get(hostname);
  if (cached && Date.now() < cached.expiry) return cached.ip;

  try {
    const dns = await import("dns");
    const { promisify } = await import("util");
    const resolver = new dns.Resolver();
    resolver.setServers(GOOGLE_DNS_SERVERS);
    const resolve4 = promisify(resolver.resolve4.bind(resolver));
    const addresses = await resolve4(hostname);
    DNS_CACHE.set(hostname, { ip: addresses[0], expiry: Date.now() + MEMORY_CONFIG.dnsCacheTtlMs });
    return addresses[0];
  } catch (error) {
    console.warn(`[ProxyFetch] DNS resolve failed for ${hostname}:`, error.message);
    return null;
  }
}

/**
 * Check if request should bypass MITM DNS redirect
 */
function shouldBypassMitmDns(url) {
  try {
    const hostname = new URL(url).hostname;
    return MITM_BYPASS_HOSTS.some(host => hostname.includes(host));
  } catch { return false; }
}

function shouldBypassByNoProxy(targetUrl, noProxyValue) {
  const noProxy = normalizeString(noProxyValue);
  if (!noProxy) return false;

  let hostname;
  try { hostname = new URL(targetUrl).hostname.toLowerCase(); } catch { return false; }
  const patterns = noProxy.split(",").map((p) => p.trim().toLowerCase()).filter(Boolean);

  return patterns.some((pattern) => {
    if (pattern === "*") return true;
    if (pattern.startsWith(".")) return hostname.endsWith(pattern) || hostname === pattern.slice(1);
    return hostname === pattern || hostname.endsWith(`.${pattern}`);
  });
}

/**
 * Get proxy URL from environment
 */
function getEnvProxyUrl(targetUrl) {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy;
  if (shouldBypassByNoProxy(targetUrl, noProxy)) return null;

  let protocol;
  try { protocol = new URL(targetUrl).protocol; } catch { return null; }

  if (protocol === "https:") {
    return process.env.HTTPS_PROXY || process.env.https_proxy ||
      process.env.ALL_PROXY || process.env.all_proxy;
  }

  return process.env.HTTP_PROXY || process.env.http_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy;
}

/**
 * Normalize proxy URL (allow host:port)
 */
function normalizeProxyUrl(proxyUrl) {
  const normalizedInput = normalizeString(proxyUrl);
  if (!normalizedInput) return null;

  try {

    new URL(normalizedInput);
    return normalizedInput;
  } catch {
    // Allow "127.0.0.1:7890" style values
    return `http://${normalizedInput}`;
  }
}

export function resolveConnectionProxyUrl(targetUrl, proxyOptions) {
  const enabled = proxyOptions?.enabled === true || proxyOptions?.connectionProxyEnabled === true;
  if (!enabled) return null;

  const proxyUrlRaw = normalizeString(proxyOptions?.url ?? proxyOptions?.connectionProxyUrl);
  if (!proxyUrlRaw) return null;

  const noProxy = normalizeString(proxyOptions?.noProxy ?? proxyOptions?.connectionNoProxy);
  if (noProxy && shouldBypassByNoProxy(targetUrl, noProxy)) return null;

  return normalizeProxyUrl(proxyUrlRaw);
}

/**
 * Create proxy dispatcher lazily (undici-compatible)
 */
async function getDispatcher(proxyUrl, forceFreshSocket = false, targetUrl = "") {
  const normalized = normalizeProxyUrl(proxyUrl);
  if (!normalized) return null;

  const { keepAliveTimeout, keepAliveMaxTimeout } = forceFreshSocket
    ? { keepAliveTimeout: FRESH_RETRY_KEEPALIVE_TIMEOUT_MS, keepAliveMaxTimeout: FRESH_RETRY_KEEPALIVE_TIMEOUT_MS }
    : resolveKeepAliveTimeouts(targetUrl);
  const key = `${normalized}::${keepAliveTimeout}::${keepAliveMaxTimeout}`;

  if (!proxyDispatchers.has(key)) {
    // Evict oldest entry if max size reached
    if (proxyDispatchers.size >= MEMORY_CONFIG.proxyDispatchersMaxSize) {
      const oldestKey = proxyDispatchers.keys().next().value;
      const oldestDispatcher = proxyDispatchers.get(oldestKey);
      proxyDispatchers.delete(oldestKey);
      oldestDispatcher?.close?.().catch?.(() => {});
    }
    const dispatcher = await createProxyDispatcher({ uri: normalized, keepAliveTimeout, keepAliveMaxTimeout });
    proxyDispatchers.set(key, dispatcher);
  }

  return proxyDispatchers.get(key);
}

function isBodyReplaySafe(body) {
  return !(body && typeof body.getReader === "function" && body.locked);
}

async function fetchThroughProxyDispatcher(url, options, proxyUrl, forceFreshSocket = false, targetUrl = "") {
  const dispatcher = await getDispatcher(proxyUrl, forceFreshSocket, targetUrl);
  try {
    return await originalFetch(url, { ...options, dispatcher });
  } catch (err) {
    if (
      !forceFreshSocket
      && !options.directFetch
      && !options.signal?.aborted
      && isBodyReplaySafe(options.body)
      && isFreshSocketReplayEnabled()
      && isStaleSocketError(err)
    ) {
      dbg("FETCH", `stale proxy tunnel socket (${err.cause?.code || err.code || err.message}), retrying on fresh proxy socket: ${url}`);
      const freshDispatcher = await getDispatcher(proxyUrl, true, targetUrl);
      return await originalFetch(url, { ...options, dispatcher: freshDispatcher });
    }
    throw err;
  }
}

/**
 * Create HTTPS request with manual socket connection (bypass DNS)
 */
async function createBypassRequest(parsedUrl, realIP, options) {
  const httpsModule = await import("https");
  const netModule = await import("net");
  // CJS modules expose exports via .default in ESM dynamic import context
  const https = httpsModule.default ?? httpsModule;
  const net = netModule.default ?? netModule;

  return new Promise((resolve, reject) => {
    const socket = new net.Socket();

    socket.connect(HTTPS_PORT, realIP, () => {
      // Normalize headers: callers may pass a web Headers instance, whose
      // spread is empty ({...new Headers()} === {}) — that silently dropped
      // Content-Type and every other header on bypassed requests.
      const rawHeaders = options.headers instanceof Headers
        ? Object.fromEntries(options.headers.entries())
        : (options.headers ? { ...options.headers } : {});
      // Serialize the body the way fetch() would. URLSearchParams was being
      // JSON.stringify'd to "{}" — Google answered every bypassed token
      // refresh with 400 unsupported_grant_type because the form body never
      // made it onto the wire.
      let bodyData = null;
      if (options.body !== undefined && options.body !== null) {
        if (typeof options.body === "string" || Buffer.isBuffer(options.body)) {
          bodyData = options.body;
        } else if (typeof URLSearchParams !== "undefined" && options.body instanceof URLSearchParams) {
          bodyData = options.body.toString();
        } else if (typeof options.body === "object" && typeof options.body.toString === "function" && options.body.toString !== Object.prototype.toString) {
          // FormData-style / custom body types with a meaningful toString
          bodyData = options.body.toString();
        } else {
          bodyData = JSON.stringify(options.body);
        }
      }
      // fetch() sets Content-Length from the serialized body; a raw socket
      // request must do the same or servers mis-frame the request.
      const hasLength = Object.keys(rawHeaders).some((k) => k.toLowerCase() === "content-length");
      if (bodyData !== null && !hasLength) {
        rawHeaders["Content-Length"] = String(Buffer.byteLength(bodyData));
      }

      const reqOptions = {
        socket,
        // SNI + cert hostname are validated against the hostname the caller
        // asked for, not the IP we connected to. This keeps the DNS-bypass
        // (avoiding /etc/hosts MITM) while still rejecting on-path attackers
        // that present a different cert. The MITM_BYPASS_HOSTS targets are
        // all public-CA-issued (Google / GitHub / AWS / Cursor) so default
        // verification works without any extra trust store.
        servername: parsedUrl.hostname,
        path: parsedUrl.pathname + parsedUrl.search,
        // Match standard fetch() semantics: default method is GET when omitted.
        method: options.method || "GET",
        headers: {
          ...rawHeaders,
          Host: parsedUrl.hostname,
        },
      };

      const req = https.request(reqOptions, (res) => {
        const response = {
          ok: res.statusCode >= HTTP_SUCCESS_MIN && res.statusCode < HTTP_SUCCESS_MAX,
          status: res.statusCode,
          statusText: res.statusMessage,
          // Case-insensitive lookup, matching the web Headers.get() contract
          // callers rely on (e.g. headers.get("Content-Type") vs "content-type").
          headers: new Map(Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), v])),
          get: (name) => {
            const v = Object.entries(res.headers).find(([k]) => k.toLowerCase() === String(name).toLowerCase());
            return v ? v[1] : null;
          },
          body: Readable.toWeb(res),
          text: async () => {
            const chunks = [];
            for await (const chunk of res) chunks.push(chunk);
            return Buffer.concat(chunks).toString();
          },
          json: async () => JSON.parse(await response.text()),
        };
        resolve(response);
      });

      req.on("error", reject);
      if (bodyData !== null) {
        req.write(bodyData);
      }
      req.end();
    });

    socket.on("error", reject);
  });
}

// OpenCode's free-tier gate answers 403 `FreeTierError` when the request
// exits from an IP it has flagged — the transport itself succeeded, so the
// proxy-failure fallback below never sees it and every retry keeps leaving
// through the same flagged proxy. Live measurement (#4983): identical body and
// headers in the same minute — flagged pool egress → 403 FreeTierError,
// direct egress → 200.
const FREE_TIER_ERROR_MARKER = "FreeTierError";

/** Rebuild a response whose body we buffered while inspecting it. */
function bufferedResponse(text, original) {
  const headers = new Headers(original.headers);
  // The body was decoded while reading, so upstream framing no longer applies.
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(text, { status: original.status, statusText: original.statusText, headers });
}

function targetHost(url) {
  try {
    return new URL(typeof url === "string" ? url : url.toString()).host;
  } catch {
    return String(url);
  }
}

/**
 * After a proxied attempt, replay once on the direct egress when upstream
 * rejected the *proxy's IP* (403 FreeTierError). A body already consumed by
 * the first attempt cannot be resent, and strictProxy keeps its contract of
 * never leaving over another path — both return the rejection as-is.
 */
async function replayFreeTierRejectionDirect(url, options, proxied, proxyOptions) {
  if (proxied.status !== 403) return proxied;
  let text;
  try {
    text = await proxied.text();
  } catch {
    return proxied;
  }
  if (!text.includes(FREE_TIER_ERROR_MARKER)) return bufferedResponse(text, proxied);

  const poolId = proxyOptions?.connectionProxyPoolId || proxyOptions?.proxyPoolId;
  if (poolId) {
    try {
      const { quarantineProxy } = await import("@/lib/network/connectionProxy.js");
      quarantineProxy(poolId, 30 * 60 * 1000);
    } catch {}
  }

  const isOpencode = typeof url === "string" && url.includes("opencode.ai");
  if (proxyOptions?.strictProxy === true || poolId || isOpencode) {
    throw new Error(`[ProxyFetch] 403 FreeTierError: Proxy IP flagged by OpenCode free-tier gate`);
  }

  if (options?.body && typeof options.body.getReader === "function" && options.body.locked) {
    return bufferedResponse(text, proxied);
  }
  console.warn(`[ProxyFetch] Proxy egress rejected by the OpenCode free-tier gate (403 FreeTierError); replaying direct: ${targetHost(url)}`);
  try {
    return await originalFetch(url, options);
  } catch (directError) {
    console.warn(`[ProxyFetch] Direct replay failed: ${directError.message}`);
    return bufferedResponse(text, proxied);
  }
}

export async function proxyAwareFetch(url, options = {}, proxyOptions = null) {
  const targetUrl = typeof url === "string" ? url : url.toString();

  // Vercel relay: forward request via relay headers
  const vercelRelayUrl = normalizeString(proxyOptions?.vercelRelayUrl);
  if (vercelRelayUrl) {
    const parsed = new URL(targetUrl);
    const baseHeaders = options.headers instanceof Headers
      ? Object.fromEntries(options.headers.entries())
      : { ...(options.headers || {}) };
    const relayHeaders = {
      ...baseHeaders,
      "x-relay-target": `${parsed.protocol}//${parsed.host}`,
      "x-relay-path": `${parsed.pathname}${parsed.search}`,
    };
    return originalFetch(vercelRelayUrl, { ...options, headers: relayHeaders });
  }

  const connectionProxyUrl = resolveConnectionProxyUrl(targetUrl, proxyOptions);
  const envProxyUrl = connectionProxyUrl ? null : normalizeProxyUrl(getEnvProxyUrl(targetUrl));
  const proxyUrl = connectionProxyUrl || envProxyUrl;
  const forceFreshSocket = proxyOptions?.forceFreshSocket === true || options?.forceFreshSocket === true;

  // PR #5297: Route free-tier TLS fetch through connection proxies via directFetchProxy
  if (options.directFetch) {
    const directOptions = forceFreshSocket ? { ...options, forceFreshSocket } : options;
    if (!proxyUrl) return await options.directFetch(url, directOptions);
    if (options.directFetchProxy) {
      return await options.directFetch(url, directOptions, { proxyUrl });
    }
    if (options.directFetch.proxyCapable === true) {
      try {
        const res = await options.directFetch(url, { ...directOptions, proxyUrl }, proxyUrl);
        const via = res?.headers?.get?.("x-9r-proxy-via");
        dbg("PROXY", `PROXY ROUTING VERIFIED | ${targetHost(targetUrl)} | transport=adapter | proxy=${via || targetHost(proxyUrl)} | status=${res?.status}`);
        return res;
      } catch (err) {
        if (proxyOptions?.strictProxy === true) {
          throw new Error(`[ProxyFetch] Proxy required but failed (strictProxy=true): ${err.message}`);
        }
        throw err;
      }
    }
  }

  // MITM DNS bypass: for known MITM-intercepted hosts, resolve real IP to avoid DNS spoof
  if (shouldBypassMitmDns(targetUrl)) {
    if (proxyUrl) {
      // Proxy resolves DNS externally (not affected by /etc/hosts) — use proxy directly
      try {
        const res = await fetchThroughProxyDispatcher(url, options, proxyUrl, forceFreshSocket, targetUrl);
        if (res.status === 407) {
          throw new Error("HTTP 407 Proxy Authentication Required (credentials invalid or plan expired)");
        }
        return res;
      } catch (proxyError) {
        if (proxyOptions?.strictProxy === true) {
          throw new Error(`[ProxyFetch] Proxy required but failed (strictProxy=true): ${proxyError.message}`);
        }
        console.warn(`[ProxyFetch] Proxy failed, falling back to direct bypass: ${proxyError.message}`);
      }
    }
    // No proxy — manually resolve real IP to bypass DNS spoof
    try {
      const parsedUrl = new URL(targetUrl);
      const realIP = await resolveRealIP(parsedUrl.hostname);
      if (realIP) return await createBypassRequest(parsedUrl, realIP, options);
    } catch (error) {
      console.warn(`[ProxyFetch] MITM bypass failed: ${error.message}`);
    }
  }

  if (proxyUrl) {
    const poolId = proxyOptions?.connectionProxyPoolId || proxyOptions?.proxyPoolId;
    const isOpencode = targetUrl.includes("opencode.ai");
    try {
      const res = await fetchThroughProxyDispatcher(url, options, proxyUrl, forceFreshSocket, targetUrl);
      if (res.status === 407) {
        throw new Error("HTTP 407 Proxy Authentication Required (credentials invalid or plan expired)");
      }
      if (res.status === 524 || res.status === 502 || res.status === 504) {
        if (poolId) {
          try {
            const { quarantineProxy } = await import("@/lib/network/connectionProxy.js");
            quarantineProxy(poolId, 15 * 60 * 1000);
          } catch {}
        }
        if (proxyOptions?.strictProxy === true || poolId || isOpencode) {
          throw new Error(`[ProxyFetch] Proxy returned HTTP ${res.status} timeout/bad gateway`);
        }
      }
      return await replayFreeTierRejectionDirect(url, options, res, proxyOptions);
    } catch (proxyError) {
      if (poolId) {
        try {
          const { quarantineProxy } = await import("@/lib/network/connectionProxy.js");
          quarantineProxy(poolId, 15 * 60 * 1000);
        } catch {}
      }
      // If strictProxy is enabled, fail hard so the caller can rotate!
      // But for normal proxy pools, allow fallback to direct connection so requests aren't killed with 502.
      if (proxyOptions?.strictProxy === true) {
        throw new Error(`[ProxyFetch] Proxy required but failed: ${proxyError.message}`);
      }
      console.warn(`[ProxyFetch] Proxy ${proxyUrl} failed, falling back to direct connection: ${proxyError.message}`);
      return originalFetch(url, options);
    }
  }


  // got-scraping disabled — use native fetch with enlarged maxHeaderSize (64KB)
  // to avoid UND_ERR_HEADERS_OVERFLOW from Google / Cloudflare responses with massive Set-Cookie headers.
  const dispatcher = options.dispatcher || (await (forceFreshSocket ? getFreshRetryDispatcher() : getDirectDispatcher(false, url)).catch(() => null));
  try {
    return await originalFetch(url, dispatcher ? { ...options, dispatcher } : options);
  } catch (err) {
    if (
      !proxyUrl
      && !forceFreshSocket
      && !options.signal?.aborted
      && isBodyReplaySafe(options.body)
      && isFreshSocketReplayEnabled()
      && isStaleSocketError(err)
    ) {
      dbg("FETCH", `stale keep-alive socket (${err.cause?.code || err.code || err.message}), retrying on fresh socket: ${url}`);
      const freshDispatcher = await getFreshRetryDispatcher().catch(() => null);
      return await originalFetch(url, freshDispatcher ? { ...options, dispatcher: freshDispatcher } : options);
    }
    throw err;
  }
}

/**
 * Patched global fetch with env-proxy support and MITM DNS bypass
 */
async function patchedFetch(url, options = {}) {
  return proxyAwareFetch(url, options, null);
}

// Idempotency guard — only patch once to avoid wrapping multiple times
if (globalThis.fetch !== patchedFetch) {
  globalThis.fetch = patchedFetch;
}

export default patchedFetch;
