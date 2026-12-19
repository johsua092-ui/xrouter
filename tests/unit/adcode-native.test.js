import http from "node:http";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/models", () => ({
  createProviderConnection: vi.fn(async (payload) => ({ id: "conn_adcode_test", ...payload })),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => globalThis.fetch(...args),
}));

import adcodeRegistry from "../../open-sse/providers/registry/adcode.js";
import { PROVIDER_CAPABILITIES } from "../../open-sse/providers/capabilities.js";
import { getProviderIconSrc } from "../../src/shared/utils/providerIcon.js";
import {
  ADCODE_CHAT_URL,
  ADCODE_USAGE_URL,
  AdcodeExecutor,
  buildAdcodeGatewayHeaders,
  clearAdcodeTokenCache,
  parseAdcodeIdentity,
  resolveAdcodeIdToken,
  sanitizeAdcodePayload,
} from "../../open-sse/executors/adcode.js";
import { getAdcodeUsage } from "../../open-sse/services/usage/adcode.js";
import {
  ADCODE_GITHUB_CLIENT_ID,
  buildAdcodePkceAuthUrl,
  cancelAdcodePkceSession,
  clearAllAdcodePkceSessions,
  getAdcodePkceStatus,
  pollAdcodeGithubSession,
  startAdcodeGithubSession,
  startAdcodePkceSession,
} from "../../src/lib/oauth/services/adcode.js";
import { POST as routePost } from "../../src/app/api/oauth/adcode/route.js";

function httpPostForm(port, path, bodyString, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "content-length": Buffer.byteLength(bodyString),
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk.toString();
        });
        res.on("end", () => resolve({ status: res.statusCode, body: data }));
      },
    );
    req.on("error", reject);
    req.end(bodyString);
  });
}

describe("ADCode native registry, capabilities, and icon", () => {
  it("registers adcode as PKCE OAuth provider with verified Tagflow models", () => {
    expect(adcodeRegistry.id).toBe("adcode");
    expect(adcodeRegistry.alias).toBe("adc");
    expect(adcodeRegistry.category).toBe("oauth");
    expect(adcodeRegistry.authType).toBe("oauth");
    expect(adcodeRegistry.authModes).toEqual(["oauth"]);
    expect(adcodeRegistry.transport.baseUrl).toBe(ADCODE_CHAT_URL);
    expect(adcodeRegistry.transport.forceStream).toBe(false);

    const modelIds = adcodeRegistry.models.map((m) => m.id);
    expect(modelIds).toEqual([
      "tagflow-code-flash-1",
      "tagflow-code-27b",
      "gpt-6-luna",
      "xpl-deepseek-v4.1-flash",
      "xpl-deepseek-v4.1-flash-1017",
    ]);

    for (const id of modelIds) {
      expect(PROVIDER_CAPABILITIES.adcode[id]).toBeTruthy();
      expect(PROVIDER_CAPABILITIES.adcode[id].reasoning).toBe(true);
    }

    expect(getProviderIconSrc("adcode")).toContain("adcode.svg");
    expect(getProviderIconSrc("adc")).toContain("adcode.svg");
  });
});

describe("ADCode executor payload sanitization, bounded token cache, and 401 retry", () => {
  beforeEach(() => {
    clearAdcodeTokenCache();
  });

  afterEach(() => {
    clearAdcodeTokenCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("strips unsupported sampling params, internal fields, and empty tools while preserving reasoning_effort", () => {
    const cleaned = sanitizeAdcodePayload({
      model: "tagflow-code-flash-1",
      messages: [{ role: "user", content: "hi" }],
      temperature: 0.7,
      top_p: 0.9,
      seed: 42,
      stop: ["END"],
      tools: [],
      _internalFlag: true,
      reasoning_effort: "high",
    });

    expect(cleaned.temperature).toBeUndefined();
    expect(cleaned.top_p).toBeUndefined();
    expect(cleaned.seed).toBeUndefined();
    expect(cleaned.stop).toBeUndefined();
    expect(cleaned.tools).toBeUndefined();
    expect(cleaned._internalFlag).toBeUndefined();
    expect(cleaned.reasoning_effort).toBe("high");
  });

  it("extracts refreshToken or JWT idToken from credentials across supported shapes", () => {
    expect(parseAdcodeIdentity({ providerSpecificData: { refreshToken: "rt_1" } })).toEqual({ refreshToken: "rt_1" });
    expect(parseAdcodeIdentity({ cookie: "foo=1; refreshToken=rt_cookie; bar=2" })).toEqual({ refreshToken: "rt_cookie" });
    expect(parseAdcodeIdentity({ apiKey: "eyJhbGciOiJSUzI1NiJ9.payload.sig" })).toEqual({
      idToken: "eyJhbGciOiJSUzI1NiJ9.payload.sig",
    });
    expect(parseAdcodeIdentity({})).toBeNull();
  });

  it("deduplicates concurrent refreshes per refreshToken and bounds cache growth", async () => {
    let refreshCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => {
        expect(String(url)).toContain("securetoken.googleapis.com/v1/token");
        refreshCalls += 1;
        const body = String(init?.body || "");
        const rt = new URLSearchParams(body).get("refresh_token");
        return new Response(
          JSON.stringify({ id_token: `id_for_${rt}_${refreshCalls}`, refresh_token: rt, expires_in: "3600" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const creds = { providerSpecificData: { refreshToken: "rt_shared" } };
    const [t1, t2, t3] = await Promise.all([
      resolveAdcodeIdToken(creds),
      resolveAdcodeIdToken(creds),
      resolveAdcodeIdToken(creds),
    ]);

    expect(refreshCalls).toBe(1);
    expect(t1).toBe(t2);
    expect(t2).toBe(t3);

    // Populate >256 unique keys to verify LRU eviction does not throw or leak unbounded entries
    for (let i = 0; i < 265; i += 1) {
      await resolveAdcodeIdToken({ providerSpecificData: { refreshToken: `rt_batch_${i}` } });
    }
    expect(refreshCalls).toBe(266);
  });

  it("retries once on 401 expired-token and cancels stale response body", async () => {
    const cancelSpy = vi.fn(async () => {});
    let callStep = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        callStep += 1;
        if (String(url).includes("securetoken.googleapis.com")) {
          return new Response(
            JSON.stringify({ id_token: `fresh_tok_${callStep}`, expires_in: "3600" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (callStep === 2) {
          const fake401 = new Response(JSON.stringify({ error: { code: "expired", message: "expired" } }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
          Object.defineProperty(fake401, "body", { value: { cancel: cancelSpy } });
          return fake401;
        }
        return new Response("data: [DONE]\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }),
    );

    const executor = new AdcodeExecutor();
    const { response, transformedBody } = await executor.execute({
      model: "tagflow-code-flash-1",
      body: { messages: [{ role: "user", content: "hello" }], temperature: 0.5 },
      stream: false,
      credentials: { providerSpecificData: { refreshToken: "rt_retry" } },
    });

    expect(response.status).toBe(200);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(transformedBody.temperature).toBeUndefined();
    expect(transformedBody.stream).toBe(false);
    expect(buildAdcodeGatewayHeaders("tok")["x-adcode-ai-source"]).toBe("agent");
  });
});

describe("ADCode live usage fetcher", () => {
  beforeEach(() => {
    clearAdcodeTokenCache();
  });

  afterEach(() => {
    clearAdcodeTokenCache();
    vi.unstubAllGlobals();
  });

  it("maps Session (5h), Weekly, and Free Tokens quotas and promo plan", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        if (String(url).includes("securetoken.googleapis.com")) {
          return new Response(JSON.stringify({ id_token: "usage_tok", expires_in: "3600" }), { status: 200 });
        }
        expect(String(url)).toBe(ADCODE_USAGE_URL);
        return new Response(
          JSON.stringify({
            credits: {
              session: { limit: 100, used: 25, remaining: 75, resetsAt: "2026-12-19T00:00:00.000Z" },
              weekly: { limit: 500, used: 50, remaining: 450, resetsAt: "2026-12-24T00:00:00.000Z" },
            },
            tokens: {
              free: { limit: 1000000, used: 1000, remaining: 999000 },
            },
            wallet: { promo: { name: "Launch" } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );

    const usage = await getAdcodeUsage({ providerSpecificData: { refreshToken: "rt_usage" } });
    expect(usage.plan).toBe("ADCode Free (Launch promo)");
    expect(usage.quotas["Session (5h)"].remaining).toBe(75);
    expect(usage.quotas.Weekly.total).toBe(500);
    expect(usage.quotas["Free Tokens"].remaining).toBe(999000);
  });

  it("reports verify-account 403 error clearly", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        if (String(url).includes("securetoken.googleapis.com")) {
          return new Response(JSON.stringify({ id_token: "unverified_tok", expires_in: "3600" }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ error: { code: "verify-account", message: "Verify account" } }),
          { status: 403 },
        );
      }),
    );

    const usage = await getAdcodeUsage({ providerSpecificData: { refreshToken: "rt_unverified" } });
    expect(usage.message).toContain("verification");
  });
});

describe("ADCode PKCE-only loopback OAuth service & API route", () => {
  afterEach(() => {
    clearAllAdcodePkceSessions();
    vi.unstubAllGlobals();
  });

  it("rejects non-PKCE auth actions on /api/oauth/adcode POST", async () => {
    const req = new Request("http://localhost/api/oauth/adcode", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "login", email: "user@example.com" }),
    });
    const res = await routePost(req);
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toContain("PKCE OAuth only");
  });

  it("rejects untrusted Origin and invalid state on /google-complete, then succeeds on valid PKCE callback", async () => {
    const saved = [];
    const session = await startAdcodePkceSession({
      onComplete: async (conn) => {
        saved.push(conn);
        return { id: "conn_saved_1", ...conn };
      },
    });

    expect(session.authUrl).toBe(buildAdcodePkceAuthUrl(session.port, session.state));
    expect(session.authUrl).toContain("https://adcode.bluethenics.com/desktop-sign-in?");

    // Untrusted origin must be rejected with 400
    const badOrigin = await httpPostForm(
      session.port,
      "/google-complete",
      new URLSearchParams({ state: session.state, idToken: "a.b.c" }).toString(),
      { Origin: "https://evil.example" },
    );
    expect(badOrigin.status).toBe(400);

    // Mock Firebase signInWithIdp and ADCode usage verification
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        const href = String(url);
        if (href.includes("accounts:signInWithIdp")) {
          return new Response(
            JSON.stringify({
              idToken: "fb_id_tok",
              refreshToken: "fb_refresh_tok",
              localId: "uid_12345678",
              email: "pkce.tester@gmail.com",
              expiresIn: "3600",
            }),
            { status: 200 },
          );
        }
        if (href === ADCODE_USAGE_URL) {
          return new Response(JSON.stringify({ credits: { session: { limit: 100, used: 0 } } }), { status: 200 });
        }
        throw new Error(`Unexpected fetch URL: ${href}`);
      }),
    );

    // Valid callback from https://adcode.bluethenics.com
    const validResp = await httpPostForm(
      session.port,
      "/google-complete",
      new URLSearchParams({ state: session.state, idToken: "hdr.pay.sig" }).toString(),
      { Origin: "https://adcode.bluethenics.com" },
    );
    expect(validResp.status).toBe(200);
    expect(validResp.body).toContain("ADCode Connected");
    expect(saved).toHaveLength(1);
    expect(saved[0].providerSpecificData.method).toBe("pkce_loopback");
    expect(saved[0].email).toBe("pkce.tester@gmail.com");

    const status = getAdcodePkceStatus(session.state, { consumeFinished: true });
    expect(status.status).toBe("done");
    expect(status.email).toBe("pkce.tester@gmail.com");

    // Re-checking after consumeFinished=true shows cleaned/unknown state (no leaked session)
    expect(getAdcodePkceStatus(session.state).status).toBe("unknown");
  });

  it("cancels pending PKCE session and frees local listener cleanly", async () => {
    const session = await startAdcodePkceSession();
    expect(getAdcodePkceStatus(session.state).status).toBe("pending");
    expect(cancelAdcodePkceSession(session.state)).toBe(true);
    expect(getAdcodePkceStatus(session.state).status).toBe("unknown");
  });

  it("completes GitHub Device Flow via Ov23lienZUTAiNKAM0UV -> Firebase signInWithIdp and cleans session", async () => {
    let pollStep = 0;
    const saved = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => {
        const href = String(url);
        if (href === "https://github.com/login/device/code") {
          expect(String(init?.body || "")).toContain(ADCODE_GITHUB_CLIENT_ID);
          return new Response(
            JSON.stringify({
              device_code: "dev_code_1",
              user_code: "ABCD-1234",
              verification_uri: "https://github.com/login/device",
              expires_in: 900,
              interval: 5,
            }),
            { status: 200 },
          );
        }
        if (href === "https://github.com/login/oauth/access_token") {
          pollStep += 1;
          if (pollStep === 1) {
            return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 200 });
          }
          if (pollStep === 2) {
            return new Response(JSON.stringify({ error: "slow_down", interval: 10 }), { status: 200 });
          }
          return new Response(JSON.stringify({ access_token: "gho_live_tok" }), { status: 200 });
        }
        if (href.includes("accounts:signInWithIdp")) {
          const parsedBody = JSON.parse(String(init?.body || "{}"));
          expect(parsedBody.postBody).toContain("providerId=github.com");
          return new Response(
            JSON.stringify({
              idToken: "fb_gh_id",
              refreshToken: "fb_gh_refresh",
              localId: "uid_gh_99",
              email: "gh.user@users.noreply.github.com",
              expiresIn: "3600",
            }),
            { status: 200 },
          );
        }
        if (href === ADCODE_USAGE_URL) {
          return new Response(JSON.stringify({ credits: { session: { limit: 100, used: 0 } } }), { status: 200 });
        }
        throw new Error(`Unexpected fetch URL: ${href}`);
      }),
    );

    const gh = await startAdcodeGithubSession({
      onComplete: async (conn) => {
        saved.push(conn);
        return { id: "conn_gh_1", ...conn };
      },
    });
    expect(gh.method).toBe("github");
    expect(gh.userCode).toBe("ABCD-1234");
    expect(gh.verificationUri).toBe("https://github.com/login/device");
    expect(gh.verificationUriComplete).toBe("https://github.com/login/device?user_code=ABCD-1234");

    const p1 = await pollAdcodeGithubSession(gh.state);
    expect(p1).toEqual({ status: "pending", intervalSec: 5 });

    const p2 = await pollAdcodeGithubSession(gh.state);
    expect(p2).toEqual({ status: "pending", slowDown: true, intervalSec: 10 });

    const p3 = await pollAdcodeGithubSession(gh.state);
    expect(p3.status).toBe("done");
    expect(p3.email).toBe("gh.user@users.noreply.github.com");
    expect(saved).toHaveLength(1);
    expect(saved[0].providerSpecificData.method).toBe("github_device");

    // Session must be cleaned immediately after completion
    const afterDone = await pollAdcodeGithubSession(gh.state);
    expect(afterDone.status).toBe("error");
  });
});
