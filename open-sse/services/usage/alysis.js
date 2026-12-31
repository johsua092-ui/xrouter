import crypto from "node:crypto";
import {
  ALYSIS_ACCOUNT_STATUS_URL,
  ALYSIS_MODELS_URL,
  buildAlysisUsageHeaders,
  resolveAlysisKey,
} from "../../executors/alysis.js";
import { fetchWithTimeout, parseResetTime } from "./shared.js";

const USAGE_CACHE_TTL_MS = 60_000;
const USAGE_FAIL_CACHE_TTL_MS = 5_000;
const MAX_USAGE_CACHE_ENTRIES = 256;
const usageCache = new Map();
const usageInflight = new Map();

function usageCacheKey(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex").slice(0, 24);
}

export function clearAlysisUsageCache() {
  usageCache.clear();
  usageInflight.clear();
}

function microToUsd(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Number((value / 1_000_000).toFixed(6));
}

function formatPlanLabel(tier) {
  const clean = typeof tier === "string" ? tier.trim() : "";
  if (!clean) return "Alysis Free";
  return `Alysis ${clean.charAt(0).toUpperCase()}${clean.slice(1)}`;
}

/**
 * Fetch live Alysis Code balance & rolling 5h / 7d credit windows from account-status.
 * @param {object} connection
 * @param {object|null} proxyOptions
 */
export async function getAlysisUsage(connection, proxyOptions = null, options = {}) {
  const key = resolveAlysisKey(connection);
  if (!key) {
    return { plan: "Alysis Free", message: "Alysis token invalid or missing." };
  }

  const cacheId = usageCacheKey(key);
  const now = Date.now();
  if (!options?.force && !proxyOptions) {
    const cached = usageCache.get(cacheId);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
    const inflight = usageInflight.get(cacheId);
    if (inflight) return inflight;
  }

  const task = (async () => {
    const res = await fetchWithTimeout(
      ALYSIS_ACCOUNT_STATUS_URL,
      {
        method: "GET",
        headers: buildAlysisUsageHeaders(key),
      },
      10_000,
      proxyOptions,
    );

    const body = await res.json().catch(() => ({}));
    if (res.status === 401 || res.status === 403) {
      return {
        plan: "Alysis Free",
        message: body?.error?.message || body?.message || `Alysis authentication failed (${res.status}). Sign in again.`,
      };
    }
    if (!res.ok) {
      return {
        plan: "Alysis Free",
        message: body?.error?.message || body?.message || `Alysis account-status error (${res.status})`,
      };
    }

    const billing = body?.billing && typeof body.billing === "object" ? body.billing : {};
    const plan = formatPlanLabel(billing.tier);
    const quotas = {};

    const balanceUsd = microToUsd(billing.balance_microusd);
    const allowanceUsd = microToUsd(billing.free_allowance_microusd ?? billing.base_free_allowance_microusd);
    const refillAt = parseResetTime(billing.current_period_end || billing.free_next_refill_at || billing.weekly?.resets_at);

    const burn5hUsd = microToUsd(billing.burn_5h_microusd);
    const cap5hUsd = microToUsd(billing.cap_5h_microusd);
    if (cap5hUsd !== null && cap5hUsd > 0 && burn5hUsd !== null) {
      quotas["Session (5h)"] = {
        used: burn5hUsd,
        total: cap5hUsd,
        remaining: Number(Math.max(0, cap5hUsd - burn5hUsd).toFixed(6)),
        unlimited: false,
        currency: "USD",
      };
    }

    const burn7dUsd = microToUsd(billing.burn_7d_microusd ?? billing.weekly?.used_microusd);
    const cap7dUsd = microToUsd(billing.cap_7d_microusd ?? billing.weekly?.budget_microusd);
    const weeklyResetAt = parseResetTime(billing.weekly?.resets_at || billing.free_next_refill_at);
    if (cap7dUsd !== null && cap7dUsd > 0 && burn7dUsd !== null) {
      quotas["Weekly (7d)"] = {
        used: burn7dUsd,
        total: cap7dUsd,
        remaining: Number(Math.max(0, cap7dUsd - burn7dUsd).toFixed(6)),
        unlimited: false,
        currency: "USD",
        resetAt: weeklyResetAt,
      };
    }

    if (balanceUsd !== null) {
      const totalBal = allowanceUsd !== null && allowanceUsd > 0 ? Math.max(allowanceUsd, balanceUsd) : balanceUsd;
      quotas["Credits"] = {
        used: Number(Math.max(0, totalBal - balanceUsd).toFixed(6)),
        total: balanceUsd,
        remaining: balanceUsd,
        isCreditBalance: true,
        unlimited: Boolean(billing.unlimited_credits),
        currency: "USD",
        resetAt: refillAt,
      };
    }

    return {
      plan,
      quotas,
      account: {
        email: body?.email || null,
        displayName: body?.display_name || null,
      },
    };
  })()
    .then((result) => {
      if (!proxyOptions) {
        if (usageCache.size >= MAX_USAGE_CACHE_ENTRIES) {
          const firstKey = usageCache.keys().next().value;
          if (firstKey !== undefined) usageCache.delete(firstKey);
        }
        const ttl = result?.message ? USAGE_FAIL_CACHE_TTL_MS : USAGE_CACHE_TTL_MS;
        usageCache.set(cacheId, { value: result, expiresAt: Date.now() + ttl });
      }
      return result;
    })
    .catch((err) => {
      const errResult = { plan: "Alysis Free", message: err?.message || "Alysis account-status error" };
      if (!proxyOptions) {
        usageCache.set(cacheId, { value: errResult, expiresAt: Date.now() + USAGE_FAIL_CACHE_TTL_MS });
      }
      return errResult;
    })
    .finally(() => {
      usageInflight.delete(cacheId);
    });

  if (!options?.force && !proxyOptions) {
    usageInflight.set(cacheId, task);
  }
  return task;
}

/**
 * Probe Alysis gateway /llm/v1/models to catch account_restricted accounts that still return 200 on account-status.
 */
export async function probeAlysisGateway(connection, proxyOptions = null) {
  const key = resolveAlysisKey(connection);
  if (!key) return { valid: false, error: "Alysis token invalid or missing." };

  const usage = await getAlysisUsage(connection, proxyOptions, { force: true });
  if (usage?.message) {
    return { valid: false, error: usage.message };
  }

  try {
    const modelsRes = await fetchWithTimeout(
      ALYSIS_MODELS_URL,
      { method: "GET", headers: buildAlysisUsageHeaders(key) },
      10_000,
      proxyOptions,
    );
    if (!modelsRes.ok) {
      const body = await modelsRes.json().catch(() => ({}));
      const msg = body?.error?.message || body?.message || `Alysis gateway returned ${modelsRes.status}`;
      return { valid: false, error: msg };
    }
  } catch (err) {
    return { valid: false, error: err?.message || "Alysis gateway probe failed" };
  }

  return { valid: true, message: usage?.plan || "Alysis Code connection verified" };
}
