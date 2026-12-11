import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CARBON_SLOTS,
  GEMINI_FAILURE_TEXTS,
  GeminiStreamFrames,
  GeminiWebExecutor,
  HEX,
  MAX_GEMINI_WEB_PROMPT,
  buildInnerPayload,
  buildModelHeader,
  cleanGeminiText,
  diagnoseNoGeminiModels,
  extractPageTokens,
  fetchGeminiWebModels,
  isGeminiFailureText,
  mayBeGeminiFailureText,
  mergeSetCookieHeaders,
  parseGeminiModelsFromBatch,
  parseStreamReasoning,
  parseStreamResponse,
  resolveGeminiWebModel,
  rotateGeminiCookies,
} from "../../open-sse/executors/gemini-web.js";
import {
  heldFromToolBridge,
  parseToolCallReply,
} from "../../open-sse/executors/webCookieToolBridge.js";

function makeBatchFrame(innerJson) {
  return JSON.stringify([["wrb.fr", null, JSON.stringify(innerJson)]]);
}

function makeStreamResponse(chunks, headers = {}) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers });
}

describe("Gemini Web protocol upgrades", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("resolves gemini-auto without hex header and overrides hex from dynamic otAQ7b catalog", () => {
    const auto = resolveGeminiWebModel("gemini-auto");
    expect(auto.id).toBe("gemini-auto");
    expect(auto.hexID).toBe("");
    expect(buildModelHeader(auto.hexID, auto.mode, 1, "u1")).toBe("");

    const catalog = {
      "gemini-3.8-flash": { id: "gemini-3.8-flash", hexID: "deadbeef00112233", mode: 9 },
      "gemini-4-hydrogen": { id: "gemini-4-hydrogen", hexID: "abcdef0123456789", mode: 4 },
    };
    const overridden = resolveGeminiWebModel("gemini-3.8-flash-thinking", catalog);
    expect(overridden.hexID).toBe("deadbeef00112233");
    expect(overridden.mode).toBe(9);
    expect(overridden.thinking).toBe(true);

    const discovered = resolveGeminiWebModel("gemini-4-hydrogen", catalog);
    expect(discovered.hexID).toBe("abcdef0123456789");
    expect(discovered.mode).toBe(4);
  });

  it("applies CARBON_SLOTS to inner[] for 4 Argon / Carbon (95a4c0abcba24364)", () => {
    const inner = JSON.parse(
      buildInnerPayload("hello", { mode: 8, thinking: false, uuid: "req-1", temporaryChat: true, hexID: HEX.argon })
    );
    expect(inner.length).toBe(99);
    expect(inner[45]).toBe(1);
    for (const [slot, val] of Object.entries(CARBON_SLOTS)) {
      expect(inner[Number(slot)]).toEqual(val);
    }

    const normal = JSON.parse(
      buildInnerPayload("hello", { mode: 1, thinking: false, uuid: "req-2", hexID: HEX.flash })
    );
    expect(normal[6]).toEqual([0]);
    expect(normal[30]).toEqual([4]);
    expect(normal[98]).toBeNull();
  });

  it("extracts SNlM0e, cfb2h, FdrFJe, and oPEP7c from /app HTML", () => {
    const html = `<html><script>window.WIZ_global_data = {"SNlM0e":"xsrf123","cfb2h":"boq_build_1","FdrFJe":"-99887766","oPEP7c":"user@gmail.com"};</script></html>`;
    expect(extractPageTokens(html)).toEqual({
      at: "xsrf123",
      bl: "boq_build_1",
      sid: "-99887766",
      email: "user@gmail.com",
    });
  });

  it("merges Set-Cookie renewals safely while ignoring EXPIRED and third-party domains", () => {
    const start = "__Secure-1PSID=psid1; __Secure-1PSIDTS=oldts";
    const merged = mergeSetCookieHeaders(start, [
      "__Secure-1PSIDTS=newts; Domain=.google.com; Path=/; Secure",
      "__Secure-1PSIDTS=bad; Domain=evil.com; Path=/",
      "NID=EXPIRED; Domain=.google.com; Max-Age=0",
      "SIDCC=sidcc99; Domain=.gemini.google.com; Path=/",
    ]);
    expect(merged.changed).toBe(true);
    expect(merged.cookieString).toContain("__Secure-1PSID=psid1");
    expect(merged.cookieString).toContain("__Secure-1PSIDTS=newts");
    expect(merged.cookieString).toContain("SIDCC=sidcc99");
    expect(merged.cookieString).not.toContain("NID=EXPIRED");
  });

  it("parses otAQ7b picker model catalog and diagnoses empty payloads", () => {
    const payload = [
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      1000,
      [
        [HEX.flash, "3.8 Flash", "Fast everyday model", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 1],
        [HEX.argon, "4 Carbon", "Experimental", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 8],
        ["1122334455667788", "4 Hydrogen", "New tier", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 4],
      ],
    ];
    const raw = `)]}'\n\n123\n${JSON.stringify([["wrb.fr", "otAQ7b", JSON.stringify(payload)]])}`;
    const parsed = parseGeminiModelsFromBatch(raw);
    expect(parsed.map((m) => [m.id, m.hexID, m.mode])).toEqual([
      ["gemini-3.8-flash", HEX.flash, 1],
      ["gemini-4-argon", HEX.argon, 8],
      ["gemini-4-hydrogen", "1122334455667788", 4],
    ]);

    const emptyRaw = `)]}'\n\n42\n${JSON.stringify([["wrb.fr", "otAQ7b", JSON.stringify({ 14: 1002, 15: null })]])}`;
    expect(diagnoseNoGeminiModels(emptyRaw)).toContain("accountStatus=1002");
  });

  it("detects BardErrorInfo codes (1037/1060/1052), refusals, and canned failure texts", () => {
    const rateLimitedRaw = `)]}'\n10\n${JSON.stringify([
      ["wrb.fr", null, null, null, null, [8, null, [["type.googleapis.com/assistant.boq.bard.application.BardErrorInfo", [1037]]]]],
    ])}`;
    const f1 = new GeminiStreamFrames();
    f1.push(rateLimitedRaw);
    f1.end();
    expect(f1.evaluateOutcome("gemini-3.8-flash")).toMatchObject({ ok: false, status: 429, code: "rate_limited" });

    const blockedRaw = `)]}'\n10\n${JSON.stringify([
      ["wrb.fr", null, null, null, null, [8, null, [["type.googleapis.com/assistant.boq.bard.application.BardErrorInfo", [1060]]]]],
    ])}`;
    const f2 = new GeminiStreamFrames();
    f2.push(blockedRaw);
    f2.end();
    expect(f2.evaluateOutcome("gemini-3.8-flash")).toMatchObject({ ok: false, status: 503, code: "gemini_blocked" });

    const refusedRaw = `)]}'\n10\n${JSON.stringify([["wrb.fr", null, null, null, null, [3]]])}`;
    const f3 = new GeminiStreamFrames();
    f3.push(refusedRaw);
    f3.end();
    expect(f3.evaluateOutcome("gemini-3.8-flash")).toMatchObject({ ok: false, status: 502, code: "gemini_refused" });

    const canned = GEMINI_FAILURE_TEXTS[3];
    expect(mayBeGeminiFailureText(canned.slice(0, 12))).toBe(true);
    expect(isGeminiFailureText(canned)).toBe(true);
    expect(isGeminiFailureText("http://googleusercontent.com/card_content/42")).toBe(true);

    const cannedRaw = `)]}'\n10\n${makeBatchFrame([null, null, null, null, [[null, [canned]]]])}`;
    const f4 = new GeminiStreamFrames();
    f4.push(cannedRaw);
    f4.end();
    expect(f4.evaluateOutcome("gemini-3.8-flash")).toMatchObject({ ok: false, status: 502, code: "gemini_failed" });
  });

  it("keeps code execution artifact content when stripping leaves nothing", () => {
    const onlyCode = "```python?code_reference&code_event_index=1\nprint(42)\n```";
    expect(cleanGeminiText(onlyCode)).toBe("```python\nprint(42)\n```");

    const raw = `)]}'\n10\n${makeBatchFrame([null, null, { 46: true }, null, [[null, ["Hello world"], null]]])}`;
    expect(parseStreamResponse(raw)).toBe("Hello world");
    expect(parseStreamReasoning(
      `)]}'\n10\n${makeBatchFrame([null, null, null, null, [[null, ["Answer"], ...new Array(35).fill(null), [["Thinking step"]]]]])}`
    )).toBe("Thinking step");
  });

  it("supports multiple tool calls and streaming boundary holds in webCookieToolBridge", () => {
    expect(heldFromToolBridge("Hello <tool_ca")).toBe(6);
    expect(heldFromToolBridge("Hello ```tool_call\n{}")).toBe(6);
    expect(heldFromToolBridge('Hello\n{"tool_calls": [')).toBe(6);

    const multiReply = [
      'Checking both files.',
      '```tool_call\n{"name":"read_file","arguments":{"path":"a.js"}}\n```',
      '<tool_call>{"name":"read_file","arguments":{"path":"b.js"}}</tool_call>',
      '{"tool_calls":[{"name":"list_dir","arguments":{"path":"."}}]}',
    ].join("\n");

    const parsed = parseToolCallReply(multiReply, { multiple: true });
    expect(parsed.calls).toHaveLength(3);
    expect(parsed.calls.map((c) => [c.name, c.arguments])).toEqual([
      ["read_file", { path: "a.js" }],
      ["read_file", { path: "b.js" }],
      ["list_dir", { path: "." }],
    ]);
    expect(parsed.content).toBe("Checking both files.");
  });

  it("rejects prompts exceeding MAX_GEMINI_WEB_PROMPT with 413", async () => {
    const exec = new GeminiWebExecutor();
    const res = await exec.execute({
      model: "gemini-3.8-flash",
      body: { messages: [{ role: "user", content: "x".repeat(MAX_GEMINI_WEB_PROMPT + 1) }] },
      stream: false,
      credentials: { apiKey: "__Secure-1PSID=testpsid12345678901234567890" },
    });
    expect(res.response.status).toBe(413);
  });

  it("streams incremental SSE deltas and catches pre-stream BardErrorInfo 1037 as 429", async () => {
    const exec = new GeminiWebExecutor();
    const htmlPage = `{"SNlM0e":"tokA","cfb2h":"blA","FdrFJe":"sidA","oPEP7c":"u@test.com"}`;

    let callNum = 0;
    const mockFetch = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes("gemini.google.com/app")) {
        return new Response(htmlPage, { status: 200 });
      }
      if (u.includes("StreamGenerate")) {
        callNum++;
        expect(u).toContain("f.sid=sidA");
        if (callNum === 1) {
          return makeStreamResponse([
            ")]}'\n",
            "10\n",
            makeBatchFrame([null, null, null, null, [[null, ["Hello "]]]]) + "\n",
            "10\n",
            makeBatchFrame([null, null, { 46: true }, null, [[null, ["Hello world!"]]]]) + "\n",
            `[["e",4,null,null,100]]\n`,
          ]);
        }
        return makeStreamResponse([
          ")]}'\n",
          "10\n",
          JSON.stringify([
            ["wrb.fr", null, null, null, null, [8, null, [["type.googleapis.com/assistant.boq.bard.application.BardErrorInfo", [1037]]]]],
          ]) + "\n",
        ]);
      }
      return new Response("not found", { status: 404 });
    });

    const okRes = await exec.execute({
      model: "gemini-3.8-flash",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: true,
      credentials: { connectionId: "conn-stream-1", apiKey: "__Secure-1PSID=psid_stream_test_1" },
      fetchImpl: mockFetch,
    });
    expect(okRes.response.status).toBe(200);
    const sseText = await okRes.response.text();
    expect(sseText).toContain('"content":"Hello "');
    expect(sseText).toContain('"content":"world!"');
    expect(sseText).toContain("data: [DONE]");

    const limitRes = await exec.execute({
      model: "gemini-3.8-flash",
      body: { messages: [{ role: "user", content: "hi again" }] },
      stream: true,
      credentials: { connectionId: "conn-stream-1", apiKey: "__Secure-1PSID=psid_stream_test_1" },
      fetchImpl: mockFetch,
    });
    expect(limitRes.response.status).toBe(429);
  });

  it("rotates cookies and fetches live otAQ7b models", async () => {
    const html = `{"SNlM0e":"xsrfLive","cfb2h":"blLive","FdrFJe":"sidLive","oPEP7c":"me@example.com"}`;
    const batch = [
      ["wrb.fr", "otAQ7b", JSON.stringify({
        14: 1000,
        15: [[HEX.flash, "3.8 Flash", "Fast", null, null, null, null, null, null, null, null, null, null, null, null, null, null, 1]],
      })],
    ];

    const fakeFetch = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes("RotateCookies")) {
        return new Response(")]}'\n[true]", {
          status: 200,
          headers: { "set-cookie": "__Secure-1PSIDTS=rotated_ts; Domain=.google.com; Path=/" },
        });
      }
      if (u.includes("gemini.google.com/app")) {
        return new Response(html, { status: 200 });
      }
      if (u.includes("rpcids=otAQ7b")) {
        return new Response(`)]}'\n10\n${JSON.stringify(batch)}`, { status: 200 });
      }
      return new Response("", { status: 404 });
    });

    const rot = await rotateGeminiCookies("__Secure-1PSID=p1; __Secure-1PSIDTS=old", {
      fetchImpl: fakeFetch,
      connectionId: "conn-rot-1",
    });
    expect(rot.ok).toBe(true);
    expect(rot.changed).toBe(true);
    expect(rot.cookieString).toContain("__Secure-1PSIDTS=rotated_ts");

    const catalog = await fetchGeminiWebModels("__Secure-1PSID=p1; __Secure-1PSIDTS=old", {
      fetchImpl: fakeFetch,
      connectionId: "conn-rot-1",
      force: true,
    });
    expect(catalog.models).toHaveLength(1);
    expect(catalog.models[0]).toMatchObject({ id: "gemini-3.8-flash", hexID: HEX.flash, mode: 1 });
  });
});
