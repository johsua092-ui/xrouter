import { describe, expect, it } from "vitest";
import { sanitizeConnectionResponse } from "@/lib/providerNormalization";
import { generateDpopKey, isDpopPrivateJwk, signDpopProof } from "../../open-sse/utils/dpop.js";
import { getExecutorAsync } from "../../open-sse/executors/index.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { PROVIDERS } from "../../open-sse/config/providers.js";
import { AI_PROVIDERS } from "@/shared/constants/providers.js";

describe("Google AI Plan & OpenCode Console OAuth integration", () => {
  it("redacts dpopJwk and secret fields from connection API payloads", () => {
    const sanitized = sanitizeConnectionResponse({
      id: "c1",
      provider: "google-ai-plan",
      apiKey: "secret",
      accessToken: "acc",
      refreshToken: "ref",
      idToken: "idt",
      providerSpecificData: { sub: "u1", dpopJwk: { kty: "EC", d: "priv" }, dpopNonce: "n1" },
    });
    expect(sanitized.apiKey).toBeUndefined();
    expect(sanitized.accessToken).toBeUndefined();
    expect(sanitized.refreshToken).toBeUndefined();
    expect(sanitized.idToken).toBeUndefined();
    expect(sanitized.providerSpecificData).toEqual({ sub: "u1", dpopNonce: "n1" });
  });

  it("generates P-256 DPoP keys and signs ES256 proofs", async () => {
    const jwk = await generateDpopKey();
    expect(isDpopPrivateJwk(jwk)).toBe(true);
    const proof = await signDpopProof({
      key: jwk,
      url: "https://oauth2.googleapis.com/token",
      jti: "test-jti",
      iat: 1700000000,
    });
    expect(proof.split(".")).toHaveLength(3);
  });

  it("loads GoogleAiPlanExecutor lazily and declares Flash-Lite caps", async () => {
    const executor = await getExecutorAsync("google-ai-plan");
    expect(executor.constructor.name).toBe("GoogleAiPlanExecutor");
    expect(getCapabilitiesForModel("google-ai-plan", "gemini-flash-lite-latest")).toMatchObject({
      vision: true,
      audioInput: true,
      videoInput: true,
      reasoning: true,
      contextWindow: 1048576,
    });
  });

  it("registers OpenCode Console OAuth while keeping XRouter /zen/go endpoints", () => {
    expect(AI_PROVIDERS["opencode-go"].authModes).toEqual(["oauth", "apikey"]);
    expect(AI_PROVIDERS["opencode-go"].hasOAuth).toBe(true);
    expect(PROVIDERS["opencode-go"].baseUrl).toBe("https://opencode.ai/zen/go/v1/chat/completions");
    expect(AI_PROVIDERS["opencode-zen"].authModes).toEqual(["oauth", "apikey"]);
    expect(AI_PROVIDERS["opencode-zen"].hasOAuth).toBe(true);
  });
});
