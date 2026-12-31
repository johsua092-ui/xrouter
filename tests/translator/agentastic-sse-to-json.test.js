import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  saveRequestDetail: vi.fn(async () => {}),
  appendRequestLog: vi.fn(),
  trackPendingRequest: vi.fn(),
  saveRequestUsage: vi.fn(async () => {}),
}));

import "./registerAll.js";
import { parseSSEToOpenAIResponse } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { createSSETransformStreamWithLogger } from "../../open-sse/utils/stream.js";
import { extractUsage } from "../../open-sse/utils/usageTracking.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

describe("parseSSEToOpenAIResponse Responses API edge cases", () => {
  it("does not throw on empty translated chunks (e.g. response.created + reasoning item only)", () => {
    const sse = [
      'data: {"type":"response.created","response":{"id":"resp_empty"}}',
      'data: {"type":"response.output_item.added","output_index":0,"item":{"id":"rs_1","type":"reasoning"}}',
      "",
    ].join("\n\n");
    const res = parseSSEToOpenAIResponse(sse, "agentastic:flash-lite");
    expect(res?.id).toBeTruthy();
    expect(res?.choices?.[0]?.message?.role).toBe("assistant");
  });

  it("extracts text, usage, and finish_reason=length on response.incomplete", () => {
    const sse = [
      'data: {"type":"response.created","response":{"id":"resp_inc"}}',
      'data: {"type":"response.output_text.done","text":"Partial ok"}',
      'data: {"type":"response.incomplete","response":{"id":"resp_inc","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":16,"output_tokens":32}}}',
      "",
    ].join("\n\n");
    const res = parseSSEToOpenAIResponse(sse, "agentastic:mistral-flash");
    expect(res?.choices?.[0]?.message?.content).toBe("Partial ok");
    expect(res?.choices?.[0]?.finish_reason).toBe("length");
    expect(res?.usage?.prompt_tokens).toBe(16);
    expect(res?.usage?.completion_tokens).toBe(32);
  });
});

describe("Agentastic Responses stream tracking & thinking format", () => {
  async function runStream(sseText, body = { model: "agentastic:flash-lite", messages: [{ role: "user", content: "hi" }] }) {
    let completed = null;
    const ts = createSSETransformStreamWithLogger(
      FORMATS.OPENAI_RESPONSES,
      FORMATS.OPENAI,
      "agentastic",
      null,
      null,
      "agentastic:flash-lite",
      "conn_test",
      body,
      (contentObj, usage, ttftAt) => {
        completed = { contentObj, usage, ttftAt };
      },
    );
    const reader = new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode(sseText));
        ctrl.close();
      },
    }).pipeThrough(ts).getReader();
    const out = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      out.push(new TextDecoder().decode(value));
    }
    return { output: out.join(""), completed };
  }

  it("tracks hasToolCalls and usage when Responses stream emits tool_calls without response.completed usage", async () => {
    const sse = [
      'data: {"type":"response.created","response":{"id":"resp_tc","status":"in_progress"}}',
      'data: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_1","type":"function_call","call_id":"call_1","name":"read_file","arguments":""}}',
      'data: {"type":"response.function_call_arguments.delta","output_index":0,"item_id":"fc_1","call_id":"call_1","delta":"{\\"path\\":\\"package.json\\"}"}',
      'data: {"type":"response.output_item.added","output_index":1,"item":{"id":"rs_1","type":"reasoning","summary":[]}}',
      'data: {"type":"response.output_item.done","output_index":1,"item":{"id":"rs_1","type":"reasoning","summary":[],"encrypted_content":"enc"}}',
      'data: {"type":"response.function_call_arguments.done","output_index":0,"item_id":"fc_1","call_id":"call_1","name":"read_file","arguments":"{\\"path\\":\\"package.json\\"}"}',
      'data: {"type":"response.output_item.done","output_index":0,"item":{"id":"fc_1","type":"function_call","status":"completed","call_id":"call_1","name":"read_file","arguments":"{\\"path\\":\\"package.json\\"}"}}',
      'data: [DONE]',
      "",
    ].join("\n\n");

    const { output, completed } = await runStream(sse);
    expect(output).toContain('"tool_calls"');
    expect(completed?.contentObj?.hasToolCalls).toBe(true);
    expect(completed?.usage?.completion_tokens).toBeGreaterThan(0);
    expect(completed?.usage?.prompt_tokens).toBeGreaterThan(0);
  });

  it("accumulates content and thinking deltas for openai-responses streams even without terminal usage", async () => {
    const sse = [
      'data: {"type":"response.created","response":{"id":"resp_txt","status":"in_progress"}}',
      'data: {"type":"response.reasoning_summary_text.delta","delta":"Step 1"}',
      'data: {"type":"response.output_text.delta","delta":"Answer text"}',
      'data: [DONE]',
      "",
    ].join("\n\n");

    const { completed } = await runStream(sse);
    expect(completed?.contentObj?.thinking).toBe("Step 1");
    expect(completed?.contentObj?.content).toBe("Answer text");
    expect(completed?.usage?.completion_tokens).toBeGreaterThan(0);
  });

  it("extracts usage from response.incomplete and sets reasoning object for agentastic:flash-lite", () => {
    const usage = extractUsage({
      type: "response.incomplete",
      response: {
        usage: {
          input_tokens: 42,
          output_tokens: 19,
          input_tokens_details: { cached_tokens: 10 },
          output_tokens_details: { reasoning_tokens: 7 },
        },
      },
    });
    expect(usage?.prompt_tokens).toBe(42);
    expect(usage?.completion_tokens).toBe(19);
    expect(usage?.cached_tokens).toBe(10);
    expect(usage?.reasoning_tokens).toBe(7);

    const translated = translateRequest(
      FORMATS.OPENAI,
      FORMATS.OPENAI_RESPONSES,
      "agentastic:flash-lite",
      {
        model: "agentastic:flash-lite",
        stream: true,
        reasoning_effort: "high",
        messages: [{ role: "user", content: "hi" }],
      },
      true,
      {},
      "agentastic",
    );
    expect(translated.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(translated.reasoning_effort).toBeUndefined();
  });
});
