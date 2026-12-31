import {
  AGENTASTIC_USAGE_URL,
  AGENTASTIC_USER_AGENT,
  AGENTASTIC_USER_URL,
  resolveAgentasticToken,
} from "../../executors/agentastic.js";
import { fetchWithTimeout } from "./shared.js";

function formatPlanLabel(tier) {
  const clean = typeof tier === "string" ? tier.trim() : "";
  if (!clean || clean.toLowerCase() === "free") return "Agentastic Hobby (Free)";
  return `Agentastic ${clean.charAt(0).toUpperCase()}${clean.slice(1)}`;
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
 * Fetch Agentastic account tier (/v1/user) and 30-day usage summary (/v1/usage).
 * @param {object} connection
 * @param {object|null} proxyOptions
 */
export async function getAgentasticUsage(connection, proxyOptions = null) {
  const token = resolveAgentasticToken(connection);
  if (!token) {
    return { plan: "Agentastic Hobby (Free)", message: "Agentastic token invalid or missing." };
  }

  const headers = formatHeaders(token);
  const [userRes, usageRes] = await Promise.all([
    fetchWithTimeout(AGENTASTIC_USER_URL, { method: "GET", headers }, 10_000, proxyOptions),
    fetchWithTimeout(AGENTASTIC_USAGE_URL, { method: "GET", headers }, 10_000, proxyOptions).catch(() => null),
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

  const plan = formatPlanLabel(userBody?.tier);
  const quotas = {};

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
