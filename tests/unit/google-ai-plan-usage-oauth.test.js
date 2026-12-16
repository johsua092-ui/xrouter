import { afterEach, describe, expect, it, vi } from "vitest";
import { getGoogleAiPlanUsage } from "../../open-sse/services/usage/google-ai-plan.js";
import * as proxyFetch from "../../open-sse/utils/proxyFetch.js";
import { classifyOAuthProbeResult } from "@/app/api/providers/[id]/test/testUtils.js";
import googleAiPlan from "@/lib/oauth/providers/google-ai-plan.js";
import {
  clearGoogleAiPlanSession,
  getGoogleAiPlanSessionStatus,
  registerGoogleAiPlanSession,
  startGoogleAiPlanProxy,
  stopGoogleAiPlanProxy,
} from "@/lib/oauth/utils/server.js";

afterEach(() => {
  vi.restoreAllMocks();
  stopGoogleAiPlanProxy();
});

describe("google-ai-plan usage & hardened OAuth", () => {
  it("normalizes getUsagePerUserQuota rows and skips unsupported 400 models", async () => {
    vi.spyOn(proxyFetch, "proxyAwareFetch").mockImplementation(async (url) => {
      if (String(url).includes("gemini-4-hydrogen")) {
        return new Response(JSON.stringify({
          quotaItems: [{ type: "TOKENS", remainingPercentage: 75, resetTime: "2027-01-01T00:00:00Z" }],
        }), { status: 200 });
      }
      return new Response("Model is not supported for per-user quota", { status: 400 });
    });

    const result = await getGoogleAiPlanUsage("tok-123");
    expect(result.plan).toBe("Google AI Ultra");
    expect(result.quotas["gemini-4-hydrogen"]).toMatchObject({
      used: 25,
      total: 100,
      remaining: 75,
      remainingPercentage: 75,
      unlimited: false,
    });
    expect(result.quotas["gemini-4-neon"]).toBeUndefined();
  });

  it("classifies 400 as auth-valid only when body matches acceptBodyPattern", () => {
    const cfg = {
      acceptStatuses: [400],
      acceptBodyPattern: /not supported for per-user quota/i,
    };
    expect(classifyOAuthProbeResult({ ok: false, status: 400 }, cfg, "not supported for per-user quota").valid).toBe(true);
    expect(classifyOAuthProbeResult({ ok: false, status: 400 }, cfg, "bad request").valid).toBe(false);
  });

  it("uses random nonces per attempt and honors force_consent", () => {
    const u1 = new URL(googleAiPlan.buildAuthUrl(googleAiPlan.config, "http://127.0.0.1:1234/oauth2callback", "st-1", "ch-1"));
    const u2 = new URL(googleAiPlan.buildAuthUrl(googleAiPlan.config, "http://127.0.0.1:1234/oauth2callback", "st-2", "ch-1", { force_consent: "1" }));
    expect(u1.searchParams.get("nonce")).not.toBe(u2.searchParams.get("nonce"));
    expect(u1.searchParams.get("prompt")).toBeNull();
    expect(u2.searchParams.get("prompt")).toBe("consent");
  });

  it("validates redirectUri and stops the loopback listener cleanly", async () => {
    const started = await startGoogleAiPlanProxy();
    expect(started.success).toBe(true);
    expect(registerGoogleAiPlanSession({
      state: "bad-redirect",
      codeVerifier: "ver",
      redirectUri: "http://evil.example/oauth2callback",
    })).toBe(false);
    expect(registerGoogleAiPlanSession({
      state: "good-redirect",
      codeVerifier: "ver",
      redirectUri: started.callbackUrl,
    })).toBe(true);
    expect(getGoogleAiPlanSessionStatus("good-redirect")?.status).toBe("pending");
    clearGoogleAiPlanSession("good-redirect");
    expect(getGoogleAiPlanSessionStatus("good-redirect")).toBeNull();
    stopGoogleAiPlanProxy();
  });
});
