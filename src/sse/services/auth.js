import { getProviderConnections, getProviderConnectionById, validateApiKey, updateProviderConnection, getSettings, getProxyPools } from "@/lib/localDb";
import { resolveConnectionProxyConfig, pickProxyPoolId, quarantineProxy, isProxyQuarantined } from "@/lib/network/connectionProxy";
import {
  formatRetryAfter,
  checkFallbackError,
  isModelLockActive,
  buildModelLockUpdate,
  getEarliestModelLockUntil,
  isFreePiCreditOrCapError,
  isFreePiFreeBypass,
  isAgentasticFreeModel,
  isAgentasticDailyQuotaError,
  isAgentasticNonFatalForbidden,
  isAgentasticFreeBypass,
  getAgentasticQuotaModelIds,
  isFreecodeNonFatalForbidden,
  isFreecodeAccountGate,
  isFreecodeDailyQuotaError,
  isFreecodeUpstreamOutage,
  MODEL_LOCK_PREFIX,
  MODEL_LOCK_ALL,
} from "open-sse/services/accountFallback.js";
import { MAX_RATE_LIMIT_COOLDOWN_MS } from "open-sse/config/errorConfig.js";
import { getAzureDeploymentPool } from "open-sse/providers/azureDeployment.js";
import { resolveProviderId, FREE_PROVIDERS, FREE_TIER_PROVIDERS, AI_PROVIDERS } from "@/shared/constants/providers.js";
import { isProviderDisabled } from "@/shared/utils/providerAvailability.js";
import { getAntigravityQuotaCache, getAntigravityModelQuota } from "./antigravityQuota.js";
import { resolveAgyTransport } from "open-sse/executors/agyCliExecutor.js";
import { isFreePiApiKeyConnection, isFreePiApiKeySupportedModel } from "open-sse/executors/freepi.js";
import { getAffinityConnectionId, setAffinityConnection, touchAffinity, clearAffinity, hydrateAffinity } from "./conversationAffinity.js";
import { tripCircuitBreaker, isCircuitBreakerOpen, recordCircuitSuccess } from "./circuitBreaker.js";
import { cooldownRegistry } from "./cooldownRegistry.js";
import { createHash } from "node:crypto";
import { callerFingerprint, rememberServed, servedForThread } from "./callerSticky.js";
import { recoverCodexRateLimitLocks } from "./codexQuotaRecovery.js";
import { recoverClaudeRateLimitLocks, isClaudeUsageAvailable } from "./claudeQuotaRecovery.js";

// Providers whose usage endpoint can prove an upstream rate limit was reset early.
const RATE_LIMIT_RECOVERY = {
  codex: recoverCodexRateLimitLocks,
  claude: recoverClaudeRateLimitLocks,
};

export { apiKeyGateFailure, shouldLogAuthFailure } from "./keyGate.js";
import * as log from "../utils/logger.js";

// lastUsedAt is telemetry, not a routing input for FreePI: least-loaded picks by
// live queue depth. Writing it once per request cost a SQLite transaction per
// request (measured ~64 write syscalls/request end to end, WAL churn included).
// One write per connection per window carries the same information.
const TOUCH_INTERVAL_MS = Math.max(0, Number(process.env.XR_CONNECTION_TOUCH_MS ?? 5000) || 0);
const AUTH_SELECTION_GLOBAL_KEY = "__xrouterAuthSelectionState";
const authSelectionState =
  globalThis[AUTH_SELECTION_GLOBAL_KEY] && typeof globalThis[AUTH_SELECTION_GLOBAL_KEY] === "object"
    ? globalThis[AUTH_SELECTION_GLOBAL_KEY]
    : (globalThis[AUTH_SELECTION_GLOBAL_KEY] = {
        touchedAt: new Map(),
        freePiRoundRobinWarned: new Set(),
        selectionMutex: Promise.resolve(),
      });
const { touchedAt, freePiRoundRobinWarned: FREE_PI_ROUND_ROBIN_WARNED } = authSelectionState;

function touchConnection(connection) {
  if (!connection?.id) return;
  if (TOUCH_INTERVAL_MS > 0) {
    const now = Date.now();
    const last = touchedAt.get(connection.id) || 0;
    if (now - last < TOUCH_INTERVAL_MS) return;
    touchedAt.set(connection.id, now);
    if (touchedAt.size > 2000) touchedAt.clear(); // pool churn guard
  }
  updateProviderConnection(connection.id, { lastUsedAt: new Date().toISOString() })
    .catch((err) => log.warn("AUTH", `lastUsedAt touch failed for ${connection.id?.slice(0, 8)}: ${err.message}`));
}

const GITHUB_MONTHLY_USAGE_LIMIT = "you've reached your additional usage limit for your plan";

function githubMonthlyResetMs(status, errorText, provider) {
  if (resolveProviderId(provider) !== "github" || Number(status) !== 402) return null;
  if (!String(errorText || "").toLowerCase().includes(GITHUB_MONTHLY_USAGE_LIMIT)) return null;
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
}

/**
 * Get provider credentials from localDb
 * Filters out unavailable accounts and returns the selected account based on strategy
 * @param {string} provider - Provider name
 * @param {Set<string>|string|null} excludeConnectionIds - Connection ID(s) to exclude (for retry with next account)
 * @param {string|null} model - Model name for per-model rate limit filtering
 */
export async function getProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  const credentials = await selectProviderCredentials(provider, excludeConnectionIds, model, options);
  const providerId = resolveProviderId(provider);
  const recoverRateLimitLocks = RATE_LIMIT_RECOVERY[providerId];
  if (!recoverRateLimitLocks) return credentials;

  // A Codex or Claude usage limit can be reset outside router (for example a
  // reset credit/grant consumed in the vendor app). The model lock only stores
  // the old reset deadline, so ask the live usage endpoint whether it still holds.
  // While another account serves the request, probe the locked ones in the
  // background (throttled per connection) so a reset is picked up without delay.
  if (!credentials?.allRateLimited) {
    recoverRateLimitLocks(providerId, model);
    return credentials;
  }

  // Every account is locked: wait for the probe, then select again.
  if (!await recoverRateLimitLocks(providerId, model)) return credentials;
  return selectProviderCredentials(provider, excludeConnectionIds, model, options);
}

async function selectProviderCredentials(provider, excludeConnectionIds = null, model = null, options = {}) {
  // Pins are restored from the database at boot. Waiting here (a resolved promise after
  // the first call) keeps the first request after a restart on its own account instead
  // of missing the pin and getting a 403.
  await hydrateAffinity();

  // A continuation carries assistant turns; a first turn does not.
  const _body = options?.body || {};
  const _turnCount = Array.isArray(_body.messages) ? _body.messages.length
    : Array.isArray(_body.input) ? _body.input.length : 0;
  const callerKey = callerFingerprint(options?.apiKey);
  const isContinuation = _turnCount >= 3;
  // Normalize to Set for consistent handling
  const excludeSet = excludeConnectionIds instanceof Set
    ? excludeConnectionIds
    : (excludeConnectionIds ? new Set([excludeConnectionIds]) : new Set());
  const preferredConnectionId = options?.preferredConnectionId || null;
  const conversationKey = options?.conversationKey || null;
  const requestedModel = options?.requestedModel || model;
  const requiredAuthType = options?.authType;
  const body = options?.body || null;
  // Acquire shared mutex to prevent race conditions across ESM and Next.js realms
  const currentMutex = authSelectionState.selectionMutex;
  let resolveMutex;
  authSelectionState.selectionMutex = new Promise(resolve => { resolveMutex = resolve; });

  try {
    await currentMutex;

    // Resolve alias to provider ID (e.g., "kc" -> "kilocode")
    const providerId = resolveProviderId(provider);

    // Inject a virtual connection for no-auth free providers (with optional proxy pool from settings)
    const isNoAuth =
      providerId === "opencode" ||
      Boolean(FREE_PROVIDERS[providerId]?.noAuth) ||
      Boolean(FREE_TIER_PROVIDERS[providerId]?.noAuth) ||
      Boolean(AI_PROVIDERS[providerId]?.noAuth);

    if (isNoAuth) {
      if (excludeSet.has("noauth") || excludeSet.has("noauth-direct")) return null;
      const settings = await getSettings();
      if (isProviderDisabled(providerId, { disabledProviders: settings?.disabledProviders })) {
        log.warn("AUTH", `Provider disabled: ${providerId}`);
        return null;
      }
      const override = (settings.providerStrategies || {})[providerId] || {};
      const strategy = override.rotateStrategy || "none";
      const hasProxyConfigured = Boolean(override.proxyPoolId && override.proxyPoolId !== "__none__") || strategy !== "none";

      let pickedId = null;

      if (hasProxyConfigured) {
        // Proxy / rotation is ON: aggressively rotate across active proxies in pool, no direct VPS fallback
        const allPools = await getProxyPools({ isActive: true });
        // Prioritize healthy proxies (active status & lowest latency first)
        const sortedPools = [...allPools]
          .filter(p => p.proxyUrl)
          .sort((a, b) => {
            const statusScore = (s) => (s === "active" ? 0 : s === "unknown" ? 1 : 2);
            const scoreDiff = statusScore(a.testStatus) - statusScore(b.testStatus);
            if (scoreDiff !== 0) return scoreDiff;
            return (a.latencyMs || 9999) - (b.latencyMs || 9999);
          });

        const poolIds = sortedPools.map(p => p.id);
        const eligiblePoolIds = poolIds.filter(id => !excludeSet.has(`noauth-proxy:${id}`) && !isProxyQuarantined(id));

        const rotStrategy = strategy !== "none" ? strategy : "round-robin";
        const candidateId = (override.proxyPoolId && override.proxyPoolId !== "__none__") ? override.proxyPoolId : null;

        // If rotation strategy is explicitly "none" (single proxy pinned), try candidateId first
        if (strategy === "none" && candidateId && !excludeSet.has(`noauth-proxy:${candidateId}`) && !isProxyQuarantined(candidateId)) {
          pickedId = candidateId;
        } else if (eligiblePoolIds.length > 0) {
          pickedId = pickProxyPoolId(eligiblePoolIds, rotStrategy, providerId) || eligiblePoolIds[0];
        } else {
          // Fallback to any non-excluded poolId even if quarantined if pool has no non-quarantined proxies left
          const fallbackPoolIds = poolIds.filter(id => !excludeSet.has(`noauth-proxy:${id}`));
          pickedId = fallbackPoolIds.length > 0 ? fallbackPoolIds[0] : null;
        }

        // When proxy/rotation is ON but pool is empty, fail-open to direct so requests never hard-abort
        if (!pickedId) {
          return {
            id: "noauth-direct",
            connectionId: "noauth-direct",
            connectionName: "Public (Direct)",
            isActive: true,
            accessToken: "public",
            providerSpecificData: {
              connectionProxyEnabled: false,
              connectionProxyUrl: "",
              connectionNoProxy: "",
              connectionProxyPoolId: null,
              vercelRelayUrl: "",
            },
            };
            }
            } else {
            // Proxy is OFF: use direct VPS connection as usual
            return {
            id: "noauth-direct",
            connectionId: "noauth-direct",
            connectionName: "Public (Direct)",
            isActive: true,
            accessToken: "public",
            providerSpecificData: {
            connectionProxyEnabled: false,
            connectionProxyUrl: "",
            connectionNoProxy: "",
            connectionProxyPoolId: null,
            vercelRelayUrl: "",
            },
            };
            }

            const resolvedProxy = await resolveConnectionProxyConfig({ proxyPoolId: pickedId });
            // Special rule: opencode should NEVER be forced to vercel-relay unless explicitly configured
            // Cloudflare blocks Vercel server IP ranges from accessing OpenCode free models
            if (providerId === "opencode" && resolvedProxy.vercelRelayUrl) {
            resolvedProxy.vercelRelayUrl = "";
            }

            const hasProxy = Boolean(resolvedProxy.connectionProxyUrl || resolvedProxy.vercelRelayUrl);
            const connId = hasProxy ? `noauth-proxy:${pickedId}` : "noauth-direct";

            return {
            id: connId,
            connectionId: connId,
            connectionName: hasProxy ? "Public (Proxy)" : "Public (Direct)",
            isActive: true,
            accessToken: "public",
            providerSpecificData: {
            connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
            connectionProxyUrl: resolvedProxy.connectionProxyUrl,
            connectionNoProxy: resolvedProxy.connectionNoProxy,
            connectionProxyPoolId: resolvedProxy.proxyPoolId || pickedId || null,
            vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
            strictProxy: resolvedProxy.strictProxy === true,
            },
            };
    }

    const activeConnections = await getProviderConnections({ provider: providerId, isActive: true });
    const connections = requiredAuthType
      ? activeConnections.filter((connection) => connection.authType === requiredAuthType)
      : activeConnections;
    log.debug("AUTH", `${provider} | total connections: ${connections.length}, excludeIds: ${excludeSet.size > 0 ? [...excludeSet].join(",") : "none"}, model: ${model || "any"}`);

    if (connections.length === 0) {
      if (providerId === "antigravity" && resolveAgyTransport(null) === "acp") {
        if (
          excludeSet.has("agy-cli") ||
          cooldownRegistry.isCooling("agy-cli") ||
          (model && cooldownRegistry.isCooling(`agy-cli|${model}`))
        ) {
          return null;
        }
        return {
          id: "agy-cli",
          connectionId: "agy-cli",
          connectionName: "agy CLI (ACP)",
          isActive: true,
          accessToken: "agy-cli",
          providerSpecificData: { transport: "acp" },
        };
      }
      log.warn("AUTH", `No credentials for ${provider}`);
      return null;
    }

    // Antigravity quota cache is lazy: only populated after that account returns 409/429.
    const isAntigravity = providerId === "antigravity";
    const antigravityQuotaCache = isAntigravity && model ? getAntigravityQuotaCache() : null;
    const isAzureDeployment = providerId === "azure" && model;
    const azurePoolOwnsModel = isAzureDeployment && connections.some((conn) =>
      getAzureDeploymentPool(conn.providerSpecificData).includes(model));

    // Filter out model-locked, excluded, circuit-broken, cooldown-quarantined, and Antigravity quota-exhausted connections.
    const availableConnections = connections.filter(c => {
      if (excludeSet.has(c.id)) return false;
      if (isModelLockActive(c, model, providerId)) return false;
      const bypassAccountBillingLock =
        isFreePiFreeBypass(c, providerId, model) || isAgentasticFreeBypass(c, providerId, model);
      if (!bypassAccountBillingLock && isCircuitBreakerOpen(c.id)) return false;
      if (!bypassAccountBillingLock && cooldownRegistry.isCooling(c.id)) return false;
      if (model && cooldownRegistry.isCooling(`${c.id}|${model}`)) return false;
      if (isAzureDeployment) {
        const data = c.providerSpecificData;
        if (data?.deploymentMode === "pool" && !getAzureDeploymentPool(data).includes(model)) return false;
        if (data?.deploymentMode !== "pool" && azurePoolOwnsModel && data?.deployment !== model) return false;
      }
      const enabled = c.providerSpecificData?.enabledModels;
      if (providerId === "codex" && Array.isArray(enabled) && enabled.length && requestedModel && !enabled.includes(requestedModel)) return false;
      if (resolveProviderId(providerId) === "freepi" && model && isFreePiApiKeyConnection(c) && !isFreePiApiKeySupportedModel(model)) {
        return false;
      }
      // Antigravity: skip if live quota exhausted for this model
      if (isAntigravity && model && antigravityQuotaCache) {
        const cachedQuotas = antigravityQuotaCache.get(c.id);
        const quota = getAntigravityModelQuota(cachedQuotas, model);
        if (quota && quota.remainingPercentage <= 0 && quota.resetAt && new Date(quota.resetAt).getTime() > Date.now()) {
          const account = c.id?.slice(0, 8) || "unknown";
          log.info("AG_QUOTA", `${account} | CACHE_BLOCK ${model} — skip upstream until ${quota.resetAt}`);
          return false;
        }
      }
      return true;
    });

    log.debug("AUTH", `${provider} | available: ${availableConnections.length}/${connections.length}`);
    connections.forEach(c => {
      const excluded = excludeSet.has(c.id);
      const locked = isModelLockActive(c, model, providerId);
      if (excluded || locked) {
        const lockUntil = getEarliestModelLockUntil(c);
        log.debug("AUTH", `  → ${c.id?.slice(0, 8)} | ${excluded ? "excluded" : ""} ${locked ? `modelLocked(${model}) until ${lockUntil}` : ""}`);
      }
    });

    if (availableConnections.length === 0) {
      // Find earliest persistent lock or lazy Antigravity quota-cache reset for retry timing.
      const lockedConns = connections.filter(c => isModelLockActive(c, model, providerId));
      const expiries = lockedConns.map(c => getEarliestModelLockUntil(c)).filter(Boolean);
      if (isAntigravity && model && antigravityQuotaCache) {
        connections.forEach((c) => {
          const cachedQuotas = antigravityQuotaCache.get(c.id);
          const quota = getAntigravityModelQuota(cachedQuotas, model);
          const resetAt = quota?.resetAt;
          if (resetAt && new Date(resetAt).getTime() > Date.now()) expiries.push(resetAt);
        });
      }
      const earliest = expiries.sort()[0] || null;
      if (earliest) {
        const earliestConn = lockedConns[0];
        log.warn("AUTH", `${provider} | all ${connections.length} accounts locked for ${model || "all"} (${formatRetryAfter(earliest)}) | lastError=${earliestConn?.lastError?.slice(0, 50)}`);
        return {
          allRateLimited: true,
          retryAfter: earliest,
          retryAfterHuman: formatRetryAfter(earliest),
          lastError: earliestConn?.lastError || null,
          lastErrorCode: earliestConn?.errorCode || null
        };
      }
      log.warn("AUTH", `${provider} | all ${connections.length} accounts unavailable`);
      return null;
    }

    const settings = await getSettings();
    // Per-provider strategy overrides global setting
    const providerOverride = (settings.providerStrategies || {})[providerId] || {};
    const strategy = providerOverride.fallbackStrategy || settings.fallbackStrategy || "fill-first";

    let connection;
    // Pin to preferred connection if specified and available
    if (preferredConnectionId) {
      connection = availableConnections.find((c) => c.id === preferredConnectionId);
      if (connection) {
        log.info("AUTH", `${provider} | pinned to ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"})`);
      }
    }

    // Cache-Aware Conversation Affinity (KV prompt-cache hit preservation)
    if (!connection && conversationKey && settings.cacheAffinityEnabled !== false) {
      const affinityId = getAffinityConnectionId(providerId, conversationKey);
      if (affinityId) {
        const affinityConn = availableConnections.find((c) => c.id === affinityId);
        if (affinityConn) {
          let useAffinity = true;
          if (resolveProviderId(providerId) === "freepi" && affinityConn.authType !== "apikey") {
            const isMultiTurn = Array.isArray(body?.messages) && body.messages.some((m) => m?.role === "assistant");
            const hasExplicitSession = Boolean(body?.session_id || body?.conversation_id);
            const mustStaySticky = isMultiTurn || hasExplicitSession;
            if (!mustStaySticky) {
              try {
                const { getFreePiQueuePressure } = await import("open-sse/executors/freepi.js");
                const pressure = getFreePiQueuePressure(affinityConn.accessToken || affinityConn.apiKey || "");
                if (!pressure.idle) {
                  // Busy account on single turn: release sticky affinity so slot dispatcher can pick an idle account
                  clearAffinity(providerId, conversationKey);
                  useAffinity = false;
                }
              } catch (_) {}
            }
          } else if (resolveProviderId(providerId) === "alysis" && availableConnections.length > 1) {
            try {
              const { getAlysisQueuePressure, resolveAlysisKey } = await import("open-sse/executors/alysis.js");
              const pressure = getAlysisQueuePressure(resolveAlysisKey(affinityConn));
              if (!pressure.idle && availableConnections.some((c) => c.id !== affinityConn.id && getAlysisQueuePressure(resolveAlysisKey(c)).idle)) {
                // Busy Alysis account while another is idle: spread parallel calls across accounts
                useAffinity = false;
              }
            } catch (_) {}
          } else if (resolveProviderId(providerId) === "agentastic") {
            try {
              const { getAgentasticQueuePressure, resolveAgentasticKey } = await import("open-sse/executors/agentastic.js");
              const pressure = getAgentasticQueuePressure(resolveAgentasticKey(affinityConn));
              if (!pressure.idle) {
                // Busy or cooling Agentastic account: fall through to least-loaded queue/cooldown scorer
                useAffinity = false;
              }
            } catch (_) {}
          }

          if (useAffinity) {
            connection = affinityConn;
            log.info("CACHE_AFFINITY", `${provider} | warm KV-cache match → sticky on ${connection.id?.slice(0, 8)} (${connection.name || connection.email || "unnamed"})`);
            touchAffinity(providerId, conversationKey, connection.id);
            // Same telemetry, one throttled write instead of one transaction per turn.
            // The affinity path bypasses the round-robin branch, so its sticky counter is
            // not read from here; lastUsedAt is what keeps recency ordering sane.
            touchConnection(connection);
            if (resolveProviderId(providerId) === "freepi" && connection.authType !== "apikey") {
              try {
                const { reserveFreePiSlot } = await import("open-sse/executors/freepi.js");
                reserveFreePiSlot(connection.accessToken || connection.apiKey || "");
              } catch (_) {}
            } else if (resolveProviderId(providerId) === "alysis") {
              try {
                const { reserveAlysisSlot, resolveAlysisKey } = await import("open-sse/executors/alysis.js");
                reserveAlysisSlot(resolveAlysisKey(connection));
              } catch (_) {}
            } else if (resolveProviderId(providerId) === "agentastic") {
              try {
                const { reserveAgentasticSlot, resolveAgentasticKey } = await import("open-sse/executors/agentastic.js");
                reserveAgentasticSlot(resolveAgentasticKey(connection));
              } catch (_) {}
            }
          }
        } else {
          clearAffinity(providerId, conversationKey);
        }
      }
    }

    if (!connection && callerKey && isContinuation && resolveProviderId(providerId) === "freepi") {
      const prevId = servedForThread(callerKey, body);
      const prev = prevId ? availableConnections.find((c) => c.id === prevId && c.authType !== "apikey") : null;
      if (prev) {
        connection = prev;
        log.info("AUTH", `${provider} | continuation with no pin → keeping ${connection.id?.slice(0, 8)} (history rewritten?)`);
        try {
          const { reserveFreePiSlot } = await import("open-sse/executors/freepi.js");
          reserveFreePiSlot(connection.accessToken || connection.apiKey || "");
        } catch (_) {}
        touchConnection(connection);
        // The key that just missed gets pinned to the account that was already serving
        // this thread, so the guess above happens once per rewrite, not once per turn.
        if (conversationKey) {
          setAffinityConnection(providerId, conversationKey, connection.id);
          touchAffinity(providerId, conversationKey, connection.id);
        }
      }
    }

    const hasFreePiCliConnections =
      resolveProviderId(providerId) === "freepi" && availableConnections.some((c) => c.authType !== "apikey");
    const isAlysisProvider = resolveProviderId(providerId) === "alysis";
    const isAgentasticProvider = resolveProviderId(providerId) === "agentastic";

    if (connection) {
      // skip strategy
    } else if (isAlysisProvider) {
      const { getAlysisQueuePressure, reserveAlysisSlot, resolveAlysisKey } = await import("open-sse/executors/alysis.js");
      let best = null;
      let bestScore = Infinity;
      for (const candidate of availableConnections) {
        const pressure = getAlysisQueuePressure(resolveAlysisKey(candidate));
        const score = pressure.total * 100_000 + pressure.cooldownRemainingMs;
        if (score < bestScore) {
          best = candidate;
          bestScore = score;
        }
      }
      connection = best || availableConnections[0];
      reserveAlysisSlot(resolveAlysisKey(connection));
      if (bestScore > 0) {
        log.info("AUTH", `${provider} | all accounts busy/cooling (score ${bestScore}) → least-loaded ${connection.id?.slice(0, 8)}`);
      }
      touchConnection(connection);
    } else if (isAgentasticProvider) {
      const { getAgentasticQueuePressure, reserveAgentasticSlot, resolveAgentasticKey } = await import("open-sse/executors/agentastic.js");
      let best = null;
      let bestScore = Infinity;
      for (const candidate of availableConnections) {
        const pressure = getAgentasticQueuePressure(resolveAgentasticKey(candidate));
        const score = pressure.total * 100_000 + pressure.cooldownRemainingMs;
        if (score < bestScore) {
          best = candidate;
          bestScore = score;
        }
      }
      connection = best || availableConnections[0];
      reserveAgentasticSlot(resolveAgentasticKey(connection));
      if (bestScore > 0) {
        log.info("AUTH", `${provider} | all accounts busy/cooling (score ${bestScore}) → least-loaded ${connection.id?.slice(0, 8)}`);
      }
      touchConnection(connection);
    } else if (hasFreePiCliConnections && (strategy === "least-loaded" || strategy === "round-robin" || availableConnections.length > 1)) {
      // A stored round-robin setting is never honoured for FreePI: the upstream pins a
      // conversation to the account that started it, so rotating accounts makes the next
      // turn fail with "belongs to another free-pi account" (403). Say so once per process
      // instead of silently rewriting the config, then pick by queue depth like usual.
      if (strategy === "round-robin" && !FREE_PI_ROUND_ROBIN_WARNED.has(providerId)) {
        FREE_PI_ROUND_ROBIN_WARNED.add(providerId);
        log.warn?.("AUTH", `${provider} | round-robin is not usable with FreePI (conversations are pinned to one account) → using least-loaded`);
      }
      // FreePI allows exactly one in-flight request per token, so recency is the
      // wrong signal — each account's own queue depth is. Pick the account nobody
      // is waiting on; when all are busy, take the shortest queue instead of
      // landing behind a long stream the way blind rotation does.
      const { getFreePiQueuePressure, reserveFreePiSlot } = await import("open-sse/executors/freepi.js");
      let best = null;
      let bestLoad = Infinity;
      for (const candidate of availableConnections) {
        const pressure = candidate.authType === "apikey"
          ? { total: 0 }
          : getFreePiQueuePressure(candidate.accessToken || candidate.apiKey || "");
        if (pressure.total < bestLoad) {
          best = candidate;
          bestLoad = pressure.total;
        }
      }
      connection = best || availableConnections[0];
      // Claim it immediately: two requests selecting in the same tick would
      // otherwise both see "idle" and pile onto one account.
      if (connection.authType !== "apikey") {
        reserveFreePiSlot(connection.accessToken || connection.apiKey || "");
      }
      if (bestLoad > 0) {
        log.info("AUTH", `${provider} | all accounts busy (shortest queue ${bestLoad}) → least-loaded ${connection.id?.slice(0, 8)}`);
      }
      touchConnection(connection);
    } else if (strategy === "round-robin") {
      const stickyLimit = providerOverride.stickyRoundRobinLimit || settings.stickyRoundRobinLimit || 3;

      // Sort by lastUsed (most recent first) to find current candidate
      const byRecency = [...availableConnections].sort((a, b) => {
        if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
        if (!a.lastUsedAt) return 1;
        if (!b.lastUsedAt) return -1;
        return new Date(b.lastUsedAt) - new Date(a.lastUsedAt);
      });

      const current = byRecency[0];
      const currentCount = current?.consecutiveUseCount || 0;

      if (current && current.lastUsedAt && currentCount < stickyLimit) {
        // Stay with current account
        connection = current;
        // Update lastUsedAt and increment count (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: (connection.consecutiveUseCount || 0) + 1
        });
      } else {
        // Pick the least recently used (excluding current if possible)
        const sortedByOldest = [...availableConnections].sort((a, b) => {
          if (!a.lastUsedAt && !b.lastUsedAt) return (a.priority || 999) - (b.priority || 999);
          if (!a.lastUsedAt) return -1;
          if (!b.lastUsedAt) return 1;
          return new Date(a.lastUsedAt) - new Date(b.lastUsedAt);
        });

        connection = sortedByOldest[0];

        // Update lastUsedAt and reset count to 1 (await to ensure persistence)
        await updateProviderConnection(connection.id, {
          lastUsedAt: new Date().toISOString(),
          consecutiveUseCount: 1
        });
      }
    } else {
      // Default: fill-first (already sorted by priority in getProviderConnections)
      connection = availableConnections[0];
    }

    if (connection && conversationKey && settings.cacheAffinityEnabled !== false) {
      setAffinityConnection(providerId, conversationKey, connection.id);
    }

    let connectionSpecificData = connection.providerSpecificData || {};

    // Provider-level proxy rotation for standard providers (Round-robin live pools / Random)
    if (providerOverride.rotateStrategy && providerOverride.rotateStrategy !== "none") {
      try {
        const { getProxyPools } = await import("@/lib/db/repos/proxyPoolsRepo");
        const allPools = await getProxyPools({ isActive: true });
        const validPools = allPools.filter((p) => p.proxyUrl);
        const eligiblePools = validPools.filter((p) => !isProxyQuarantined(p.id));
        const activeList = eligiblePools.length > 0 ? eligiblePools : validPools;

        if (activeList.length > 0) {
          const poolIds = activeList.map((p) => p.id);
          const pickedPoolId = pickProxyPoolId(poolIds, providerOverride.rotateStrategy, providerId) || poolIds[0];
          if (pickedPoolId) {
            connectionSpecificData = {
              ...connectionSpecificData,
              proxyPoolId: pickedPoolId,
            };
          }
        }
      } catch (err) {
        log.warn("AUTH", `${provider} | proxy rotation resolution failed: ${err.message}`);
      }
    }

    if (connection && callerKey && resolveProviderId(providerId) === "freepi" && !isFreePiApiKeyConnection(connection)) {
      rememberServed(callerKey, connection.id, body);
    }

    const resolvedProxy = await resolveConnectionProxyConfig(connectionSpecificData);

    return {
      authType: connection.authType,
      apiKey: connection.apiKey,
      accessToken: connection.accessToken,
      refreshToken: connection.refreshToken,
      idToken: connection.idToken,
      expiresAt: connection.expiresAt,
      expiresIn: connection.expiresIn,
      lastRefreshAt: connection.lastRefreshAt,
      projectId: connection.projectId,
      connectionName: connection.displayName || connection.name || connection.email || connection.id,
      copilotToken: connection.providerSpecificData?.copilotToken,
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        connectionProxyEnabled: resolvedProxy.connectionProxyEnabled,
        connectionProxyUrl: resolvedProxy.connectionProxyUrl,
        connectionNoProxy: resolvedProxy.connectionNoProxy,
        connectionProxyPoolId: resolvedProxy.proxyPoolId || null,
        vercelRelayUrl: resolvedProxy.vercelRelayUrl || "",
      },
      connectionId: connection.id,
      // Eligible accounts left for this request. Executors use it to tell whether an
      // in-stream overload can still fail over to another account.
      availableAccountCount: availableConnections.length,
      // Include current status for optimization check
      testStatus: connection.testStatus,
      lastError: connection.lastError,
      // Pass full connection for clearAccountError to read modelLock_* keys
      _connection: connection
    };
  } finally {
    if (resolveMutex) resolveMutex();
  }
}

/**
 * Mark account+model as unavailable — locks modelLock_${model} in DB.
 * All errors (429, 401, 5xx, etc.) lock per model, not per account.
 * @param {string} connectionId
 * @param {number} status - HTTP status code from upstream
 * @param {string} errorText
 * @param {string|null} provider
 * @param {string|null} model - The specific model that triggered the error
 * @returns {{ shouldFallback: boolean, cooldownMs: number }}
 */
export async function markAccountUnavailable(connectionId, status, errorText, provider = null, model = null, resetsAtMs = null) {
  if (!connectionId) return { shouldFallback: false, cooldownMs: 0 };
  if (connectionId.startsWith("noauth-proxy")) {
    // Quarantine proxy if it failed with 403, 429, 524, 502, 504, or timeout/Abuse/Rate limit
    const isProxyFailure = status === 403 || status === 429 || status === 524 || status === 502 || status === 504 ||
      (errorText && (
        errorText.includes("Abuse") ||
        errorText.includes("timeout") ||
        errorText.includes("timed out") ||
        errorText.includes("524") ||
        errorText.includes("FreeTierError") ||
        errorText.includes("FreeUsageLimitError") ||
        errorText.includes("Rate limit exceeded") ||
        errorText.includes("ProxyConnect") ||
        errorText.includes("tunnel error") ||
        errorText.includes("ECONNRESET") ||
        errorText.includes("ECONNREFUSED")
      ));
    if (isProxyFailure) {
      const parts = connectionId.split(":");
      if (parts[1]) {
        quarantineProxy(parts[1], 3 * 60 * 1000);
      }
    }
    // A proxy failure on a free no-auth provider should rotate IMMEDIATELY (0ms) to another proxy in pool!
    return { shouldFallback: true, cooldownMs: 0 };
  }
  if (connectionId === "noauth" || connectionId === "noauth-direct" || connectionId === "agy-cli") {
    // If direct VPS IP encounters a temporary 403, 429, 524, 502, 504, try next fallback connection if available
    if (status === 403 || status === 429 || status === 524 || status === 502 || status === 504) {
      return { shouldFallback: true, cooldownMs: 15000 };
    }
    return { shouldFallback: false, cooldownMs: 0 };
  }
  const connections = await getProviderConnections({ provider });
  const conn = connections.find(c => c.id === connectionId);
  const backoffLevel = conn?.backoffLevel || 0;

  // GitHub premium-request exhaustion is account-wide until the next UTC month.
  const githubResetAtMs = githubMonthlyResetMs(status, errorText, provider);

  // Provider-specific precise cooldown (e.g. codex usage_limit_reached resets_at) overrides backoff
  let shouldFallback, cooldownMs, shouldLock, newBackoffLevel, retryOther;
  if (githubResetAtMs) {
    shouldFallback = true;
    cooldownMs = githubResetAtMs - Date.now();
    newBackoffLevel = 0;
  } else if (resetsAtMs && resetsAtMs > Date.now()) {
    shouldFallback = true;
    // Antigravity quota API and Anthropic's unified 5h/7d windows provide an
    // exact reset. Do not truncate those to the generic 30-minute cap.
    const providerId = resolveProviderId(provider);
    cooldownMs = providerId === "antigravity" || providerId === "claude"
      ? resetsAtMs - Date.now()
      : Math.min(resetsAtMs - Date.now(), MAX_RATE_LIMIT_COOLDOWN_MS);
    newBackoffLevel = 0;
  } else {
    ({ shouldFallback, cooldownMs, shouldLock, newBackoffLevel, retryOther } = checkFallbackError(status, errorText, backoffLevel, resolveProviderId(provider)));
  }
  // A rejected request is the caller's mistake, so no account gets cooled down.
  // `retryOther` is the exception: the account is healthy but holds no claim on this
  // conversation (FreePI pins a thread to one account), so the caller must move on
  // to another account instead of failing the turn.
  if (shouldLock === false) {
    if (retryOther) return { shouldFallback: true, cooldownMs: 0, retryOther: true };
    return { shouldFallback: false, cooldownMs: 0 };
  }
  if (!shouldFallback) return { shouldFallback: false, cooldownMs: 0 };

  const reason = typeof errorText === "string" ? errorText.slice(0, 200) : "Provider error";
  const resolvedProvider = resolveProviderId(provider);
  const freePiCreditError = resolvedProvider === "freepi" && isFreePiCreditOrCapError(status, errorText);
  const freecodeNonFatal403 = resolvedProvider === "freecode" && isFreecodeNonFatalForbidden(status, errorText);
  const freecodeAccountGate = resolvedProvider === "freecode" && isFreecodeAccountGate(errorText);
  const freecodeDailyQuota = resolvedProvider === "freecode" && isFreecodeDailyQuotaError(status, errorText);
  const freecodeUpstreamOutage = resolvedProvider === "freecode" && isFreecodeUpstreamOutage(status, errorText);
  const agentasticDailyQuota =
    resolvedProvider === "agentastic" && isAgentasticDailyQuotaError(status, errorText);
  const agentasticNonFatal403 =
    resolvedProvider === "agentastic" && isAgentasticNonFatalForbidden(status, errorText);
  const agentasticConcurrencyGate =
    resolvedProvider === "agentastic" && Number(status) === 429 && !agentasticDailyQuota;
  // Billing exhaustion (402) is account-wide, not model-scoped: lock EVERY
  // model on the connection (modelLock___all) so rotation cannot serve the same
  // credential under a different model name. FreePI is the exception: its
  // free_unlimited models still succeed with 0 daily credits, so scope credit/cap locks to the model.
  // Agentastic daily quota ("other than Particle 1") only locks non-free Agentastic models, leaving
  // agentastic:free unlocked; transient Agentastic 429 concurrency gates remain account-wide (N = 1).
  const isAccountWideBilling = status === 402 && !(freePiCreditError && model) && !(freecodeDailyQuota && model) && !agentasticDailyQuota;
  const agentasticQuotaTargets = agentasticDailyQuota
    ? [...new Set([
        ...getAgentasticQuotaModelIds(),
        ...(model && !isAgentasticFreeModel(resolvedProvider, model) ? [model] : []),
      ])]
    : null;
  const lockUpdate = agentasticQuotaTargets?.length
    ? Object.assign({}, ...agentasticQuotaTargets.map((m) => buildModelLockUpdate(m, cooldownMs)))
    : buildModelLockUpdate(githubResetAtMs || isAccountWideBilling || agentasticConcurrencyGate ? null : model, cooldownMs);
  const connName = conn?.displayName || conn?.name || conn?.email || connectionId.slice(0, 8);
  const settings = await getSettings();

  // If an account is permanently dead (401 invalid key, 403 forbidden/banned, 402 out of credits/insufficient balance),
  // auto-delete it immediately when autoDeleteDeadKeys is enabled.
  const isDeadAuth = status === 401 || (status === 403 && !freePiCreditError && !freecodeNonFatal403 && !agentasticNonFatal403);
  const rawOutOfCredits = status === 402 || (typeof errorText === "string" && (
    errorText.toLowerCase().includes("insufficient_quota") ||
    errorText.toLowerCase().includes("quota exceeded") ||
    errorText.toLowerCase().includes("out of credits") ||
    errorText.toLowerCase().includes("balance is insufficient") ||
    errorText.toLowerCase().includes("token quota exhausted") ||
    errorText.toLowerCase().includes("invalid_api_key")
  ));

  const isOutOfCredits = !freePiCreditError && !freecodeDailyQuota && !agentasticDailyQuota && rawOutOfCredits;

  if (settings.autoDeleteDeadKeys === true || settings.autoPruneDeadConnections === true) {
    if (isDeadAuth || isOutOfCredits) {
      try {
        const { deleteProviderConnection } = await import("@/lib/localDb");
        await deleteProviderConnection(connectionId);
        log.warn("AUTH", `🗑 Auto-deleted dead/exhausted connection ${connName} [${status}]`);
        return { shouldFallback: true, cooldownMs: 0 };
      } catch (e) {
        log.error("AUTH", `Failed to auto-delete dead connection ${connectionId}:`, e.message);
      }
    }
  }

  // Determine if this error is strictly scoped to a specific model or affects the whole account.
  // Model-scoped errors include:
  // - Any rate limit (429) or model quota/capacity failure when a model is specified
  // - Any plan restriction (400, 404, 406, "model is not supported", "model_not_found") when a model is specified
  // Account-wide failures include:
  // - 401 / 403 (dead or revoked authentication)
  // - 402 / out of credits (insufficient balance across the whole account)
  // - Global rate limits without a model or with githubResetAtMs (account-level lock)
  // - Freecode client/onboarding gates and repeated 502/503/504/524/529 outages
  const isTransientAccountGate = agentasticConcurrencyGate;
  const isQuotaModelGroup = Boolean(agentasticQuotaTargets?.length);
  const isModelScoped =
    Boolean(model) &&
    !githubResetAtMs &&
    !isDeadAuth &&
    !isOutOfCredits &&
    !freecodeAccountGate &&
    !freecodeUpstreamOutage &&
    !isTransientAccountGate &&
    !isQuotaModelGroup;

  // Trip circuit breaker on actual connection/server-level errors (not per-model rate limits or model restrictions)
  if (shouldFallback && connectionId && connectionId !== "noauth") {
    const cdDuration = cooldownMs || (githubResetAtMs ? Math.max(1000, githubResetAtMs - Date.now()) : 30000);
    if (isQuotaModelGroup) {
      // Lock all quota-limited Agentastic models while keeping agentastic:free (Particle 1) active
      for (const m of agentasticQuotaTargets) {
        cooldownRegistry.mark(`${connectionId}|${m}`, cdDuration, reason);
      }
      log.info("COOLDOWN", `⏳ Connection ${connName} [agentastic] locked ${agentasticQuotaTargets.length} quota models for ${Math.round(cdDuration / 1000)}s (agentastic:free remains active)`);
    } else if (isModelScoped) {
      // Cooldown ONLY this model on this connection; do NOT trip circuit breaker on the whole account
      cooldownRegistry.mark(`${connectionId}|${model}`, cdDuration, reason);
      log.info("COOLDOWN", `⏳ Connection ${connName} model [${model}] placed in cooldown for ${Math.round(cdDuration / 1000)}s`);
    } else if (isTransientAccountGate) {
      // Account-wide transient concurrency gate: block all models on this connection briefly without tripping the circuit breaker
      cooldownRegistry.mark(connectionId, cdDuration, reason);
      log.info("COOLDOWN", `⏳ Connection ${connName} [${provider}] placed in account gate cooldown for ${Math.round(cdDuration / 1000)}s`);
    } else {
      // Trip circuit breaker on actual account/connection-level errors
      cooldownRegistry.mark(connectionId, cdDuration, reason);
      tripCircuitBreaker(connectionId, { status, error: reason, provider, model });
      log.info("COOLDOWN", `⏳ Connection ${connName} [${provider}] placed in account cooldown for ${Math.round(cdDuration / 1000)}s`);
    }
  }

  const updatePayload = {
    ...lockUpdate,
    lastError: reason,
    errorCode: status,
    lastErrorAt: new Date().toISOString(),
    backoffLevel: newBackoffLevel ?? backoffLevel
  };

  // Only mark the entire connection testStatus as "unavailable" if it is an account-level failure.
  // If only specific models or transient concurrency gate are locked, keep testStatus intact ("active").
  if (!isModelScoped && !isTransientAccountGate && !isQuotaModelGroup) {
    updatePayload.testStatus = "unavailable";
  }

  await updateProviderConnection(connectionId, updatePayload);

  const lockKey = Object.keys(lockUpdate)[0];
  log.warn("AUTH", `${connName} locked ${lockKey} for ${Math.round(cooldownMs / 1000)}s [${status}]`);

  if (provider && status && reason) {
    console.error(`❌ ${provider} [${status}]: ${reason}`);
  }

  return { shouldFallback: true, cooldownMs };
}

/**
 * Clear account error status on successful request.
 * - Clears modelLock_${model} (the model that just succeeded)
 * - Lazy-cleans any other expired modelLock_* keys
 * - Resets error state only if no active locks remain
 * @param {string} connectionId
 * @param {object} currentConnection - credentials object (has _connection) or raw connection
 * @param {string|null} model - model that succeeded
 */
export async function clearAccountError(connectionId, currentConnection, model = null) {
  if (!connectionId || connectionId === "noauth") return;
  recordCircuitSuccess(connectionId);
  const conn = currentConnection._connection || currentConnection;
  const now = Date.now();
  const allLockKeys = Object.keys(conn).filter(k => k.startsWith("modelLock_"));

  if (!conn.testStatus && !conn.lastError && allLockKeys.length === 0) return;

  // Keys to clear: current model's lock + all expired locks
  const keysToClear = allLockKeys.filter(k => {
    if (model && k === `modelLock_${model}`) return true; // succeeded model
    if (model && k === "modelLock___all") return true;    // account-level lock
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() <= now;   // expired
  });

  if (keysToClear.length === 0 && conn.testStatus !== "unavailable" && !conn.lastError) return;

  // Check if any active locks remain after clearing
  const remainingActiveLocks = allLockKeys.filter(k => {
    if (keysToClear.includes(k)) return false;
    const expiry = conn[k];
    return expiry && new Date(expiry).getTime() > now;
  });

  const clearObj = Object.fromEntries(keysToClear.map(k => [k, null]));

  // Only reset error state if no active locks remain
  if (remainingActiveLocks.length === 0) {
    Object.assign(clearObj, {
      testStatus: "active",
      lastError: null,
      errorCode: null,
      lastErrorAt: null,
      backoffLevel: 0
    });
  }

  await updateProviderConnection(connectionId, clearObj);
}

const RATE_LIMIT_STATUS = 429;

function getWindowRemainingPercent(window) {
  if (!window || typeof window !== "object" || window.unlimited) return null;
  if (typeof window.remainingPercentage === "number") return window.remainingPercentage;
  const total = Number(window.total);
  const used = Number(window.used);
  if (total > 0 && Number.isFinite(used)) return ((total - used) / total) * 100;
  return null;
}

/** True only when the usage read measured at least one window and none is exhausted. */
function hasQuotaCapacity(quotas) {
  const measured = Object.values(quotas || {}).map(getWindowRemainingPercent).filter((v) => v !== null);
  return measured.length > 0 && measured.every((v) => v > 0);
}

/** Whether a usage read proves the upstream limit behind this lock key is free again. */
function isLockReleasedByUsage(provider, usage, lockKey) {
  if (provider === "codex") return usage.limitReached === false;
  if (provider === "claude") {
    const model = lockKey === MODEL_LOCK_ALL ? null : lockKey.slice(MODEL_LOCK_PREFIX.length);
    return isClaudeUsageAvailable(usage, model);
  }
  return hasQuotaCapacity(usage.quotas);
}

/**
 * Unlock a 429-limited account when a usage read shows its quota is available again
 * (reset or quota bought outside router). Other errors (401/403/5xx) are left alone.
 * @param {string} connectionId
 * @param {object} usage - result of getUsageForProvider
 * @param {number} readStartedAt - ms timestamp taken before the usage read
 * @returns {Promise<boolean>} true when the account was unlocked
 */
export async function releaseRateLimitFromUsage(connectionId, usage, readStartedAt) {
  if (!usage?.quotas || usage.message) return false;
  // Re-read: a fresh 429 may have landed while usage was in flight.
  const conn = await getProviderConnectionById(connectionId);
  if (!conn || Number(conn.errorCode) !== RATE_LIMIT_STATUS) return false;
  if (new Date(conn.lastErrorAt).getTime() > readStartedAt) return false;

  const now = Date.now();
  const lockKeys = Object.keys(conn).filter((k) => k.startsWith(MODEL_LOCK_PREFIX) && conn[k]);
  const activeLocks = lockKeys.filter((k) => new Date(conn[k]).getTime() > now);
  let released;
  if (activeLocks.length) {
    released = activeLocks.filter((k) => isLockReleasedByUsage(conn.provider, usage, k));
    if (released.length === 0) return false;
  } else {
    // Locks already expired but the 429 status stayed: clear it only when usage proves capacity.
    if (!isLockReleasedByUsage(conn.provider, usage, MODEL_LOCK_ALL)) return false;
    released = [];
  }

  // Clear the released locks plus any expired ones.
  const update = Object.fromEntries(lockKeys
    .filter((k) => released.includes(k) || !activeLocks.includes(k))
    .map((k) => [k, null]));
  if (released.length === activeLocks.length) {
    Object.assign(update, { testStatus: "active", lastError: null, errorCode: null, lastErrorAt: null, backoffLevel: 0 });
  }
  await updateProviderConnection(conn.id, update);
  log.info("AUTH", `${conn.provider} | usage shows quota available, released ${released.length || "stale"} 429 lock(s) for ${conn.id?.slice(0, 8)}`);
  return true;
}

/**
 * Extract API key from request headers
 */
export function extractApiKey(request) {
  // Check Authorization header first
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }

  // Check Anthropic x-api-key header
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey) {
    return xApiKey;
  }

  return null;
}

/**
 * Validate API key (optional - for local use can skip)
 */
export async function isValidApiKey(apiKey, requestedModel = null, clientIp = null) {
  if (!apiKey) return false;
  return await validateApiKey(apiKey, requestedModel, clientIp);
}

