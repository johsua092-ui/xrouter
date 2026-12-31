import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { register } from "node:module";

const repoRootHref = new URL("../../", import.meta.url).href;
const hookCode = `
import fs from "node:fs";
import { fileURLToPath } from "node:url";
const root = new URL(${JSON.stringify(repoRootHref)});
function resolveFileUrl(baseUrl) {
  for (const suffix of ["", ".js", "/index.js"]) {
    const candidate = new URL(baseUrl.href + suffix);
    try {
      if (fs.statSync(fileURLToPath(candidate)).isFile()) return candidate.href;
    } catch {}
  }
  return baseUrl.href;
}
export async function resolve(specifier, context, next) {
  if (specifier.startsWith("@/")) {
    return next(resolveFileUrl(new URL("src/" + specifier.slice(2), root)), context);
  }
  if (specifier.startsWith("open-sse/")) {
    return next(resolveFileUrl(new URL(specifier, root)), context);
  }
  return next(specifier, context);
}
`;
register("data:text/javascript," + encodeURIComponent(hookCode));

let mockFetchImpl = null;
const origGlobalFetch = globalThis.fetch;
globalThis.fetch = (...args) => (mockFetchImpl ? mockFetchImpl(...args) : origGlobalFetch(...args));

const { PROVIDERS, PROVIDER_MODELS } = await import("../../open-sse/providers/index.js");
const { PROVIDER_CAPABILITIES } = await import("../../open-sse/providers/capabilities.js");
const { getExecutor, hasSpecializedExecutor } = await import("../../open-sse/executors/index.js");
const {
  FREECODE_DEVICE_CODE_URL,
  FREECODE_INFERENCE_URL,
  FREECODE_MODELS_URL,
  FREECODE_RELEASE_CHANNEL_URL,
  FREECODE_SESSION_URL,
  FREECODE_TOKEN_URL,
  FREECODE_TURN_URL,
  FREECODE_USAGE_URL,
  createDpopProof,
  generateDpopPrivateJwk,
  getFreecodeInstallationId,
  getFreecodeMachineIdentityHeader,
  getFreecodeRuntimeVersion,
  refreshFreecodeToken,
  syncFreecodeVersion,
} = await import("../../open-sse/services/freecodeClient.js");
const {
  FreecodeExecutor,
  formatFreecodeConversationId,
  unwrapFreecodeEnvelope,
} = await import("../../open-sse/executors/freecode.js");
const { getUsageForProvider } = await import("../../open-sse/services/usage.js");
const {
  checkFallbackError,
  isFreecodeAccountGate,
  isFreecodeDailyQuotaError,
  isFreecodeNonFatalForbidden,
  isFreecodeUpstreamOutage,
} = await import("../../open-sse/services/accountFallback.js");
const freecodeOAuth = (await import("../../src/lib/oauth/providers/freecode.js")).default;
const { resolveProviderIconId } = await import("../../src/shared/utils/providerIcon.js");

test("Freecode registry, models, capabilities, executor lookup, and icon", () => {
  assert.ok(PROVIDERS.freecode);
  assert.equal(PROVIDERS.freecode.format, "claude");
  assert.equal(PROVIDERS.freecode.forceStream, true);
  assert.equal(PROVIDERS.freecode.baseUrl, FREECODE_INFERENCE_URL);

  const models = PROVIDER_MODELS.fc || [];
  assert.deepEqual(
    models.map((m) => m.id),
    ["free", "muse-ember", "gemini-neon"],
  );
  assert.equal(PROVIDER_CAPABILITIES.freecode?.free?.contextWindow, 1000000);
  assert.equal(PROVIDER_CAPABILITIES.fc?.["muse-ember"]?.maxOutput, 32768);
  assert.equal(resolveProviderIconId("freecode"), "freecode.svg");
  assert.equal(resolveProviderIconId("fc"), "freecode.svg");

  assert.equal(hasSpecializedExecutor("freecode"), true);
  assert.equal(hasSpecializedExecutor("fc"), true);
  assert.ok(getExecutor("freecode") instanceof FreecodeExecutor);
  assert.ok(getExecutor("fc") instanceof FreecodeExecutor);
});

test("Freecode DPoP ES256 proof, installation id, and machine identity", async () => {
  const jwk = await generateDpopPrivateJwk();
  assert.equal(jwk.kty, "EC");
  assert.equal(jwk.crv, "P-256");
  assert.ok(jwk.d);

  const jwt = await createDpopProof(jwk, "POST", FREECODE_INFERENCE_URL, "tok_abc");
  const parts = jwt.split(".");
  assert.equal(parts.length, 3);
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  assert.equal(header.typ, "dpop+jwt");
  assert.equal(header.alg, "ES256");
  assert.equal(claims.htm, "POST");
  assert.equal(claims.htu, FREECODE_INFERENCE_URL);
  assert.ok(claims.ath);

  assert.match(getFreecodeInstallationId(), /^h1_[0-9a-f]{64}$/);
  const mid = JSON.parse(Buffer.from(await getFreecodeMachineIdentityHeader(), "base64url").toString("utf8"));
  assert.equal(mid.v, 1);
  assert.ok(mid.f);
  assert.match(formatFreecodeConversationId("conv-1"), /^ses_freecode_chat_[0-9a-f]{32}$/);
});

test("unwrapFreecodeEnvelope skips queued lines and restores inner status/SSE", async () => {
  const ndjson = [
    JSON.stringify({ queued: true }),
    JSON.stringify({ status: 200, headers: [["content-type", "text/event-stream"]] }),
    'data: {"type":"message_start"}\n',
  ].join("\n");

  const fakeResp = new Response(ndjson, {
    status: 200,
    headers: { "content-type": "application/x-freecode-inference-progress+ndjson" },
  });

  const unwrapped = await unwrapFreecodeEnvelope(fakeResp);
  assert.equal(unwrapped.status, 200);
  assert.equal(unwrapped.headers.get("content-type"), "text/event-stream");
  const body = await unwrapped.text();
  assert.ok(body.includes('"type":"message_start"'));
});

test("FreecodeExecutor sends rc.2045 headers, auto-heals 403 desktop_client_required, and releases turn", async (t) => {
  t.after(() => {
    mockFetchImpl = null;
  });

  const jwk = await generateDpopPrivateJwk();
  const seen = [];
  let inferenceCalls = 0;

  mockFetchImpl = async (url, init) => {
    seen.push({ url, init });
    if (url === FREECODE_INFERENCE_URL) {
      inferenceCalls++;
      if (inferenceCalls === 1) {
        return new Response(JSON.stringify({ code: "desktop_client_required", message: "Update required" }), {
          status: 403,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response('data: {"type":"message_stop"}\n\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (url === FREECODE_RELEASE_CHANNEL_URL) {
      const manifest = Buffer.from(
        JSON.stringify({ version: "0.1.0-rc.2046", engineVersion: "2.5.2" }),
      ).toString("base64");
      return new Response(JSON.stringify({ manifest }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === FREECODE_TURN_URL) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const exec = new FreecodeExecutor();
  const res = await exec.execute({
    model: "free",
    body: {
      model: "free",
      system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: "hi" }],
    },
    credentials: {
      connectionId: "conn-fc-1",
      accessToken: "fc_acc_123",
      refreshToken: "fc_ref_123",
      providerSpecificData: { dpopPrivateJwk: jwk },
    },
  });

  assert.equal(res.response.status, 200);
  const sseText = await res.response.text();
  assert.ok(sseText.includes("message_stop"));

  // Allow fire-and-forget release turn to enqueue
  await new Promise((r) => setTimeout(r, 20));

  const secondInf = seen.filter((s) => s.url === FREECODE_INFERENCE_URL)[1];
  assert.equal(secondInf.init.headers["user-agent"], "opencode/latest/2.5.2/cli");
  assert.equal(secondInf.init.headers["x-freecode-resumable"], "1");
  assert.equal(secondInf.init.headers["x-freecode-surface"], "desktop");
  assert.match(secondInf.init.headers["x-freecode-conversation"], /^ses_freecode_chat_[0-9a-f]{32}$/);
  assert.ok(secondInf.init.headers.authorization.startsWith("DPoP fc_acc_123"));
  assert.ok(seen.some((s) => s.url === FREECODE_TURN_URL));
  assert.equal(getFreecodeRuntimeVersion().clientVersion, "0.1.0-rc.2046");

  // Trigger syncFreecodeVersion downgrade guard
  await syncFreecodeVersion();
  assert.equal(getFreecodeRuntimeVersion().clientVersion, "0.1.0-rc.2046");
});

test("Freecode usage fetcher & DPoP Device Code OAuth & token refresh", async (t) => {
  t.after(() => {
    mockFetchImpl = null;
  });

  const jwk = await generateDpopPrivateJwk();

  mockFetchImpl = async (url, init) => {
    if (url === FREECODE_USAGE_URL) {
      return new Response(
        JSON.stringify({ usage: { today: { usedRatio: 0.125, resetsAt: "2026-12-31T00:00:00.000Z" } } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === FREECODE_MODELS_URL) {
      return new Response(
        JSON.stringify({ promotion: { label: "Gemini Helium", usedRatio: 0.4 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === FREECODE_DEVICE_CODE_URL) {
      return new Response(
        JSON.stringify({
          device_code: "dev_123",
          user_code: "ABCD-EFGH",
          verification_uri: "https://freecode.sh/activate",
          interval: 5,
          expires_in: 900,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === FREECODE_TOKEN_URL) {
      assert.ok(init.headers.dpop);
      return new Response(
        JSON.stringify({ access_token: "fc_new_access", refresh_token: "fc_new_refresh", expires_in: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === FREECODE_SESSION_URL) {
      return new Response(
        JSON.stringify({ user: { id: "u1", email: "user@freecode.sh", name: "Freecode User" } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const usage = await getUsageForProvider({
    id: "conn-fc",
    provider: "freecode",
    accessToken: "fc_tok",
    providerSpecificData: { dpopPrivateJwk: jwk },
  });
  assert.equal(usage.plan, "Freecode Free");
  assert.equal(usage.quotas["Daily Free"].used, 12.5);
  assert.equal(usage.quotas["Daily Free"].remainingPercentage, 87.5);
  assert.equal(usage.quotas["Gemini Helium Promo"].used, 40);

  const dc = await freecodeOAuth.requestDeviceCode(freecodeOAuth.config);
  assert.equal(dc.user_code, "ABCD-EFGH");
  assert.ok(dc.codeVerifier);

  const polled = await freecodeOAuth.pollToken(freecodeOAuth.config, dc.device_code, dc.codeVerifier);
  assert.equal(polled.ok, true);
  assert.equal(polled.data.access_token, "fc_new_access");
  const extra = await freecodeOAuth.postExchange(polled.data);
  const mapped = freecodeOAuth.mapTokens(polled.data, extra);
  assert.equal(mapped.email, "user@freecode.sh");
  assert.ok(mapped.providerSpecificData.dpopPrivateJwk.d);

  const refreshed = await refreshFreecodeToken("fc_old_refresh", { providerSpecificData: { dpopPrivateJwk: jwk } });
  assert.equal(refreshed.accessToken, "fc_new_access");
  assert.equal(refreshed.refreshToken, "fc_new_refresh");

  // Executor.refreshCredentials must be wired for /api/usage/[connectionId] and chatCore
  const exec = new FreecodeExecutor();
  const execRefreshed = await exec.refreshCredentials({
    refreshToken: "fc_old_refresh_2",
    providerSpecificData: { dpopPrivateJwk: jwk },
  });
  assert.equal(execRefreshed.accessToken, "fc_new_access");
  assert.equal(execRefreshed.refreshToken, "fc_new_refresh");

  // parseError extracts code, message, and resetsAtMs from body/headers
  const resetFuture = new Date(Date.now() + 90_000).toISOString();
  const parsedBody = exec.parseError(
    new Response("", { status: 429 }),
    JSON.stringify({ code: "model_at_capacity", error: { message: "Busy right now", resetsAt: resetFuture } }),
  );
  assert.equal(parsedBody.status, 429);
  assert.ok(parsedBody.message.includes("model_at_capacity"));
  assert.ok(parsedBody.resetsAtMs > Date.now());

  const parsedHeader = exec.parseError(
    new Response("", { status: 503, headers: { "retry-after": "25" } }),
    JSON.stringify({ message: "Service overloaded" }),
  );
  assert.equal(parsedHeader.status, 503);
  assert.ok(parsedHeader.resetsAtMs >= Date.now() + 20_000);

  // ERROR_RULES + accountFallback helpers classify Freecode gates/quotas/outages safely
  assert.equal(isFreecodeNonFatalForbidden(403, "[desktop_client_required] Update app"), true);
  assert.equal(isFreecodeNonFatalForbidden(403, "Sign in to continue."), false);
  assert.equal(isFreecodeAccountGate("desktop_client_required"), true);
  assert.equal(isFreecodeDailyQuotaError(429, "daily_limit reached"), true);
  assert.equal(isFreecodeUpstreamOutage(503, "Service unavailable"), true);
  assert.equal(isFreecodeUpstreamOutage(200, "Freecode queue timed out after 10 minutes"), true);
  assert.equal(checkFallbackError(403, "[desktop_client_required] Update", 0, "freecode").cooldownMs, 15_000);
  assert.equal(checkFallbackError(429, "[model_at_capacity] Busy", 0, "freecode").backoff, undefined);
  assert.ok(checkFallbackError(429, "[model_at_capacity] Busy", 0, "freecode").cooldownMs > 0);

  // 401 "Sign in to continue." must surface an expired/401 message so usage API triggers refresh
  mockFetchImpl = async (url) => {
    if (url === FREECODE_USAGE_URL || url === FREECODE_MODELS_URL) {
      return new Response(JSON.stringify({ message: "Sign in to continue." }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  const expiredUsage = await getUsageForProvider({
    id: "conn-fc",
    provider: "freecode",
    accessToken: "fc_expired_tok",
    providerSpecificData: { dpopPrivateJwk: jwk },
  });
  assert.match(expiredUsage.message || "", /expired/i);
  assert.match(expiredUsage.message || "", /401/);

  const modalSrc = fs.readFileSync(path.resolve(process.cwd(), "src/shared/components/OAuthModal.js"), "utf8");
  assert.match(modalSrc, /deviceCodeProviders\s*=\s*\[[\s\S]*?"freecode"/);
  assert.match(modalSrc, /PROXY_OAUTH_PROVIDERS\s*=\s*new Set\(\[[\s\S]*?"alysis"/);
});
