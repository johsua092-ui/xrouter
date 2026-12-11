import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let resolver;
let reader;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-declared-caps-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  await db.createProviderNode({
    id: "openai-compatible-chat-dbtest",
    type: "openai-compatible",
    prefix: "dbtest-prefix",
    apiType: "chat",
    baseUrl: "http://127.0.0.1:9/v1",
    name: "dbtest",
  });
  reader = await import("../../open-sse/providers/customCapsOverride.js");
  await reader.installCustomCapsSource();
  resolver = await import("../../open-sse/providers/capabilities.js");
});

afterAll(async () => {
  try {
    const { closeDb } = await import("../../src/lib/db/driver.js");
    await closeDb?.();
  } catch {}
  if (tempDir) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

describe("declared caps read back from the database", () => {
  const NODE = "openai-compatible-chat-dbtest";
  const PREFIX = "dbtest-prefix";
  const MODEL = "qwen4-35b-a3b-ud-q4_k_xl";

  it("flips the resolver once the box is ticked, and back once the model is removed", async () => {
    expect(resolver.getCapabilitiesForModel(PREFIX, MODEL).vision).toBe(false);

    await db.addCustomModel({
      providerAlias: NODE,
      id: MODEL,
      type: "llm",
      name: "Qwen4 local",
      caps: { vision: true, reasoning: false },
    });
    await reader.reloadCustomCaps();
    expect(resolver.getCapabilitiesForModel(NODE, MODEL)).toMatchObject({ vision: true, reasoning: true });
    expect(resolver.getCapabilitiesForModel(PREFIX, MODEL).vision).toBe(true);

    await db.deleteCustomModel({ providerAlias: NODE, id: MODEL, type: "llm" });
    await reader.reloadCustomCaps();
    expect(resolver.getCapabilitiesForModel(NODE, MODEL).vision).toBe(false);
  });

  it("follows a renamed provider prefix", async () => {
    await db.addCustomModel({ providerAlias: NODE, id: MODEL, caps: { vision: true } });
    await db.updateProviderNode(NODE, { prefix: "dbtest-renamed" });
    await reader.reloadCustomCaps();
    expect(resolver.getCapabilitiesForModel("dbtest-renamed", MODEL).vision).toBe(true);
    expect(resolver.getCapabilitiesForModel(PREFIX, MODEL).vision).toBe(false);

    await db.deleteCustomModel({ providerAlias: NODE, id: MODEL });
    await reader.reloadCustomCaps();
    expect(resolver.getCapabilitiesForModel("dbtest-renamed", MODEL).vision).toBe(false);
  });
});
