import { describe, expect, it } from "vitest";
import {
  DeepSeekWebExecutor,
  extractUserToken,
  messagesToPrompt,
  probeDeepSeekAccount,
  DeepSeekPatchReader,
} from "../../open-sse/executors/deepseek-web.js";
import { deepSeekHashV1Reference } from "../../open-sse/lib/deepseek-pow-hash.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

function makeSseStream(frames) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const frame of frames) {
        const event = frame.event ? `event: ${frame.event}\n` : "";
        const data = typeof frame.data === "string" ? frame.data : JSON.stringify(frame.data);
        controller.enqueue(encoder.encode(`${event}data: ${data}\n\n`));
      }
      controller.close();
    },
  });
}

function makeChallengeResponse(targetPath, difficulty = 2) {
  const salt = "testsalt";
  const expire_at = 1700000000;
  const digest = deepSeekHashV1Reference(`${salt}_${expire_at}_1`);
  return new Response(
    JSON.stringify({
      code: 0,
      data: {
        biz_code: 0,
        biz_data: {
          challenge: {
            algorithm: "DeepSeekHashV1",
            challenge: digest,
            salt,
            difficulty,
            expire_at,
            signature: "sig-test",
            target_path: targetPath,
          },
        },
      },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

describe("DeepSeek Web protocol & executor upgrades", () => {
  it("normalizes userToken from raw, JSON, cookie, and Bearer formats", () => {
    expect(extractUserToken('{"value":"tok-123"}')).toBe("tok-123");
    expect(extractUserToken("foo=1; userToken=tok-456; bar=2")).toBe("tok-456");
    expect(extractUserToken('Bearer "tok-789"')).toBe("tok-789");
    expect(extractUserToken("")).toBeNull();
  });

  it("advertises vision, pdf, and tool capabilities for deepseek-web models", () => {
    const chatCaps = getCapabilitiesForModel("deepseek-web", "deepseek-chat");
    expect(chatCaps.vision).toBe(true);
    expect(chatCaps.pdf).toBe(true);
    expect(chatCaps.tools).toBe(true);

    const reasonCaps = getCapabilitiesForModel("deepseek-web", "deepseek-reasoner");
    expect(reasonCaps.vision).toBe(true);
    expect(reasonCaps.pdf).toBe(true);
    expect(reasonCaps.reasoning).toBe(true);
  });

  it("probes DeepSeek account with web 2.4.0 contract and handles expired tokens", async () => {
    const calls = [];
    const fetchFn = async (url, init) => {
      calls.push({ url, headers: init.headers });
      if (init.headers.authorization === "Bearer bad-tok") {
        return new Response("{}", { status: 401 });
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            biz_code: 0,
            biz_data: {
              token: "access-tok",
              user: { email: "user@example.com" },
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const ok = await probeDeepSeekAccount('{"value":"good-tok"}', { fetchFn });
    expect(ok).toMatchObject({
      valid: true,
      token: "good-tok",
      accessToken: "access-tok",
      user: "user@example.com",
    });
    expect(calls[0].headers["x-client-version"]).toBe("2.4.0");
    expect(calls[0].headers["x-client-platform"]).toBe("web");

    const bad = await probeDeepSeekAccount("bad-tok", { fetchFn });
    expect(bad.valid).toBe(false);
    expect(bad.expired).toBe(true);
  });

  it("streams plain text incrementally while withholding and parsing split tool calls and DSML", () => {
    const reader = new DeepSeekPatchReader({
      model: "deepseek-chat",
      tools: true,
    });

    reader.apply({
      v: {
        response: {
          message_id: 42,
          fragments: [{ type: "THINK", content: "Plan first." }],
        },
      },
    });
    expect(reader.consumeDeltas()).toEqual({
      reasoningDelta: "Plan first.",
      textDelta: "",
    });

    reader.apply({ p: "response/fragments", v: [{ type: "RESPONSE", content: "Checking file " }] });
    expect(reader.consumeDeltas().textDelta).toBe("Checking file ");

    // Split <tool> opening tag across chunks
    reader.apply({ v: "<to" });
    expect(reader.consumeDeltas().textDelta).toBe("");
    reader.apply({ v: 'ol>{"name":"read_file","arguments":{"path":"README.md"}}</tool> done' });
    expect(reader.consumeDeltas().textDelta).toBe(" done");
    expect(reader.toolCalls).toEqual([
      {
        id: expect.any(String),
        name: "read_file",
        arguments: { path: "README.md" },
      },
    ]);

    // Also handles DSML Dialect A split across chunks
    reader.apply({ v: "<｜DSML｜" });
    reader.apply({
      v: ' calls><｜DSML｜ invoke name="list_dir"><｜DSML｜ parameter name="dir">.</｜DSML｜ parameter></｜DSML｜ invoke></｜DSML｜ calls>',
    });
    reader.apply({ p: "response/accumulated_token_usage", v: 77 });
    reader.apply({ p: "response/status", v: "FINISHED" });
    reader.flushHold();

    expect(reader.toolCalls).toHaveLength(2);
    expect(reader.toolCalls[1]).toMatchObject({
      name: "list_dir",
      arguments: { dir: "." },
    });
    expect(reader.usage).toBe(77);
    expect(reader.status).toBe("FINISHED");
  });

  it("folds non-tool DSML blocks into reasoning without leaking tags into user text", () => {
    const reader = new DeepSeekPatchReader({ model: "deepseek-chat", tools: false });
    reader.apply({ v: "Hello " });
    reader.apply({ v: "<｜DSML｜:search><query>test</query></｜DSML｜:search>" });
    reader.apply({ v: "world!" });
    reader.flushHold();

    expect(reader.text).toBe("Hello world!");
    expect(reader.reasoning).toContain("DSML");
  });

  it("continues INCOMPLETE responses without extra PoW and preserves usage", async () => {
    const executor = new DeepSeekWebExecutor();
    const seen = [];
    const fetchImpl = async (url, init = {}) => {
      const path = new URL(url).pathname;
      const body = init.body ? JSON.parse(init.body) : null;
      seen.push({ path, body, headers: init.headers });

      if (path === "/api/v0/users/current") {
        return new Response(JSON.stringify({ code: 0, data: { biz_data: { token: "acc-1" } } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path === "/api/v0/chat_session/create") {
        return new Response(
          JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: "sess-1" } } } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (path === "/api/v0/chat/create_pow_challenge") {
        return makeChallengeResponse(body.target_path);
      }
      if (path === "/api/v0/chat/completion") {
        return new Response(
          makeSseStream([
            {
              event: "message",
              data: {
                v: {
                  response: {
                    message_id: 9,
                    fragments: [{ type: "RESPONSE", content: "Part 1 " }],
                  },
                },
              },
            },
            { event: "message", data: { p: "response/status", v: "INCOMPLETE" } },
            { event: "close", data: {} },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }
      if (path === "/api/v0/chat/continue") {
        return new Response(
          makeSseStream([
            { event: "message", data: { p: "response/fragments/-1/content", o: "APPEND", v: "Part 2" } },
            { event: "message", data: { p: "response/accumulated_token_usage", v: 33 } },
            { event: "message", data: { p: "response/status", v: "FINISHED" } },
            { event: "close", data: {} },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }
      if (path === "/api/v0/chat_session/delete") {
        return new Response(JSON.stringify({ code: 0 }), { status: 200 });
      }
      throw new Error(`Unexpected path: ${path}`);
    };

    const result = await executor.execute({
      model: "deepseek-chat",
      stream: false,
      credentials: { apiKey: "tok-continue" },
      body: {
        model: "deepseek-chat",
        messages: [{ role: "user", content: "Long story" }],
      },
      fetchImpl,
    });

    expect(result.response.status).toBe(200);
    const json = await result.response.json();
    expect(json.choices[0].message.content).toBe("Part 1 Part 2");
    expect(json.choices[0].finish_reason).toBe("stop");
    expect(json.usage).toEqual({ prompt_tokens: 0, completion_tokens: 33, total_tokens: 33 });

    const paths = seen.map((s) => s.path);
    expect(paths).toContain("/api/v0/chat/continue");
    expect(paths).toContain("/api/v0/chat_session/delete");
    // PoW challenge requested only once for /chat/completion, not for /chat/continue
    const challenges = seen.filter((s) => s.path === "/api/v0/chat/create_pow_challenge");
    expect(challenges).toHaveLength(1);
    expect(challenges[0].body.target_path).toBe("/api/v0/chat/completion");
  });

  it("resumes empty FINISHED replies via /chat/resume_stream", async () => {
    const executor = new DeepSeekWebExecutor();
    const fetchImpl = async (url) => {
      const path = new URL(url).pathname;
      if (path === "/api/v0/users/current") {
        return new Response(JSON.stringify({ code: 0, data: { biz_data: { token: "acc-r" } } }), { status: 200 });
      }
      if (path === "/api/v0/chat_session/create") {
        return new Response(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: "sess-r" } } } }), { status: 200 });
      }
      if (path === "/api/v0/chat/create_pow_challenge") {
        return makeChallengeResponse("/api/v0/chat/completion");
      }
      if (path === "/api/v0/chat/completion") {
        return new Response(
          makeSseStream([
            { event: "message", data: { v: { response: { message_id: 55, status: "FINISHED" } } } },
            { event: "close", data: {} },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }
      if (path === "/api/v0/chat/resume_stream") {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              biz_code: 22,
              biz_data: {
                response: {
                  message_id: 55,
                  status: "FINISHED",
                  fragments: [{ type: "RESPONSE", content: "Resumed ok" }],
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    };

    const result = await executor.execute({
      model: "deepseek-chat",
      stream: false,
      credentials: { apiKey: "tok-resume" },
      body: { model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] },
      fetchImpl,
    });
    const data = await result.response.json();
    expect(data.choices[0].message.content).toBe("Resumed ok");
  });

  it("streams incremental text deltas even with tools enabled and emits tool_calls cleanly", async () => {
    const executor = new DeepSeekWebExecutor();
    const fetchImpl = async (url) => {
      const path = new URL(url).pathname;
      if (path === "/api/v0/users/current") {
        return new Response(JSON.stringify({ code: 0, data: { biz_data: { token: "acc-t" } } }), { status: 200 });
      }
      if (path === "/api/v0/chat_session/create") {
        return new Response(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: "sess-t" } } } }), { status: 200 });
      }
      if (path === "/api/v0/chat/create_pow_challenge") {
        return makeChallengeResponse("/api/v0/chat/completion");
      }
      if (path === "/api/v0/chat/completion") {
        return new Response(
          makeSseStream([
            { event: "message", data: { v: { response: { message_id: 1, fragments: [{ type: "RESPONSE", content: "Let me check. " }] } } } },
            { event: "message", data: { v: '<tool>{"name":"read_file","arguments":{"path":"a.js"}}</tool>' } },
            { event: "message", data: { p: "response/status", v: "FINISHED" } },
            { event: "close", data: {} },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    };

    const result = await executor.execute({
      model: "deepseek-chat",
      stream: true,
      credentials: { apiKey: "tok-tools" },
      body: {
        model: "deepseek-chat",
        tools: [{ type: "function", function: { name: "read_file", parameters: {} } }],
        messages: [{ role: "user", content: "Read a.js" }],
      },
      fetchImpl,
    });

    const sseText = await result.response.text();
    expect(sseText).toContain('"content":"Let me check. "');
    expect(sseText).not.toContain("<tool>");
    expect(sseText).toContain('"name":"read_file"');
    expect(sseText).toContain('"finish_reason":"tool_calls"');
  });

  it("uploads image attachments and forces model_type=default with thinking_enabled=false", async () => {
    const executor = new DeepSeekWebExecutor();
    let completionPayload = null;
    const challengePaths = [];

    const fetchImpl = async (url, init = {}) => {
      const path = new URL(url).pathname;
      if (path === "/api/v0/users/current") {
        return new Response(JSON.stringify({ code: 0, data: { biz_data: { token: "acc-img" } } }), { status: 200 });
      }
      if (path === "/api/v0/chat/create_pow_challenge") {
        const body = JSON.parse(init.body);
        challengePaths.push(body.target_path);
        return makeChallengeResponse(body.target_path);
      }
      if (path === "/api/v0/file/upload_file") {
        expect(init.headers["x-thinking-enabled"]).toBe("0");
        expect(init.headers["x-model-type"]).toBe("default");
        return new Response(JSON.stringify({ code: 0, data: { biz_data: { id: "file-99" } } }), { status: 200 });
      }
      if (path === "/api/v0/file/fetch_files") {
        return new Response(
          JSON.stringify({ code: 0, data: { biz_data: { files: [{ id: "file-99", status: "SUCCESS" }] } } }),
          { status: 200 }
        );
      }
      if (path === "/api/v0/chat_session/create") {
        return new Response(JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: "sess-img" } } } }), { status: 200 });
      }
      if (path === "/api/v0/chat/completion") {
        completionPayload = JSON.parse(init.body);
        return new Response(
          makeSseStream([
            { event: "message", data: { v: { response: { message_id: 3, fragments: [{ type: "RESPONSE", content: "A red pixel." }] } } } },
            { event: "message", data: { p: "response/status", v: "FINISHED" } },
            { event: "close", data: {} },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    };

    const redPngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
    const result = await executor.execute({
      model: "deepseek-reasoner",
      stream: false,
      credentials: { apiKey: "tok-img" },
      body: {
        model: "deepseek-reasoner",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "What color is this?" },
              { type: "image_url", image_url: { url: `data:image/png;base64,${redPngBase64}` } },
            ],
          },
        ],
      },
      fetchImpl,
    });

    const json = await result.response.json();
    expect(json.choices[0].message.content).toBe("A red pixel.");
    expect(challengePaths).toEqual(["/api/v0/file/upload_file", "/api/v0/chat/completion"]);
    expect(completionPayload).toMatchObject({
      ref_file_ids: ["file-99"],
      model_type: "default",
      thinking_enabled: false,
    });
  });

  it("chains parent_message_id with delta prompt when persistSession is enabled", async () => {
    const executor = new DeepSeekWebExecutor();
    const completionBodies = [];
    let nextSess = 1;

    const fetchImpl = async (url, init = {}) => {
      const path = new URL(url).pathname;
      if (path === "/api/v0/users/current") {
        return new Response(JSON.stringify({ code: 0, data: { biz_data: { token: "acc-p" } } }), { status: 200 });
      }
      if (path === "/api/v0/chat_session/create") {
        return new Response(
          JSON.stringify({ code: 0, data: { biz_data: { chat_session: { id: `sess-${nextSess++}` } } } }),
          { status: 200 }
        );
      }
      if (path === "/api/v0/chat/create_pow_challenge") {
        return makeChallengeResponse("/api/v0/chat/completion");
      }
      if (path === "/api/v0/chat/completion") {
        const payload = JSON.parse(init.body);
        completionBodies.push(payload);
        const mid = completionBodies.length * 10;
        return new Response(
          makeSseStream([
            { event: "message", data: { v: { response: { message_id: mid, fragments: [{ type: "RESPONSE", content: `Reply ${completionBodies.length}` }] } } } },
            { event: "message", data: { p: "response/status", v: "FINISHED" } },
            { event: "close", data: {} },
          ]),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      }
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    };

    const creds = {
      apiKey: "tok-persist",
      providerSpecificData: { persistSession: true },
    };

    await executor.execute({
      model: "deepseek-chat",
      stream: false,
      credentials: creds,
      providerSessionId: "conv-xyz",
      body: {
        model: "deepseek-chat",
        messages: [{ role: "user", content: "Turn 1 hello" }],
      },
      fetchImpl,
    });

    await executor.execute({
      model: "deepseek-chat",
      stream: false,
      credentials: creds,
      providerSessionId: "conv-xyz",
      body: {
        model: "deepseek-chat",
        messages: [
          { role: "user", content: "Turn 1 hello" },
          { role: "assistant", content: "Reply 1" },
          { role: "user", content: "Turn 2 followup" },
        ],
      },
      fetchImpl,
    });

    expect(completionBodies).toHaveLength(2);
    expect(completionBodies[0]).toMatchObject({
      chat_session_id: "sess-1",
      parent_message_id: null,
      prompt: "Turn 1 hello",
    });
    expect(completionBodies[1]).toMatchObject({
      chat_session_id: "sess-1",
      parent_message_id: 10,
      prompt: "Turn 2 followup",
    });
  });

  it("keeps messagesToPrompt backward compatibility for history windows", () => {
    const prompt = messagesToPrompt([
      { role: "system", content: "Sys" },
      { role: "user", content: "U1" },
      { role: "assistant", content: "A1" },
      { role: "user", content: "U2" },
    ], 2);
    expect(prompt).toContain("Sys");
    expect(prompt).toContain("Assistant: A1");
    expect(prompt).toContain("User: U2");
    expect(prompt).not.toContain("U1");
  });
});
