import { describe, it, expect, beforeEach } from "vitest";
import crypto from "node:crypto";
import { getExecutorAsync, hasSpecializedExecutor } from "../../open-sse/executors/index.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import {
  ChatGptWebExecutor,
  ChatGptStreamReader,
  normalizeChatGptCredential,
  probeChatGptAccount,
  fetchChatGptWebModels,
  solveChatGptPow,
  __test__,
} from "../../open-sse/executors/chatgpt-web.js";
import { getChatGptWebUsage } from "../../open-sse/services/usage/chatgpt-web.js";

function jsonResponse(data, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function sseResponse(events, { status = 200, headers = {} } = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(ctl) {
      for (const chunk of events) {
        ctl.enqueue(encoder.encode(chunk));
      }
      ctl.close();
    },
  });
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/event-stream", ...headers },
  });
}

describe("ChatGPT Web integration", () => {
  beforeEach(() => {
    __test__.clearCaches();
  });

  it("registers chatgpt-web executor and aliases with tool capabilities", async () => {
    expect(hasSpecializedExecutor("chatgpt-web")).toBe(true);
    expect(hasSpecializedExecutor("cgw")).toBe(true);
    expect(hasSpecializedExecutor("chatgpt-cookie")).toBe(true);

    const ex = await getExecutorAsync("chatgpt-web");
    expect(ex).toBeInstanceOf(ChatGptWebExecutor);

    const caps = getCapabilitiesForModel("chatgpt-web", "gpt-6");
    expect(caps.tools).toBe(true);
  });

  it("normalizes raw cookies, bare JWE session tokens, bare JWTs, JSON objects, and DevTools arrays", () => {
    const bareJwe = normalizeChatGptCredential("eyJhbGciOiJkaXIifQ.abc.def.ghi.jkl");
    expect(bareJwe.cookieString).toBe("__Secure-next-auth.session-token=eyJhbGciOiJkaXIifQ.abc.def.ghi.jkl");
    expect(bareJwe.oaiDeviceId).toMatch(/^[0-9a-f-]{36}$/);

    const bareJwt = normalizeChatGptCredential("eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig");
    expect(bareJwt.accessToken).toBe("eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sig");
    expect(bareJwt.cookieString).toBe("");

    const chunked = normalizeChatGptCredential(
      "Cookie: __Secure-next-auth.session-token.0=partA; __Secure-next-auth.session-token.1=partB; oai-did=11111111-2222-4333-8444-555555555555"
    );
    expect(chunked.cookieString).toContain("__Secure-next-auth.session-token.0=partA");
    expect(chunked.cookieString).toContain("__Secure-next-auth.session-token.1=partB");
    expect(chunked.oaiDeviceId).toBe("11111111-2222-4333-8444-555555555555");

    const fromArray = normalizeChatGptCredential(
      JSON.stringify([{ name: "__Secure-next-auth.session-token", value: "tok123" }])
    );
    expect(fromArray.cookieString).toBe("__Secure-next-auth.session-token=tok123");

    const bad = normalizeChatGptCredential("bad\r\ninject=1");
    expect(bad.cookieString).toBe("");
    expect(bad.accessToken).toBe("");
  });

  it("probes account session, detects Cloudflare challenge vs expiry, and merges rotated Set-Cookie", async () => {
    const headersWithRotation = new Headers({
      "Content-Type": "application/json",
    });
    headersWithRotation.append(
      "set-cookie",
      "__Secure-next-auth.session-token=rotated_tok; Path=/; HttpOnly; Secure"
    );

    const okProbe = await probeChatGptAccount("__Secure-next-auth.session-token=old_tok", {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            accessToken: "atk_live_123",
            user: { email: "dev@example.com" },
            account: { id: "acc_1", planType: "prolite", isDelinquent: false },
          }),
          { status: 200, headers: headersWithRotation }
        ),
    });

    expect(okProbe.valid).toBe(true);
    expect(okProbe.accessToken).toBe("atk_live_123");
    expect(okProbe.planLabel).toBe("ChatGPT Pro (prolite)");
    expect(okProbe.changed).toBe(true);
    expect(okProbe.cookieString).toBe("__Secure-next-auth.session-token=rotated_tok");

    const cfProbe = await probeChatGptAccount("__Secure-next-auth.session-token=old_tok", {
      fetchImpl: async () =>
        new Response("<html>Just a moment...</html>", {
          status: 403,
          headers: { "Content-Type": "text/html", "cf-mitigated": "challenge" },
        }),
    });
    expect(cfProbe.valid).toBe(false);
    expect(cfProbe.blocked).toBe(true);
    expect(cfProbe.code).toBe("verification_required");

    const expiredProbe = await probeChatGptAccount("__Secure-next-auth.session-token=bad_tok", {
      fetchImpl: async () => jsonResponse({}, { status: 401 }),
    });
    expect(expiredProbe.valid).toBe(false);
    expect(expiredProbe.code).toBe("expired");
  });

  it("fetches and normalizes live models from /backend-api/models", async () => {
    const result = await fetchChatGptWebModels("__Secure-next-auth.session-token=tok_models", {
      fetchImpl: async (url) => {
        if (url.endsWith("/api/auth/session")) {
          return jsonResponse({ accessToken: "atk_models", account: { planType: "plus" } });
        }
        return jsonResponse({
          models: [
            {
              slug: "gpt-6",
              title: "GPT-6",
              product_features: { attachments: { image_mime_types: ["image/png", "image/jpeg"] } },
            },
            { slug: "gpt-6-mini", title: "GPT-6" },
            { slug: "gpt-6-pro", title: "GPT-6 Pro" },
          ],
        });
      },
    });

    expect(result.models).toHaveLength(3);
    expect(result.models[0]).toMatchObject({ id: "gpt-6", name: "GPT-6 (gpt-6)", vision: true, contextLength: 45000 });
    expect(result.models[1]).toMatchObject({ id: "gpt-6-mini", name: "GPT-6 (gpt-6-mini)", contextLength: 41000 });
    expect(result.models[2]).toMatchObject({ id: "gpt-6-pro", name: "GPT-6 Pro", contextLength: 111001 });
  });

  it("solves Sentinel SHA3-512 Proof-of-Work challenge accurately", () => {
    const seed = "test-seed-0.5";
    const difficulty = "0f";
    const token = solveChatGptPow(seed, difficulty, {
      oaiDeviceId: "dev-123",
      maxIterations: 10_000,
    });

    expect(token.startsWith("gAAAAAB")).toBe(true);
    const b64 = token.slice("gAAAAAB".length);
    const hash = crypto.createHash("sha3-512").update(seed + b64).digest("hex");
    expect(hash.slice(0, difficulty.length) <= difficulty).toBe(true);
  });

  it("parses delta_encoding: v1 patches including thoughts, appends, and hidden flags", () => {
    const reader = new ChatGptStreamReader();
    reader.push('event: delta_encoding\ndata: "v1"\n\n');
    reader.push(
      `event: delta\ndata: ${JSON.stringify({
        o: "add",
        p: "",
        v: {
          conversation_id: "conv_1",
          message: {
            id: "msg_a1",
            author: { role: "assistant" },
            channel: "commentary",
            content: { content_type: "thoughts", thoughts: [{ content: "Plan step 1" }] },
          },
        },
      })}\n\n`
    );
    reader.push(
      `event: delta\ndata: ${JSON.stringify({
        o: "add",
        p: "",
        v: {
          message: {
            id: "msg_a2",
            author: { role: "assistant" },
            recipient: "all",
            channel: "final",
            content: { content_type: "text", parts: ["Hello "] },
          },
        },
      })}\n\n`
    );
    reader.push(`event: delta\ndata: ${JSON.stringify({ o: "append", p: "/message/content/parts/0", v: "world!" })}\n\n`);
    reader.push(`event: delta\ndata: ${JSON.stringify({ o: "patch", v: [{ p: "/message/status", o: "replace", v: "finished_successfully" }] })}\n\n`);
    reader.push("data: [DONE]\n\n");
    reader.end();

    const outcome = reader.evaluateOutcome("gpt-6");
    expect(outcome.ok).toBe(true);
    expect(outcome.reasoning).toBe("Plan step 1");
    expect(outcome.text).toBe("Hello world!");
    expect(outcome.conversationId).toBe("conv_1");
    expect(outcome.assistantMessageId).toBe("msg_a2");

    const hiddenReader = new ChatGptStreamReader();
    hiddenReader.push(
      `event: delta\ndata: ${JSON.stringify({
        o: "add",
        p: "",
        v: {
          message: {
            id: "msg_hid",
            author: { role: "assistant" },
            metadata: { is_visually_hidden_from_conversation: true },
            content: { content_type: "text", parts: [""] },
          },
        },
      })}\n\n`
    );
    hiddenReader.end();
    const hiddenOutcome = hiddenReader.evaluateOutcome("gpt-6");
    expect(hiddenOutcome.ok).toBe(false);
    expect(hiddenOutcome.code).toBe("hidden_response");
  });

  it("streams incremental chunks and parses tool_calls cleanly without leaking fence prefixes", async () => {
    const ex = new ChatGptWebExecutor();
    let capturedHeaders = null;
    const fetchImpl = async (url, init) => {
      if (url.endsWith("/api/auth/session")) {
        return jsonResponse({ accessToken: "atk_stream", account: { planType: "pro" } });
      }
      if (url.endsWith("/backend-api/sentinel/chat-requirements")) {
        return jsonResponse({
          token: "sent_tok_1",
          proofofwork: { required: true, seed: "pow-seed", difficulty: "3f" },
          turnstile: { required: false },
        });
      }
      if (url.endsWith("/backend-api/f/conversation")) {
        capturedHeaders = init.headers;
        return sseResponse([
          'event: delta_encoding\ndata: "v1"\n\n',
          `event: delta\ndata: ${JSON.stringify({
            o: "add",
            p: "",
            v: {
              conversation_id: "conv_tool",
              message: {
                id: "msg_tool_1",
                author: { role: "assistant" },
                recipient: "all",
                content: { content_type: "text", parts: ["Checking files...\n"] },
              },
            },
          })}\n\n`,
          `event: delta\ndata: ${JSON.stringify({
            o: "append",
            p: "/message/content/parts/0",
            v: '```tool_call\n{"name":"read_file","arguments":{"path":"README.md"}}\n```',
          })}\n\n`,
          'event: delta\ndata: {"o":"replace","p":"/message/status","v":"finished_successfully"}\n\n',
          "data: [DONE]\n\n",
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await ex.execute({
      model: "gpt-6",
      stream: true,
      credentials: { apiKey: "__Secure-next-auth.session-token=tok_tool_test" },
      body: {
        messages: [{ role: "user", content: "Read README.md" }],
        tools: [
          {
            type: "function",
            function: {
              name: "read_file",
              description: "Read a file",
              parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
            },
          },
        ],
      },
      fetchImpl,
    });

    expect(res.response.status).toBe(200);
    expect(capturedHeaders["OpenAI-Sentinel-Chat-Requirements-Token"]).toBe("sent_tok_1");
    expect(capturedHeaders["OpenAI-Sentinel-Proof-Token"].startsWith("gAAAAAB")).toBe(true);

    const sseBody = await res.response.text();
    expect(sseBody).toContain("Checking files...");
    expect(sseBody).not.toContain("```tool_call");
    expect(sseBody).toContain('"name":"read_file"');
    expect(sseBody).toContain('"finish_reason":"tool_calls"');
    expect(sseBody).toContain("data: [DONE]");
  });

  it("retries expired accessToken once, supports persistSession chaining, and defers pre-200 stream errors", async () => {
    const ex = new ChatGptWebExecutor();
    let sessionCalls = 0;
    let convBodies = [];

    const fetchImpl = async (url, init) => {
      if (url.endsWith("/api/auth/session")) {
        sessionCalls++;
        return jsonResponse({ accessToken: `atk_${sessionCalls}`, account: { planType: "plus" } });
      }
      if (url.endsWith("/backend-api/sentinel/chat-requirements")) {
        return jsonResponse({ token: `s_${sessionCalls}`, proofofwork: { required: false } });
      }
      if (url.endsWith("/backend-api/f/conversation")) {
        const body = JSON.parse(init.body);
        if (init.headers.Authorization === "Bearer atk_1" && convBodies.length === 0) {
          return jsonResponse({ detail: "token expired" }, { status: 401 });
        }
        convBodies.push(body);
        const turnNum = convBodies.length;
        return sseResponse([
          `event: delta\ndata: ${JSON.stringify({
            o: "add",
            p: "",
            v: {
              conversation_id: "conv_persist_1",
              message: {
                id: `msg_resp_${turnNum}`,
                author: { role: "assistant" },
                recipient: "all",
                status: "finished_successfully",
                content: { content_type: "text", parts: [`Reply ${turnNum}`] },
              },
            },
          })}\n\n`,
          "data: [DONE]\n\n",
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const r1 = await ex.execute({
      model: "gpt-6",
      stream: false,
      credentials: { apiKey: "__Secure-next-auth.session-token=tok_persist" },
      body: {
        persistSession: true,
        conversationId: "thread-A",
        messages: [{ role: "user", content: "Hi" }],
      },
      fetchImpl,
    });
    expect(r1.response.status).toBe(200);
    const j1 = await r1.response.json();
    expect(j1.choices[0].message.content).toBe("Reply 1");
    expect(sessionCalls).toBe(2);

    const r2 = await ex.execute({
      model: "gpt-6",
      stream: false,
      credentials: { apiKey: "__Secure-next-auth.session-token=tok_persist" },
      body: {
        persistSession: true,
        conversationId: "thread-A",
        messages: [
          { role: "user", content: "Hi" },
          { role: "assistant", content: "Reply 1" },
          { role: "user", content: "Followup" },
        ],
      },
      fetchImpl,
    });
    expect(r2.response.status).toBe(200);
    expect(convBodies[1].conversation_id).toBe("conv_persist_1");
    expect(convBodies[1].parent_message_id).toBe("msg_resp_1");
    expect(convBodies[1].history_and_training_disabled).toBe(false);

    // Pre-200 failure deferral on empty SSE
    const emptyRes = await ex.execute({
      model: "gpt-6",
      stream: true,
      credentials: { apiKey: "__Secure-next-auth.session-token=tok_empty" },
      body: { messages: [{ role: "user", content: "Ping" }] },
      fetchImpl: async (url) => {
        if (url.endsWith("/api/auth/session")) return jsonResponse({ accessToken: "atk_e" });
        if (url.endsWith("/backend-api/sentinel/chat-requirements")) return jsonResponse({ token: "se" });
        return sseResponse(["data: [DONE]\n\n"]);
      },
    });
    expect(emptyRes.response.status).toBe(502);
    const errJson = await emptyRes.response.json();
    expect(errJson.error.code).toBe("empty_response");
  });

  it("usage handler reports missing credential cleanly without calling network", async () => {
    const missing = await getChatGptWebUsage({});
    expect(missing.message).toContain("missing");
  });
});
