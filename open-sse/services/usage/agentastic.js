import {
  AGENTASTIC_USAGE_SUMMARY_URL,
  AGENTASTIC_USAGE_URL,
  AGENTASTIC_USER_AGENT,
  AGENTASTIC_USER_URL,
  resolveAgentasticToken,
} from "../../executors/agentastic.js";
import { fetchWithTimeout } from "./shared.js";

function formatPlanLabel(tier, isVip = false) {
  const clean = typeof tier === "string" ? tier.trim() : "";
  const suffix = isVip ? " (VIP)" : "";
  if (!clean || clean.toLowerCase() === "free") return `Agentastic Hobby (Free)${suffix}`;
  const titled = clean.charAt(0).toUpperCase() + clean.slice(1);
  return `${titled.startsWith("Agentastic") ? titled : `Agentastic ${titled}`}${suffix}`;
}

function formatHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    "User-Agent": AGENTASTIC_USER_AGENT,
    "accept-encoding": "identity",
  };
}

/**
 * Fetch Agentastic account tier (/v1/user), current billing-cycle summary & live limits
 * (/v1/usage/summary?period=current&meter=customer_spend_nanos), falling back to 30-day
 * usage (/v1/usage) when summary data is unavailable.
 * @param {object} connection
 * @param {object|null} proxyOptions
 */
export async function getAgentasticUsage(connection, proxyOptions = null) {
  const token = resolveAgentasticToken(connection);
  if (!token) {
    return { plan: "Agentastic Hobby (Free)", message: "Agentastic token invalid or missing." };
  }

  const headers = formatHeaders(token);
  const [userRes, summaryRes] = await Promise.all([
    fetchWithTimeout(AGENTASTIC_USER_URL, { method: "GET", headers }, 10_000, proxyOptions),
    fetchWithTimeout(AGENTASTIC_USAGE_SUMMARY_URL, { method: "GET", headers }, 10_000, proxyOptions).catch(() => null),
  ]);

  const userBody = await userRes.json().catch(() => ({}));
  if (userRes.status === 401 || userRes.status === 403) {
    return {
      plan: "Agentastic Hobby (Free)",
      message: userBody?.error?.message || userBody?.message || `Agentastic authentication failed (${userRes.status}). Sign in again.`,
    };
  }
  if (!userRes.ok) {
    return {
      plan: "Agentastic Hobby (Free)",
      message: userBody?.error?.message || userBody?.message || `Agentastic user API error (${userRes.status})`,
    };
  }

  const summaryBody = summaryRes && summaryRes.ok ? await summaryRes.json().catch(() => null) : null;
  const planTier = summaryBody?.account?.display_name || summaryBody?.account?.plan || userBody?.tier;
  const plan = formatPlanLabel(planTier, Boolean(summaryBody?.account?.is_vip));
  const quotas = {};

  const resetAt = summaryBody?.period?.resets_at || summaryBody?.period?.ends_at || undefined;
  const totals = summaryBody?.totals;

  if (totals && typeof totals === "object") {
    const totalRequests = Number(totals.requests);
    const successfulRequests = Number(totals.successful_requests);
    const totalTokens = Number(totals.total_tokens);
    const providerCost = Number(totals?.provider_cost?.amount);

    if (Number.isFinite(totalRequests) && totalRequests >= 0) {
      quotas["Requests (Cycle)"] = {
        used: totalRequests,
        total: totalRequests,
        remaining: Number.isFinite(successfulRequests) ? successfulRequests : totalRequests,
        unlimited: true,
        ...(resetAt ? { resetAt } : {}),
      };
    }

    if (Number.isFinite(totalTokens) && totalTokens >= 0) {
      quotas["Tokens (Cycle)"] = {
        used: totalTokens,
        total: totalTokens,
        remaining: totalTokens,
        unlimited: true,
        ...(resetAt ? { resetAt } : {}),
      };
    }

    if (Number.isFinite(providerCost) && providerCost >= 0) {
      quotas["Estimated Value (Cycle)"] = {
        used: Number(providerCost.toFixed(6)),
        total: Number(providerCost.toFixed(6)),
        remaining: 0,
        unlimited: true,
        currency: totals?.provider_cost?.currency || "USD",
        ...(resetAt ? { resetAt } : {}),
      };
    }

    const meter = summaryBody?.meter || summaryBody?.credits;
    const spendLimit = Number(meter?.limit);
    const spendUsed = Number(meter?.used);
    const spendRemaining = Number(meter?.remaining);
    if (Number.isFinite(spendLimit) && spendLimit > 0 && Number.isFinite(spendUsed) && spendUsed >= 0) {
      quotas["Included Spend"] = {
        used: Number(spendUsed.toFixed(6)),
        total: Number(spendLimit.toFixed(6)),
        remaining: Number.isFinite(spendRemaining) ? Number(Math.max(0, spendRemaining).toFixed(6)) : Number(Math.max(0, spendLimit - spendUsed).toFixed(6)),
        unlimited: false,
        currency: "USD",
        ...(resetAt ? { resetAt } : {}),
      };
    }

    const maxConcurrent = Number(summaryBody?.limits?.max_concurrent_requests);
    const activeRequests = Number(summaryBody?.limits?.active_requests);
    if (Number.isFinite(maxConcurrent) && maxConcurrent > 0) {
      const usedSlots = Number.isFinite(activeRequests) && activeRequests >= 0 ? activeRequests : 0;
      quotas["Concurrent Slots"] = {
        used: usedSlots,
        total: maxConcurrent,
        remaining: Math.max(0, maxConcurrent - usedSlots),
        unlimited: false,
      };
    }

    const rpmLimit = Number(summaryBody?.limits?.requests_per_minute);
    if (Number.isFinite(rpmLimit) && rpmLimit > 0) {
      quotas["RPM Limit"] = {
        used: 0,
        total: rpmLimit,
        remaining: rpmLimit,
        unlimited: true,
      };
    }

    return {
      plan,
      ...(resetAt ? { resetAt } : {}),
      quotas,
    };
  }

  const usageRes = await fetchWithTimeout(AGENTASTIC_USAGE_URL, { method: "GET", headers }, 10_000, proxyOptions).catch(() => null);
  if (usageRes && usageRes.ok) {
    const usageBody = await usageRes.json().catch(() => ({}));
    const periodDays = Number(usageBody?.period_days) || 30;
    const totalRequests = Number(usageBody?.total_requests);
    const successfulRequests = Number(usageBody?.successful_requests);
    const totalTokens = Number(usageBody?.total_tokens_used);
    const totalCost = Number(usageBody?.total_cost);

    if (Number.isFinite(totalRequests) && totalRequests >= 0) {
      quotas[`Requests (${periodDays}d)`] = {
        used: totalRequests,
        total: totalRequests,
        remaining: Number.isFinite(successfulRequests) ? successfulRequests : totalRequests,
        unlimited: true,
      };
    }

    if (Number.isFinite(totalTokens) && totalTokens >= 0) {
      quotas[`Tokens (${periodDays}d)`] = {
        used: totalTokens,
        total: totalTokens,
        remaining: totalTokens,
        unlimited: true,
      };
    }

    if (Number.isFinite(totalCost) && totalCost >= 0) {
      quotas[`Estimated Value (${periodDays}d)`] = {
        used: Number(totalCost.toFixed(6)),
        total: Number(totalCost.toFixed(6)),
        remaining: 0,
        unlimited: true,
        currency: "USD",
      };
    }
  }

  return {
    plan,
    quotas,
  };
}
