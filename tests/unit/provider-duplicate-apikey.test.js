import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const tempDirs = [];
const prevDataDir = process.env.DATA_DIR;

function mkTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-dup-apikey-"));
  tempDirs.push(dir);
  process.env.DATA_DIR = dir;
  return dir;
}

afterEach(async () => {
  try { global._dbAdapter?.instance?.close?.(); } catch {}
  delete global._dbAdapter;
  try {
    const { closeDb } = await import("@/lib/db/driver.js");
    closeDb?.();
  } catch {}
  vi.resetModules();
  if (prevDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = prevDataDir;
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("duplicate API key blocking across single and bulk add", () => {
  it("rejects duplicate apiKey on same provider when rejectDuplicateKey is true", async () => {
    mkTempDir();
    vi.resetModules();

    const { createProviderConnection, getProviderConnections } = await import("@/lib/db/repos/connectionsRepo.js");

    await createProviderConnection({
      provider: "openai",
      authType: "apikey",
      name: "OpenAI 1",
      apiKey: "sk-dup-123",
      rejectDuplicateKey: true,
    });

    await expect(
      createProviderConnection({
        provider: "openai",
        authType: "apikey",
        name: "OpenAI 2",
        apiKey: "  sk-dup-123  ",
        rejectDuplicateKey: true,
      })
    ).rejects.toMatchObject({ code: "PROVIDER_KEY_DUPLICATE", existingName: "OpenAI 1" });

    // Same key on a different provider stays allowed.
    const other = await createProviderConnection({
      provider: "groq",
      authType: "apikey",
      name: "Groq 1",
      apiKey: "sk-dup-123",
      rejectDuplicateKey: true,
    });
    expect(other.provider).toBe("groq");

    const openaiList = await getProviderConnections({ provider: "openai" });
    expect(openaiList).toHaveLength(1);
  });

  it("blocks duplicate apiKey via POST /api/providers with 409", async () => {
    mkTempDir();
    vi.resetModules();

    vi.doMock("next/server", () => ({
      NextResponse: {
        json(body, init = {}) {
          return new Response(JSON.stringify(body), {
            status: init.status || 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      },
    }));

    const { POST } = await import("@/app/api/providers/route.js");
    const post = (payload) => POST(new Request("http://localhost/api/providers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }));

    const first = await post({ provider: "openai", name: "Key 1", apiKey: "sk-same", rejectDuplicateKey: true });
    expect(first.status).toBe(201);

    const dup = await post({ provider: "openai", name: "Key 2", apiKey: "sk-same", rejectDuplicateKey: true });
    expect(dup.status).toBe(409);
    const dupBody = await dup.json();
    expect(dupBody.code).toBe("PROVIDER_KEY_DUPLICATE");
  });

  it("skips duplicate apiKeys across existing DB rows and within the same bulk batch", async () => {
    mkTempDir();
    vi.resetModules();

    const { createProviderConnection, bulkCreateProviderConnections, getProviderConnections } = await import("@/lib/db/repos/connectionsRepo.js");
    const { planBulkAdd } = await import("@/shared/utils/bulkAdd.js");

    await createProviderConnection({
      provider: "openai",
      authType: "apikey",
      name: "Key 1",
      apiKey: "sk-already-saved",
    });

    const plan = planBulkAdd(
      ["sk-already-saved", "sk-new-1", "sk-new-1", "sk-new-2"],
      ["Key 1"]
    );
    expect(plan.map((p) => p.name)).toEqual(["Key 2", "Key 3", "Key 4", "Key 5"]);

    const firstBulk = await bulkCreateProviderConnections("openai", plan);
    expect(firstBulk.created).toHaveLength(2);
    expect(firstBulk.duplicates).toHaveLength(2);
    expect(firstBulk.failed).toHaveLength(0);

    // Second bulk paste containing already-added keys must skip all duplicates.
    const existing = await getProviderConnections({ provider: "openai" });
    expect(existing).toHaveLength(3);
    const plan2 = planBulkAdd(["sk-new-1", "sk-new-2", "sk-new-3"], existing.map((c) => c.name));
    const secondBulk = await bulkCreateProviderConnections("openai", plan2);
    expect(secondBulk.created).toHaveLength(1);
    expect(secondBulk.duplicates).toHaveLength(2);

    const finalList = await getProviderConnections({ provider: "openai" });
    expect(finalList).toHaveLength(4);
    expect(finalList.map((c) => c.apiKey)).toEqual(["sk-already-saved", "sk-new-1", "sk-new-2", "sk-new-3"]);
  });
});
