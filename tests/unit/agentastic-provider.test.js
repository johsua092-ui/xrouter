import test from "node:test";
import assert from "node:assert/strict";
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
const { getModelSupportedFormats, getModelTargetFormat } = await import("../../open-sse/config/providerModels.js");
const { PROVIDER_CAPABILITIES } = await import("../../open-sse/providers/capabilities.js");
const { getThinkingLevels } = await import("../../open-sse/providers/thinkingLevels.js");
const { getExecutor, hasSpecializedExecutor } = await import("../../open-sse/executors/index.js");
const {
  AGENTASTIC_MODELS_URL,
  AGENTASTIC_RESPONSES_URL,
  AGENTASTIC_SIGNUP_URL,
  AGENTASTIC_SUPABASE_ANON_KEY,
  AGENTASTIC_TOKEN_URL,
  AGENTASTIC_USAGE_SUMMARY_URL,
  AGENTASTIC_USAGE_URL,
  AGENTASTIC_USER_AGENT,
  AGENTASTIC_USER_URL,
  AgentasticExecutor,
  acquireAgentasticQueueLock,
  evictAgentasticSlot,
  getAgentasticMetrics,
  getAgentasticQueuePressure,
  normalizeAgentasticModelId,
  refreshAgentasticToken,
  reserveAgentasticSlot,
  resolveAgentasticKey,
} = await import("../../open-sse/executors/agentastic.js");
const { getUsageForProvider } = await import("../../open-sse/services/usage.js");
const { getAgentasticUsage } = await import("../../open-sse/services/usage/agentastic.js");
const { checkFallbackError } = await import("../../open-sse/services/accountFallback.js");
const { refreshTokenByProvider } = await import("../../open-sse/services/tokenRefresh.js");
const { FORMATS } = await import("../../open-sse/translator/formats.js");
const agentasticOAuthMod = await import("../../src/lib/oauth/providers/agentastic.js");
const agentasticOAuth = agentasticOAuthMod.default;
const { normalizeAgentasticAuthCode } = agentasticOAuthMod;
const { generatePKCE } = await import("../../src/lib/oauth/utils/pkce.js");
const {
  clearAgentasticSession,
  getAgentasticSessionStatus,
  registerAgentasticSession,
  startAgentasticProxy,
  stopAgentasticProxy,
} = await import("../../src/lib/oauth/utils/agentasticProxy.js");
const { resolveProviderIconId } = await import("../../src/shared/utils/providerIcon.js");

function makeJwt(payload) {
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.sig`;
}

test("Agentastic registry, alias isolation, models, capabilities, thinking levels, and icon", () => {
  assert.ok(PROVIDERS.agentastic);
  assert.equal(PROVIDERS.agentastic.baseUrl, AGENTASTIC_RESPONSES_URL);
  assert.equal(PROVIDERS.agentastic.modelsUrl, AGENTASTIC_MODELS_URL);
  assert.equal(PROVIDERS.agentastic.format, FORMATS.OPENAI_RESPONSES);

  // Alias collision check: ag must stay Antigravity; agt maps to Agentastic
  assert.ok(Array.isArray(PROVIDER_MODELS.ag) && PROVIDER_MODELS.ag.length > 0);
  const models = PROVIDER_MODELS.agt || [];
  assert.deepEqual(
    models.map((m) => m.id),
    [
      "agentastic:free",
      "agentastic:fast",
      "agentastic:muse-ember",
      "agentastic:gpt-luna",
      "agentastic:flash-lite",
      "agentastic:mistral-flash",
    ],
  );

  for (const m of models) {
    assert.equal(getModelTargetFormat("agt", m.id), FORMATS.OPENAI_RESPONSES);
    assert.deepEqual(getModelSupportedFormats("agt", m.id), [FORMATS.OPENAI_RESPONSES]);
    assert.equal(PROVIDER_CAPABILITIES.agentastic?.[m.id]?.thinkingFormat, FORMATS.OPENAI_RESPONSES);
  }

  assert.equal(PROVIDER_CAPABILITIES.agentastic?.["agentastic:gpt-luna"]?.contextWindow, 1050000);
  assert.equal(PROVIDER_CAPABILITIES.agt?.["agentastic:mistral-flash"]?.maxOutput, 262144);
  assert.deepEqual(getThinkingLevels("agt", "agentastic:flash-lite"), ["minimal", "low", "medium", "high"]);
  assert.deepEqual(getThinkingLevels("agt", "agentastic:mistral-flash"), ["low", "high", "max"]);
  assert.equal(resolveProviderIconId("agentastic"), "agentastic.svg");
  assert.equal(resolveProviderIconId("agt"), "agentastic.svg");
});

test("AgentasticExecutor model normalization, headers, and JWT sub affinity key", () => {
  assert.equal(hasSpecializedExecutor("agentastic"), true);
  assert.equal(hasSpecializedExecutor("agt"), true);
  const executor = getExecutor("agentastic");
  assert.ok(executor instanceof AgentasticExecutor);
  assert.equal(executor.buildUrl("agentastic:free", true, 0), AGENTASTIC_RESPONSES_URL);

  assert.equal(normalizeAgentasticModelId("free"), "agentastic:free");
  assert.equal(normalizeAgentasticModelId("agt/gpt-luna(high)"), "agentastic:gpt-luna");
  assert.equal(normalizeAgentasticModelId("agentastic/agentastic:muse-ember"), "agentastic:muse-ember");
  assert.equal(normalizeAgentasticModelId("openai:gpt-6"), "openai:gpt-6");

  const transformed = executor.transformRequest(
    "fast",
    { _internal: true, tools: [], input: [{ role: "user", content: "hi" }] },
    true,
    { accessToken: "tok-1" },
  );
  assert.equal(transformed.model, "agentastic:fast");
  assert.equal("_internal" in transformed, false);
  assert.equal("tools" in transformed, false);

  const headers = executor.buildHeaders({ accessToken: "tok-1" }, true);
  assert.equal(headers.Authorization, "Bearer tok-1");
  assert.equal(headers["User-Agent"], AGENTASTIC_USER_AGENT);
  assert.equal(AGENTASTIC_USER_AGENT, "Agentastic/0.25.1 (macOS; arm64)");
  assert.equal(headers.Accept, "text/event-stream");

  const jwt1 = makeJwt({ sub: "user-uuid-1", iat: 100 });
  const jwt2 = makeJwt({ sub: "user-uuid-1", iat: 200 });
  assert.equal(resolveAgentasticKey({ accessToken: jwt1 }), "sub:user-uuid-1");
  assert.equal(resolveAgentasticKey({ accessToken: jwt1 }), resolveAgentasticKey({ accessToken: jwt2 }));
});

test("AgentasticExecutor enforces strict per-account FIFO queue lock and retries 429 concurrency_limit_exceeded", async () => {
  const executor = new AgentasticExecutor();
  const token = "agentastic-test-burst-token";
  evictAgentasticSlot(token);

  let inFlight = 0;
  let maxInFlight = 0;
  const order = [];
  let retryAttempt = 0;

  mockFetchImpl = async (url, init) => {
    assert.equal(url, AGENTASTIC_RESPONSES_URL);
    const body = JSON.parse(init.body);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);

    if (body.input?.[0]?.content === "retry-me" && retryAttempt === 0) {
      retryAttempt += 1;
      inFlight -= 1;
      return new Response(
        JSON.stringify({
          error: { code: "concurrency_limit_exceeded", message: "Too many concurrent requests" },
        }),
        { status: 429, headers: { "Content-Type": "application/json", "retry-after": "0.01" } },
      );
    }

    await new Promise((r) => setTimeout(r, 15));
    order.push(body.input?.[0]?.content);
    inFlight -= 1;
    return new Response(JSON.stringify({ id: "resp_1", status: "completed", output_text: "ok" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const queueOptions = { settlingDelayMs: 5, abortSettlingDelayMs: 5, maxQueueSize: 8 };
    const creds = { accessToken: token };
    const runOne = (params) => executor.execute(params).then(async (r) => ({ status: r.response.status, body: await r.response.text() }));
    const results = await Promise.all([
      runOne({ model: "free", body: { input: [{ role: "user", content: "q1" }] }, stream: false, credentials: creds, queueOptions }),
      runOne({ model: "free", body: { input: [{ role: "user", content: "q2" }] }, stream: false, credentials: creds, queueOptions }),
      runOne({
        model: "free",
        body: { input: [{ role: "user", content: "retry-me" }] },
        stream: false,
        credentials: creds,
        queueOptions,
        concurrentRetryDelaysMs: [10],
      }),
      runOne({ model: "free", body: { input: [{ role: "user", content: "q4" }] }, stream: false, credentials: creds, queueOptions }),
    ]);

    assert.equal(maxInFlight, 1);
    assert.deepEqual(order, ["q1", "q2", "retry-me", "q4"]);
    assert.equal(results.every((r) => r.status === 200), true);
  } finally {
    mockFetchImpl = null;
    evictAgentasticSlot(token);
  }
});

test("Agentastic queue pressure, stream release, overflow, and non-locking error rules", async () => {
  const token = "agentastic-overflow-token";
  evictAgentasticSlot(token);

  const release1 = await acquireAgentasticQueueLock(token, null, { maxQueueSize: 1, settlingDelayMs: 0 });
  const queued = acquireAgentasticQueueLock(token, null, { maxQueueSize: 1, settlingDelayMs: 0 });
  const pressure = getAgentasticQueuePressure(token);
  assert.equal(pressure.running, 1);
  assert.equal(pressure.waiting, 1);
  assert.equal(pressure.idle, false);

  await assert.rejects(
    () => acquireAgentasticQueueLock(token, null, { maxQueueSize: 1, settlingDelayMs: 0 }),
    (err) => err.code === "QUEUE_OVERFLOW",
  );

  await release1();
  const release2 = await queued;
  await release2();
  assert.equal(getAgentasticQueuePressure(token).idle, true);

  const unreserve = reserveAgentasticSlot(token);
  assert.equal(getAgentasticQueuePressure(token).reserved, 1);
  unreserve();
  assert.equal(getAgentasticQueuePressure(token).reserved, 0);

  // errorConfig rules: admission control rotates immediately (retryOther: true, cooldownMs: 0);
  // entitlement/context errors do NOT lock accounts
  const overflowFb = checkFallbackError(429, "QUEUE_OVERFLOW", 0, "agentastic");
  assert.equal(overflowFb.shouldFallback, true);
  assert.equal(overflowFb.cooldownMs, 0);
  assert.equal(overflowFb.shouldLock, false);
  assert.equal(overflowFb.retryOther, true);

  const timeoutFb = checkFallbackError(429, "QUEUE_TIMEOUT", 0, "agentastic");
  assert.equal(timeoutFb.shouldFallback, true);
  assert.equal(timeoutFb.cooldownMs, 0);
  assert.equal(timeoutFb.shouldLock, false);
  assert.equal(timeoutFb.retryOther, true);

  const entitledFb = checkFallbackError(403, "[model_not_entitled] Model not included", 0, "agentastic");
  assert.equal(entitledFb.shouldFallback, true);
  assert.equal(entitledFb.cooldownMs, 0);

  const ctxFb = checkFallbackError(400, "context_length_exceeded", 0, "agentastic");
  assert.equal(ctxFb.shouldFallback, true);
  assert.equal(ctxFb.cooldownMs, 0);

  assert.ok(getAgentasticMetrics().queueOverflow >= 1);
  evictAgentasticSlot(token);
});

test("AgentasticExecutor handles consumed 429 bodyUsed safely and matches 'Try again in N second'", async () => {
  const executor = new AgentasticExecutor();
  const token = "agentastic-consumed-429-token";
  evictAgentasticSlot(token);

  const waits = [];
  let attempt = 0;
  mockFetchImpl = async () => {
    attempt += 1;
    if (attempt === 1) {
      return new Response(
        JSON.stringify({
          error: { message: "You already have as many requests running as your plan allows. Try again in 1 second." },
        }),
        { status: 429, headers: { "Content-Type": "application/json" } },
      );
    }
    const consumed = new Response("rate limited", { status: 429 });
    await consumed.text(); // marks bodyUsed === true
    return consumed;
  };

  try {
    const res = await executor.execute({
      model: "mistral-flash",
      body: { input: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { accessToken: token },
      queueOptions: { settlingDelayMs: 0, abortSettlingDelayMs: 0 },
      concurrentRetryDelaysMs: [15, 35],
      log: {
        info: (_tag, msg) => {
          const m = String(msg).match(/Waiting (\d+)ms/);
          if (m) waits.push(Number(m[1]));
        },
      },
    });
    assert.equal(res.response.status, 429);
    assert.deepEqual(waits, [1000]);
  } finally {
    mockFetchImpl = null;
    evictAgentasticSlot(token);
  }
});

test("AgentasticExecutor escalates retry delays beyond parsed retry hint when backoff is larger", async () => {
  const executor = new AgentasticExecutor();
  const token = "agentastic-escalating-429-token";
  evictAgentasticSlot(token);

  const waits = [];
  let attempt = 0;
  mockFetchImpl = async () => {
    attempt += 1;
    if (attempt <= 2) {
      return new Response(
        JSON.stringify({
          error: { message: "You already have as many requests running as your plan allows. Retry in 0 seconds" },
        }),
        { status: 429, headers: { "Content-Type": "application/json", "retry-after": "0.02" } },
      );
    }
    return new Response(JSON.stringify({ id: "ok" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const res = await executor.execute({
      model: "mistral-flash",
      body: { input: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { accessToken: token },
      queueOptions: { settlingDelayMs: 0, abortSettlingDelayMs: 0 },
      concurrentRetryDelaysMs: [10, 40],
      log: {
        info: (_tag, msg) => {
          const m = String(msg).match(/Waiting (\d+)ms/);
          if (m) waits.push(Number(m[1]));
        },
      },
    });
    assert.equal(res.response.status, 200);
    assert.deepEqual(waits, [20, 40]);
  } finally {
    mockFetchImpl = null;
    evictAgentasticSlot(token);
  }
});

test("Agentastic OAuth PKCE builder, code normalization, exchange, refresh, proxy, and usage", async () => {
  const { codeChallenge, codeVerifier, state } = generatePKCE(32);
  assert.match(codeChallenge, /^[A-Za-z0-9_-]{43}$/);
  assert.match(state, /^[A-Za-z0-9_-]{43}$/);

  assert.equal(normalizeAgentasticAuthCode(`agentastic:${state}:abc-123`), "abc-123");
  assert.equal(normalizeAgentasticAuthCode(`http://127.0.0.1:54413/callback?state=${state}&code=xyz`), "xyz");

  const proxy = await startAgentasticProxy();
  assert.equal(proxy.success, true);
  assert.ok(proxy.port >= 1024);

  try {
    const authUrl = await agentasticOAuth.buildAuthUrl(agentasticOAuth.config, proxy.callbackUrl, state, codeChallenge);
    const parsed = new URL(authUrl);
    assert.equal(`${parsed.origin}${parsed.pathname}`, AGENTASTIC_SIGNUP_URL);
    assert.equal(parsed.searchParams.get("agent_challenge"), codeChallenge);
    assert.equal(parsed.searchParams.get("agent_flow"), "3");
    const cbParsed = new URL(parsed.searchParams.get("agent_callback"));
    assert.equal(cbParsed.searchParams.get("state"), state);

    assert.equal(registerAgentasticSession({ state, codeVerifier, redirectUri: proxy.callbackUrl }), true);
    assert.equal(getAgentasticSessionStatus(state)?.status, "pending");

    mockFetchImpl = async (url, init) => {
      if (url === `${AGENTASTIC_TOKEN_URL}?grant_type=pkce`) {
        assert.equal(init.headers.apikey, AGENTASTIC_SUPABASE_ANON_KEY);
        const body = JSON.parse(init.body);
        assert.equal(body.auth_code, "auth_code_1");
        assert.equal(body.code_verifier, codeVerifier);
        return new Response(
          JSON.stringify({
            access_token: "jwt-access-1",
            refresh_token: "rt-1",
            expires_in: 60000,
            user: { id: "uid-1", email: "user@example.com" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === `${AGENTASTIC_TOKEN_URL}?grant_type=refresh_token`) {
        const body = JSON.parse(init.body);
        if (body.refresh_token === "rt-dead") {
          return new Response(JSON.stringify({ error: "invalid_grant", error_description: "Already Used" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            access_token: "jwt-access-2",
            refresh_token: "rt-2",
            expires_in: 60000,
            user: { id: "uid-1" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === AGENTASTIC_USER_URL) {
        return new Response(
          JSON.stringify({
            id: "uid-1",
            email: "user@example.com",
            profile_name: "Test User",
            tier: "free",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === AGENTASTIC_USAGE_URL) {
        return new Response(
          JSON.stringify({
            period_days: 30,
            total_requests: 12,
            successful_requests: 10,
            total_tokens_used: 45000,
            total_cost: 0.025,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const exchanged = await agentasticOAuth.exchangeToken(agentasticOAuth.config, "auth_code_1", proxy.callbackUrl, codeVerifier);
    const mapped = agentasticOAuth.mapTokens(exchanged);
    assert.equal(mapped.accessToken, "jwt-access-1");
    assert.equal(mapped.refreshToken, "rt-1");
    assert.equal(mapped.expiresIn, 60000);
    assert.equal(mapped.email, "user@example.com");
    assert.equal(mapped.displayName, "Test User");
    assert.equal(mapped.providerSpecificData.userId, "uid-1");
    assert.equal(mapped.providerSpecificData.tier, "free");

    const refreshed = await refreshTokenByProvider("agentastic", { refreshToken: "rt-1" });
    assert.equal(refreshed.accessToken, "jwt-access-2");
    assert.equal(refreshed.refreshToken, "rt-2");

    const dead = await refreshAgentasticToken("rt-dead");
    assert.equal(dead.error, "unrecoverable_refresh_error");

    const usage = await getUsageForProvider({ provider: "agt", accessToken: "jwt-access-2" });
    assert.equal(usage.plan, "Agentastic Hobby (Free)");
    assert.equal(usage.quotas["Requests (30d)"].used, 12);
    assert.equal(usage.quotas["Tokens (30d)"].used, 45000);

    const directUsage = await getAgentasticUsage({ accessToken: "jwt-access-2" });
    assert.equal(directUsage.plan, "Agentastic Hobby (Free)");

    // Verify /v1/usage/summary v0.25.1 billing cycle + live concurrency limits parsing
    mockFetchImpl = async (url) => {
      if (url === AGENTASTIC_USER_URL) {
        return new Response(JSON.stringify({ id: "uid-1", tier: "free" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === AGENTASTIC_USAGE_SUMMARY_URL) {
        return new Response(
          JSON.stringify({
            account: { plan: "free", display_name: "Free", is_vip: false },
            period: { resets_at: "2027-02-01T00:00:00Z" },
            meter: { id: "customer_spend_nanos", unit: "usd", limit: "0", used: "0", remaining: "0", hard_limit: true, status: "exhausted" },
            limits: { requests_per_minute: 60, max_concurrent_requests: 1, active_requests: 1 },
            totals: {
              requests: 283,
              successful_requests: 279,
              total_tokens: 30686048,
              provider_cost: { currency: "USD", amount: "1.258682000" },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const summaryUsage = await getAgentasticUsage({ accessToken: "jwt-access-2" });
    assert.equal(summaryUsage.plan, "Agentastic Hobby (Free)");
    assert.equal(summaryUsage.resetAt, "2027-02-01T00:00:00Z");
    assert.equal(summaryUsage.quotas["Requests (Cycle)"].used, 283);
    assert.equal(summaryUsage.quotas["Tokens (Cycle)"].used, 30686048);
    assert.equal(summaryUsage.quotas["Concurrent Slots"].used, 1);
    assert.equal(summaryUsage.quotas["Concurrent Slots"].total, 1);
    assert.equal(summaryUsage.quotas["Concurrent Slots"].remaining, 0);
    assert.equal(summaryUsage.quotas["RPM Limit"].total, 60);
    assert.equal(summaryUsage.quotas["Included Spend"], undefined);
  } finally {
    mockFetchImpl = null;
    clearAgentasticSession(state);
    stopAgentasticProxy();
  }
});

test("openaiResponsesToOpenAIResponse handles response.output_text.done, response.reasoning_text.delta, and response.incomplete", async () => {
  const { initState } = await import("../../open-sse/translator/index.js");
  const { openaiResponsesToOpenAIResponse } = await import("../../open-sse/translator/response/openai-responses.js");

  const state = { ...initState(FORMATS.OPENAI), model: "agentastic:flash-lite", customToolNames: new Set() };
  const reasonChunk = openaiResponsesToOpenAIResponse(
    { type: "response.reasoning_text.delta", delta: "thinking..." },
    state,
  );
  assert.equal(reasonChunk?.choices?.[0]?.delta?.reasoning_content, "thinking...");

  const doneTextChunk = openaiResponsesToOpenAIResponse(
    { type: "response.output_text.done", text: "Hello!" },
    state,
  );
  assert.equal(doneTextChunk?.choices?.[0]?.delta?.content, "Hello!");

  const incompleteChunk = openaiResponsesToOpenAIResponse(
    {
      type: "response.incomplete",
      response: {
        id: "resp_inc",
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        usage: { input_tokens: 10, output_tokens: 20 },
      },
    },
    state,
  );
  assert.equal(incompleteChunk?.choices?.[0]?.finish_reason, "length");
  assert.equal(incompleteChunk?.usage?.prompt_tokens, 10);
  assert.equal(incompleteChunk?.usage?.completion_tokens, 20);
});

test("Agentastic errorConfig rules match 'as many requests running' and bare 429 with 4s gate cooldown, and abort sets cooldownRemainingMs", async () => {
  const fb = checkFallbackError(
    429,
    "[429] You already have as many requests running as your plan allows. Try again in 1 second.",
    0,
    "agentastic",
  );
  assert.equal(fb.shouldFallback, true);
  assert.equal(fb.cooldownMs, 4000);

  const bare429 = checkFallbackError(429, "HTTP 429", 0, "agentastic");
  assert.equal(bare429.shouldFallback, true);
  assert.equal(bare429.cooldownMs, 4000);

  const dailyQuotaFb = checkFallbackError(
    429,
    "[insufficient_quota] You've used today's free amount for models other than Particle 1. Try again in 18 hours, switch to Particle 1, or see plans to keep going.",
    0,
    "agentastic",
  );
  assert.equal(dailyQuotaFb.shouldFallback, true);
  assert.equal(dailyQuotaFb.cooldownMs, 30 * 60 * 1000);

  const freeCreditFb = checkFallbackError(429, "You've used today's free coding credit.", 0, "agentastic");
  assert.equal(freeCreditFb.shouldFallback, true);
  assert.equal(freeCreditFb.cooldownMs, 30 * 60 * 1000);

  const plan403 = checkFallbackError(
    403,
    "On the Free plan, the CLI and other clients can use agentastic:particle and agentastic:code-free.",
    0,
    "agentastic",
  );
  assert.equal(plan403.shouldFallback, true);
  assert.equal(plan403.shouldLock, false);
  assert.equal(plan403.retryOther, true);

  const { isAgentasticRateLimitError } = await import("../../open-sse/executors/agentastic.js");
  assert.equal(isAgentasticRateLimitError("concurrency_limit_exceeded"), true);
  assert.equal(isAgentasticRateLimitError("You've used today's free coding credit."), false);
  assert.equal(isAgentasticRateLimitError("Rate limit exceeded (limit: 500 requests per day)"), false);

  const executor = new AgentasticExecutor();

  const parsedHours = executor.parseError(
    { status: 429, headers: new Headers() },
    JSON.stringify({
      error: {
        code: "insufficient_quota",
        message: "You've used today's free amount for models other than Particle 1. Try again in 18 hours.",
      },
    }),
  );
  assert.ok(parsedHours.resetsAtMs && parsedHours.resetsAtMs - Date.now() > 17 * 3600_000);

  const parsedOneSec = executor.parseError(
    { status: 429, headers: new Headers() },
    JSON.stringify({
      error: { message: "You already have as many requests running as your plan allows. Try again in 1 second." },
    }),
  );
  assert.equal(parsedOneSec.resetsAtMs, undefined);

  const token = "agentastic-abort-cooldown-token";
  evictAgentasticSlot(token);
  const controller = new AbortController();

  mockFetchImpl = async () => {
    setTimeout(() => controller.abort(), 15);
    return new Response(
      JSON.stringify({
        error: { message: "You already have as many requests running as your plan allows. Try again in 1 second." },
      }),
      { status: 429, headers: { "Content-Type": "application/json" } },
    );
  };

  try {
    const res = await executor.execute({
      model: "mistral-flash",
      body: { input: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials: { accessToken: token },
      signal: controller.signal,
      queueOptions: { settlingDelayMs: 50, abortSettlingDelayMs: 500 },
      concurrentRetryDelaysMs: [200, 400, 600],
    });
    assert.equal(res.response.status, 429);
    const pressure = getAgentasticQueuePressure(token);
    assert.equal(pressure.idle, false);
    assert.ok(pressure.cooldownRemainingMs > 0);
  } finally {
    mockFetchImpl = null;
    evictAgentasticSlot(token);
  }
});
