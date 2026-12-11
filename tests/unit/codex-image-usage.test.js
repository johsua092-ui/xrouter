import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...await importOriginal(),
  proxyAwareFetch: (...args) => globalThis.fetch(...args),
}));

import { handleImageGenerationCore } from "../../open-sse/handlers/imageGenerationCore.js";

const image = { created: 123, data: [{ b64_json: "aW1hZ2U=" }] };
const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

afterEach(() => vi.unstubAllGlobals());

describe("Codex image token usage forwarding", () => {
  it("forwards usage in JSON, SSE done events, binary response headers, and onUsage", async () => {
    const usage = {
      input_tokens: 25,
      output_tokens: 10,
      total_tokens: 35,
      input_tokens_details: { cached_tokens: 15 },
      output_tokens_details: { reasoning_tokens: 8 },
    };
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(sse("response.completed", {
      response: { output: [{ type: "image_generation_call", result: image.data[0].b64_json }], usage },
    }), { headers: { "content-type": "text/event-stream" } })));

    const baseOpts = {
      modelInfo: { provider: "codex", model: "gpt-5.6-sol-image" },
      body: { prompt: "draw a star" },
      credentials: { accessToken: "test-token" },
      onUsage: vi.fn(),
    };

    const json = await handleImageGenerationCore({ ...baseOpts });
    expect(await json.response.json()).toMatchObject({ data: image.data, usage });

    const streaming = await handleImageGenerationCore({ ...baseOpts, streamToClient: true });
    const done = (await streaming.response.text()).match(/event: done\ndata: (.+)/);
    expect(JSON.parse(done?.[1])).toMatchObject({ data: image.data, usage });

    const binary = await handleImageGenerationCore({ ...baseOpts, binaryOutput: true });
    expect(binary.response.headers.get("x-usage-prompt-tokens")).toBe("25");
    expect(binary.response.headers.get("x-usage-completion-tokens")).toBe("10");
    expect(binary.response.headers.get("x-usage-total-tokens")).toBe("35");
    expect(binary.response.headers.get("access-control-expose-headers")?.toLowerCase()).toContain("x-usage-total-tokens");
    expect(baseOpts.onUsage).toHaveBeenCalledTimes(3);
    for (const [tokens] of baseOpts.onUsage.mock.calls) {
      expect(tokens).toEqual({
        prompt_tokens: 25, completion_tokens: 10, total_tokens: 35, cached_tokens: 15, reasoning_tokens: 8,
      });
    }
  });
});
