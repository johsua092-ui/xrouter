import crypto from "node:crypto";
import { getProviderConnectionById, updateProviderConnection, getProviderNodeById, deleteProviderConnection } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { testProxyUrl } from "@/lib/network/proxyTest";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";
import { getDefaultModel } from "open-sse/config/providerModels.js";
import { probeDesearchApiKey } from "open-sse/services/desearch.js";
import { GOOGLE_AI_PLAN_USER_AGENT } from "open-sse/providers/registry/google-ai-plan.js";
import { resolveOllamaLocalHost, PROVIDERS } from "open-sse/config/providers.js";
import { createKimiApiKeyProbe, isKimiApiKeyAccepted } from "open-sse/services/kimi.js";
import {
  NOUS_VALIDATION_MODEL,
  createNousApiKeyProbe,
  getNousApiKeyValidationError,
  isNousApiKeyAccepted,
} from "open-sse/services/nous.js";
import { refreshNousToken } from "open-sse/services/tokenRefresh.js";
import {
  acquireFreePiQueueLock,
  isFreePiApiKeyConnection,
  probeFreePiInferenceApiKey,
} from "open-sse/executors/freepi.js";
import { CODEX_CLI_VERSION } from "open-sse/config/appConstants.js";
import { buildKiroIdentityHeaders } from "open-sse/shared/kiroIdentity.js";
import {
  refreshProviderCredentials,
  shouldRefreshCredentials,
} from "open-sse/services/oauthCredentialManager.js";
import {
  GEMINI_CONFIG,
  ANTIGRAVITY_CONFIG,
  KIRO_CONFIG,
  CLAUDE_CONFIG,
  CLINE_CONFIG,
  KILOCODE_CONFIG,
  KIMCHI_CONFIG,
  OPENCODE_CONSOLE_CONFIG,
} from "@/lib/oauth/constants/oauth";
import { buildClineHeaders } from "@/shared/utils/clineAuth";

/**
 * FreePI health probe.
 * /me and /me/stats reject CLI tokens with 401 "invalid or expired token" even
 * while /v1/chat/completions serves traffic, so any GET-based check reports a
 * healthy account as dead. The only honest signal is one token of real output.
 */
async function probeFreePi(connection, effectiveProxy = null) {
  if (isFreePiApiKeyConnection(connection)) {
    const probe = await probeFreePiInferenceApiKey(connection?.apiKey, {
      fetchFn: (url, init) => fetchWithConnectionProxy(url, init, effectiveProxy),
      signal: AbortSignal.timeout(10000),
    });
    return { valid: probe.valid, error: probe.error, refreshed: false };
  }

  const token = connection?.accessToken || connection?.apiKey;
  if (!token) return { valid: false, error: "Missing FreePI token", refreshed: false };
  let releaseLock = () => Promise.resolve();
  try {
    releaseLock = await acquireFreePiQueueLock(token);
    const res = await fetchWithConnectionProxy(
      "https://api.freepi.ai/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "x-client-version": process.env.FREEPI_CLI_VERSION || "0.6.28",
          "x-session-id": crypto.randomUUID(),
        },
        body: JSON.stringify({
          model: "particle",
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 1,
          stream: false,
        }),
      },
      effectiveProxy,
    );
    if (res.ok) return { valid: true, error: null, refreshed: false };
    const text = await res.text().catch(() => "");
    return {
      valid: false,
      refreshed: false,
      error: text.includes("invalid or expired token")
        ? "FreePI token expired — sign in again"
        : `FreePI responded ${res.status}`,
    };
  } catch (err) {
    return { valid: false, refreshed: false, error: `FreePI probe failed: ${err.message}` };
  } finally {
    await releaseLock().catch(() => {});
  }
}

// OAuth provider test endpoints
const OAUTH_TEST_CONFIG = {
  "google-ai-plan": {
    // Plan quota lookup: proves the per-user quota grant without spending the allowance
    url: "https://generativelanguage.googleapis.com/v1alpha/models/gemini-4-hydrogen:getUsagePerUserQuota",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: { Accept: "application/json", "User-Agent": GOOGLE_AI_PLAN_USER_AGENT },
    // A model outside the account's plan answers 400 "not supported for
    // per-user quota" — it still proves the token authenticated, so don't mark
    // the whole connection failed when Hydrogen isn't offered.
    acceptStatuses: [400],
    acceptBodyPattern: /not supported for per-user quota|aren't supported for this request|isn't supported for this request/i,
    refreshable: true,
  },
  adcode: {
    checkExpiry: false,
    refreshable: false,
    customTest: async (connection, effectiveProxy) => {
      const { getAdcodeUsage } = await import("open-sse/services/usage/adcode.js");
      const usage = await getAdcodeUsage(connection, effectiveProxy);
      if (usage?.message && (!usage.quotas || Object.keys(usage.quotas).length === 0)) {
        return { valid: false, error: usage.message };
      }
      if (usage?.message) {
        return { valid: false, error: usage.message };
      }
      return { valid: true, message: usage?.plan || "ADCode connection verified" };
    },
  },
  alysis: {
    checkExpiry: false,
    refreshable: false,
    customTest: async (connection, effectiveProxy) => {
      const { probeAlysisGateway } = await import("open-sse/services/usage/alysis.js");
      const probed = await probeAlysisGateway(connection, effectiveProxy);
      if (!probed.valid) {
        return { valid: false, error: probed.error };
      }
      return { valid: true, message: probed.message || "Alysis Code connection verified" };
    },
  },
  agentastic: {
    checkExpiry: true,
    refreshable: true,
    customTest: async (connection, effectiveProxy) => {
      const { getAgentasticUsage } = await import("open-sse/services/usage/agentastic.js");
      const { refreshAgentasticToken } = await import("open-sse/executors/agentastic.js");
      let usage = await getAgentasticUsage(connection, effectiveProxy);
      if (!usage?.message) {
        return { valid: true, message: usage?.plan || "Agentastic connection verified", refreshed: false, newTokens: null };
      }
      if (connection?.refreshToken) {
        const refreshed = await refreshAgentasticToken(connection.refreshToken, connection, console, effectiveProxy);
        if (refreshed?.accessToken) {
          const nextConn = {
            ...connection,
            accessToken: refreshed.accessToken,
            refreshToken: refreshed.refreshToken || connection.refreshToken,
          };
          usage = await getAgentasticUsage(nextConn, effectiveProxy);
          if (!usage?.message) {
            return {
              valid: true,
              message: usage?.plan || "Agentastic connection verified",
              refreshed: true,
              newTokens: {
                accessToken: refreshed.accessToken,
                refreshToken: refreshed.refreshToken,
                expiresIn: refreshed.expiresIn,
                ...(refreshed.providerSpecificData ? { providerSpecificData: refreshed.providerSpecificData } : {}),
              },
            };
          }
        }
      }
      return { valid: false, error: usage?.message || "Agentastic connection test failed", refreshed: false };
    },
  },
  freecode: {
    checkExpiry: true,
    refreshable: true,
    customTest: async (connection, effectiveProxy) => {
      const { readFreecodeSession } = await import("open-sse/services/freecodeClient.js");
      const token = connection?.accessToken || connection?.apiKey;
      const dpopPrivateJwk = connection?.providerSpecificData?.dpopPrivateJwk;
      if (!token || !dpopPrivateJwk) {
        return { valid: false, error: "Missing Freecode OAuth token or DPoP key" };
      }
      try {
        const user = await readFreecodeSession(token, dpopPrivateJwk, effectiveProxy);
        return { valid: true, message: user?.email ? `Freecode verified (${user.email})` : "Freecode connection verified" };
      } catch (err) {
        return { valid: false, error: err?.message || "Freecode session check failed" };
      }
    },
  },
  claude: { checkExpiry: true, refreshable: true },
  codex: {
    url: "https://chatgpt.com/backend-api/codex/responses",
    method: "POST",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: { "Content-Type": "application/json", "originator": "codex_cli_rs", "User-Agent": `codex_cli_rs/${CODEX_CLI_VERSION}` },
    // Minimal invalid body — triggers fast 400 without consuming quota
    body: JSON.stringify({ model: "gpt-5.3-codex", input: [], stream: false, store: false }),
    // 400 (bad request) means auth succeeded; only 401/403 means token is bad
    acceptStatuses: [400],
    refreshable: true,
  },
  "gemini-cli": {
    url: "https://www.googleapis.com/oauth2/v1/userinfo?alt=json",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    refreshable: true,
  },
  antigravity: {
    url: "https://www.googleapis.com/oauth2/v1/userinfo?alt=json",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    refreshable: true,
  },
  github: {
    url: "https://api.github.com/user",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: { "User-Agent": "X Router", "Accept": "application/vnd.github+json" },
  },
  iflow: {
    // iFlow getUserInfo requires accessToken as query param, not header
    buildUrl: (token) => `https://iflow.cn/api/oauth/getUserInfo?accessToken=${encodeURIComponent(token)}`,
    method: "GET",
    noAuth: true,
  },
  kiro: { checkExpiry: true, refreshable: true },
  "aws-quick": {
    // Probe Quick's data plane (entitlements qbs-event): validates the id_token,
    // the tenant and the account in one call without spending agent-hours.
    // Uses the shared proxy-aware helper (tenantUrl, else wsHost fallback) so a
    // connection's proxy and relay settings apply here too.
    // Refresh is handled here (AWS rotates the refresh token every refresh);
    // testSingleConnection persists newTokens.
    checkExpiry: false,
    refreshable: false,
    customTest: async (connection, effectiveProxy) => {
      const psd = connection.providerSpecificData || {};
      // wsHost is a valid base too (the helper derives https://<wsHost>).
      if (!psd.tenantUrl && !psd.wsHost) {
        return { valid: false, error: "Missing Quick tenant/account metadata" };
      }
      const { probeAwsQuickEntitlementsResponse } = await import("open-sse/services/usage/aws-quick.js");
      const probe = (token) => probeAwsQuickEntitlementsResponse(token, psd, effectiveProxy, {
        signal: AbortSignal.timeout(15000),
      });
      let res = await probe(connection.accessToken).catch(() => null);
      let refreshed = false;
      let newTokens = null;
      if ((!res || res.status === 401 || res.status === 403) && connection.refreshToken) {
        try {
          const { refreshAwsQuickToken } = await import("open-sse/services/tokenRefresh/aws-quick.js");
          const merged = await refreshAwsQuickToken(connection.refreshToken, psd, console);
          if (merged?.accessToken) {
            refreshed = true;
            newTokens = {
              accessToken: merged.accessToken,
              idToken: merged.idToken,
              refreshToken: merged.refreshToken || connection.refreshToken,
              expiresIn: merged.expiresIn,
            };
            res = await probe(newTokens.accessToken).catch(() => null);
          }
        } catch { /* fall through to the original response's classification */ }
      }
      if (res && res.ok) return { valid: true, error: null, refreshed, newTokens };
      if (res && (res.status === 401 || res.status === 403)) {
        return { valid: false, error: "Token invalid or revoked", refreshed, newTokens };
      }
      // Throttling / upstream outage / timeout says nothing about the
      // credentials: soft success keeps the connection active with a warning.
      if (res && (res.status === 408 || res.status === 429 || res.status >= 500)) {
        return { valid: true, warning: `Quick API returned ${res.status} — quota unknown`, refreshed, newTokens };
      }
      if (!res) {
        return { valid: true, warning: "Quick API probe failed or timed out — quota unknown", refreshed, newTokens };
      }
      return { valid: false, error: `Quick API returned ${res.status}`, refreshed, newTokens };
    },
  },
  qoder: {
    // Test by hitting Qoder's userinfo endpoint with the device token.
    // refreshable: false because the device-flow refresh endpoint returns
    // 403 for our flow (users re-login when expired). No checkExpiry —
    // we want the actual URL probe to run so revoked tokens surface.
    url: "https://openapi.qoder.sh/api/v1/userinfo",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    refreshable: false,
  },
  "qoder-cn": {
    // Same shape as intl qoder, CN host.
    url: "https://openapi.qoder.com.cn/api/v1/userinfo",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    refreshable: false,
  },
  kimi: { checkExpiry: true, refreshable: true },
  "kimi-coding": { checkExpiry: true, refreshable: true },
  cursor: { tokenExists: true },
  kilocode: {
    url: `${KILOCODE_CONFIG.apiBaseUrl}/api/profile`,
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
  },
  cline: { refreshable: true },
  gitlab: {
    // Test by hitting the GitLab user API — requires api or read_user scope
    url: "https://gitlab.com/api/v4/user",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
  },
  "codebuddy-cn": { tokenExists: true },
  // OpenCode Go / Zen — Console member endpoint proves the device-grant token is live
  // without spending inference quota.
  "opencode-go": {
    url: `${OPENCODE_CONSOLE_CONFIG.server}/api/user`,
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: { Accept: "application/json", "User-Agent": OPENCODE_CONSOLE_CONFIG.userAgent },
    refreshable: true,
  },
  "opencode-zen": {
    url: `${OPENCODE_CONSOLE_CONFIG.server}/api/user`,
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: { Accept: "application/json", "User-Agent": OPENCODE_CONSOLE_CONFIG.userAgent },
    refreshable: true,
  },
  kimchi: {
    url: KIMCHI_CONFIG.validationUrl || "https://api.cast.ai/v1/llm/openai/supported-providers",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: {
      Accept: "application/json",
      "User-Agent": "kimchi/0.1.40",
    },
    refreshable: false,
  },
  jetbrains: {
    checkExpiry: false,
    refreshable: true,
    customTest: async (connection, effectiveProxy) => {
      try {
        const token = connection.providerSpecificData?.grazieJwt || connection.accessToken;
        if (!token) return { valid: false, error: "Missing JetBrains Grazie JWT token", refreshed: false };

        const testRes = await fetchWithConnectionProxy(
          "https://api.jetbrains.ai/user/v5/llm/openai/v1/chat/completions",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Grazie-Agent": JSON.stringify({ name: "Pulse", version: "1" }),
              "X-Forced-License-Free": "2",
              "X-Accept-EAP-License": "false",
              "X-Accept-Release-License": "false",
              "Grazie-Authenticate-JWT": token,
            },
            body: JSON.stringify({
              model: "gpt-6-luna",
              messages: [{ role: "user", content: "ping" }],
              max_completion_tokens: 1,
              stream: false,
            }),
          },
          effectiveProxy,
        );

        if (testRes && (testRes.ok || testRes.status === 200 || testRes.status === 400 || testRes.status === 429)) {
          return { valid: true, error: null, refreshed: false, newTokens: null };
        }

        if (testRes && testRes.status === 401 && connection.refreshToken) {
          const { refreshJetBrainsToken } = await import("open-sse/services/tokenRefresh/providers.js");
          const refreshed = await refreshJetBrainsToken(connection, console);
          if (refreshed?.accessToken) {
            return {
              valid: true,
              error: null,
              refreshed: true,
              newTokens: {
                accessToken: refreshed.accessToken,
                refreshToken: refreshed.refreshToken,
                expiresIn: refreshed.expiresIn,
                providerSpecificData: {
                  ...connection.providerSpecificData,
                  ...(refreshed.providerSpecificData || {}),
                },
              },
            };
          }
        }

        const errText = testRes ? await testRes.text().catch(() => "") : "";
        return { valid: false, error: `JetBrains returned ${testRes?.status}: ${errText}`.slice(0, 150), refreshed: false };
      } catch (err) {
        return { valid: false, error: err?.message || "JetBrains connection test error", refreshed: false };
      }
    },
  },
  // Grok CLI / Grok Build — probe /v1/user (no inference quota). Headers mirror official CLI.
  "grok-cli": {
    url: PROVIDERS["grok-cli"]?.userUrl || "https://cli-chat-proxy.grok.com/v1/user",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: {
      Accept: "application/json",
      ...(PROVIDERS["grok-cli"]?.headers || {
        "User-Agent": "grok-pager/0.2.93 grok-shell/0.2.93 (linux; x86_64)",
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-identifier": "grok-pager",
        "x-grok-client-version": "0.2.93",
      }),
    },
    refreshable: true,
    // Subscription spending-limit is not an auth failure — token is fine, credits aren't.
    // Accept 402 so the connection stays "active" with a warning (same idea as Codex 400).
    acceptStatuses: [402],
    softFailMessage: {
      402: "Connected, but Grok Build credits are exhausted (spending limit). Add credits or upgrade SuperGrok.",
    },
  },
  // Muse Code subscription — probe /v1/models with the minted LLM|… key
  "muse": {
    url: "https://api.meta.ai/v1/models",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: { "x-api-version": "1.0.0" },
    refreshable: false,
  },
  "zcode": {
    customTest: async (connection, effectiveProxy) => {
      try {
        const { getZcodeUsage } = await import("open-sse/services/usage/zcode.js");
        const usage = await getZcodeUsage(connection, effectiveProxy);
        if (usage && (usage.quotas || usage.plan)) {
          return { valid: true, error: null, refreshed: false, newTokens: null };
        }
        return { valid: false, error: usage?.message || "ZCode test failed", refreshed: false };
      } catch (err) {
        return { valid: false, error: err?.message || "ZCode connection test error", refreshed: false };
      }
    },
  },
  "glm": {
    customTest: async (connection, effectiveProxy) => {
      try {
        if (connection.providerSpecificData?.zcodeJwtToken) {
          const { getZcodeUsage } = await import("open-sse/services/usage/zcode.js");
          const usage = await getZcodeUsage(connection, effectiveProxy);
          if (usage && (usage.quotas || usage.plan)) {
            return { valid: true, error: null, refreshed: false, newTokens: null };
          }
        }
        const token = connection.accessToken || connection.apiKey;
        const res = await fetchWithConnectionProxy("https://api.z.ai/api/monitor/usage/quota/limit", {
          headers: {
            "x-api-key": token,
            "Authorization": `Bearer ${token}`,
            "User-Agent": "ZCode/3.16.3",
            "HTTP-Referer": "https://zcode.z.ai",
            "x-zcode-app-version": "3.16.3",
            "x-title": "Z Code@electron",
            "x-platform": "win32-x64",
            "x-os-category": "windows",
            "x-os-version": "10.0.26300",
          },
        }, effectiveProxy).catch(() => null);
        if (res && res.ok) {
          return { valid: true, error: null, refreshed: false, newTokens: null };
        }
        if (connection.providerSpecificData?.zcodeJwtToken) {
          return { valid: true, error: null, refreshed: false, newTokens: null };
        }
        return { valid: false, error: "Z.ai connection check failed", refreshed: false };
      } catch (err) {
        return { valid: false, error: err?.message || "GLM test error", refreshed: false };
      }
    },
  },
  freepi: {
    // /me/stats answers 401 "invalid or expired token" for CLI tokens even while
    // chat completions work (verified against the live account), so a GET probe
    // marked every healthy FreePI account as expired. Probe the real endpoint.
    checkExpiry: false,
    refreshable: false,
    customTest: (connection, effectiveProxy) => probeFreePi(connection, effectiveProxy),
  },
  nous: {
    refreshable: true,
    customTest: async (connection, effectiveProxy) => {
      let token = connection.apiKey || connection.accessToken;
      let refreshed = false;
      let newTokens = null;

      const tokenExpired = isTokenExpired(connection);
      if (tokenExpired && connection.refreshToken) {
        const tokens = await refreshOAuthToken(connection);
        if (tokens) {
          token = tokens.apiKey || tokens.accessToken;
          refreshed = true;
          newTokens = tokens;
        } else {
          return { valid: false, error: "Token expired and refresh failed", refreshed: false };
        }
      }

      if (!token) {
        return { valid: false, error: "No access token or credentials found", refreshed: false };
      }

      const candidateModels = [
        NOUS_VALIDATION_MODEL,
        "stepfun/step-3.7-flash:free",
        "tencent/hy4-flash:free",
        "qwen/qwen4-max:free",
        "meituan/longcat-2.5:free",
      ];

      let res = null;
      for (const candidate of candidateModels) {
        const probe = createNousApiKeyProbe(token, candidate);
        try {
          res = await fetchWithConnectionProxy(
            probe.url,
            {
              ...probe.options,
              signal: AbortSignal.timeout(10000),
            },
            effectiveProxy
          );
          if (res && res.status === 404) {
            continue;
          }
          break;
        } catch (err) {
          return { valid: false, error: err.message || "Connection failed", refreshed, newTokens };
        }
      }

      if (res && (res.status === 401 || res.status === 403) && !refreshed && connection.refreshToken) {
        const tokens = await refreshOAuthToken(connection);
        if (tokens?.accessToken || tokens?.apiKey) {
          const freshToken = tokens.apiKey || tokens.accessToken;
          for (const candidate of candidateModels) {
            const retryProbe = createNousApiKeyProbe(freshToken, candidate);
            try {
              const retryRes = await fetchWithConnectionProxy(
                retryProbe.url,
                {
                  ...retryProbe.options,
                  signal: AbortSignal.timeout(10000),
                },
                effectiveProxy
              );
              if (retryRes && retryRes.status === 404) {
                continue;
              }
              const valid = isNousApiKeyAccepted(retryRes.status);
              return {
                valid,
                error: valid ? null : getNousApiKeyValidationError(retryRes.status),
                refreshed: true,
                newTokens: tokens,
              };
            } catch (retryErr) {
              return { valid: false, error: retryErr.message || "Retry connection failed", refreshed: true, newTokens: tokens };
            }
          }
        }
        return { valid: false, error: "Token invalid or revoked", refreshed: false };
      }

      const valid = res ? isNousApiKeyAccepted(res.status) : false;
      return {
        valid,
        error: valid ? null : getNousApiKeyValidationError(res?.status || 500),
        refreshed,
        newTokens,
      };
    },
  },
};

/**
 * Classify an OAuth probe response as success / soft-success / hard-fail.
 * Soft success (e.g. 402 spending-limit on Grok CLI) means auth works but the
 * account cannot spend — keep connection active and surface a warning.
 * Exported for unit tests.
 */
export function classifyOAuthProbeResult(res, config, bodyText = "") {
  if (!res) return { valid: false, error: "No response", soft: false };
  const status = res.status;
  // acceptBodyPattern keeps a configured acceptStatus honest: the status only
  // counts as auth-proof when the body says why (e.g. a model the plan lacks).
  const bodyAccepted = !config?.acceptBodyPattern || config.acceptBodyPattern.test(bodyText || "");
  const accepted = res.ok || (config?.acceptStatuses && config.acceptStatuses.includes(status) && bodyAccepted);
  if (!accepted) {
    if (status === 401) return { valid: false, error: "Token invalid or revoked", soft: false };
    if (status === 403) return { valid: false, error: "Access denied", soft: false };
    return { valid: false, error: `API returned ${status}`, soft: false };
  }

  // Soft success only when the provider configured an explicit message for this
  // status (e.g. Grok CLI 402 spending-limit). Codex-style acceptStatuses:[400]
  // stays silent success — 400 there only proves auth, not a user-facing warning.
  if (!res.ok && config?.acceptStatuses?.includes(status)) {
    const softMap = config.softFailMessage || {};
    if (softMap[status]) {
      return { valid: true, error: softMap[status], soft: true };
    }
    return { valid: true, error: null, soft: false };
  }

  return { valid: true, error: null, soft: false };
}

async function probeClineAccessToken(accessToken) {
  const res = await fetch("https://api.cline.bot/api/v1/users/me", {
    method: "GET",
    headers: buildClineHeaders(accessToken, {
      Accept: "application/json",
    }),
  });

  return res;
}

const CLOUD_CODE_ASSIST_TEST_URL = "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
const CLOUD_CODE_ASSIST_TEST_BODY = JSON.stringify({
  metadata: {
    ideType: "IDE_UNSPECIFIED",
    platform: "PLATFORM_UNSPECIFIED",
    pluginType: "GEMINI",
  },
});

function parseProviderErrorMessage(bodyText, fallback) {
  if (!bodyText) return fallback;
  try {
    const parsed = JSON.parse(bodyText);
    const message = parsed?.error?.message || parsed?.message || parsed?.error;
    if (typeof message === "string" && message.trim()) return message.trim();
    if (message) return JSON.stringify(message);
  } catch {
    // fall through
  }
  return bodyText.trim() || fallback;
}

async function probeCloudCodeAssistAccess(connection, accessToken, effectiveProxy = null) {
  const userAgent = connection.provider === "antigravity"
    ? "google-api-nodejs-client/9.15.1 vscode-antigravity/1.107.0"
    : "google-api-nodejs-client/9.15.1 gemini-cli/0.34.0";

  const res = await fetchWithConnectionProxy(CLOUD_CODE_ASSIST_TEST_URL, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "User-Agent": userAgent,
    },
    body: CLOUD_CODE_ASSIST_TEST_BODY,
  }, effectiveProxy);

  if (res.ok) return { valid: true, error: null };

  const bodyText = await res.text().catch(() => "");
  return {
    valid: false,
    error: parseProviderErrorMessage(bodyText, `API returned ${res.status}`),
    status: res.status,
  };
}

async function refreshOAuthToken(connection) {
  const provider = connection.provider;
  const refreshToken = connection.refreshToken;
  if (!refreshToken) return null;

  try {
    if (provider === "gemini-cli" || provider === "antigravity") {
      const config = provider === "gemini-cli" ? GEMINI_CONFIG : ANTIGRAVITY_CONFIG;
      const response = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        }),
      });
      if (!response.ok) return null;
      const data = await response.json();
      return { accessToken: data.access_token, expiresIn: data.expires_in, refreshToken: data.refresh_token || refreshToken };
    }

    if (
      provider === "codex" ||
      provider === "google-ai-plan" ||
      provider === "grok-cli" ||
      provider === "xai" ||
      provider === "opencode-go" ||
      provider === "opencode-zen"
    ) {
      return await refreshProviderCredentials(provider, connection, console);
    }

    if (provider === "nous") {
      const refreshed = await refreshNousToken(refreshToken, console);
      if (!refreshed) return null;
      return {
        accessToken: refreshed.accessToken,
        expiresIn: refreshed.expiresIn || 3600,
        refreshToken: refreshed.refreshToken || refreshToken,
        apiKey: refreshed.apiKey || refreshed.accessToken,
        providerSpecificData: {
          ...(connection.providerSpecificData || {}),
          ...(refreshed.providerSpecificData || {}),
        },
      };
    }

    if (provider === "claude") {
      const response = await fetch(CLAUDE_CONFIG.tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: CLAUDE_CONFIG.clientId,
        }),
      });
      if (!response.ok) return null;
      const data = await response.json();
      return { accessToken: data.access_token, expiresIn: data.expires_in, refreshToken: data.refresh_token || refreshToken };
    }

    if (provider === "kiro") {
      const psd = connection.providerSpecificData || {};
      const clientId = psd.clientId || connection.clientId;
      const clientSecret = psd.clientSecret || connection.clientSecret;
      const region = psd.region || connection.region;
      if (clientId && clientSecret) {
        const endpoint = `https://oidc.${region || "us-east-1"}.amazonaws.com/token`;
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientId, clientSecret, refreshToken, grantType: "refresh_token" }),
        });
        if (!response.ok) return null;
        const data = await response.json();
        return { accessToken: data.accessToken, expiresIn: data.expiresIn || 3600, refreshToken: data.refreshToken || refreshToken };
      }
      const response = await fetch(KIRO_CONFIG.socialRefreshUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...buildKiroIdentityHeaders({ refreshToken }) },
        body: JSON.stringify({ refreshToken }),
      });
      if (!response.ok) return null;
      const data = await response.json();
      return { accessToken: data.accessToken, expiresIn: data.expiresIn || 3600, refreshToken: data.refreshToken || refreshToken };
    }

    if (provider === "cline") {
      const response = await fetch(CLINE_CONFIG.refreshUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          refreshToken,
          grantType: "refresh_token",
          clientType: "extension",
        }),
      });
      if (!response.ok) return null;
      const payload = await response.json();
      const data = payload?.data || payload;
      const expiresIn = data?.expiresAt
        ? Math.max(1, Math.floor((new Date(data.expiresAt).getTime() - Date.now()) / 1000))
        : 3600;
      return {
        accessToken: data?.accessToken,
        expiresIn,
        refreshToken: data?.refreshToken || refreshToken,
      };
    }

    return null;
  } catch (err) {
    console.log(`Error refreshing ${provider} token:`, err.message);
    return null;
  }
}

function isTokenExpired(connection) {
  return shouldRefreshCredentials(connection.provider, connection);
}

async function testOAuthConnection(connection, effectiveProxy = null) {
  const config = OAUTH_TEST_CONFIG[connection.provider];
  if (!config) return { valid: false, error: "Provider test not supported", refreshed: false };

  if (typeof config.customTest === "function") {
    return await config.customTest(connection, effectiveProxy);
  }

  const token = connection.accessToken || connection.apiKey || connection.providerSpecificData?.idToken || connection.providerSpecificData?.refreshToken;
  if (!token && !connection.accessToken) return { valid: false, error: "No access token", refreshed: false };

  // Cursor uses protobuf API - can only verify token exists, not test endpoint
  if (config.tokenExists) {
    return { valid: true, error: null, refreshed: false, newTokens: null };
  }

  let accessToken = connection.accessToken;
  let refreshed = false;
  let newTokens = null;

  const tokenExpired = isTokenExpired(connection);
  if (config.refreshable && tokenExpired && connection.refreshToken) {
    const tokens = await refreshOAuthToken(connection);
    if (tokens) {
      accessToken = tokens.accessToken;
      refreshed = true;
      newTokens = tokens;
    } else {
      return { valid: false, error: "Token expired and refresh failed", refreshed: false };
    }
  }

  if (config.checkExpiry) {
    if (refreshed) return { valid: true, error: null, refreshed, newTokens };
    if (tokenExpired) return { valid: false, error: "Token expired", refreshed: false };
    return { valid: true, error: null, refreshed: false, newTokens: null };
  }

  if (connection.provider === "gemini-cli" || connection.provider === "antigravity") {
    const initial = await probeCloudCodeAssistAccess(connection, accessToken, effectiveProxy);
    if (initial.valid) return { valid: true, error: null, refreshed, newTokens };

    if (initial.status === 401 && config.refreshable && !refreshed && connection.refreshToken) {
      const tokens = await refreshOAuthToken(connection);
      if (tokens?.accessToken) {
        const retry = await probeCloudCodeAssistAccess(connection, tokens.accessToken, effectiveProxy);
        if (retry.valid) return { valid: true, error: null, refreshed: true, newTokens: tokens };
        return { valid: false, error: retry.error, refreshed: true, newTokens: tokens };
      }
      return { valid: false, error: "Token invalid or revoked", refreshed: false };
    }

    return { valid: false, error: initial.error, refreshed };
  }

  if (connection.provider === "cline") {
    const tryProbe = async (token) => {
      const res = await probeClineAccessToken(token);
      if (res.ok) return { valid: true, error: null, refreshed, newTokens };
      if (res.status === 401) return { valid: false, error: "Token invalid or revoked", refreshed };
      if (res.status === 403) return { valid: false, error: "Access denied", refreshed };
      return { valid: false, error: `API returned ${res.status}`, refreshed };
    };

    const initial = await tryProbe(accessToken);
    if (initial.valid || initial.error !== "Token invalid or revoked" || !connection.refreshToken) {
      return initial;
    }

    const tokens = await refreshOAuthToken(connection);
    if (!tokens?.accessToken) {
      return { valid: false, error: "Token invalid or revoked", refreshed: false };
    }

    refreshed = true;
    newTokens = tokens;
    accessToken = tokens.accessToken;
    return await tryProbe(accessToken);
  }

  try {
    const testUrl = config.buildUrl ? config.buildUrl(accessToken) : config.url;
    const headers = config.noAuth
      ? { ...config.extraHeaders }
      : { [config.authHeader]: `${config.authPrefix}${accessToken}`, ...config.extraHeaders };
    const fetchOpts = { method: config.method, headers };
    if (config.body) fetchOpts.body = config.body;
    const res = await fetchWithConnectionProxy(testUrl, fetchOpts, effectiveProxy);
    const bodyText = !res.ok ? await res.text().catch(() => "") : "";

    const classified = classifyOAuthProbeResult(res, config, bodyText);
    if (classified.valid) {
      return {
        valid: true,
        // soft success surfaces warning text without marking connection error
        error: classified.soft ? classified.error : null,
        warning: classified.soft ? classified.error : null,
        refreshed,
        newTokens,
      };
    }

    if (res.status === 401 && config.refreshable && !refreshed && connection.refreshToken) {
      const tokens = await refreshOAuthToken(connection);
      if (tokens) {
        const retryUrl = config.buildUrl ? config.buildUrl(tokens.accessToken) : testUrl;
        const retryHeaders = config.noAuth
          ? { ...config.extraHeaders }
          : { [config.authHeader]: `${config.authPrefix}${tokens.accessToken}`, ...config.extraHeaders };
        const retryOpts = { method: config.method, headers: retryHeaders };
        if (config.body) retryOpts.body = config.body;
        const retryRes = await fetchWithConnectionProxy(retryUrl, retryOpts, effectiveProxy);
        const retryBody = !retryRes.ok ? await retryRes.text().catch(() => "") : "";
        const retryClassified = classifyOAuthProbeResult(retryRes, config, retryBody);
        if (retryClassified.valid) {
          return {
            valid: true,
            error: retryClassified.soft ? retryClassified.error : null,
            warning: retryClassified.soft ? retryClassified.error : null,
            refreshed: true,
            newTokens: tokens,
          };
        }
      }
      return { valid: false, error: "Token invalid or revoked", refreshed: false };
    }

    return { valid: false, error: classified.error, refreshed };
  } catch (err) {
    return { valid: false, error: err.message, refreshed };
  }
}

async function fetchWithConnectionProxy(url, options = {}, effectiveProxy = null) {
  // Add a 15-second timeout to prevent connection testing from hanging indefinitely
  // and exhausting the browser/Node.js connection pools.
  if (!options.signal) {
    options.signal = AbortSignal.timeout(15000);
  }

  // Vercel relay: forward via relay URL
  if (effectiveProxy?.vercelRelayUrl) {
    const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");
    return proxyAwareFetch(url, options, {
      vercelRelayUrl: effectiveProxy.vercelRelayUrl,
    });
  }

  if (!effectiveProxy?.connectionProxyEnabled || !effectiveProxy?.connectionProxyUrl) {
    return fetch(url, options);
  }

  const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");
  return proxyAwareFetch(url, options, {
    connectionProxyEnabled: true,
    connectionProxyUrl: effectiveProxy.connectionProxyUrl,
    connectionNoProxy: effectiveProxy.connectionNoProxy || "",
  });
}

async function testApiKeyConnection(connection, effectiveProxy = null) {
  if (connection.provider === "desearch") {
    return probeDesearchApiKey(connection.apiKey, (url, options) =>
      fetchWithConnectionProxy(url, options, effectiveProxy)
    );
  }

  if (isOpenAICompatibleProvider(connection.provider)) {
    let modelsBase = connection.providerSpecificData?.baseUrl;
    if (!modelsBase) {
      const node = await getProviderNodeById(connection.provider);
      modelsBase = node?.baseUrl;
    }
    if (!modelsBase) return { valid: false, error: "Missing base URL" };
    try {
      const res = await fetchWithConnectionProxy(`${modelsBase.replace(/\/$/, "")}/models`, {
        headers: { "Authorization": `Bearer ${connection.apiKey}` },
      }, effectiveProxy);
      return { valid: res.ok, error: res.ok ? null : "Invalid API key or base URL" };
    } catch (err) {
      return { valid: false, error: err.message };
    }
  }

  if (isAnthropicCompatibleProvider(connection.provider)) {
    let modelsBase = connection.providerSpecificData?.baseUrl;
    if (!modelsBase) return { valid: false, error: "Missing base URL" };
    try {
      modelsBase = modelsBase.replace(/\/$/, "");
      if (modelsBase.endsWith("/messages")) modelsBase = modelsBase.slice(0, -9);
      const messagesUrl = `${modelsBase}/v1/messages`;
      const model = connection.defaultModel || "claude-3-haiku-20240307";
      const res = await fetchWithConnectionProxy(messagesUrl, {
        method: "POST",
        headers: {
          "x-api-key": connection.apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
          "Authorization": `Bearer ${connection.apiKey}`,
        },
        body: JSON.stringify({
          model,
          max_tokens: 1,
          messages: [{ role: "user", content: "test" }],
        }),
      }, effectiveProxy);
      // 400/529 still confirms key accepted; only 401/403 = bad key
      const valid = res.status !== 401 && res.status !== 403;
      return { valid, error: valid ? null : "Invalid API key or base URL" };
    } catch (err) {
      return { valid: false, error: err.message };
    }
  }

  try {
    switch (connection.provider) {
      case "cloudflare-ai": {
        const psd = connection.providerSpecificData || {};
        const accountId = psd.accountId;
        if (!accountId) return { valid: false, error: "Missing Account ID" };
        const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`;
        const res = await fetchWithConnectionProxy(url, {
          method: "POST",
          headers: { "Authorization": `Bearer ${connection.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: getDefaultModel("cloudflare-ai"), messages: [{ role: "user", content: "test" }], max_tokens: 1 }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403 && res.status !== 404;
        return { valid, error: valid ? null : "Invalid API token or Account ID" };
      }
      case "azure": {
        const psd = connection.providerSpecificData || {};
        const endpoint = (psd.azureEndpoint || "").replace(/\/$/, "");
        const deployment = psd.deployment || "gpt-4";
        const apiVersion = psd.apiVersion || "2024-10-01-preview";
        const url = `${endpoint}/openai/deployments/${deployment}/chat/completions?api-version=${apiVersion}`;
        const headers = { "api-key": connection.apiKey, "Content-Type": "application/json" };
        if (psd.organization) headers["OpenAI-Organization"] = psd.organization;
        const res = await fetchWithConnectionProxy(url, {
          method: "POST", headers,
          body: JSON.stringify({ messages: [{ role: "user", content: "test" }], max_completion_tokens: 1 }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key or Azure configuration" };
      }
      case "openai": {
        const res = await fetchWithConnectionProxy("https://api.openai.com/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "vercel-ai-gateway": {
        const res = await fetchWithConnectionProxy("https://ai-gateway.vercel.sh/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "anthropic": {
        const res = await fetchWithConnectionProxy("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: { "x-api-key": connection.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          body: JSON.stringify({ model: "claude-3-haiku-20240307", max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "gemini": {
        const res = await fetchWithConnectionProxy(`https://generativelanguage.googleapis.com/v1/models?key=${connection.apiKey}`, {}, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "openrouter": {
        const res = await fetchWithConnectionProxy("https://openrouter.ai/api/v1/auth/key", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "nous": {
        const probe = createNousApiKeyProbe(connection.apiKey);
        const res = await fetchWithConnectionProxy(probe.url, {
          ...probe.options,
          signal: AbortSignal.timeout(8000),
        }, effectiveProxy);
        const valid = isNousApiKeyAccepted(res.status);
        return {
          valid,
          error: valid ? null : getNousApiKeyValidationError(res.status),
        };
      }
      case "glm": {
        const token = connection.apiKey || connection.accessToken;
        const res = await fetchWithConnectionProxy("https://api.z.ai/api/anthropic/v1/messages", {
          method: "POST",
          headers: {
            "x-api-key": token,
            "Authorization": `Bearer ${token}`,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
            "User-Agent": "ZCode/3.16.3",
            "HTTP-Referer": "https://zcode.z.ai",
            "x-zcode-app-version": "3.16.3",
            "x-title": "Z Code@electron",
            "x-platform": "win32-x64",
            "x-os-category": "windows",
            "x-os-version": "10.0.26300",
          },
          body: JSON.stringify({ model: "glm-4.7", max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "glm-cn": {
        const res = await fetchWithConnectionProxy("https://open.bigmodel.cn/api/coding/paas/v4/chat/completions", {
          method: "POST",
          headers: { "Authorization": `Bearer ${connection.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "glm-4.7", max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "minimax":
      case "minimax-cn": {
        const endpoints = { minimax: "https://api.minimax.io/anthropic/v1/messages", "minimax-cn": "https://api.minimaxi.com/anthropic/v1/messages" };
        const res = await fetchWithConnectionProxy(endpoints[connection.provider], {
          method: "POST",
          headers: { "x-api-key": connection.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          body: JSON.stringify({ model: "minimax-m2", max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "kimi": {
        const probe = createKimiApiKeyProbe(connection.apiKey);
        const res = await fetchWithConnectionProxy(probe.url, probe.options, effectiveProxy);
        const valid = isKimiApiKeyAccepted(res.status);
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "alicode":
      case "alicode-intl":
      case "alims-intl": {
        // Aliyun Coding Plan uses OpenAI-compatible API; alims-intl uses Model Studio compatible-mode
        const aliBaseUrl = connection.provider === "alicode-intl"
          ? "https://coding-intl.dashscope.aliyuncs.com/v1/chat/completions"
          : connection.provider === "alims-intl"
          ? "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions"
          : "https://coding.dashscope.aliyuncs.com/v1/chat/completions";
        const res = await fetchWithConnectionProxy(aliBaseUrl, {
          method: "POST",
          headers: { "Authorization": `Bearer ${connection.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ model: getDefaultModel(connection.provider), max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "volcengine-ark":
      case "byteplus":
      case "malibu": {
        const res = await fetchWithConnectionProxy(PROVIDERS[connection.provider]?.baseUrl, {
          method: "POST",
          headers: { "Authorization": `Bearer ${connection.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ model: getDefaultModel(connection.provider), max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "deepseek": {
        const res = await fetchWithConnectionProxy("https://api.deepseek.com/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "groq": {
        const res = await fetchWithConnectionProxy("https://api.groq.com/openai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "mistral": {
        const res = await fetchWithConnectionProxy("https://api.mistral.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "xai": {
        const res = await fetchWithConnectionProxy("https://api.x.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "nvidia": {
        const res = await fetchWithConnectionProxy("https://integrate.api.nvidia.com/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "perplexity": {
        const res = await fetchWithConnectionProxy("https://api.perplexity.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "together": {
        const res = await fetchWithConnectionProxy("https://api.together.xyz/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "fireworks": {
        const res = await fetchWithConnectionProxy("https://api.fireworks.ai/inference/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "cerebras": {
        const res = await fetchWithConnectionProxy("https://api.cerebras.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "cohere": {
        const res = await fetchWithConnectionProxy("https://api.cohere.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "nebius": {
        const res = await fetchWithConnectionProxy("https://api.studio.nebius.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "siliconflow": {
        const res = await fetchWithConnectionProxy("https://api.siliconflow.com/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "hyperbolic": {
        const res = await fetchWithConnectionProxy("https://api.hyperbolic.xyz/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "dothoosh":
      case "tokenharbor":
      case "river":
      case "dahl":
      case "atria":
      case "agnes":
      case "bai":
      case "muse": {
        const cfg = PROVIDERS[connection.provider];
        const res = await fetchWithConnectionProxy(cfg.validateUrl, { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "ollama": {
        const res = await fetch("https://ollama.com/api/tags", { headers: { Authorization: `Bearer ${connection.apiKey}` } });
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "ollama-local": {
        const host = resolveOllamaLocalHost(connection);
        const res = await fetch(`${host}/api/tags`);
        return { valid: res.ok, error: res.ok ? null : `Ollama not reachable at ${host}` };
      }
      case "deepgram": {
        const res = await fetchWithConnectionProxy("https://api.deepgram.com/v1/projects", { headers: { Authorization: `Token ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "assemblyai": {
        const res = await fetchWithConnectionProxy("https://api.assemblyai.com/v1/account", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "nanobanana": {
        const res = await fetchWithConnectionProxy("https://api.nanobananaapi.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "fal-ai": {
        const res = await fetchWithConnectionProxy("https://api.fal.ai/v1/models?limit=1", { headers: { Authorization: `Key ${connection.apiKey}` } }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "chutes": {
        const res = await fetchWithConnectionProxy("https://llm.chutes.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "deepseek-web": {
        const { probeDeepSeekAccount } = await import("open-sse/executors/deepseek-web.js");
        const probe = await probeDeepSeekAccount(connection.apiKey, {
          fetchFn: (url, init) => fetchWithConnectionProxy(url, init, effectiveProxy),
          signal: AbortSignal.timeout(12000),
        });
        return {
          valid: probe.valid,
          error: probe.valid ? null : (probe.error || "Invalid token - rejected by chat.deepseek.com"),
        };
      }
      case "opencode": {
        const res = await fetchWithConnectionProxy("https://opencode.ai/inference/v1/models", {
          headers: { Authorization: "Bearer public", "User-Agent": "opencode/latest/2.0.29/cli", "x-opencode-client": "cli" },
        }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "OpenCode free tier unavailable" };
      }
      case "opencode-go": {
        const res = await fetchWithConnectionProxy("https://opencode.ai/zen/go/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${connection.apiKey}` },
          body: JSON.stringify({ model: getDefaultModel("opencode-go"), messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "xiaomi-mimo":
      case "xiaomi-tokenplan": {
        const baseUrls = { "xiaomi-mimo": "https://api.xiaomimimo.com/v1", "xiaomi-tokenplan": "https://token-plan-sgp.xiaomimimo.com/v1" };
        const res = await fetchWithConnectionProxy(`${baseUrls[connection.provider]}/models`, {
          headers: { Authorization: `Bearer ${connection.apiKey}` },
        }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "freepi": {
        // apiKey-mode connections land here (OAuth ones go through customTest);
        // same reason: a GET probe on /me/stats lies about healthy tokens.
        const checked = await probeFreePi(connection, effectiveProxy);
        return { valid: checked.valid, error: checked.error };
      }
      case "blackbox": {
        const baseUrl = PROVIDERS["blackbox"]?.baseUrl?.replace(/\/chat\/completions$/, "") || "https://api.blackbox.ai/v1";
        const res = await fetchWithConnectionProxy(`${baseUrl}/models`, {
          headers: { Authorization: `Bearer ${connection.apiKey}` },
        }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "qoder":
      case "qoder-cn": {
        // PAT (pt-...) exchange → job token. A successful exchange proves the PAT.
        const exchangeUrl = provider === "qoder-cn"
          ? "https://openapi.qoder.com.cn/api/v1/jobToken/exchange"
          : "https://openapi.qoder.sh/api/v1/jobToken/exchange";
        const raw = connection.apiKey || "";
        const pat = raw.startsWith("pt-") ? raw : `pt-${raw}`;
        const exRes = await fetchWithConnectionProxy(
          exchangeUrl,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
              "Cosy-Version": "1.0.1",
              "Cosy-ClientType": "5",
            },
            body: JSON.stringify({ personal_token: pat }),
          },
          effectiveProxy,
        );
        return { valid: exRes.ok, error: exRes.ok ? null : "Invalid Personal Access Token" };
      }
case "llm7": {
        const baseUrl = connection.providerSpecificData?.baseUrl || "https://api.llm7.io/v1";
        const res = await fetchWithConnectionProxy(`${baseUrl.replace(/\/$/, "")}/models`, {
          headers: { Authorization: `Bearer ${connection.apiKey}` },
        }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key or base URL" };
      }
      case "kimchi": {
        // Dual-auth: same validation endpoint as the OAuth flow — the token (API key
        // or OAuth access token) is sent as Authorization: Bearer.
        const url = KIMCHI_CONFIG.validationUrl || "https://api.cast.ai/v1/llm/openai/supported-providers";
        const res = await fetchWithConnectionProxy(url, {
          method: "GET",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${connection.apiKey}`,
            "User-Agent": "kimchi/0.1.40",
          },
        }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key", refreshed: false };
      }
      case "alysis": {
        const { probeAlysisGateway } = await import("open-sse/services/usage/alysis.js");
        const probed = await probeAlysisGateway(connection, effectiveProxy);
        return {
          valid: probed.valid,
          error: probed.error || null,
          refreshed: false,
        };
      }
      case "agentastic": {
        const { getAgentasticUsage } = await import("open-sse/services/usage/agentastic.js");
        const usage = await getAgentasticUsage(connection, effectiveProxy);
        return {
          valid: !usage?.message,
          error: usage?.message || null,
          refreshed: false,
        };
      }
      case "gemini-web": {
        const {
          normalizeGeminiCookieInput,
          fetchSessionParams,
        } = await import("open-sse/executors/gemini-web.js");
        const cookie = normalizeGeminiCookieInput(connection.apiKey);
        if (!cookie) return { valid: false, error: "Invalid cookie format" };

        let session = null;
        let networkFailed = false;
        try {
          session = await fetchSessionParams(cookie, {
            force: true,
            proxyOptions: effectiveProxy,
            connectionId: connection.id,
            signal: AbortSignal.timeout(10000),
          });
        } catch {
          networkFailed = true;
        }

        if (session?.blocked) {
          return { valid: false, error: "IP keluar diblokir sementara oleh Google (/sorry). Pastikan mengikat Proxy Pool." };
        }
        if (session?.at) {
          return { valid: true, error: null };
        }
        if (!networkFailed) {
          return { valid: false, error: "Cookie kedaluwarsa atau parameter sesi SNlM0e tidak ditemukan." };
        }

        // Google blocks datacenter IPs directly. If cookie structure is valid, accept it.
        const hasPsid = cookie.includes("__Secure-1PSID=") && cookie.match(/__Secure-1PSID=([^;]+)/)?.[1]?.length > 20;
        if (hasPsid) {
          return { valid: true, error: null };
        }

        return {
          valid: false,
          error: !cookie.includes("__Secure-1PSIDTS")
            ? "Cookie ditolak oleh Google. Google Gemini mewajibkan kedua cookie: __Secure-1PSID dan __Secure-1PSIDTS."
            : "Cookie ditolak oleh Google (IP diblokir atau sesi kedaluwarsa). Pastikan mengikat Proxy Pool.",
        };
      }
      case "chatgpt-web": {
        const { probeChatGptAccount } = await import("open-sse/executors/chatgpt-web.js");
        const probe = await probeChatGptAccount(connection.apiKey, {
          proxyOptions: effectiveProxy,
          connectionId: connection.id,
          signal: AbortSignal.timeout(12000),
        });
        if (!probe.valid) {
          return {
            valid: false,
            error: probe.error || "Cookie ChatGPT Web kedaluwarsa atau ditolak chatgpt.com",
          };
        }
        return {
          valid: true,
          error: null,
          ...(probe.changed && probe.cookieString
            ? { refreshed: true, newTokens: { apiKey: probe.cookieString } }
            : {}),
        };
      }
      case "grok-web": {
        let cookie = connection.apiKey.trim();
        if (cookie.startsWith("{")) {
          try {
            const parsed = JSON.parse(cookie);
            const cookies =
              parsed.cookies && typeof parsed.cookies === "object" && !Array.isArray(parsed.cookies)
                ? parsed.cookies
                : parsed;
            const pairs = Object.entries(cookies)
              .filter(([, v]) => typeof v === "string" && v.trim().length > 0)
              .map(([k, v]) => `${k}=${String(v).trim()}`);
            if (pairs.length > 0) cookie = pairs.join("; ");
          } catch {}
        }
        if (!cookie) return { valid: false, error: "Invalid cookie format" };

        const res = await fetchWithConnectionProxy("https://grok.com", {
          method: "GET",
          headers: {
            Cookie: cookie,
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          },
          signal: AbortSignal.timeout(10000),
        }, effectiveProxy).catch(() => null);

        return { valid: res && res.ok, error: res && res.ok ? null : "Grok cookie invalid or connection blocked" };
      }
      case "zai-web": {
        const token = (connection.apiKey || connection.accessToken || "").trim().replace(/^Bearer\s+/i, "");
        if (!token) return { valid: false, error: "Missing Z.ai token (from chat.z.ai localStorage)" };

        const res = await fetchWithConnectionProxy("https://chat.z.ai/api/v1/users/user", {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36",
          },
          signal: AbortSignal.timeout(10000),
        }, effectiveProxy).catch(() => null);

        if (res && res.ok) {
          return { valid: true, error: null };
        }
        if (res && (res.status === 401 || res.status === 403)) {
          return { valid: false, error: "Token chat.z.ai tidak valid atau kedaluwarsa. Copy ulang token dari localStorage chat.z.ai." };
        }
        return { valid: false, error: res ? `Z.ai test failed (HTTP ${res.status})` : "Connection to chat.z.ai failed or timed out" };
      }
      default:
        return { valid: false, error: "Provider test not supported" };
    }
  } catch (err) {
    return { valid: false, error: err.message };
  }
}

/**
 * Test a single connection by ID, update DB, and return result.
 */
export async function testSingleConnection(id) {
  const connection = await getProviderConnectionById(id);
  if (!connection) return { valid: false, error: "Connection not found", latencyMs: 0, testedAt: new Date().toISOString() };

  const effectiveProxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});

  if (effectiveProxy.connectionProxyEnabled && effectiveProxy.connectionProxyUrl && !effectiveProxy.vercelRelayUrl) {
    const proxyResult = await testProxyUrl({ proxyUrl: effectiveProxy.connectionProxyUrl });
    if (!proxyResult.ok) {
      const proxyError = proxyResult.error || `Proxy test failed with status ${proxyResult.status}`;
      await updateProviderConnection(id, {
        testStatus: "error",
        lastError: proxyError,
        lastErrorAt: new Date().toISOString(),
      });
      return { valid: false, error: proxyError, latencyMs: 0, testedAt: new Date().toISOString() };
    }
  }

  const start = Date.now();
  let result;

  if (connection.authType === "apikey" || connection.authType === "cookie") {
    result = await testApiKeyConnection(connection, effectiveProxy);
  } else {
    result = await testOAuthConnection(connection, effectiveProxy);
  }

  const latencyMs = Date.now() - start;

  // Soft success (e.g. Grok CLI 402 spending-limit): credentials are good, account is
  // out of credits. Keep testStatus active; surface the message as lastError so the
  // dashboard can show a warning without marking the connection broken.
  const softWarning = result.valid && (result.warning || result.error);
  const updateData = {
    testStatus: result.valid ? "active" : "error",
    lastError: result.valid ? (softWarning || null) : result.error,
    lastErrorAt: result.valid
      ? softWarning
        ? new Date().toISOString()
        : null
      : new Date().toISOString(),
  };

  if (result.refreshed && result.newTokens) {
    if (result.newTokens.accessToken) updateData.accessToken = result.newTokens.accessToken;
    if (result.newTokens.apiKey) updateData.apiKey = result.newTokens.apiKey;
    if (result.newTokens.refreshToken) updateData.refreshToken = result.newTokens.refreshToken;
    if (result.newTokens.idToken) updateData.idToken = result.newTokens.idToken;
    if (result.newTokens.lastRefreshAt) updateData.lastRefreshAt = result.newTokens.lastRefreshAt;
    if (result.newTokens.expiresIn) updateData.expiresIn = result.newTokens.expiresIn;
    if (result.newTokens.expiresIn) {
      updateData.expiresAt = new Date(Date.now() + result.newTokens.expiresIn * 1000).toISOString();
    } else if (result.newTokens.expiresAt) {
      updateData.expiresAt = result.newTokens.expiresAt;
    }
    if (result.newTokens.providerSpecificData) {
      updateData.providerSpecificData = {
        ...(connection.providerSpecificData || {}),
        ...result.newTokens.providerSpecificData,
      };
    }
  }

  // Auto-delete invalid key
  if (!result.valid && result.error && (
    result.error.toLowerCase().includes("invalid api key") ||
    result.error.toLowerCase().includes("unauthorized") ||
    result.error.toLowerCase().includes("forbidden") ||
    result.error.toLowerCase().includes("insufficient_quota") ||
    result.error.toLowerCase().includes("out of credits")
  )) {
    try {
      await deleteProviderConnection(id);
      return { valid: false, error: `${result.error} (auto-deleted)`, refreshed: false, latencyMs, testedAt: new Date().toISOString() };
    } catch {}
  }

  await updateProviderConnection(id, updateData);

  return { valid: result.valid, error: result.error, refreshed: !!result.refreshed, latencyMs, testedAt: new Date().toISOString() };
}
