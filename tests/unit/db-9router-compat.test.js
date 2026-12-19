import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let dbMod;
let driverMod;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-9router-compat-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  driverMod = await import("@/lib/db/driver.js");
  dbMod = await import("@/lib/db/index.js");
  await dbMod.initDb();
});

afterAll(async () => {
  try {
    await driverMod?.closeDb?.();
  } catch {}
  if (tempDir) {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("DB export/import compatibility with decolua/9router", () => {
  it("exports 9router access & limit fields alongside XRouter flat fields", async () => {
    const kAll = await dbMod.createApiKey("All Models", "m1", {
      tokenLimit: 50000,
      resetInterval: "5h",
      allowedModels: "*",
    });
    const kScoped = await dbMod.createApiKey("Scoped Key", "m1", {
      tokenLimit: 200000,
      resetInterval: "7d",
      allowedModels: "openai/gpt-4o, claude-*, OpenAI/GPT-4o",
      rpmLimit: 30,
      ipWhitelist: "127.0.0.1",
    });
    const kMonthly = await dbMod.createApiKey("Monthly Key", "m1", {
      tokenLimit: 1000000,
      resetInterval: "30d",
      allowedModels: "__none__",
    });

    const exported = await dbMod.exportDb(["apiKeys"]);
    const byId = Object.fromEntries(exported.apiKeys.map((k) => [k.id, k]));

    expect(byId[kAll.id]).toMatchObject({
      allowedModels: "*",
      tokenLimit: 50000,
      resetInterval: "5h",
      access: { restricted: false, allow: [] },
      limit: { type: "tokens", value: 50000, reset: "daily" },
    });

    expect(byId[kScoped.id]).toMatchObject({
      allowedModels: "openai/gpt-4o, claude-*, OpenAI/GPT-4o",
      tokenLimit: 200000,
      resetInterval: "7d",
      rpmLimit: 30,
      ipWhitelist: "127.0.0.1",
      access: { restricted: true, allow: ["openai/gpt-4o", "claude-*"] },
      limit: { type: "tokens", value: 200000, reset: "weekly" },
    });

    expect(byId[kMonthly.id]).toMatchObject({
      allowedModels: "__none__",
      tokenLimit: 1000000,
      resetInterval: "30d",
      access: { restricted: true, allow: [] },
      limit: { type: "tokens", value: 1000000, reset: "monthly" },
    });

    // XRouter roundtrip preserves native XRouter intervals and flat fields.
    await dbMod.importDb(exported);
    const afterRoundtrip = await dbMod.getApiKeyById(kAll.id);
    expect(afterRoundtrip.resetInterval).toBe("5h");
    expect(afterRoundtrip.tokenLimit).toBe(50000);
    const scopedRoundtrip = await dbMod.getApiKeyById(kScoped.id);
    expect(scopedRoundtrip.rpmLimit).toBe(30);
    expect(scopedRoundtrip.ipWhitelist).toBe("127.0.0.1");
  });

  it("imports 9router access & token limits in importDb and importDbProgressive", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const nineRouterBackup = {
        apiKeys: [
          {
            id: "9r-1",
            key: "sk-9r-scoped-1",
            name: "9Router Scoped",
            note: "From 9router",
            machineId: "m-9r",
            isActive: true,
            createdAt: "2026-12-15T10:00:00.000Z",
            access: { restricted: true, allow: ["openai/gpt-4o", "claude-*"] },
            limit: { type: "tokens", value: 250000, reset: "daily" },
            expiresAt: "2027-01-01T00:00:00.000Z",
          },
          {
            id: "9r-2",
            key: "sk-9r-closed-2",
            name: "9Router Fail Closed",
            machineId: "m-9r",
            isActive: true,
            createdAt: "2026-12-15T10:00:00.000Z",
            access: { restricted: true, allow: [] },
            limit: { type: "usd", value: 25, reset: "monthly" },
          },
          {
            id: "9r-3",
            key: "sk-9r-open-3",
            name: "9Router Open",
            machineId: "m-9r",
            isActive: true,
            createdAt: "2026-12-15T10:00:00.000Z",
            access: { restricted: false, allow: [] },
            limit: { type: "tokens", value: 900000, reset: "weekly" },
          },
        ],
      };

      for (const runImport of [
        (p) => dbMod.importDb(p),
        (p) => dbMod.importDbProgressive(p),
      ]) {
        await runImport(nineRouterBackup);

        const k1 = await dbMod.getApiKeyById("9r-1");
        expect(k1.allowedModels).toBe("openai/gpt-4o,claude-*");
        expect(k1.tokenLimit).toBe(250000);
        expect(k1.resetInterval).toBe("24h");
        expect(k1.expiresAt).toBe("2027-01-01T00:00:00.000Z");
        expect(k1.note).toBe("From 9router");
        expect(await dbMod.validateApiKey("sk-9r-scoped-1", "openai/gpt-4o")).toBe(true);
        expect(await dbMod.validateApiKey("sk-9r-scoped-1", "gemini-2.5-pro")).toBe("MODEL_NOT_ALLOWED");

        const k2 = await dbMod.getApiKeyById("9r-2");
        expect(k2.allowedModels).toBe("__none__");
        expect(k2.tokenLimit).toBe(0);
        expect(await dbMod.validateApiKey("sk-9r-closed-2", "openai/gpt-4o")).toBe("MODEL_NOT_ALLOWED");

        const k3 = await dbMod.getApiKeyById("9r-3");
        expect(k3.allowedModels).toBe("*");
        expect(k3.tokenLimit).toBe(900000);
        expect(k3.resetInterval).toBe("7d");
      }

      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("omits 9router access on export when allow list exceeds 200 entries", async () => {
    const manyModels = Array.from({ length: 205 }, (_, i) => `model-${i}`).join(",");
    const big = await dbMod.createApiKey("Many Models", "m1", {
      allowedModels: manyModels,
    });

    const exported = await dbMod.exportDb(["apiKeys"]);
    const found = exported.apiKeys.find((k) => k.id === big.id);
    expect(found.allowedModels).toBe(manyModels);
    expect(found.access).toBeUndefined();
  });
});
