import { beforeEach, describe, expect, it, vi } from "vitest";

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fetchMock }));

import {
  GptMeExecutor,
  buildGptMePayload,
  resolveGptMeModel,
  transformGptMeSSE,
} from "../../open-sse/executors/gptme.js";
import { getExecutor } from "../../open-sse/executors/index.js";
import { PROVIDERS, PROVIDER_MODELS } from "../../open-sse/providers/index.js";
import { FREE_PROVIDERS } from "../../src/shared/constants/providers.js";
import { parseModel } from "../../open-sse/services/model.js";
import gptme from "../../open-sse/providers/registry/gptme.js";

const CHUNK = (text) => `data: ${JSON.stringify({
  id: "gen-1",
  object: "chat.completion.chunk",
  created: 1,
  model: "openai/gpt-6-luna",
  provider: "OpenAI",
  choices: [{ index: 0, delta: { content: text, role: "assistant" }, finish_reason: null }],
})}\n\n`;

function sseResponse(...texts) {
  const body = [`data: {"credits":4,"bonus":"locked"}\n\n`, ...texts.map(CHUNK),
    `data: ${JSON.stringify({
      id: "gen-1", object: "chat.completion.chunk", created: 1, model: "openai/gpt-6-luna",
      choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }],
    })}\n\n`,
    "data: [DONE]\n\n"].join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function bodyText(response) {
  return await response.text();
}

beforeEach(() => {
  fetchMock.mockReset();
});

describe("gpt.me registry entry", () => {
  it("is a keyless free provider exposing only the two free models", () => {
    expect(gptme.category).toBe("free");
    expect(gptme.noAuth).toBe(true);
    expect(gptme.authType).toBe("none");
    expect(gptme.transport.baseUrl).toBe("https://gpt.me/api/chat");
    const ids = gptme.models.map((m) => m.id);
    expect(ids).toEqual(["gpt-6-luna", "gpt-6-1-terra"]);
    expect(ids).not.toContain("gpt-6-sol");
  });

  it("lands in the provider catalogue and the dashboard free list", () => {
    expect(PROVIDERS.gptme).toBeTruthy();
    expect(PROVIDERS.gptme.noAuth).toBe(true);
    expect(PROVIDERS.gptme.baseUrl).toBe("https://gpt.me/api/chat");
    expect(PROVIDER_MODELS.gptme.map((m) => m.id)).toEqual(["gpt-6-luna", "gpt-6-1-terra"]);
    expect(FREE_PROVIDERS.gptme).toBeTruthy();
    expect(FREE_PROVIDERS.gptme.noAuth).toBe(true);
    // dashboard model lists are keyed by alias in PROVIDER_MODELS, not on the entry
    expect(PROVIDER_MODELS[FREE_PROVIDERS.gptme.alias].map((m) => m.id))
      .toEqual(["gpt-6-luna", "gpt-6-1-terra"]);
  });

  it("resolves gm/<model> and gptme/<model> routing at the router layer", () => {
    expect(parseModel("gm/gpt-6-luna")).toMatchObject({ provider: "gptme", model: "gpt-6-luna" });
    expect(parseModel("gptme/gpt-6-1-terra")).toMatchObject({ provider: "gptme", model: "gpt-6-1-terra" });
  });

  it("is reachable through getExecutor() by id and alias", () => {
    expect(getExecutor("gptme")).toBeInstanceOf(GptMeExecutor);
    expect(getExecutor("gm")).toBeInstanceOf(GptMeExecutor);
  });
});

describe("model mapping", () => {
  it("maps provider-prefixed ids, dotted names and aliases", () => {
    expect(resolveGptMeModel("gm/gpt-6-1-terra")).toBe("gpt-6-1-terra");
    expect(resolveGptMeModel("openai/gpt-6.1-terra")).toBe("gpt-6-1-terra");
    expect(resolveGptMeModel("terra")).toBe("gpt-6-1-terra");
    expect(resolveGptMeModel("gpt-6.1-terra")).toBe("gpt-6-1-terra");
    expect(resolveGptMeModel("luna")).toBe("gpt-6-luna");
    expect(resolveGptMeModel("gpt-6-sol")).toBe("gpt-6-sol");
    expect(resolveGptMeModel("something-unknown")).toBe("gpt-6-luna");
  });
});

describe("buildGptMePayload", () => {
  it("folds system messages into role and keeps user/assistant turns", () => {
    const { model, role, messages, toolMode } = buildGptMePayload("gpt-6-luna", {
      messages: [
        { role: "system", content: "You are terse." },
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "user", content: "again" },
      ],
    });
    expect(model).toBe("gpt-6-luna");
    expect(role).toBe("You are terse.");
    expect(toolMode).toBe(false);
    expect(messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "again" },
    ]);
  });

  it("encodes tools into the role and folds tool results into the transcript", () => {
    const { role, messages, toolMode } = buildGptMePayload("gpt-6-luna", {
      messages: [
        { role: "user", content: "weather in Jakarta?" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call_1",
            type: "function",
            function: { name: "get_weather", arguments: "{\"city\":\"Jakarta\"}" },
          }],
        },
        { role: "tool", tool_call_id: "call_1", name: "get_weather", content: "{\"temp_c\":31}" },
      ],
      tools: [{
        type: "function",
        function: {
          name: "get_weather",
          description: "Current weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      }],
    });
    expect(toolMode).toBe(true);
    expect(role).toContain("get_weather");
    expect(role.toLowerCase()).toContain("tool_call");
    const flat = messages.map((m) => m.content).join("\n");
    expect(flat).toContain("get_weather");
    expect(flat).toContain("31");
  });

  it("keeps a multi-round tool loop in chronological order", () => {
    const { messages } = buildGptMePayload("gpt-6-luna", {
      messages: [
        { role: "user", content: "weather in Bandung?" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "c1",
            type: "function",
            function: { name: "get_weather", arguments: "{\"city\":\"Bandung\"}" },
          }],
        },
        { role: "tool", tool_call_id: "c1", name: "get_weather", content: "31C" },
        { role: "assistant", content: "It is 31C in Bandung." },
        { role: "user", content: "and tomorrow?" },
      ],
      tools: [{
        type: "function",
        function: {
          name: "get_weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      }],
    });

    // tool result sits between the call and the answer that consumed it - not
    // appended after the follow-up question
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(messages[1].content).toContain("get_weather");
    expect(messages[2].content).toContain("31C");
    expect(messages[3].content).toBe("It is 31C in Bandung.");
    expect(messages[4].content).toContain("and tomorrow?");
    // protocol reminder anchored on the tail of the last user turn
    expect(messages[4].content).toMatch(/Client protocol reminder|tool_call block/i);
  });

  it("passes image parts through even when tools are present", () => {
    const { messages } = buildGptMePayload("gpt-6-1-terra", {
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "what is this?" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        ],
      }],
      tools: [{ type: "function", function: { name: "noop", parameters: { type: "object", properties: {} } } }],
    });
    const content = messages[messages.length - 1].content;
    expect(Array.isArray(content)).toBe(true);
    expect(content.some((p) => p.type === "image_url")).toBe(true);
    expect(content.some((p) => p.type === "text" && p.text === "what is this?")).toBe(true);
  });

  it("merges consecutive same-role turns and never starts with assistant", () => {
    const { messages } = buildGptMePayload("gpt-6-luna", {
      messages: [
        { role: "assistant", content: "orphan" },
        { role: "user", content: "a" },
        { role: "user", content: "b" },
      ],
    });
    expect(messages[0].role).toBe("user");
    expect(messages[0].content).toBe("a\n\nb");
  });
});

describe("execute()", () => {
  it("streams filtered OpenAI chunks and drops the credits line", async () => {
    fetchMock.mockResolvedValue(sseResponse("Hel", "lo"));

    const executor = new GptMeExecutor();
    const { response } = await executor.execute({
      model: "gm/gpt-6-luna",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: true,
    });

    expect(response.status).toBe(200);
    const text = await bodyText(response);
    expect(text).toContain('"content":"Hel"');
    expect(text).toContain('"content":"lo"');
    expect(text).toContain("data: [DONE]");
    expect(text).not.toContain('"credits"');
    expect(text).toContain('"model":"gm/gpt-6-luna"');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://gpt.me/api/chat");
    expect(init.headers.Authorization).toBeUndefined();
    expect(init.headers.Origin).toBe("https://gpt.me");
    const sent = JSON.parse(init.body);
    expect(sent).toEqual({
      model: "gpt-6-luna",
      role: "",
      messages: [{ role: "user", content: "hi" }],
    });
  });

  it("aggregates a non-stream completion", async () => {
    fetchMock.mockResolvedValue(sseResponse("RELAY", "-OK"));

    const executor = new GptMeExecutor();
    const { response } = await executor.execute({
      model: "gpt-6-1-terra",
      body: { messages: [{ role: "user", content: "say ok" }] },
      stream: false,
    });

    const json = await response.json();
    expect(json.object).toBe("chat.completion");
    expect(json.choices[0].message.content).toBe("RELAY-OK");
    expect(json.choices[0].finish_reason).toBe("stop");
    expect(json.usage.total_tokens).toBeGreaterThan(0);
  });

  it("translates a fenced tool call into native tool_calls", async () => {
    fetchMock.mockResolvedValue(sseResponse(
      "```tool_call\n{\"name\":\"get_weather\",\"arguments\":{\"city\":\"Bandung\"}}\n```",
    ));

    const executor = new GptMeExecutor();
    const { response } = await executor.execute({
      model: "gpt-6-luna",
      body: {
        messages: [{ role: "user", content: "weather in Bandung?" }],
        tools: [{
          type: "function",
          function: {
            name: "get_weather",
            parameters: { type: "object", properties: { city: { type: "string" } } },
          },
        }],
      },
      stream: false,
    });

    const json = await response.json();
    const choice = json.choices[0];
    expect(choice.finish_reason).toBe("tool_calls");
    expect(choice.message.tool_calls).toHaveLength(1);
    expect(choice.message.tool_calls[0].function.name).toBe("get_weather");
    expect(JSON.parse(choice.message.tool_calls[0].function.arguments)).toEqual({ city: "Bandung" });
  });

  it("unlocks the daily bonus once and retries the same turn", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: "limit" } }), {
        status: 429, headers: { "content-type": "application/json" },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ credits: 5, bonus: "used" }), {
        status: 200, headers: { "content-type": "application/json" },
      }))
      .mockResolvedValueOnce(sseResponse("bonus-ok"));

    const executor = new GptMeExecutor();
    const { response } = await executor.execute({
      model: "gpt-6-luna",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
    });

    const json = await response.json();
    expect(json.choices[0].message.content).toBe("bonus-ok");
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      "https://gpt.me/api/chat",
      "https://gpt.me/api/chat?unlock=1",
      "https://gpt.me/api/chat",
    ]);
  });

  it("answers 429 when the allowance is gone and unlock fails", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: "limit" } }), {
        status: 429, headers: { "content-type": "application/json" },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: "bonus_used" } }), {
        status: 429, headers: { "content-type": "application/json" },
      }));

    const executor = new GptMeExecutor();
    const { response } = await executor.execute({
      model: "gpt-6-luna",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
    });

    expect(response.status).toBe(429);
    const json = await response.json();
    expect(json.error.code).toBe("limit");
  });

  it("turns an empty upstream answer into a retryable 502", async () => {
    fetchMock.mockResolvedValue(new Response(
      'data: {"credits":3,"bonus":"locked"}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } },
    ));

    const executor = new GptMeExecutor();
    const { response } = await executor.execute({
      model: "gpt-6-luna",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
    });

    expect(response.status).toBe(502);
    expect((await response.json()).error.code).toBe("empty_answer");
  });

  it("maps an inline error frame to the right status", async () => {
    fetchMock.mockResolvedValue(new Response(
      'data: {"credits":1,"bonus":"used"}\n\n'
      + 'data: {"error":{"code":"limit","message":"Daily allowance used"}}\n\n',
      { status: 200, headers: { "content-type": "text/event-stream" } },
    ));

    const executor = new GptMeExecutor();
    const { response } = await executor.execute({
      model: "gpt-6-luna",
      body: {
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "noop", parameters: { type: "object", properties: {} } } }],
      },
      stream: false,
    });

    expect(response.status).toBe(429);
    expect((await response.json()).error.code).toBe("limit");
  });

  it("refuses the locked model without calling upstream", async () => {
    const executor = new GptMeExecutor();
    const { response } = await executor.execute({
      model: "gpt-6-sol",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
    });

    expect(response.status).toBe(403);
    const json = await response.json();
    expect(json.error.code).toBe("model_locked");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces an upstream 403 model_locked as 403", async () => {
    fetchMock.mockResolvedValue(new Response(
      JSON.stringify({ error: { code: "model_locked", message: "app only" } }),
      { status: 403, headers: { "content-type": "application/json" } },
    ));

    const executor = new GptMeExecutor();
    const { response } = await executor.execute({
      model: "gpt-6-luna",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
    });

    expect(response.status).toBe(403);
    expect((await response.json()).error.code).toBe("model_locked");
  });
});

describe("transformGptMeSSE", () => {
  it("terminates the stream even when upstream omits [DONE]", async () => {
    const source = new Response('data: {"choices":[{"delta":{"content":"x"}}]}\n\n').body;
    const text = await bodyText(new Response(transformGptMeSSE(source, "gm/gpt-6-luna")));
    expect(text.match(/data: \[DONE\]/g)).toHaveLength(1);
    expect(text).toContain('"content":"x"');
  });

  it("splits frames across chunk boundaries and keeps [DONE]", async () => {
    const raw = sseResponse("a", "b");
    const encoder = new TextEncoder();
    const bytes = encoder.encode(await raw.text());
    const cut = Math.floor(bytes.length / 3);
    const source = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, cut));
        controller.enqueue(bytes.slice(cut));
        controller.close();
      },
    });

    const text = await bodyText(new Response(transformGptMeSSE(source, "gm/gpt-6-luna")));
    expect(text.match(/data: \[DONE\]/g)).toHaveLength(1);
    expect(text).toContain('"content":"a"');
    expect(text).toContain('"content":"b"');
  });
});
