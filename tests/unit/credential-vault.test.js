import { describe, it, expect, vi, afterEach } from "vitest";
import {
  sealCredential,
  unsealCredential,
  tryUnsealCredential,
  setVaultMasterKey,
  isSealed,
} from "../../src/lib/vault/credentialVault.js";

vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: async () => "test-machine-id",
}));

describe("credential vault (AES-256-GCM)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("seals plaintext credentials into enc:v1 format", () => {
    const secret = "sk-test-secret-key-12345";
    const sealed = sealCredential(secret);

    expect(sealed).not.toBe(secret);
    expect(isSealed(sealed)).toBe(true);
    expect(sealed.startsWith("enc:v1:")).toBe(true);
  });

  it("unseals ciphertext back to original plaintext", () => {
    const secret = "gho_sampleGithubOAuthToken123456789";
    const sealed = sealCredential(secret);
    const unsealed = unsealCredential(sealed);

    expect(unsealed).toBe(secret);
  });

  it("leaves unsealed legacy plaintext untouched (backward compatibility)", () => {
    const legacy = "plaintext-api-key-from-old-db";
    expect(unsealCredential(legacy)).toBe(legacy);
    expect(tryUnsealCredential(legacy)).toEqual({
      value: legacy,
      ok: true,
      needsReauth: false,
    });
  });

  it("marks failed unseal as needsReauth and deduplicates error logs", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    setVaultMasterKey("machine-key-alpha");
    const sealedOnMachineA = sealCredential("sk-cross-machine-secret");

    setVaultMasterKey("machine-key-beta");
    const first = tryUnsealCredential(sealedOnMachineA);
    const second = tryUnsealCredential(sealedOnMachineA);

    expect(first).toEqual({
      value: sealedOnMachineA,
      ok: false,
      needsReauth: true,
    });
    expect(second).toEqual(first);
    expect(errSpy).toHaveBeenCalledTimes(1);
  });

  it("exports plaintext credentials and re-seals on importDb across machines", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-vault-db-"));
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tempDir;

    try {
      const dbMod = await import("../../src/lib/db/index.js");
      const connRepo = await import("../../src/lib/db/repos/connectionsRepo.js");
      await dbMod.initDb();

      // Seal on Machine A
      setVaultMasterKey("machine-A-key");
      const created = await connRepo.createProviderConnection({
        provider: "openai",
        authType: "apikey",
        name: "portable-conn",
        apiKey: "sk-portable-123456",
        accessToken: "atk-portable-123",
        refreshToken: "rtk-portable-456",
      });

      const exported = await dbMod.exportDb(["providers"]);
      const exportedConn = exported.providerConnections.find((c) => c.id === created.id);
      expect(exportedConn.apiKey).toBe("sk-portable-123456");
      expect(exportedConn.accessToken).toBe("atk-portable-123");
      expect(exportedConn.refreshToken).toBe("rtk-portable-456");

      // Import on Machine B (different key)
      setVaultMasterKey("machine-B-key");
      await dbMod.importDb(exported);

      const loaded = await connRepo.getProviderConnectionById(created.id);
      expect(loaded.apiKey).toBe("sk-portable-123456");
      expect(loaded.accessToken).toBe("atk-portable-123");
      expect(loaded.refreshToken).toBe("rtk-portable-456");
      expect(loaded.needsReauth).toBeUndefined();
    } finally {
      try { await (await import("../../src/lib/db/driver.js")).closeDb?.(); } catch {}
      if (prevDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevDataDir;
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  });

  it("marks connection as needs_reauth and persists quarantine when unseal fails in connectionsRepo", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-vault-reauth-"));
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tempDir;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const dbMod = await import("../../src/lib/db/index.js");
      const connRepo = await import("../../src/lib/db/repos/connectionsRepo.js");
      await dbMod.initDb();

      setVaultMasterKey("machine-old");
      const created = await connRepo.createProviderConnection({
        provider: "openai",
        authType: "apikey",
        name: "stale-conn",
        apiKey: "sk-old-machine-only",
      });

      // Switch to a different machine key without export/re-seal
      setVaultMasterKey("machine-new");
      const loaded = await connRepo.getProviderConnectionById(created.id);

      expect(loaded.apiKey).toBeNull();
      expect(loaded.needsReauth).toBe(true);
      expect(loaded.testStatus).toBe("needs_reauth");
      expect(loaded.isActive).toBe(false);
      expect(errSpy).not.toHaveBeenCalled();

      // Wait for batched summary log & async DB quarantine write
      await new Promise((r) => setTimeout(r, 100));
      expect(warnSpy).toHaveBeenCalledTimes(1);

      const reloaded = await connRepo.getProviderConnectionById(created.id);
      expect(reloaded.needsReauth).toBe(true);
      expect(reloaded.testStatus).toBe("needs_reauth");
      expect(reloaded.isActive).toBe(false);
      expect(reloaded.apiKey).toBeNull();
    } finally {
      try { await (await import("../../src/lib/db/driver.js")).closeDb?.(); } catch {}
      if (prevDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevDataDir;
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  });

  it("detects unrecoverable enc:v1 credentials during importDb and marks needs_reauth", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-vault-import-warn-"));
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tempDir;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const dbMod = await import("../../src/lib/db/index.js");
      await dbMod.initDb();

      setVaultMasterKey("foreign-machine-key");
      const foreignSealed = sealCredential("sk-foreign-only");

      setVaultMasterKey("local-machine-key");
      const imported = await dbMod.importDb({
        providerConnections: [
          {
            id: "foreign-conn-1",
            provider: "openai",
            authType: "apikey",
            name: "foreign-conn",
            apiKey: foreignSealed,
            isActive: true,
          },
        ],
      });

      expect(imported.providerConnections).toHaveLength(1);
      expect(imported.providerConnections[0].needsReauth).toBe(true);
      expect(imported.providerConnections[0].testStatus).toBe("needs_reauth");
      expect(imported.providerConnections[0].isActive).toBe(false);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      try { await (await import("../../src/lib/db/driver.js")).closeDb?.(); } catch {}
      if (prevDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevDataDir;
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  });
});
