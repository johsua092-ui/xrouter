import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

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
const { getModelSupportedFormats, getModelTargetFormat } = await import("../../open-sse/config/providerModels.js");
const { PROVIDER_CAPABILITIES } = await import("../../open-sse/providers/capabilities.js");
const { getExecutor, hasSpecializedExecutor } = await import("../../open-sse/executors/index.js");
const {
  ALYSIS_ACCOUNT_STATUS_URL,
  ALYSIS_CHAT_URL,
  ALYSIS_DESKTOP_SIGNIN_URL,
  ALYSIS_MESSAGES_URL,
  ALYSIS_MODELS_URL,
  ALYSIS_RESPONSES_URL,
  ALYSIS_USER_AGENT,
  AlysisExecutor,
  acquireAlysisQueueLock,
  computeAlysisCacheAffinity,
  evictAlysisSlot,
  getAlysisMetrics,
  getAlysisQueuePressure,
  reserveAlysisSlot,
  sweepAlysisState,
} = await import("../../open-sse/executors/alysis.js");
const { getUsageForProvider } = await import("../../open-sse/services/usage.js");
const { getAlysisUsage, clearAlysisUsageCache, probeAlysisGateway } = await import("../../open-sse/services/usage/alysis.js");
const { checkFallbackError } = await import("../../open-sse/services/accountFallback.js");
const { FORMATS } = await import("../../open-sse/translator/formats.js");
const alysisOAuthMod = await import("../../src/lib/oauth/providers/alysis.js");
const alysisOAuth = alysisOAuthMod.default;
const { buildAlysisClientName } = alysisOAuthMod;
const {
  clearAlysisSession,
  getAlysisSessionStatus,
  registerAlysisSession,
  startAlysisProxy,
  stopAlysisProxy,
} = await import("../../src/lib/oauth/utils/alysisProxy.js");
const { resolveProviderIconId } = await import("../../src/shared/utils/providerIcon.js");

test("Alysis Code provider registration, transports, models, and icon", () => {
  assert.ok(PROVIDERS.alysis);
  assert.equal(PROVIDERS.alysis.baseUrl, ALYSIS_CHAT_URL);
  assert.equal(PROVIDERS.alysis.responsesUrl, ALYSIS_RESPONSES_URL);
  assert.equal(PROVIDERS.alysis.messagesUrl, ALYSIS_MESSAGES_URL);
  assert.deepEqual(
    PROVIDERS.alysis.transports?.map((t) => t.format),
    ["openai", "openai-responses", "claude"],
  );

  const models = PROVIDER_MODELS.al || [];
  assert.deepEqual(
    models.map((m) => m.id),
    ["glm-5.3-flash", "gpt-6-luna", "claude-haiku-5-5", "deepseek-flash"],
  );

  assert.equal(getModelTargetFormat("al", "glm-5.3-flash"), FORMATS.OPENAI);
  assert.equal(getModelTargetFormat("al", "gpt-6-luna"), FORMATS.OPENAI_RESPONSES);
  assert.equal(getModelTargetFormat("al", "claude-haiku-5-5"), FORMATS.CLAUDE);
  assert.equal(getModelTargetFormat("al", "deepseek-flash"), FORMATS.OPENAI);

  // Passthrough dynamic models still resolve per-family endpoint formats
  assert.equal(getModelTargetFormat("al", "claude-sonnet-5-5"), FORMATS.CLAUDE);
  assert.equal(getModelTargetFormat("al", "gpt-6.2-sol"), FORMATS.OPENAI_RESPONSES);
  assert.deepEqual(getModelSupportedFormats("al", "gpt-6.2-sol"), [FORMATS.OPENAI_RESPONSES]);

  assert.equal(PROVIDER_CAPABILITIES.alysis?.["claude-haiku-5-5"]?.contextWindow, 1000000);
  assert.equal(PROVIDER_CAPABILITIES.al?.["glm-5.3-flash"]?.vision, false);
  assert.equal(PROVIDER_CAPABILITIES.al?.["gpt-6-luna"]?.vision, false);
  assert.equal(PROVIDER_CAPABILITIES.al?.["deepseek-flash"]?.vision, true);
  assert.equal(PROVIDER_CAPABILITIES.al?.["claude-haiku-5-5"]?.vision, true);
  assert.equal(resolveProviderIconId("alysis"), "alysis");
  assert.equal(resolveProviderIconId("al"), "alysis");
});

test("AlysisExecutor routes lanes, enforces official UA/auth/affinity headers, and strips internals", async () => {
  assert.equal(hasSpecializedExecutor("alysis"), true);
  assert.equal(hasSpecializedExecutor("al"), true);
  assert.equal(hasSpecializedExecutor("aly"), true);
  assert.ok(getExecutor("alysis") instanceof AlysisExecutor);
  assert.ok(getExecutor("al") instanceof AlysisExecutor);

  const exec = new AlysisExecutor();
  assert.equal(exec.buildUrl("glm-5.3-flash"), ALYSIS_CHAT_URL);
  assert.equal(exec.buildUrl("deepseek-flash"), ALYSIS_CHAT_URL);
  assert.equal(exec.buildUrl("gpt-6-luna"), ALYSIS_RESPONSES_URL);
  assert.equal(exec.buildUrl("gpt-6.2-sol(high)"), ALYSIS_RESPONSES_URL);
  assert.equal(exec.buildUrl("claude-haiku-5-5"), ALYSIS_MESSAGES_URL);
  assert.equal(exec.buildUrl("claude-sonnet-5-5"), ALYSIS_MESSAGES_URL);

  const creds = {
    accessToken: "slk_test_token_123456",
    connectionId: "conn-1",
    rawHeaders: { "user-agent": "Chrome/999.0" },
  };

  const chatHeaders = exec.buildHeaders(creds, true, ALYSIS_CHAT_URL, "glm-5.3-flash");
  assert.equal(chatHeaders["User-Agent"], ALYSIS_USER_AGENT);
  assert.equal(chatHeaders.Authorization, "Bearer slk_test_token_123456");
  assert.equal(chatHeaders["accept-encoding"], "identity");
  assert.equal(chatHeaders["anthropic-version"], undefined);
  assert.ok(chatHeaders["x-alysis-session"]);
  assert.match(chatHeaders["x-alysis-cache-session"], /^[0-9a-f]{64}$/);
  assert.equal(
    chatHeaders["x-alysis-cache-session"],
    exec.buildHeaders(creds, true, ALYSIS_CHAT_URL, "glm-5.3-flash")["x-alysis-cache-session"],
  );
  assert.match(
    computeAlysisCacheAffinity({ key: "k1", model: "glm-5.3-flash", sessionId: "s1" }),
    /^[0-9a-f]{64}$/,
  );

  const claudeHeaders = exec.buildHeaders(creds, true, ALYSIS_MESSAGES_URL, "claude-haiku-5-5");
  assert.equal(claudeHeaders["User-Agent"], ALYSIS_USER_AGENT);
  assert.equal(claudeHeaders.Authorization, "Bearer slk_test_token_123456");
  assert.equal(claudeHeaders["anthropic-version"], "2023-06-01");
  assert.ok(claudeHeaders["x-alysis-session"]);
  assert.equal(claudeHeaders["x-alysis-cache-session"], undefined);

  const respHeaders = exec.buildHeaders(creds, true, ALYSIS_RESPONSES_URL, "gpt-6-luna");
  assert.ok(respHeaders["x-alysis-session"]);
  assert.equal(respHeaders["x-alysis-cache-session"], undefined);

  const out = exec.transformRequest(
    "glm-5.3-flash",
    { model: "glm-5.3-flash", _toolNameMap: { a: "b" }, tools: [], messages: [{ role: "user", content: "hi" }] },
    true,
    { apiKey: "slk_abc12345" },
  );
  assert.equal(out._toolNameMap, undefined);
  assert.equal(out.tools, undefined);
  assert.equal(out.model, "glm-5.3-flash");
  assert.equal(exec.needsRefresh(), false);
  assert.equal(await exec.refreshToken(), null);

  const claudeOut = exec.transformRequest(
    "claude-haiku-5-5",
    {
      model: "claude-haiku-5-5",
      system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
      tools: [{ name: "t", cache_control: { type: "ephemeral", ttl: "1h" } }],
      messages: [
        { role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral", ttl: "1h" } }] },
      ],
    },
    true,
    { apiKey: "slk_abc12345" },
  );
  assert.deepEqual(claudeOut.system[0].cache_control, { type: "ephemeral" });
  assert.deepEqual(claudeOut.tools[0].cache_control, { type: "ephemeral" });
  assert.deepEqual(claudeOut.messages[0].content[0].cache_control, { type: "ephemeral" });
});

test("getAlysisUsage parses micro-USD pools and reports upstream 403 errors", async (t) => {
  t.after(() => {
    mockFetchImpl = null;
  });

  mockFetchImpl = async (url) => {
    assert.equal(url, ALYSIS_ACCOUNT_STATUS_URL);
    return new Response(
      JSON.stringify({
        email: "user@example.com",
        display_name: "Test User",
        billing: {
          tier: "free",
          balance_microusd: 291020,
          free_allowance_microusd: 500000,
          burn_5h_microusd: 208980,
          cap_5h_microusd: 500000,
          burn_7d_microusd: 208980,
          cap_7d_microusd: 500000,
          free_next_refill_at: "2027-01-06T01:55:59.000Z",
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const res = await getUsageForProvider({
    id: "conn-al",
    provider: "alysis",
    accessToken: "slk_valid_key_1234",
  });

  assert.equal(res.plan, "Alysis Free");
  assert.equal(res.quotas["Session (5h)"].used, 0.20898);
  assert.equal(res.quotas["Session (5h)"].total, 0.5);
  assert.equal(res.quotas["Session (5h)"].remaining, 0.29102);
  assert.equal(res.quotas["Weekly (7d)"].resetAt, "2027-01-06T01:55:59.000Z");
  assert.equal(res.quotas.Credits.total, 0.29102);
  assert.equal(res.quotas.Credits.isCreditBalance, true);

  mockFetchImpl = async () =>
    new Response(JSON.stringify({ error: { message: "Invalid key" } }), {
      status: 403,
      headers: { "content-type": "application/json" },
    });

  const failRes = await getAlysisUsage({ apiKey: "slk_bad_key" });
  assert.ok(failRes.message.includes("Invalid key"));
});

test("Alysis OAuth PKCE desktop-sign-in uses alysis-cli identity and maps tokens", async (t) => {
  t.after(() => {
    mockFetchImpl = null;
  });

  const calls = [];
  mockFetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (calls.length === 1) {
      return new Response(JSON.stringify({ session_id: "sess-123" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (calls.length === 2) {
      return new Response(JSON.stringify({ status: "approved", key: "slk_live_pkce_987654" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(
      JSON.stringify({ email: "dev@alysis.test", display_name: "Alysis Dev", billing: { tier: "free" } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  assert.equal(buildAlysisClientName().startsWith("alysis-cli @ "), true);
  const cfg = alysisOAuth.prepareConfig(alysisOAuth.config);
  const authUrl = await alysisOAuth.buildAuthUrl(
    cfg,
    "http://127.0.0.1:45123/callback",
    "state-xyz",
    "challenge-abc",
  );
  assert.equal(authUrl, "https://alysisai.com/connect?session=sess-123");

  assert.equal(calls[0].url, ALYSIS_DESKTOP_SIGNIN_URL);
  const startBody = JSON.parse(calls[0].init.body);
  assert.equal(startBody.action, "start");
  assert.equal(startBody.redirect_port, 45123);
  assert.equal(startBody.code_challenge, "challenge-abc");
  assert.equal(startBody.client_name.startsWith("alysis-cli @ "), true);

  const exchanged = await alysisOAuth.exchangeToken(
    cfg,
    "auth-code-1",
    "http://127.0.0.1:45123/callback",
    "verifier-1",
  );
  assert.equal(calls[2].url, ALYSIS_ACCOUNT_STATUS_URL);

  const mapped = alysisOAuth.mapTokens(exchanged);
  assert.equal(mapped.accessToken, "slk_live_pkce_987654");
  assert.equal(mapped.apiKey, "slk_live_pkce_987654");
  assert.equal(mapped.email, "dev@alysis.test");
  assert.equal(mapped.displayName, "Alysis Dev");
  assert.equal(mapped.providerSpecificData.authMethod, "pkce_desktop_sign_in");

  // Hex/UUID display_name must fall back cleanly to email instead of leaking raw IDs
  const hexFallback = alysisOAuth.mapTokens({
    access_token: "slk_hex",
    account: { display_name: "0123456789abcdef", email: "clean@alysis.test", billing: { tier: "free" } },
  });
  assert.equal(hexFallback.displayName, "clean@alysis.test");

  // Usage cache deduplicates repeated calls per key and probeAlysisGateway catches account_restricted
  clearAlysisUsageCache();
  let statusHits = 0;
  mockFetchImpl = async (url) => {
    if (url === ALYSIS_ACCOUNT_STATUS_URL) {
      statusHits++;
      return new Response(
        JSON.stringify({ email: "a@test", display_name: "A", billing: { tier: "free", balance_microusd: 1000 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === ALYSIS_MODELS_URL) {
      return new Response(
        JSON.stringify({ error: { code: "account_restricted", message: "This account requires review." } }),
        { status: 403, headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  };
  await getAlysisUsage({ apiKey: "slk_cache_key_1" });
  await getAlysisUsage({ apiKey: "slk_cache_key_1" });
  assert.equal(statusHits, 1);

  const probeBlocked = await probeAlysisGateway({ apiKey: "slk_cache_key_1" });
  assert.equal(probeBlocked.valid, false);
  assert.ok(probeBlocked.error.includes("requires review"));
  clearAlysisUsageCache();
});

test("Alysis loopback proxy manages session registration and cleanup", async (t) => {
  t.after(() => stopAlysisProxy());
  const started = await startAlysisProxy();
  assert.equal(started.success, true);
  assert.match(started.callbackUrl, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);

  assert.equal(
    registerAlysisSession({
      state: "st-1",
      codeVerifier: "ver-1",
      redirectUri: started.callbackUrl,
    }),
    true,
  );
  assert.equal(
    registerAlysisSession({
      state: "st-bad",
      codeVerifier: "ver-1",
      redirectUri: "http://127.0.0.1:99999/callback",
    }),
    false,
  );

  assert.equal(getAlysisSessionStatus("st-1")?.status, "pending");
  clearAlysisSession("st-1");
  assert.equal(getAlysisSessionStatus("st-1"), null);
});

test("Alysis parseError & ERROR_RULES avoid global backoff poisoning", () => {
  const exec = new AlysisExecutor();
  const parsed429 = exec.parseError(
    new Response("", { status: 429 }),
    JSON.stringify({
      error: {
        type: "rate_limit_exceeded",
        code: "rate_limit_exceeded",
        message: "Too many requests. Retry in 2 seconds. No generation was started or credits charged.",
      },
    }),
  );
  assert.equal(parsed429.status, 429);
  assert.ok(parsed429.message.includes("rate_limit_exceeded"));
  assert.ok(parsed429.resetsAtMs >= Date.now() + 1000 && parsed429.resetsAtMs <= Date.now() + 4000);

  const lowCreditRule = checkFallbackError(
    400,
    "The model provider rejected the request (HTTP 400): Your credit balance is too low to access the Anthropic API.",
    3,
    "alysis",
  );
  assert.equal(lowCreditRule.shouldFallback, true);
  assert.equal(lowCreditRule.cooldownMs, 15_000);
  assert.equal(lowCreditRule.newBackoffLevel, undefined);

  const rateLimitRule = checkFallbackError(
    429,
    "Your account has reached its hosted request limit. Retry shortly.",
    3,
    "alysis",
  );
  assert.equal(rateLimitRule.shouldFallback, true);
  assert.equal(rateLimitRule.cooldownMs, 2_000);
  assert.equal(rateLimitRule.newBackoffLevel, undefined);

  const overflowRule = checkFallbackError(429, "Alysis queue full (QUEUE_OVERFLOW)", 0, "alysis");
  assert.equal(overflowRule.shouldFallback, true);
  assert.equal(overflowRule.cooldownMs, 0);
  assert.equal(overflowRule.shouldLock, false);

  const missingModelRule = checkFallbackError(404, "[model_not_found] unknown model", 0, "alysis");
  assert.equal(missingModelRule.shouldFallback, true);
  assert.equal(missingModelRule.cooldownMs, 0);
  assert.equal(missingModelRule.shouldLock, false);

  const restrictedRule = checkFallbackError(403, "[account_restricted] This account requires review.", 0, "alysis");
  assert.equal(restrictedRule.shouldFallback, true);
  assert.ok(restrictedRule.cooldownMs >= 60 * 60 * 1000);
});

test("Alysis single-concurrency gate serializes parallel bursts, holds streams, and retries transient 429", async (t) => {
  const testKey = "slk_gate_test_unique_1";
  const testKey2 = "slk_gate_test_unique_2";
  const testKey3 = "slk_gate_test_unique_3";
  t.after(() => {
    mockFetchImpl = null;
    evictAlysisSlot(testKey);
    evictAlysisSlot(testKey2);
    evictAlysisSlot(testKey3);
    sweepAlysisState();
  });

  // 1. Two concurrent streaming requests on same slk_ key must serialize strictly (maxInFlight === 1)
  let inFlight = 0;
  let maxInFlight = 0;
  let seq = 0;
  mockFetchImpl = async () => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const id = ++seq;
    const stream = new ReadableStream({
      async start(controller) {
        await new Promise((r) => setTimeout(r, 25));
        controller.enqueue(new TextEncoder().encode(`data: {"id":${id}}\n\n`));
        inFlight--;
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  };

  const exec = new AlysisExecutor();
  const baseParams = {
    model: "glm-5.3-flash",
    stream: true,
    body: { model: "glm-5.3-flash", messages: [{ role: "user", content: "hi" }] },
    credentials: { apiKey: testKey, connectionId: "conn-gate-1" },
    queueOptions: { settlingDelayMs: 15, maxQueueSize: 4, maxWaitMs: 5000 },
    concurrentRetryDelaysMs: [],
  };

  const [r1, r2] = await Promise.all([
    exec.execute(baseParams).then(async (r) => ({ status: r.response.status, body: await r.response.text() })),
    exec.execute(baseParams).then(async (r) => ({ status: r.response.status, body: await r.response.text() })),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(maxInFlight, 1, "Same-key requests must never execute concurrently upstream");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(getAlysisQueuePressure(testKey).idle, true);

  // 2. Upstream 429 inside held slot retries and recovers cleanly
  let tries = 0;
  mockFetchImpl = async () => {
    tries++;
    if (tries === 1) {
      return new Response(
        JSON.stringify({ error: { message: "Too many requests. Retry in 1 seconds.", code: "rate_limit_exceeded" } }),
        { status: 429, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ id: "ok", choices: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const retried = await exec.execute({
    ...baseParams,
    stream: false,
    credentials: { apiKey: testKey2, connectionId: "conn-gate-2" },
    queueOptions: { settlingDelayMs: 0 },
    concurrentRetryDelaysMs: [10],
  });
  // parseAlysisRetryDelayMs sees "Retry in 1 seconds" (1000ms) -> override or let's verify recovery
  assert.equal(retried.response.status, 200);
  assert.equal(tries, 2);

  // 3. Queue overflow returns synthetic 429 QUEUE_OVERFLOW without hitting upstream
  let fetchedOnOverflow = false;
  mockFetchImpl = async () => {
    fetchedOnOverflow = true;
    return new Response("{}", { status: 200 });
  };
  const rel = await acquireAlysisQueueLock(testKey3, null, { settlingDelayMs: 0, maxQueueSize: 1 });
  const pWaiter = acquireAlysisQueueLock(testKey3, null, { settlingDelayMs: 0, maxQueueSize: 1 });
  assert.equal(getAlysisQueuePressure(testKey3).total, 2);
  const overflowRes = await exec.execute({
    ...baseParams,
    credentials: { apiKey: testKey3, connectionId: "conn-gate-3" },
    queueOptions: { settlingDelayMs: 0, maxQueueSize: 1 },
  });
  assert.equal(overflowRes.response.status, 429);
  const overflowBody = await overflowRes.response.json();
  assert.equal(overflowBody.error.code, "QUEUE_OVERFLOW");
  assert.equal(fetchedOnOverflow, false);
  await rel();
  const relWaiter = await pWaiter;
  await relWaiter();

  // 4. Slot reservation bumps pressure until lock acquired
  const unreserve = reserveAlysisSlot(testKey3, 2000);
  assert.equal(getAlysisQueuePressure(testKey3).reserved, 1);
  assert.equal(getAlysisQueuePressure(testKey3).idle, false);
  unreserve();
  assert.ok(getAlysisMetrics().requests >= 3);
});
