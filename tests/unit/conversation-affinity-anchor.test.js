import test from "node:test";
import assert from "node:assert/strict";

// Lets this file import real modules that use the "@/..." alias.
import { register } from "node:module";
register("./helpers/alias-hook.mjs", import.meta.url);
// Registered before the module loads: static imports are hoisted, so this one is dynamic.
const { deriveConversationKey } = await import("../../src/sse/services/conversationAffinity.js");

const env = (cwd, date) => ({ role: "user", content: `<environment_context>cwd=${cwd} date=${date}</environment_context>` });
const key = (body) => deriveConversationKey({ body, request: { headers: {} }, apiKey: "sk-test-key", provider: "freepi" });

test("the system prompt is not part of the conversation identity", () => {
  const a = key({ model: "fp/particle", messages: [{ role: "system", content: "You are Codex v1" }, { role: "user", content: "probe" }] });
  const b = key({ model: "fp/particle", messages: [{ role: "system", content: "You are Codex v2, rewritten" }, { role: "user", content: "probe" }] });
  assert.equal(a, b);
});

test("the per-turn environment block does not re-key a running thread", () => {
  const a = key({ model: "fp/particle", messages: [{ role: "system", content: "S" }, env("C:/Users/ARI", "2026-11-28"), { role: "user", content: "probe" }] });
  const b = key({ model: "fp/particle", messages: [{ role: "system", content: "S" }, env("C:/Users/ARI/xrouter", "2026-11-29"), { role: "user", content: "probe" }] });
  assert.equal(a, b);
});

test("<user_instructions> preludes are skipped the same way", () => {
  const a = key({ model: "fp/particle", messages: [{ role: "user", content: "<user_instructions># AGENTS.md\nbe nice</user_instructions>" }, { role: "user", content: "probe" }] });
  const b = key({ model: "fp/particle", messages: [{ role: "user", content: "probe" }] });
  assert.equal(a, b);
});

test("different conversations still get different keys", () => {
  const a = key({ model: "fp/particle", messages: [{ role: "user", content: "probe one" }] });
  const b = key({ model: "fp/particle", messages: [{ role: "user", content: "probe two" }] });
  assert.notEqual(a, b);
});

test("the caller is part of the key, so two clients never share a pin", () => {
  const body = { model: "fp/particle", messages: [{ role: "user", content: "same first message" }] };
  const a = deriveConversationKey({ body, request: { headers: {} }, apiKey: "sk-one", provider: "freepi" });
  const b = deriveConversationKey({ body, request: { headers: {} }, apiKey: "sk-two", provider: "freepi" });
  assert.notEqual(a, b);
});
