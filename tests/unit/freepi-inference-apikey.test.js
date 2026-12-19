import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  FreePiExecutor,
  FREEPI_INFERENCE_CHAT_URL,
  FREEPI_INFERENCE_DEFAULT_MODEL,
  isFreePiApiKeyConnection,
  isFreePiApiKeySupportedModel,
  probeFreePiInferenceApiKey,
} from "../../open-sse/executors/freepi.js";
import { getFreePiUsage } from "../../open-sse/services/usage/freepi.js";

describe("FreePI Inference API Key Mode (inference.freepi.ai)", () => {
  it("detects API key connections vs OAuth CLI connections", () => {
    assert.equal(isFreePiApiKeyConnection({ authType: "apikey", apiKey: "fp-key" }), true);
    assert.equal(isFreePiApiKeyConnection({ apiKey: "fp-key" }), true);
    assert.equal(isFreePiApiKeyConnection({ authType: "oauth", accessToken: "cli-tok" }), false);
    assert.equal(isFreePiApiKeyConnection({ accessToken: "cli-tok" }), false);
    assert.equal(isFreePiApiKeyConnection(null), false);
  });

  it("routes apikey connections to inference.freepi.ai without CLI headers or transforms", async () => {
    const executor = new FreePiExecutor();
    const apiCreds = { authType: "apikey", apiKey: "fp-secret-123" };
    const oauthCreds = { authType: "oauth", accessToken: "cli-secret-456" };

    assert.equal(
      executor.buildUrl("deepseek-v4.1-flash", true, 0, apiCreds),
      FREEPI_INFERENCE_CHAT_URL,
    );
    assert.equal(
      executor.buildUrl("particle", true, 0, oauthCreds),
      "https://api.freepi.ai/v1/chat/completions",
    );

    const apiHeaders = executor.buildHeaders(apiCreds, true);
    assert.equal(apiHeaders.Authorization, "Bearer fp-secret-123");
    assert.equal(apiHeaders["x-client-version"], undefined);
    assert.equal(apiHeaders["x-session-id"], undefined);
    assert.equal(apiHeaders["x-turn-id"], undefined);
    assert.equal(apiHeaders["x-ad-context"], undefined);

    const smallBody = { model: "deepseek-v4.1-flash", max_tokens: 16, messages: [{ role: "user", content: "hi" }] };
    const apiBody = executor.transformRequest("deepseek-v4.1-flash", smallBody, false, apiCreds);
    assert.equal(apiBody.max_tokens, 16);

    const oauthBody = executor.transformRequest("particle", smallBody, false, oauthCreds);
    assert.equal(oauthBody.max_tokens, 256);

    const seen = [];
    const directFetch = async (url, init) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ id: "cmpl-1", choices: [{ message: { content: "ok" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const result = await executor.execute({
      model: "deepseek-v4.1-flash",
      body: { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hello" }] },
      stream: false,
      credentials: apiCreds,
      directFetch,
    });

    assert.equal(result.response.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, FREEPI_INFERENCE_CHAT_URL);
    assert.equal(seen[0].init.headers.Authorization, "Bearer fp-secret-123");
    assert.equal(seen[0].init.headers["x-client-version"], undefined);
  });

  it("checks model support for FreePI Inference API keys", () => {
    assert.equal(isFreePiApiKeySupportedModel("deepseek-v4.1-flash"), true);
    assert.equal(isFreePiApiKeySupportedModel("freepi/deepseek-v4.1-flash"), true);
    assert.equal(isFreePiApiKeySupportedModel("fp/deepseek-v4.1-flash"), true);
    assert.equal(isFreePiApiKeySupportedModel("particle"), false);
    assert.equal(isFreePiApiKeySupportedModel("glm-5.3-flash"), false);
  });

  it("exposes separate executeApiKeyRequest and executeOAuthCliRequest paths", () => {
    const executor = new FreePiExecutor();
    assert.equal(typeof executor.executeApiKeyRequest, "function");
    assert.equal(typeof executor.executeOAuthCliRequest, "function");
  });

  it("probes FreePI Inference API keys accurately", async () => {
    const empty = await probeFreePiInferenceApiKey("");
    assert.equal(empty.valid, false);

    let capturedPayload = null;
    const okRes = await probeFreePiInferenceApiKey("fp-good", {
      fetchFn: async (url, init) => {
        assert.equal(url, FREEPI_INFERENCE_CHAT_URL);
        capturedPayload = JSON.parse(init.body);
        return new Response("{}", { status: 200 });
      },
    });
    assert.equal(okRes.valid, true);
    assert.equal(capturedPayload.model, FREEPI_INFERENCE_DEFAULT_MODEL);
    assert.equal(capturedPayload.max_tokens, 1);

    const rateLimited = await probeFreePiInferenceApiKey("fp-rl", {
      fetchFn: async () => new Response("{}", { status: 429 }),
    });
    assert.equal(rateLimited.valid, true);

    const badRes = await probeFreePiInferenceApiKey("fp-bad", {
      fetchFn: async () => new Response("{}", { status: 401 }),
    });
    assert.equal(badRes.valid, false);
    assert.match(badRes.error, /Invalid FreePI API key/);
  });

  it("returns API key usage summary without calling CLI /me/stats", async () => {
    const res = await getFreePiUsage("fp-key", null, { authType: "apikey", apiKey: "fp-key" });
    assert.equal(res.plan, "FreePI Inference API");
    assert.match(res.message, /inference\.freepi\.ai/);
  });
});
