import {
  FREECODE_MODELS_URL,
  FREECODE_USAGE_URL,
  freecodeFetch,
  syncFreecodeVersion,
} from "../freecodeClient.js";
import { parseResetTime } from "./shared.js";

async function fetchWorkspaceEndpoints(accessToken, dpopPrivateJwk, proxyOptions) {
  const [usageRes, modelsRes] = await Promise.allSettled([
    freecodeFetch(FREECODE_USAGE_URL, {
      method: "GET",
      accessToken,
      dpopPrivateJwk,
      signal: AbortSignal.timeout(8000),
      proxyOptions,
    }),
    freecodeFetch(FREECODE_MODELS_URL, {
      method: "GET",
      accessToken,
      dpopPrivateJwk,
      signal: AbortSignal.timeout(8000),
      proxyOptions,
    }),
  ]);
  return {
    uResp: usageRes.status === "fulfilled" ? usageRes.value : null,
    mResp: modelsRes.status === "fulfilled" ? modelsRes.value : null,
  };
}

async function readErrorPayload(resp) {
  if (!resp) return { code: "", message: "" };
  const text = (await resp.clone().text().catch(() => "")).slice(0, 2048);
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return {
    code: String(json?.code || json?.error?.code || ""),
    message: String(json?.error?.message || json?.message || "").trim(),
    json,
  };
}

/**
 * Fetch live Freecode daily usage percentage & Gemini promotion quota.
 * @param {object} connection
 * @param {object|null} proxyOptions
 */
export async function getFreecodeUsage(connection, proxyOptions = null) {
  const accessToken = connection?.accessToken || connection?.apiKey || "";
  const dpopPrivateJwk = connection?.providerSpecificData?.dpopPrivateJwk;
  if (!accessToken || !dpopPrivateJwk) {
    return { plan: "Freecode Free", message: "Freecode session is missing access token or DPoP key. Sign in again." };
  }

  let { uResp, mResp } = await fetchWorkspaceEndpoints(accessToken, dpopPrivateJwk, proxyOptions);

  const versionProbe = [uResp, mResp].find((r) => r && (r.status === 403 || r.status === 409));
  if (versionProbe) {
    const probeErr = await readErrorPayload(versionProbe);
    if (/desktop_client_required|client_update_required/i.test(probeErr.code || probeErr.message)) {
      await syncFreecodeVersion(proxyOptions);
      ({ uResp, mResp } = await fetchWorkspaceEndpoints(accessToken, dpopPrivateJwk, proxyOptions));
    }
  }

  const authResp = [uResp, mResp].find((r) => r && (r.status === 401 || r.status === 403));
  if (authResp) {
    const authErr = await readErrorPayload(authResp);
    const detail = authErr.message || "Sign in again.";
    return {
      plan: "Freecode Free",
      message: `Freecode session expired (${authResp.status}): ${detail}`,
    };
  }

  const usageJson = uResp?.ok ? await uResp.json().catch(() => null) : null;
  const modelsJson = mResp?.ok ? await mResp.json().catch(() => null) : null;

  const quotas = {};
  const today = usageJson?.usage?.today;
  if (today && Number.isFinite(today.usedRatio)) {
    const usedPct = Math.min(100, Math.max(0, Math.round(today.usedRatio * 10000) / 100));
    quotas["Daily Free"] = {
      used: usedPct,
      total: 100,
      remainingPercentage: Number((100 - usedPct).toFixed(2)),
      percentageIsUsed: true,
      unlimited: false,
      resetAt: parseResetTime(today.resetsAt),
    };
  }

  const promo = modelsJson?.promotion;
  if (promo && Number.isFinite(promo.usedRatio)) {
    const promoPct = Math.min(100, Math.max(0, Math.round(promo.usedRatio * 10000) / 100));
    quotas[`${promo.label || "Gemini Helium"} Promo`] = {
      used: promoPct,
      total: 100,
      remainingPercentage: Number((100 - promoPct).toFixed(2)),
      percentageIsUsed: true,
      unlimited: false,
      resetAt: parseResetTime(promo.resetsAt),
    };
  }

  if (Object.keys(quotas).length === 0) {
    return { plan: "Freecode Free", message: "Freecode usage API temporarily unavailable." };
  }

  return {
    plan: "Freecode Free",
    quotas,
  };
}
