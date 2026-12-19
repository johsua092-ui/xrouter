import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
}));

import { createPassthroughStreamWithLogger } from "../../open-sse/utils/stream.js";
import { hasValuableContent } from "../../open-sse/utils/streamHelpers.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { createEmptyStreamGuard } from "../../open-sse/utils/streamHandler.js";

describe("Passthrough SSE upstream error preservation", () => {
  it("treats in-band SSE error frames as valuable content", () => {
    expect(
      hasValuableContent(
        { error: { code: "stream-interrupted", message: "Included AI stream interrupted." } },
        FORMATS.OPENAI,
      ),
    ).toBe(true);
  });

  it("forwards upstream SSE error frame instead of replacing it with EMPTY_STREAM_ERROR", async () => {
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

    const guard = createEmptyStreamGuard({ tag: "TEST" });
    const piped = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'data: {"error":{"code":"stream-interrupted","message":"Included AI stream interrupted. Try again or choose another model."}}\n\n',
          ),
        );
        controller.close();
      },
    })
      .pipeThrough(ts)
      .pipeThrough(guard);

    const reader = piped.getReader();
    const dec = new TextDecoder();
    let rawOut = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      rawOut += dec.decode(value, { stream: true });
    }
    rawOut += dec.decode();

    expect(rawOut).toContain("stream-interrupted");
    expect(rawOut).toContain("Included AI stream interrupted.");
    expect(rawOut).not.toContain("Empty streaming response");
    expect(completed?.contentObj?.upstreamError).toBe(
      "Included AI stream interrupted. Try again or choose another model.",
    );
  });
});
