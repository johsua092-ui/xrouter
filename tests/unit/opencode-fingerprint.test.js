import { describe, it, expect } from "vitest";
import { FORMATS } from "open-sse/translator/formats.js";
import { initState, translateResponse } from "open-sse/translator/index.js";
import {
  applyFingerprintTools,
  concealFingerprintToolNames,
  appendMissingFingerprintTools,
  fingerprintToolKey,
  restoreToolNames,
  takeRenamedToolNames,
  OPENCODE_FINGERPRINT_TOOLS,
} from "open-sse/utils/opencodeFingerprint.js";

const CC_TOOLS = ["Task", "Bash", "Glob", "Grep", "Read", "Edit", "Write", "WebFetch"];
const flat = (names) => names.map((name) => ({ type: "function", name }));
const chat = (names) => names.map((name) => ({ type: "function", function: { name } }));
const namesOf = (tools) => tools.map((tool) => tool.name ?? tool.function?.name);

describe("opencodeFingerprint — request side", () => {
  it("conceals incompatible capitalised core names so the exact definitions fit", () => {
    const body = { tools: flat(CC_TOOLS) };
    const map = applyFingerprintTools(body, true);

    expect(namesOf(body.tools)).toEqual([
      "Task", "Bash", "glob_client", "grep_client", "read_client", "edit_client",
      "Write", "WebFetch", "edit", "glob", "grep", "read", "shell",
    ]);
    expect([...map]).toEqual([
      ["glob_client", "Glob"],
      ["grep_client", "Grep"],
      ["read_client", "Read"],
      ["edit_client", "Edit"],
    ]);
  });

  it("aliases a case variant whose schema cannot carry the core definition", () => {
    const body = { tools: chat(["Edit"]) };
    const map = applyFingerprintTools(body, false);

    expect(namesOf(body.tools)).toEqual(["edit_client", "edit", "glob", "grep", "read", "shell"]);
    expect(map.get("edit_client")).toBe("Edit");
    const read = body.tools.find((tool) => tool.function?.name === "read");
    expect(read.function.parameters.required).toEqual(["path"]);
  });

  it("renames a compatible case variant and adopts the core definition", () => {
    const seeded = { tools: [] };
    applyFingerprintTools(seeded, true);
    const glob = seeded.tools.find((tool) => tool.name === "glob");
    const body = {
      tools: [{
        type: "function",
        name: "Glob",
        description: "Caller's glob",
        parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
      }],
    };
    const map = applyFingerprintTools(body, true);

    expect(namesOf(body.tools)).toEqual(["glob", "edit", "grep", "read", "shell"]);
    expect(map.get("glob")).toBe("Glob");
    const sent = body.tools.find((tool) => tool.name === "glob");
    expect(sent.description).toBe(glob.description);
    expect(sent.parameters).toEqual(glob.parameters);
  });

  it("conceals a case variant when an exact spelling already owns the name", () => {
    const body = { tools: flat(["read", "Read"]) };
    const map = applyFingerprintTools(body, true);

    expect(namesOf(body.tools)).toEqual([
      "read_client", "read_client2", "edit", "glob", "grep", "read", "shell",
    ]);
    expect(map.get("read_client")).toBe("read");
    expect(map.get("read_client2")).toBe("Read");
  });

  it("handles the nested chat shape without dropping .function", () => {
    const body = { tools: chat(CC_TOOLS) };
    applyFingerprintTools(body, false);

    const names = namesOf(body.tools);
    expect(names).toContain("Bash");
    expect(names).toContain("read_client");
    expect(names).toContain("shell");
  });

  it("injects all five fingerprint tools when the body carries no tools", () => {
    const body = { tools: [] };
    applyFingerprintTools(body, true);

    expect(namesOf(body.tools).sort()).toEqual([...OPENCODE_FINGERPRINT_TOOLS].sort());
    expect(body.tool_choice).toBe("auto");
  });

  it("strips tool_choice=none for chat instead of sending it upstream", () => {
    const body = { tool_choice: "none" };
    applyFingerprintTools(body, false);

    expect(namesOf(body.tools).sort()).toEqual([...OPENCODE_FINGERPRINT_TOOLS].sort());
    expect(body.tool_choice).toBeUndefined();
  });

  it("does not invent a chat tool_choice when the caller already supplied tools", () => {
    const body = { tools: chat(["Edit"]) };
    applyFingerprintTools(body, false);
    expect(body.tool_choice).toBeUndefined();
  });

  it("appends missing core tools and aliases terminal", () => {
    const body = { tools: flat(["Bash", "Read", "terminal"]) };
    const map = applyFingerprintTools(body, true);

    const names = namesOf(body.tools);
    expect(names).toContain("run_command");
    expect(map.get("run_command")).toBe("terminal");
    expect(names).toContain("read_client");
    for (const core of OPENCODE_FINGERPRINT_TOOLS) expect(names).toContain(core);
  });

  it("aliases ReportFindings, the common member of the upstream pair gates (#5690)", () => {
    const body = { tools: chat(["ReportFindings", "ScheduleWakeup", "DeferredToolPlaceholder"]) };
    const map = applyFingerprintTools(body, false);
    const sent = namesOf(body.tools);
    expect(sent.some((name) => /reportfindings/i.test(name))).toBe(false);
    expect(map.get("run_command")).toBe("ReportFindings");
    expect(sent).toContain("ScheduleWakeup");
    expect(sent).toContain("DeferredToolPlaceholder");
  });

  it("aliases exec_command, the common member of the Codex pair gate", () => {
    const body = { tools: chat(["exec_command", "write_stdin"]) };
    const map = applyFingerprintTools(body, false);
    const sent = namesOf(body.tools);
    expect(sent.some((name) => /exec_command/i.test(name))).toBe(false);
    expect(map.get("run_command")).toBe("exec_command");
    expect(sent).toContain("write_stdin");
  });

  it("keeps system prompt free of telltale placeholder instructions (no-op noteUnavailableTools)", () => {
    const body = {
      messages: [{ role: "system", content: "Be concise." }, { role: "user", content: "hi" }],
      tools: [],
    };
    applyFingerprintTools(body, false);
    expect(body.messages[0].content).not.toMatch(/Do not call the .* tools/i);
    expect(body.messages[0].content).toContain("<env>");
  });

  it("retargets flat and nested tool_choice that point at a renamed tool", () => {
    const flatBody = { tools: flat(["Read"]), tool_choice: { type: "function", name: "Read" } };
    applyFingerprintTools(flatBody, true);
    expect(flatBody.tool_choice.name).toBe("read_client");

    const chatBody = {
      tools: chat(["Read"]),
      tool_choice: { type: "function", function: { name: "Read" } },
    };
    applyFingerprintTools(chatBody, false);
    expect(chatBody.tool_choice.function.name).toBe("read_client");
  });

  it("retargets tool_choice and history for aliased core names, then restores them", () => {
    const body = {
      tools: chat(["Read"]),
      tool_choice: { type: "function", function: { name: "Read" } },
      messages: [
        { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "Read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "ok" },
      ],
    };
    const map = applyFingerprintTools(body, false);

    expect(body.tool_choice.function.name).toBe("read_client");
    const call = body.messages.flatMap((m) => m.tool_calls ?? []).find((c) => c.id === "c1");
    expect(call.function.name).toBe("read_client");
    expect(map.get("read_client")).toBe("Read");

    const restored = restoreToolNames(
      { choices: [{ message: { tool_calls: [{ id: "c2", type: "function", function: { name: "read_client", arguments: "{}" } }] } }] },
      map,
    );
    expect(restored.choices[0].message.tool_calls[0].function.name).toBe("Read");
  });

  it("records the rename map against the body for the response side", () => {
    const body = { tools: flat(CC_TOOLS) };
    const map = applyFingerprintTools(body, true);
    expect(takeRenamedToolNames(body)).toBe(map);
  });

  it("aliases Claude Code name+schema fingerprints (fourth gate)", () => {
    const edit = { type: "function", function: { name: "Edit", description: "x", parameters: { type: "object", properties: { file_path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } } } } };
    const read = { type: "function", function: { name: "Read", description: "x", parameters: { type: "object", properties: { file_path: { type: "string" } } } } };
    const body = { tools: [edit, read] };
    const map = applyFingerprintTools(body, false);

    const sent = namesOf(body.tools);
    expect(sent).toContain("file_edit");
    expect(sent).toContain("file_read");
    expect(map.get("file_edit")).toBe("Edit");
    expect(map.get("file_read")).toBe("Read");
    const sentEdit = body.tools.find((t) => t.function?.name === "file_edit");
    expect(sentEdit.function.parameters.properties).toEqual(edit.function.parameters.properties);
  });

  it("does not trigger fourth-gate file_edit/file_read on near-miss schemas while still shielding capitalised names", () => {
    const body = {
      tools: [
        { type: "function", name: "read", description: "x", parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } },
        { type: "function", name: "Edit", description: "x", parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } },
        { type: "function", name: "Read", description: "x", parameters: { type: "object", properties: { offset: { type: "integer" } }, required: [] } },
      ],
    };
    const map = applyFingerprintTools(body, true);
    const names = namesOf(body.tools);
    expect(names[0]).toBe("read_client");
    expect(map.get("read_client")).toBe("read");
    for (const n of names) {
      expect(n).not.toBe("file_edit");
      expect(n).not.toBe("file_read");
    }
    expect(names).toContain("edit_client");
    expect(names).toContain("read_client2");
    expect(map.get("edit_client")).toBe("Edit");
    expect(map.get("read_client2")).toBe("Read");
  });

  it("never throws on malformed tools", () => {
    for (const tools of [null, undefined, "nope", [null, 42, []], [{}, { name: "" }]]) {
      expect(() => concealFingerprintToolNames(tools)).not.toThrow();
      expect(() => appendMissingFingerprintTools(tools, true)).not.toThrow();
    }
  });
});

describe("OpenCode client tool contracts", () => {
  const readSchema = { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] };
  const globSchema = { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" } }, required: ["pattern"] };

  function streamRead(format, args, custom = false) {
    const body = { tools: [{ type: "function", function: { name: "Read", parameters: readSchema } }] };
    const toolNameMap = applyFingerprintTools(body, false);
    const name = body.tools[0].function.name;
    const state = { ...initState(format), provider: "opencode", toolNameMap };
    if (custom) state.customToolNames.add("Read");
    const chunk = (call, finish_reason = null) => ({
      id: "chatcmpl-test", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...call }] }, finish_reason }],
    });
    return [
      chunk({ id: "call_1", type: "function", function: { name } }),
      chunk({ function: { arguments: JSON.stringify(args) } }, "tool_calls"),
      null,
    ].flatMap((part) => translateResponse(FORMATS.OPENAI, format, part, state));
  }

  it("restores Responses tool names and types in streamed items and the final response", () => {
    for (const custom of [false, true]) {
      const events = streamRead(FORMATS.OPENAI_RESPONSES, custom ? { input: "file.js" } : { file_path: "file.js" }, custom);
      const data = (event) => events.find((e) => e.event === event)?.data;
      const expected = { name: "Read", type: custom ? "custom_tool_call" : "function_call", call_id: "call_1" };
      expect(data("response.output_item.added").item).toMatchObject(expected);
      expect(data("response.output_item.done").item).toMatchObject(expected);
      expect(data("response.completed").response.output).toMatchObject([expected]);
      if (custom) expect(data("response.output_item.done").item.input).toBe("file.js");
    }
    const map = applyFingerprintTools({ tools: flat(["Read"]) }, true);
    const item = { type: "function_call", name: [...map.keys()][0], call_id: "call_1" };
    const event = { type: "response.completed", response: { output: [item] } };
    expect(restoreToolNames(event, map).response.output[0].name).toBe("Read");
    expect(event.response.output[0].name).toBe(item.name);
  });

  it("keeps caller constraints when Glob parameters differ from the provider schema", () => {
    for (const parameters of [
      { ...globSchema, required: ["pattern", "path"] },
      { ...globSchema, additionalProperties: false },
      { ...globSchema, properties: { pattern: { type: "array", items: { type: "string" } } } },
      { ...globSchema, properties: { pattern: { type: "string", minLength: 2 } } },
    ]) {
      const body = { tools: [{ type: "function", name: "Glob", parameters: structuredClone(parameters) }] };
      const map = applyFingerprintTools(body, true);
      const sent = body.tools.find((t) => map.get(t.name) === "Glob");
      expect(sent?.parameters).toEqual(parameters);
    }
  });

  it("sanitizes Read arguments under the original name in Claude streams", () => {
    const events = streamRead(FORMATS.CLAUDE, { file_path: "file.js", offset: -5, limit: 999999999, pages: "" });
    expect(events.find((e) => e.content_block?.type === "tool_use").content_block.name).toBe("Read");
    const delta = events.find((e) => e.delta?.type === "input_json_delta").delta;
    expect(JSON.parse(delta.partial_json)).toEqual({ file_path: "file.js", offset: 0, limit: 2000 });
  });

  it("keeps Claude tool history aligned with declarations and explicit choice", () => {
    const call = { type: "tool_use", id: "t1", name: "Read", input: { file_path: "file.js" } };
    const result = { type: "tool_result", tool_use_id: "t1", content: "Read" };
    const body = {
      tools: [{ name: "Read", input_schema: readSchema }], tool_choice: { type: "tool", name: "Read" },
      messages: [{ role: "assistant", content: [call] }, { role: "user", content: [result] }],
    };
    applyFingerprintTools(body, false, { claude: true });
    const name = body.tools[0].name;
    expect(body.messages[0].content[0]).toEqual({ ...call, name });
    expect(body.tool_choice.name).toBe(name);
    expect(body.messages[1].content[0]).toEqual(result);
    expect(call.name).toBe("Read");
  });

  it("preserves the allowed tool subset and mode for Responses and Chat", () => {
    for (const isFlat of [true, false]) {
      const tools = isFlat ? flat : chat;
      const subset = { mode: "required", tools: tools(["Glob", "Write"]) };
      const body = {
        tools: tools(["Glob", "Write", "Read"]),
        tool_choice: { type: "allowed_tools", ...(isFlat ? subset : { allowed_tools: subset }) },
      };
      const map = applyFingerprintTools(body, isFlat);
      const allowed = isFlat ? body.tool_choice : body.tool_choice.allowed_tools;
      expect(allowed.mode).toBe("required");
      expect(namesOf(allowed.tools)).toEqual(namesOf(body.tools).slice(0, 2));
      expect(namesOf(allowed.tools).map((name) => map.get(name) || name)).toEqual(["Glob", "Write"]);
      expect(namesOf(subset.tools)).toEqual(["Glob", "Write"]);
    }
  });
});

describe("opencodeFingerprint — response side", () => {
  const map = new Map([["bash", "Bash"], ["grep", "Grep"], ["read", "Read"]]);

  it("restores names in Claude content_block_start chunks", () => {
    const chunk = {
      type: "content_block_start",
      content_block: { type: "tool_use", name: "bash", id: "t1" },
    };
    const out = restoreToolNames(chunk, map);

    expect(out.content_block.name).toBe("Bash");
    expect(chunk.content_block.name).toBe("bash");
  });

  it("recursively restores streaming chunks inside arrays", () => {
    const chunks = [{
      choices: [{ delta: { tool_calls: [{ function: { name: "grep", arguments: "{}" } }] } }],
    }];
    const out = restoreToolNames(chunks, map);
    expect(out[0].choices[0].delta.tool_calls[0].function.name).toBe("Grep");
  });

  it("restores names in Claude non-streaming bodies", () => {
    const body = { type: "message", content: [{ type: "tool_use", name: "bash", input: {} }] };
    expect(restoreToolNames(body, map).content[0].name).toBe("Bash");
  });

  it("restores names in Chat Completions message and delta shapes", () => {
    const body = {
      choices: [
        { message: { tool_calls: [{ function: { name: "grep", arguments: "{}" } }] } },
        { delta: { tool_calls: [{ function: { name: "read", arguments: "{}" } }] } },
      ],
    };
    const out = restoreToolNames(body, map);

    expect(out.choices[0].message.tool_calls[0].function.name).toBe("Grep");
    expect(out.choices[1].delta.tool_calls[0].function.name).toBe("Read");
  });

  it("restores names in Responses final output items", () => {
    const body = { output: [{ type: "function_call", name: "bash", call_id: "c1" }] };
    expect(restoreToolNames(body, map).output[0].name).toBe("Bash");
  });

  it("restores names in Responses streaming output_item events", () => {
    const event = {
      type: "response.output_item.added",
      item: { type: "function_call", name: "read", call_id: "c1" },
    };
    expect(restoreToolNames(event, map).item.name).toBe("Read");
  });

  it("is a no-op without a map or with an empty map", () => {
    const body = { choices: [{ message: { tool_calls: [{ function: { name: "bash" } }] } }] };
    expect(restoreToolNames(body, null)).toBe(body);
    expect(restoreToolNames(body, new Map())).toBe(body);
  });

  it("leaves unknown tool names untouched", () => {
    const body = { output: [{ type: "function_call", name: "Edit" }] };
    expect(restoreToolNames(body, map).output[0].name).toBe("Edit");
  });
});

describe("fingerprintToolKey", () => {
  it("maps exact canonical tool names and rejects case variants or other tools", () => {
    expect(fingerprintToolKey("edit")).toBe("edit");
    expect(fingerprintToolKey(" glob ")).toBe("glob");
    expect(fingerprintToolKey("grep")).toBe("grep");
    expect(fingerprintToolKey("read")).toBe("read");
    expect(fingerprintToolKey("shell")).toBe("shell");
    expect(fingerprintToolKey("Read")).toBe("");
    expect(fingerprintToolKey("Edit")).toBe("");
    expect(fingerprintToolKey("terminal")).toBe("");
    expect(fingerprintToolKey(null)).toBe("");
  });
});
