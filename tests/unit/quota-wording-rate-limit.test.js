// Regression for issues #5981 / #5982: provider quota/rate-limit errors whose
// wording the ERROR_RULES text table did not cover were misclassified.
import { describe, expect, it } from "vitest";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";
import { TRANSIENT_COOLDOWN_MS } from "../../open-sse/config/errorConfig.js";

const GROQ_TPM_413 = `[413]: {"error":{"message":"Request too large for model \`openai/gpt-oss-120b\` in organization \`org_xyz\` service tier \`on_demand\` on tokens per minute (TPM): Limit 8000, Requested 21039, please reduce your message size and try again. Need more tokens? Upgrade to Dev Tier today at https://console.groq.com/settings/billing","type":"tokens","code":"rate_limit_exceeded"}}`;
const GEMINI_QUOTA_503 = `[gemini/gemini-3.1-pro-preview] [429]: { "error": { "code": 429, "message": "You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://aistudio.google (reset after 3m 42s)"}`;

describe("checkFallbackError — provider quota wording (issues #5981/#5982)", () => {
  it.each([
    ["groq 413 TPM", 413, GROQ_TPM_413],
    ["gemini quota wording wrapped in the 503 envelope", 503, GEMINI_QUOTA_503],
  ])("treats %s as a rate limit with backoff", (_label, status, message) => {
    const result = checkFallbackError(status, message);

    expect(result.shouldFallback).toBe(true);
    expect(result.requestScoped).toBeUndefined();
    expect(result.newBackoffLevel).toBe(1);
    expect(result.cooldownMs).toBe(2000);
    expect(checkFallbackError(status, message, 1)).toEqual({
      shouldFallback: true, cooldownMs: 4000, newBackoffLevel: 2,
    });
  });

  it("classifies the provider's own rate_limit_exceeded code as a rate limit", () => {
    const result = checkFallbackError(413, `{"error":{"message":"limit hit","code":"rate_limit_exceeded"}}`);
    expect(result.shouldFallback).toBe(true);
    expect(result.newBackoffLevel).toBe(1);
  });

  it("still honours per-minute quota wording without the code field", () => {
    expect(checkFallbackError(413, "Request too large on tokens per minute (TPM): Limit 8000").newBackoffLevel).toBe(1);
    expect(checkFallbackError(429, "exceeded requests per minute (RPM) limit").newBackoffLevel).toBe(1);
  });

  it("never cools down or locks accounts for ordinary 4xx request failures", () => {
    expect(checkFallbackError(413, "Payload too large for the endpoint")).toEqual({
      shouldFallback: false, cooldownMs: 0,
    });
    expect(checkFallbackError(400, "This model's maximum context length is 1048576 tokens")).toEqual({
      shouldFallback: true, cooldownMs: 0, shouldLock: false, retryOther: false,
    });
  });

  it("keeps the generic transient cooldown for unrelated server errors", () => {
    const result = checkFallbackError(503, "upstream exploded");
    expect(result.cooldownMs).toBe(TRANSIENT_COOLDOWN_MS);
    expect(result.newBackoffLevel).toBeUndefined();
  });
});
