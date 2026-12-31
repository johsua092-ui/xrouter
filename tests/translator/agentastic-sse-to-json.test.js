import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  saveRequestDetail: vi.fn(async () => {}),
  appendRequestLog: vi.fn(),
}));

import "./registerAll.js";
import { parseSSEToOpenAIResponse } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";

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
