import { describe, it, expect, vi, afterEach } from "vitest";
import riverpilotRegistry from "../../open-sse/providers/registry/riverpilot.js";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDERS, PROVIDER_MODELS, PROVIDER_OAUTH } from "../../open-sse/providers/index.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import riverpilotOAuth from "../../src/lib/oauth/providers/riverpilot.js";
import { generatePKCE } from "../../src/lib/oauth/utils/pkce.js";
import { refreshAccessToken } from "../../open-sse/services/tokenRefresh/providers.js";

const LOOPBACK = "http://127.0.0.1:43817/auth/callback";
const TOKEN_URL = "https://services.river.ai/river-pilot/oauth/token";
const AUTHORIZE_URL = "https://services.river.ai/river-pilot/oauth/authorize";
const MODEL_ID = "moonshotai/Kimi-K3.1-Pro";

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("riverpilot registry", () => {
  it("registers River Pilot as an OAuth provider on the Responses API", () => {
    expect(riverpilotRegistry.id).toBe("riverpilot");
    expect(riverpilotRegistry.category).toBe("oauth");
    expect(riverpilotRegistry.authType).toBe("oauth");
    expect(riverpilotRegistry.hasOAuth).toBe(true);
    expect(riverpilotRegistry.authModes).toEqual(["oauth"]);
    expect(riverpilotRegistry.oauth.clientId).toBe("river-pilot");
    expect(riverpilotRegistry.oauth.authorizationUrl).toBe(AUTHORIZE_URL);
    expect(riverpilotRegistry.oauth.tokenUrl).toBe(TOKEN_URL);

    expect(REGISTRY.some((entry) => entry.id === "riverpilot")).toBe(true);
    expect(PROVIDERS.riverpilot?.baseUrl).toBe("https://services.river.ai/river-pilot/v1/responses");
    expect(PROVIDERS.riverpilot?.format).toBe("openai-responses");
    expect(PROVIDERS.riverpilot?.authType).toBe("oauth");
    expect(PROVIDERS.riverpilot?.clientId).toBe("river-pilot");
    expect(PROVIDER_OAUTH.riverpilot?.clientId).toBe("river-pilot");
    expect(PROVIDER_MODELS.riverpilot.map((m) => m.id)).toContain(MODEL_ID);

    const caps = getCapabilitiesForModel("riverpilot", MODEL_ID);
    expect(caps.tools).toBe(true);
    expect(caps.reasoning).toBe(true);
  });
});

describe("riverpilot OAuth (PKCE, public client)", () => {
  it("builds a loopback authorize URL with the PKCE challenge and no scope", () => {
    const { codeVerifier, codeChallenge, state } = generatePKCE(riverpilotOAuth.pkceVerifierBytes);
    const url = new URL(riverpilotOAuth.buildAuthUrl(riverpilotOAuth.config, LOOPBACK, state, codeChallenge));

    expect(url.origin + url.pathname).toBe(AUTHORIZE_URL);
    expect(url.searchParams.get("client_id")).toBe("river-pilot");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("redirect_uri")).toBe(LOOPBACK);
    expect(url.searchParams.get("code_challenge")).toBe(codeChallenge);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe(state);
    expect(url.searchParams.get("scope")).toBeNull();
    expect(riverpilotOAuth.flowType).toBe("authorization_code_pkce");
  });

  it("exchanges the code form-encoded with the verifier and no client secret", async () => {
    const calls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, options = {}) => {
        calls.push({ url: String(url), options });
        return jsonResponse({
          access_token: "at-1",
          refresh_token: "rt-1",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }),
    );

    const raw = await riverpilotOAuth.exchangeToken(riverpilotOAuth.config, "code-1", LOOPBACK, "verifier-1");
    const mapped = riverpilotOAuth.mapTokens(raw);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(TOKEN_URL);
    expect(calls[0].options.method).toBe("POST");
    const body = new URLSearchParams(String(calls[0].options.body));
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("client_id")).toBe("river-pilot");
    expect(body.get("code")).toBe("code-1");
    expect(body.get("redirect_uri")).toBe(LOOPBACK);
    expect(body.get("code_verifier")).toBe("verifier-1");
    expect(body.get("client_secret")).toBeNull();

    expect(mapped.accessToken).toBe("at-1");
    expect(mapped.refreshToken).toBe("rt-1");
    expect(mapped.expiresIn).toBe(3600);
    expect(mapped.providerSpecificData.authKind).toBe("oauth");
    expect(mapped.providerSpecificData.issuer).toBe("https://services.river.ai/river-pilot");
  });

  it("surfaces the server error for an invalid code", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ error: "invalid_grant", error_description: "The code is not valid." }, 400),
      ),
    );
    await expect(
      riverpilotOAuth.exchangeToken(riverpilotOAuth.config, "bad", LOOPBACK, "verifier-1"),
    ).rejects.toThrow(/invalid_grant[\s\S]*The code is not valid\./);
  });

  it("refreshes with client_id only and keeps the rotated refresh token", async () => {
    const calls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, options = {}) => {
        calls.push({ url: String(url), options });
        return jsonResponse({ access_token: "at-2", refresh_token: "rt-2", expires_in: 3600 });
      }),
    );

    const res = await refreshAccessToken("riverpilot", "rt-1", { refreshToken: "rt-1" }, null);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(TOKEN_URL);
    const body = new URLSearchParams(String(calls[0].options.body));
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("rt-1");
    expect(body.get("client_id")).toBe("river-pilot");
    expect(body.get("client_secret")).toBeNull();
    expect(res.accessToken).toBe("at-2");
    expect(res.refreshToken).toBe("rt-2");
    expect(res.expiresIn).toBe(3600);
  });
});
