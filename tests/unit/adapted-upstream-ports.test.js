import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CommandCodeExecutor } from "../../open-sse/executors/commandcode.js";
import {
  CLAUDE_COMPACT_HEADER,
  CLAUDE_COMPACT_LEGACY_HEADER,
  isValidClaudeCompactModel,
  readCompactHeaders,
  claudeCompactConfig,
} from "../../src/shared/constants/cliTools.js";
import {
  injectCustomPrompt,
  MAX_CUSTOM_PROMPT_PAIRS,
} from "../../open-sse/rtk/customPrompt.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

describe("CommandCode 1.96.1 identity headers", () => {
  it("sends official CLI 1.96.1 static headers plus fresh x-session-id", () => {
    const executor = new CommandCodeExecutor();
    const h1 = executor.buildHeaders({ apiKey: "user_abc" }, true);
    const h2 = executor.buildHeaders({ apiKey: "user_abc" }, true);

    assert.equal(h1["User-Agent"], "cli");
    assert.equal(h1["x-command-code-version"], "1.96.1");
    assert.equal(h1["x-cli-environment"], "production");
    assert.equal(h1["x-cli-surface"], "cli");
    assert.equal(h1["x-taste-learning"], "false");
    assert.equal(h1.Authorization, "Bearer user_abc");
    assert.equal(h1.Accept, "text/event-stream");
    assert.ok(h1["x-session-id"] && h2["x-session-id"]);
    assert.notEqual(h1["x-session-id"], h2["x-session-id"]);
  });
});

describe("Claude compact model helpers", () => {
  it("validates model names and rejects header injection / invalid values", () => {
    assert.equal(isValidClaudeCompactModel("cc/claude-haiku-4-5-20251001"), true);
    assert.equal(isValidClaudeCompactModel("claude-sonnet-4-6[1m]"), true);
    assert.equal(isValidClaudeCompactModel(""), false);
    assert.equal(isValidClaudeCompactModel("[1m]"), false);
    assert.equal(isValidClaudeCompactModel("model-a,model-b"), false);
    assert.equal(isValidClaudeCompactModel("bad\nheader: x"), false);
    assert.equal(isValidClaudeCompactModel("x".repeat(513)), false);
  });

  it("reads both XRouter and legacy 9router compact headers while preserving other lines", () => {
    const parsed = readCompactHeaders({
      ANTHROPIC_CUSTOM_HEADERS: `x-foo: bar\n${CLAUDE_COMPACT_LEGACY_HEADER}: cc/old-model\n${CLAUDE_COMPACT_HEADER}: cc/new-model\nx-baz: qux`,
    });
    assert.equal(parsed.model, "cc/new-model");
    assert.equal(parsed.other, "x-foo: bar\nx-baz: qux");
  });

  it("builds claudeCompactConfig with restore snapshot and preserves prior restore values", () => {
    const first = claudeCompactConfig("cc/haiku", {
      precomputeCompactionEnabled: true,
      env: { CLAUDE_CODE_GATEWAY_HINT_HEADERS: "0", ANTHROPIC_CUSTOM_HEADERS: "x-foo: 1" },
    });
    assert.deepEqual(first._xrouterCompactRestore, { hints: "0", precompute: true });
    assert.equal(first.precomputeCompactionEnabled, false);
    assert.equal(first.env.CLAUDE_CODE_GATEWAY_HINT_HEADERS, "1");
    assert.equal(first.env.ANTHROPIC_CUSTOM_HEADERS, `x-foo: 1\n${CLAUDE_COMPACT_HEADER}: cc/haiku`);

    const second = claudeCompactConfig("cc/sonnet", {
      ...first,
      env: { ...first.env },
    });
    assert.deepEqual(second._xrouterCompactRestore, { hints: "0", precompute: true });
    assert.equal(second.env.ANTHROPIC_CUSTOM_HEADERS, `x-foo: 1\n${CLAUDE_COMPACT_HEADER}: cc/sonnet`);
  });
});

describe("Custom prompt presets & few-shot pair injection", () => {
  it("prepends system + pairs across OpenAI without mutating original array reference and stays idempotent", () => {
    const originalMsgs = [{ role: "user", content: "actual question" }];
    const body = { messages: originalMsgs };
    const pairs = [{ user: "ex u", assistant: "ex a" }];

    assert.equal(injectCustomPrompt(body, FORMATS.OPENAI, "Be concise", pairs), true);
    assert.equal(originalMsgs.length, 1);
    assert.deepEqual(body.messages, [
      { role: "system", content: "Be concise" },
      { role: "user", content: "ex u" },
      { role: "assistant", content: "ex a" },
      { role: "user", content: "actual question" },
    ]);

    // Retry idempotency: second call does not duplicate pairs or system prompt
    assert.equal(injectCustomPrompt(body, FORMATS.OPENAI, "Be concise", pairs), true);
    assert.equal(body.messages.length, 4);
  });

  it("supports Responses string/instructions input, Gemini, CommandCode, and Kiro without skipping existing leading turns", () => {
    const respBody = { input: "hello" };
    assert.equal(injectCustomPrompt(respBody, FORMATS.OPENAI_RESPONSES, "sys", [{ user: "u1", assistant: "a1" }]), true);
    assert.equal(respBody.input.length, 4);
    assert.equal(respBody.input[0].role, "system");
    assert.equal(respBody.input[0].content[0].text, "sys");
    assert.equal(respBody.input[3].content[0].text, "hello");

    const respWithInstr = { instructions: "orig", input: "hello" };
    assert.equal(injectCustomPrompt(respWithInstr, FORMATS.OPENAI_RESPONSES, "sys", [{ user: "u1", assistant: "a1" }]), true);
    assert.equal(respWithInstr.instructions, "orig\n\nsys");
    assert.equal(respWithInstr.input.length, 3);

    const geminiBody = { contents: [{ role: "user", parts: [{ text: "hi" }] }] };
    assert.equal(injectCustomPrompt(geminiBody, FORMATS.GEMINI, "sys", [{ user: "u1", assistant: "a1" }]), true);
    assert.equal(geminiBody.contents[1].role, "model");

    const ccBody = { params: { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] } };
    assert.equal(injectCustomPrompt(ccBody, FORMATS.COMMANDCODE, "sys", [{ user: "u1", assistant: "a1" }]), true);
    assert.equal(ccBody.params.messages.length, 3);
    assert.equal(ccBody.params.system, "sys");

    const kiroBody = { conversationState: { currentMessage: { userInputMessage: { content: "hi", modelId: "m1" } }, history: [] } };
    assert.equal(injectCustomPrompt(kiroBody, FORMATS.KIRO, "sys", [{ user: "u1", assistant: "a1" }]), true);
    assert.equal(kiroBody.conversationState.history[0].userInputMessage.content, "sys\n\nu1");
  });

  it("skips stateful continuation bodies, tool-result starts, and caps oversized pair arrays", () => {
    const stateful = { previous_response_id: "resp_1", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "next" }] }] };
    injectCustomPrompt(stateful, FORMATS.OPENAI_RESPONSES, "", [{ user: "u", assistant: "a" }]);
    assert.equal(stateful.input.length, 1);

    const toolTurn = { messages: [{ role: "tool", content: "ok" }] };
    assert.equal(injectCustomPrompt(toolTurn, FORMATS.OPENAI, "", [{ user: "u", assistant: "a" }]), false);

    const manyPairs = Array.from({ length: MAX_CUSTOM_PROMPT_PAIRS + 10 }, (_, i) => ({ user: `u${i}`, assistant: `a${i}` }));
    const boundedBody = { messages: [{ role: "user", content: "go" }] };
    injectCustomPrompt(boundedBody, FORMATS.OPENAI, "", manyPairs);
    assert.equal(boundedBody.messages.length, MAX_CUSTOM_PROMPT_PAIRS * 2 + 1);
  });
});
