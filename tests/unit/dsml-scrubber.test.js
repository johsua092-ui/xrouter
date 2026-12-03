import test from "node:test";
import assert from "node:assert/strict";
import { createDsmlScrubber } from "../../open-sse/utils/dsmlToolCalls.js";

async function runScrubber(chunks) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const input = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  const reader = input.pipeThrough(createDsmlScrubber()).getReader();
  let out = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  out += decoder.decode();
  return out;
}

test("createDsmlScrubber preserves trailing newlines on per-frame chunks", async () => {
  const c1 = 'data: {"choices":[{"delta":{"reasoning_content":"Hi"}}]}\n';
  const c2 = 'data: {"choices":[{"delta":{"content":"Hello"}}]}\n';
  const c3 = "data: [DONE]\n\n";
  const result = await runScrubber([c1, c2, c3]);
  assert.equal(result, c1 + c2 + c3);
});

test("createDsmlScrubber buffers split JSON lines until newline", async () => {
  const result = await runScrubber([
    'data: {"choices":[{"delta":',
    '{"content":"world"}}]}\n',
  ]);
  assert.equal(result, 'data: {"choices":[{"delta":{"content":"world"}}]}\n');
});

test("createDsmlScrubber strips DSML markup while keeping SSE newline framing", async () => {
  const c1 = 'data: {"choices":[{"delta":{"content":"Hi <|DSML|calls><|DSML|invoke name=\\"a\\"></|DSML|invoke></|DSML|calls>"}}]}\n';
  const c2 = "data: [DONE]\n\n";
  const result = await runScrubber([c1, c2]);
  const lines = result.trim().split("\n");
  assert.equal(lines.length, 2);
  const parsed = JSON.parse(lines[0].slice(5).trim());
  assert.equal(parsed.choices[0].delta.content, "Hi");
  assert.equal(lines[1], "data: [DONE]");
});
