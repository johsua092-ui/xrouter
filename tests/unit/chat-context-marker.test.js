import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => ({ requireApiKey: false, guardrailsEnabled: false })),
}));

vi.mock("@/lib/guardrails/hook.js", () => ({
  applyInboundGuardrails: vi.fn(async () => ({ blocked: false })),
  buildOutboundPlan: vi.fn(() => null),
}));

vi.mock("@/lib/db/repos/promptInjectionRepo.js", () => ({
  applyPromptInjectionsToBody: vi.fn(async () => ({ modified: false })),
}));

vi.mock("@/lib/db/repos/modelEditorRepo.js", () => ({
  getStudioModel: vi.fn(async () => null),
}));

vi.mock("../../src/sse/services/model.js", async () => {
  const actual = await vi.importActual("../../src/sse/services/model.js");
  return {
    ...actual,
    getComboModels: vi.fn(async () => null),
    getModelInfo: vi.fn(async (m) => ({ provider: null, model: m })),
  };
});

import { handleChat, resolveRoutableModel } from "../../src/sse/handlers/chat.js";

describe("chat.js contextMarker & resolveRoutableModel regression", () => {
  it("resolves plain, stripped [1m], and routable bracketed models without dropping marker metadata", () => {
    expect(resolveRoutableModel("adc/tagflow-code-flash-1")).toEqual({
      model: "adc/tagflow-code-flash-1",
      contextMarker: null,
      markerRoutable: false,
    });

    expect(resolveRoutableModel("cc/claude-sonnet-4.5[1m]")).toEqual({
      model: "cc/claude-sonnet-4.5",
      contextMarker: "1m",
      markerRoutable: false,
    });

    expect(resolveRoutableModel("cx/gpt-6-astra[1m]")).toEqual({
      model: "cx/gpt-6-astra[1m]",
      contextMarker: "1m",
      markerRoutable: true,
    });
  });

  it("handles single-model chat requests through requestedModel without ReferenceError: contextMarker is not defined", async () => {
    const req = new Request("http://localhost:20128/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "adc/tagflow-code-flash-1",
        messages: [{ role: "user", content: "ping" }],
      }),
    });

    const res = await handleChat(req);
    expect(res).toBeInstanceOf(Response);
    // Downstream mock returns provider: null -> structured JSON error, never ReferenceError crash
    expect(res.status).toBe(400);
  });
});
