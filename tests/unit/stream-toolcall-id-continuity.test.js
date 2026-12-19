import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
}));

import { createPassthroughStreamWithLogger } from "../../open-sse/utils/stream.js";

async function runPassthrough(sseFrames) {
  let completed = null;
  const ts = createPassthroughStreamWithLogger(
    "adcode",
    null,
    "tagflow-code-flash-1",
    null,
    { messages: [{ role: "user", content: "hi" }] },
    (contentObj, usage) => {
      completed = { contentObj, usage };
    },
    null,
    null,
  );

  const writer = ts.writable.getWriter();
  const reader = ts.readable.getReader();
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  const outPromise = (async () => {
    let raw = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += dec.decode(value, { stream: true });
    }
    raw += dec.decode();
    return raw;
  })();

  for (const frame of sseFrames) {
    await writer.write(enc.encode(frame));
    await new Promise((r) => setTimeout(r, 3));
  }
  await writer.close();

  const rawOut = await outPromise;
  const chunks = rawOut
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block.startsWith("data: ") && block !== "data: [DONE]")
    .map((block) => JSON.parse(block.slice(6)));

  return { chunks, completed };
}

describe("Passthrough SSE tool_call ID continuity", () => {
  it("preserves opening tool_call id and strips null id/name on SGLang/ADCode continuation argument deltas", async () => {
    const frames = [
      'data: {"id":"f1","model":"tagflow-code-flash-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n',
      'data: {"id":"f1","model":"tagflow-code-flash-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":null,"tool_calls":[{"id":"call_d4af09739ab14a05ab1ea9e7","function":{"name":"read_file","arguments":""},"type":"function","index":0}]},"finish_reason":null}]}\n\n',
      'data: {"id":"f1","model":"tagflow-code-flash-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":null,"tool_calls":[{"id":null,"function":{"name":null,"arguments":"{\\"path\\":"},"type":"function","index":0}]},"finish_reason":null}]}\n\n',
      'data: {"id":"f1","model":"tagflow-code-flash-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":null,"tool_calls":[{"id":null,"function":{"name":null,"arguments":"\\"README.md\\"}"},"type":"function","index":0}]},"finish_reason":null}]}\n\n',
      'data: {"id":"f1","model":"tagflow-code-flash-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
      "data: [DONE]\n\n",
    ];

    const { chunks, completed } = await runPassthrough(frames);
    const tc1 = chunks[1].choices[0].delta.tool_calls[0];
    const tc2 = chunks[2].choices[0].delta.tool_calls[0];
    const tc3 = chunks[3].choices[0].delta.tool_calls[0];

    expect(tc1.id).toBe("call_d4af09739ab14a05ab1ea9e7");
    expect(tc1.function.name).toBe("read_file");

    expect(tc2.id).toBeUndefined();
    expect(tc2.function.name).toBeUndefined();
    expect(tc2.function.arguments).toBe('{"path":');

    expect(tc3.id).toBeUndefined();
    expect(tc3.function.name).toBeUndefined();
    expect(tc3.function.arguments).toBe('"README.md"}');

    expect(completed.contentObj.hasToolCalls).toBe(true);
  });

  it("synthesizes one synthetic id on opening chunk when missing, without re-generating on continuation chunks", async () => {
    const frames = [
      'data: {"id":"f2","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"tool_calls":[{"function":{"name":"list_dir","arguments":""},"type":"function","index":0},{"function":{"name":"read_file","arguments":""},"type":"function","index":1}]},"finish_reason":null}]}\n\n',
      'data: {"id":"f2","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"tool_calls":[{"id":null,"function":{"name":null,"arguments":"{}"},"type":"function","index":0},{"id":null,"function":{"name":null,"arguments":"{\\"path\\":\\"a\\"}"},"type":"function","index":1}]},"finish_reason":null}]}\n\n',
      "data: [DONE]\n\n",
    ];

    const { chunks } = await runPassthrough(frames);
    const open0 = chunks[0].choices[0].delta.tool_calls[0];
    const open1 = chunks[0].choices[0].delta.tool_calls[1];
    const cont0 = chunks[1].choices[0].delta.tool_calls[0];
    const cont1 = chunks[1].choices[0].delta.tool_calls[1];

    expect(open0.id).toMatch(/^call_.+_0$/);
    expect(open1.id).toMatch(/^call_.+_1$/);
    expect(open0.id).not.toBe(open1.id);
    expect(cont0.id).toBeUndefined();
    expect(cont1.id).toBeUndefined();
  });
});
