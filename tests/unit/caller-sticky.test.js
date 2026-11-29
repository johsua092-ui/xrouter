import test from "node:test";
import assert from "node:assert/strict";

import {
  callerFingerprint,
  rememberServed,
  servedForThread,
  messageHashes,
  _resetCallerSticky,
} from "../../src/sse/services/callerSticky.js";

const user = (text) => ({ role: "user", content: text });
const assistant = (text) => ({ role: "assistant", content: text });

test("a continuation matches the thread by its last served message", () => {
  _resetCallerSticky();
  const caller = "k1";
  const turn1 = { messages: [user("start here")] };
  rememberServed(caller, "conn-a", turn1);

  const turn2 = { messages: [user("start here"), assistant("ok"), user("next")] };
  assert.equal(servedForThread(caller, turn2), "conn-a");
});

test("a rewritten history with one live thread is still treated as that thread", () => {
  _resetCallerSticky();
  const caller = "k2";
  rememberServed(caller, "conn-a", { messages: [user("original question")] });

  // compaction: nothing from the old history survives
  const compacted = {
    messages: [user("Summary of the conversation so far: ..."), assistant("ok"), user("carry on")],
  };
  assert.equal(servedForThread(caller, compacted), "conn-a");
});

test("two live threads for one caller must match on content, never guess", () => {
  _resetCallerSticky();
  const caller = "k3";
  rememberServed(caller, "conn-a", { messages: [user("thread A")] });
  rememberServed(caller, "conn-b", { messages: [user("thread B")] });

  assert.equal(servedForThread(caller, { messages: [user("thread A"), assistant("ok"), user("more")] }), "conn-a");
  assert.equal(servedForThread(caller, { messages: [user("thread B"), assistant("ok"), user("more")] }), "conn-b");
  assert.equal(servedForThread(caller, { messages: [user("something else entirely")] }), null);
});

test("the same connection is not duplicated when it serves again", () => {
  _resetCallerSticky();
  const caller = "k4";
  rememberServed(caller, "conn-a", { messages: [user("one")] });
  rememberServed(caller, "conn-a", { messages: [user("one"), assistant("ok"), user("two")] });
  assert.equal(servedForThread(caller, { messages: [user("one"), assistant("ok"), user("two")] }), "conn-a");
  assert.equal(servedForThread(caller, { messages: [user("brand new")] }), "conn-a");
});

test("unknown callers and empty bodies are ignored", () => {
  _resetCallerSticky();
  assert.equal(servedForThread("nobody", { messages: [user("hi")] }), null);
  assert.equal(servedForThread("nobody", {}), null);
  rememberServed("k5", "conn-a", {});
  assert.equal(servedForThread("k5", {}), null);
});

test("responses-style input arrays are hashed like chat messages", () => {
  _resetCallerSticky();
  const caller = "k6";
  const body = {
    input: [
      { role: "user", content: [{ type: "input_text", text: "first" }] },
      { role: "assistant", content: [{ type: "output_text", text: "ok" }] },
      { role: "user", content: [{ type: "input_text", text: "second" }] },
    ],
  };
  assert.equal(messageHashes(body).length, 3);
  rememberServed(caller, "conn-a", { input: [body.input[2]] });
  assert.equal(servedForThread(caller, body), "conn-a");
});

test("the caller fingerprint is stable, distinct and never the key itself", () => {
  const a = callerFingerprint("sk-aaaaaaaaaaaaaaaa");
  const b = callerFingerprint("sk-aaaaaaaaaaaaaaaa");
  const c = callerFingerprint("sk-bbbbbbbbbbbbbbbb");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(a.length, 32);
  assert.ok(!a.includes("sk-"));
  assert.equal(callerFingerprint(""), null);
  assert.equal(callerFingerprint(undefined), null);
});
