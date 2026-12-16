import { afterEach, describe, expect, it, vi } from "vitest";
import { getExecutorAsync } from "../../open-sse/executors/index.js";
import { PROVIDERS } from "../../open-sse/config/providers.js";
import { getModelsByProviderId } from "../../open-sse/config/providerModels.js";
import { CHATGPT_PLAN_SCOPE, CHATGPT_FIXED_PORT } from "../../open-sse/config/chatgpt.js";
import { prepareChatGptRequest } from "../../open-sse/executors/chatgpt.js";
import { refreshChatgptToken } from "../../open-sse/services/tokenRefresh.js";
import { getUsageForProvider } from "../../open-sse/services/usage.js";
import chatgptOAuth from "@/lib/oauth/providers/chatgpt.js";
import {
  clearChatGptSession,
  getChatGptClientId,
  getChatGptSessionStatus,
  registerChatGptSession,
  rememberChatGptClientId,
  startChatGptProxy,
  stopChatGptProxy,
} from "@/lib/oauth/utils/server.js";

afterEach(() => {
  vi.restoreAllMocks();
  stopChatGptProxy();
});

describe("ChatGPT plan (cgt) manual port", () => {
  it("registers chatgpt cleanly with gpt-6.3-astra separate from chatgpt-web", async () => {
    expect(PROVIDERS.chatgpt?.baseUrl).toBe("https://api.openai.com/v1/responses");
    expect(PROVIDERS["chatgpt-web"]?.baseUrl).not.toBe(PROVIDERS.chatgpt?.baseUrl);
    expect(getModelsByProviderId("chatgpt").some((m) => m.id === "gpt-6.3-astra")).toBe(true);
    const exec = await getExecutorAsync("cgt");
    expect(exec.constructor.name).toBe("ChatGptExecutor");
  });

  it("strips unsupported params and moves client tools into additional_tools", () => {
    const body = prepareChatGptRequest("gpt-6.3-astra", {
      temperature: 0.5,
      max_output_tokens: 100,
      _internal: true,
      input: [{ role: "system", content: "sys" }, { role: "user", content: "hi" }],
      tools: [
        { type: "function", name: "fn", parameters: {} },
        { type: "web_search" },
      ],
    });
    expect(body.temperature).toBeUndefined();
    expect(body.max_output_tokens).toBeUndefined();
    expect(body._internal).toBeUndefined();
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    expect(body.tools).toEqual([{ type: "web_search" }]);
    expect(body.input[0]).toMatchObject({ type: "additional_tools", role: "developer" });
    expect(body.input[1]).toMatchObject({ role: "developer", content: "sys" });
  });

  it("rejects execute when plan scope is missing", async () => {
    const exec = await getExecutorAsync("chatgpt");
    const result = await exec.execute({
      model: "gpt-6.3-astra",
      body: { input: "hi" },
      credentials: { providerSpecificData: { scopes: ["openid"] } },
    });
    expect(result.response.status).toBe(403);
    expect(CHATGPT_PLAN_SCOPE).toBe("chatgpt.tokens.use.direct");
  });

  it("returns placeholder usage message and requires oaiapp_ clientId for refresh", async () => {
    const usage = await getUsageForProvider({ provider: "chatgpt" });
    expect(usage.message).toMatch(/no quota API/i);
    const bad = await refreshChatgptToken({ refreshToken: "rt", providerSpecificData: { clientId: "bad" } });
    expect(bad).toEqual({ error: "unrecoverable_refresh_error", code: "invalid_client" });
  });

  it("builds PKCE authorize URL and validates session/port lifecycle", async () => {
    const cfg = await chatgptOAuth.prepareConfig(chatgptOAuth.config, { clientId: "oaiapp_test123" });
    const authUrl = new URL(chatgptOAuth.buildAuthUrl(cfg, `http://127.0.0.1:${CHATGPT_FIXED_PORT}/auth/callback`, "st-1", "ch-1"));
    expect(authUrl.searchParams.get("client_id")).toBe("oaiapp_test123");
    expect(authUrl.searchParams.get("nonce")).toBe(cfg.nonce);
    expect(rememberChatGptClientId("oaiapp_test123")).toBe("oaiapp_test123");
    expect(getChatGptClientId()).toBe("oaiapp_test123");
    expect(registerChatGptSession({
      state: "st-chatgpt-1",
      codeVerifier: "ver",
      redirectUri: `http://127.0.0.1:${CHATGPT_FIXED_PORT}/auth/callback`,
      nonce: cfg.nonce,
    })).toBe(true);
    expect(getChatGptSessionStatus("st-chatgpt-1")?.status).toBe("pending");
    clearChatGptSession("st-chatgpt-1");
    expect(getChatGptSessionStatus("st-chatgpt-1")).toBeNull();
    const started = await startChatGptProxy();
    expect(started.success).toBe(true);
    stopChatGptProxy();
  });
});
