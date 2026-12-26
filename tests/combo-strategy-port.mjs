// Behavioural checks for the combo strategies ported from the upstream router:
// smart (System One + per-session stickiness) and empty-stream failover.
// Run: node tests/combo-strategy-port.mjs
import assert from "node:assert/strict";
import { handleComboChat, resetComboRotation } from "../open-sse/services/combo.js";
import { setStickyComboModel, getStickyComboModel, resetStickyComboStore } from "../open-sse/services/systemoneRouter.js";
import { inspectSSELine, isNoRetryFinish, peekStreamForContent } from "../open-sse/services/emptyFailover.js";

const quiet = { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} };
const sse = (frames) => new Response(
  new ReadableStream({
    start(c) {
      const enc = new TextEncoder();
      for (const f of frames) c.enqueue(enc.encode(f));
      c.close();
    },
  }),
  { status: 200, headers: { "content-type": "text/event-stream" } },
);
const contentFrame = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n';
const emptyFrame = 'data: {"choices":[{"delta":{"role":"assistant"},"finish_reason":"stop"}]}\n\n';

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log("ok -", name); };

// --- sticky store -----------------------------------------------------------
check("sticky model survives lookup and clears", () => {
  resetStickyComboStore();
  setStickyComboModel("c1", "s1", "p/a");
  assert.equal(getStickyComboModel("c1", "s1", ["p/a", "p/b"]), "p/a");
  resetComboRotation("c1");
  assert.equal(getStickyComboModel("c1", "s1", ["p/a", "p/b"]), null, "resetComboRotation must drop stickiness");
});

// --- smart: strict policy reuses the sticky model without calling the router --
check("smart/strict pins the sticky model and skips the resolver", async () => {
  resetStickyComboStore();
  setStickyComboModel("c2", "s2", "p/b");
  const tried = [];
  let resolverCalls = 0;
  await handleComboChat({
    body: { messages: [{ role: "user", content: "hi" }] },
    models: ["p/a", "p/b"],
    handleSingleModel: async (_b, m) => { tried.push(m); return sse([contentFrame]); },
    log: quiet, comboName: "c2", comboStrategy: "smart", sessionId: "s2", smartPolicy: "strict",
    resolveSmartChoice: async () => { resolverCalls++; return { choice: "p/a", confidence: 1 }; },
  });
  assert.deepEqual(tried, ["p/b"]);
  assert.equal(resolverCalls, 0);
});

// --- smart: a high-confidence new choice moves the session -------------------
check("smart/adaptive switches and re-sticks on a confident new choice", async () => {
  resetStickyComboStore();
  setStickyComboModel("c3", "s3", "p/a");
  const tried = [];
  await handleComboChat({
    body: { messages: [{ role: "user", content: "write a poem" }] },
    models: ["p/a", "p/b"],
    handleSingleModel: async (_b, m) => { tried.push(m); return sse([contentFrame]); },
    log: quiet, comboName: "c3", comboStrategy: "smart", sessionId: "s3",
    resolveSmartChoice: async () => ({ choice: "p/b", confidence: 0.95 }),
  });
  assert.deepEqual(tried, ["p/b"]);
  assert.equal(getStickyComboModel("c3", "s3", ["p/a", "p/b"]), "p/b");
});

// --- smart: low confidence keeps the warm-cache model ----------------------
check("smart/adaptive keeps the sticky model below the threshold", async () => {
  resetStickyComboStore();
  setStickyComboModel("c4", "s4", "p/a");
  const tried = [];
  await handleComboChat({
    body: { messages: [{ role: "user", content: "hi" }] },
    models: ["p/a", "p/b"],
    handleSingleModel: async (_b, m) => { tried.push(m); return sse([contentFrame]); },
    log: quiet, comboName: "c4", comboStrategy: "smart", sessionId: "s4", confidenceThreshold: 0.9,
    resolveSmartChoice: async () => ({ choice: "p/b", confidence: 0.5 }),
  });
  assert.deepEqual(tried, ["p/a"]);
});

// --- empty-stream failover -------------------------------------------------
check("combo falls through when a 2xx stream carries no content", async () => {
  const tried = [];
  const res = await handleComboChat({
    body: { messages: [{ role: "user", content: "hi" }] },
    models: ["p/empty", "p/ok"],
    handleSingleModel: async (_b, m) => {
      tried.push(m);
      return sse(m === "p/empty" ? [emptyFrame] : [contentFrame]);
    },
    log: quiet, comboName: "c5", comboStrategy: "fallback",
  });
  assert.deepEqual(tried, ["p/empty", "p/ok"], "the empty candidate must not be the answer");
  const text = await res.text();
  assert.match(text, /hello/, "the surviving candidate's content must reach the client");
});

check("content filter emptiness is returned, not retried", async () => {
  const tried = [];
  const filtered = 'data: {"choices":[{"delta":{"role":"assistant"},"finish_reason":"content_filter"}]}\n\n';
  await handleComboChat({
    body: { messages: [{ role: "user", content: "hi" }] },
    models: ["p/filtered", "p/ok"],
    handleSingleModel: async (_b, m) => { tried.push(m); return sse(m === "p/filtered" ? [filtered] : [contentFrame]); },
    log: quiet, comboName: "c6", comboStrategy: "fallback",
  });
  assert.deepEqual(tried, ["p/filtered"]);
});

check("peek classifies content vs empty and replays the head", async () => {
  const peeked = await peekStreamForContent(sse([contentFrame]).body);
  assert.equal(peeked.outcome, "content");
  assert.ok(peeked.head.length > 0, "head bytes must be buffered for replay");
  const empty = await peekStreamForContent(sse([emptyFrame]).body);
  assert.equal(empty.outcome, "empty");
  assert.equal(empty.finishReason, "stop");
});

check("SSE inspector reads claude and responses shapes", () => {
  assert.equal(inspectSSELine('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"x"}}').content, true);
  assert.equal(inspectSSELine('data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"x"}}').content, false);
  assert.equal(inspectSSELine('data: {"type":"response.output_text.delta","delta":"x"}').content, true);
  assert.equal(isNoRetryFinish("content_filter"), true);
  assert.equal(isNoRetryFinish("stop"), false);
});

// --- tokenmaxxing still wins when the resolver is supplied ------------------
check("tokenmaxxing order is used verbatim", async () => {
  const tried = [];
  await handleComboChat({
    body: { messages: [{ role: "user", content: "hi" }] },
    models: ["p/a", "p/b"],
    handleSingleModel: async (_b, m) => { tried.push(m); return sse([contentFrame]); },
    log: quiet, comboName: "c7", comboStrategy: "tokenmaxxing",
    resolveQuotaOrder: async (ms) => [...ms].reverse(),
  });
  assert.deepEqual(tried, ["p/b"]);
});

console.log(`\n${passed} checks passed`);
