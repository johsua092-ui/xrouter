import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(async () => []),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
  getStudioModels: vi.fn(async () => []),
  getSettings: vi.fn(async () => ({})),
}));

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => ({})),
}));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({
  getAllowedModelsOfKey: vi.fn(async () => null),
  matchesAllowedModels: vi.fn(() => true),
}));

const { buildModelsList, clearModelsCache } = await import("../../src/app/api/v1/models/route.js");

describe("/v1/models systemone kind", () => {
  beforeEach(() => {
    clearModelsCache();
  });

  it("hides decision-only models from the LLM list while keeping them under systemone", async () => {
    db.getProviderConnections.mockResolvedValue([{
      id: 1,
      provider: "opencode",
      isActive: true,
      providerSpecificData: {
        enabledModels: ["jev-1.13-free", "deepseek-v4.1-flash-free"],
      },
    }]);

    const llmIds = (await buildModelsList(["llm"])).map((model) => model.id);
    const systemoneIds = (await buildModelsList(["systemone"])).map((model) => model.id);

    expect(llmIds).not.toContain("oc/jev-1.13-free");
    expect(llmIds).toContain("oc/deepseek-v4.1-flash-free");
    expect(systemoneIds).toContain("oc/jev-1.13-free");
  });
});
