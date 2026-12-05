import { DefaultExecutor } from "./default.js";
import { kiloTlsFetch } from "../services/kiloTlsClient.js";

const QUARANTINE_DEFAULT_MS = 15 * 60 * 1000;
const QUARANTINE_BAD_PROXY_MS = 60 * 60 * 1000;
const FORBIDDEN_DISABLE_THRESHOLD = 2;
const NETWORK_FAIL_DISABLE_THRESHOLD = 3;
const MAX_TRACKED_POOLS = 500;

const forbiddenHits = new Map();
const networkFailHits = new Map();

function recordHit(map, poolId) {
  if (!poolId) return 0;
  const next = (map.get(poolId) || 0) + 1;
  if (map.size >= MAX_TRACKED_POOLS && !map.has(poolId)) {
    map.delete(map.keys().next().value);
  }
  map.delete(poolId);
  map.set(poolId, next);
  return next;
}

async function quarantinePoolSafely(poolId, ttlMs) {
  if (!poolId) return;
  try {
    const { quarantineProxy } = await import("@/lib/network/connectionProxy.js");
    quarantineProxy(poolId, ttlMs);
  } catch {}
}

async function removeOrDisableBadProxySafely(poolId, reason) {
  if (!poolId) return;
  try {
    const { getProviderConnections, deleteProxyPool, updateProxyPool } = await import("@/models");
    const connections = await getProviderConnections().catch(() => []);
    const isBound = Array.isArray(connections)
      && connections.some((c) => c?.providerSpecificData?.proxyPoolId === poolId);
    if (!isBound) {
      await deleteProxyPool(poolId);
    } else {
      await updateProxyPool(poolId, {
        isActive: false,
        testStatus: "dead",
        lastError: reason,
      });
    }
  } catch {}
}

function getQuarantineTtlForError(err) {
  const msg = String(err?.message || "");
  if (/CERTIFICATE_VERIFY_FAILED|ProxyConnect|tunnel error/i.test(msg)) {
    return QUARANTINE_BAD_PROXY_MS;
  }
  return QUARANTINE_DEFAULT_MS;
}

/**
 * Dedicated executor for Kilo Free (kilo-free / kf).
 * Routes requests through wreq-js Chrome TLS impersonation, enforces fail-fast
 * proxy connect timeouts, and quarantines/removes broken or MITM proxies so
 * requests rotate cleanly instead of falling back to the host's direct IP.
 */
export class KiloFreeExecutor extends DefaultExecutor {
  constructor() {
    super("kilo-free");
  }

  async execute(args) {
    const proxyOptions = args?.proxyOptions || null;
    const poolId = proxyOptions?.connectionProxyPoolId || proxyOptions?.proxyPoolId || null;
    const strictProxy = proxyOptions?.strictProxy === true;

    const directFetch = async (url, options, ctx) => {
      const proxyUrl = typeof ctx === "string" ? ctx : ctx?.proxyUrl || "";
      try {
        const res = await kiloTlsFetch(
          url,
          {
            method: options.method,
            headers: options.headers,
            body: options.body,
          },
          {
            signal: options.signal,
            proxy: proxyUrl,
            onStreamError: () => {
              if (proxyUrl && poolId) {
                quarantinePoolSafely(poolId, QUARANTINE_DEFAULT_MS);
              }
            },
          }
        );

        if (proxyUrl && poolId && res.status === 403) {
          await quarantinePoolSafely(poolId, QUARANTINE_BAD_PROXY_MS);
          const hits = recordHit(forbiddenHits, poolId);
          if (hits >= FORBIDDEN_DISABLE_THRESHOLD) {
            forbiddenHits.delete(poolId);
            networkFailHits.delete(poolId);
            await removeOrDisableBadProxySafely(poolId, "Repeated 403 Forbidden from upstream");
          }
        } else if (proxyUrl && (res.status === 407 || res.status === 502 || res.status === 504)) {
          await quarantinePoolSafely(poolId, QUARANTINE_DEFAULT_MS);
          if (poolId && recordHit(networkFailHits, poolId) >= NETWORK_FAIL_DISABLE_THRESHOLD) {
            forbiddenHits.delete(poolId);
            networkFailHits.delete(poolId);
            await removeOrDisableBadProxySafely(poolId, `Repeated HTTP ${res.status} proxy failure`);
          }
          if (strictProxy) {
            await res.body?.cancel?.().catch(() => {});
            const err = new Error(`[KiloFreeTLS] Proxy returned HTTP ${res.status}`);
            err.noSameProxyRetry = true;
            throw err;
          }
        } else if (proxyUrl && poolId && res.ok) {
          forbiddenHits.delete(poolId);
          networkFailHits.delete(poolId);
        }
        return res;
      } catch (err) {
        if (proxyUrl && poolId && !options.signal?.aborted) {
          const msg = String(err?.message || "");
          await quarantinePoolSafely(poolId, getQuarantineTtlForError(err));
          if (/CERTIFICATE_VERIFY_FAILED/i.test(msg)) {
            forbiddenHits.delete(poolId);
            networkFailHits.delete(poolId);
            await removeOrDisableBadProxySafely(poolId, "MITM / CERTIFICATE_VERIFY_FAILED");
          } else if (recordHit(networkFailHits, poolId) >= NETWORK_FAIL_DISABLE_THRESHOLD) {
            forbiddenHits.delete(poolId);
            networkFailHits.delete(poolId);
            await removeOrDisableBadProxySafely(poolId, `Repeated proxy failure: ${msg.slice(0, 120)}`);
          }
        }
        if (proxyUrl && err && typeof err === "object") {
          err.noSameProxyRetry = true;
        }
        throw err;
      }
    };

    return super.execute({
      ...args,
      directFetch,
      directFetchProxy: true,
    });
  }
}

export default KiloFreeExecutor;
