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

describe("credential vault & plaintext provider connection storage", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("seals plaintext strings into enc:v1 format when sealCredential is called directly", () => {
    const secret = "sk-test-secret-key-12345";
    const sealed = sealCredential(secret);

    expect(sealed).not.toBe(secret);
    expect(isSealed(sealed)).toBe(true);
    expect(unsealCredential(sealed)).toBe(secret);
  });

  it("leaves unsealed legacy plaintext untouched on unseal", () => {
    const legacy = "plaintext-api-key-from-old-db";
    expect(unsealCredential(legacy)).toBe(legacy);
    expect(tryUnsealCredential(legacy)).toEqual({
      value: legacy,
      ok: true,
      needsReauth: false,
    });
  });

  it("reports failed unseal as needsReauth and deduplicates error logs", () => {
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

  it("stores providerConnections in plaintext in SQLite and converts legacy enc:v1 on importDb", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-vault-db-"));
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tempDir;

    try {
      const dbMod = await import("../../src/lib/db/index.js");
      const connRepo = await import("../../src/lib/db/repos/connectionsRepo.js");
      const { getAdapter } = await import("../../src/lib/db/driver.js");
      await dbMod.initDb();

      const created = await connRepo.createProviderConnection({
        provider: "openai",
        authType: "apikey",
        name: "portable-conn",
        apiKey: "sk-portable-123456",
        accessToken: "atk-portable-123",
        refreshToken: "rtk-portable-456",
      });

      const db = await getAdapter();
      const rawRow = db.get(`SELECT data FROM providerConnections WHERE id = ?`, [created.id]);
      const rawData = JSON.parse(rawRow.data);
      expect(rawData.apiKey).toBe("sk-portable-123456");
      expect(rawData.accessToken).toBe("atk-portable-123");
      expect(rawData.refreshToken).toBe("rtk-portable-456");

      // Cross-machine exportDb -> importDb portability (Machine A -> Machine B)
      setVaultMasterKey("machine-A-key");
      const exported = await dbMod.exportDb(["providers"]);
      const exportedConn = exported.providerConnections.find((c) => c.id === created.id);
      expect(exportedConn.apiKey).toBe("sk-portable-123456");
      expect(exportedConn.accessToken).toBe("atk-portable-123");
      expect(exportedConn.refreshToken).toBe("rtk-portable-456");

      setVaultMasterKey("machine-B-key");
      await dbMod.importDb(exported);
      const crossMachineLoaded = await connRepo.getProviderConnectionById(created.id);
      expect(crossMachineLoaded.apiKey).toBe("sk-portable-123456");
      expect(crossMachineLoaded.accessToken).toBe("atk-portable-123");
      expect(crossMachineLoaded.refreshToken).toBe("rtk-portable-456");
      expect(crossMachineLoaded.needsReauth).toBeUndefined();
      expect(crossMachineLoaded.isActive).toBe(true);

      // Legacy enc:v1 backup payload from same key should be decrypted to plaintext on import
      setVaultMasterKey("machine-B-key");
      const legacyExported = {
        providerConnections: [
          {
            id: "legacy-imported-conn",
            provider: "openai",
            authType: "apikey",
            name: "legacy-conn",
            apiKey: sealCredential("sk-legacy-789"),
            isActive: true,
          },
        ],
      };
      await dbMod.importDb(legacyExported);

      const loaded = await connRepo.getProviderConnectionById("legacy-imported-conn");
      expect(loaded.apiKey).toBe("sk-legacy-789");
      expect(loaded.needsReauth).toBeUndefined();

      const rawImportedRow = db.get(`SELECT data FROM providerConnections WHERE id = ?`, ["legacy-imported-conn"]);
      expect(JSON.parse(rawImportedRow.data).apiKey).toBe("sk-legacy-789");
    } finally {
      try { await (await import("../../src/lib/db/driver.js")).closeDb?.(); } catch {}
      if (prevDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevDataDir;
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  });

  it("quarantines connections as needs_reauth on unreadable legacy ciphertext", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-vault-quarantine-"));
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = tempDir;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const dbMod = await import("../../src/lib/db/index.js");
      const connRepo = await import("../../src/lib/db/repos/connectionsRepo.js");
      const { getAdapter } = await import("../../src/lib/db/driver.js");
      await dbMod.initDb();

      setVaultMasterKey("machine-old");
      const foreignSealed = sealCredential("sk-old-machine-only");

      const db = await getAdapter();
      const now = new Date().toISOString();
      db.run(
        `INSERT INTO providerConnections(id, provider, authType, name, priority, isActive, data, createdAt, updatedAt)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ["stale-conn-1", "openai", "apikey", "stale-conn", 1, 1, JSON.stringify({ apiKey: foreignSealed }), now, now]
      );

      setVaultMasterKey("machine-new");
      const loaded = await connRepo.getProviderConnectionById("stale-conn-1");

      expect(loaded.apiKey).toBeNull();
      expect(loaded.needsReauth).toBe(true);
      expect(loaded.testStatus).toBe("needs_reauth");
      expect(loaded.isActive).toBe(false);

      await new Promise((r) => setTimeout(r, 100));
      expect(warnSpy).toHaveBeenCalledTimes(1);

      const reloaded = await connRepo.getProviderConnectionById("stale-conn-1");
      expect(reloaded.needsReauth).toBe(true);
      expect(reloaded.testStatus).toBe("needs_reauth");
      expect(reloaded.isActive).toBe(false);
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

  it("hardens DB directory and file permissions (0700 dirs, 0600 files on POSIX)", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const { hardenDirPermissions, hardenDbFilePermissions, withPrivateUmask } = await import("../../src/lib/db/paths.js");
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-vault-perms-"));
    const dbFile = path.join(tempDir, "data.sqlite");
    fs.writeFileSync(dbFile, "test");
    fs.writeFileSync(`${dbFile}-wal`, "wal");

    try {
      hardenDirPermissions(tempDir);
      hardenDbFilePermissions(dbFile);
      const beforeUmask = process.umask();
      const umaskInside = withPrivateUmask(() => process.umask());
      expect(process.umask()).toBe(beforeUmask);
      if (process.platform !== "win32" && process.env.NEXT_PHASE !== "phase-production-build") {
        expect(umaskInside & 0o077).toBe(0o077);
      }

      let asyncThrew = false;
      try {
        withPrivateUmask(async () => "async-not-allowed");
      } catch (err) {
        asyncThrew = err instanceof TypeError;
      }
      expect(asyncThrew).toBe(true);

      let thenableThrew = false;
      try {
        withPrivateUmask(() => ({ then() {} }));
      } catch (err) {
        thenableThrew = err instanceof TypeError;
      }
      expect(thenableThrew).toBe(true);
      expect(process.umask()).toBe(beforeUmask);
      if (process.platform !== "win32") {
        expect(fs.statSync(tempDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(dbFile).mode & 0o777).toBe(0o600);
        expect(fs.statSync(`${dbFile}-wal`).mode & 0o777).toBe(0o600);
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("migration 004 decrypts valid credentials, keeps partial successes, quarantines failures, and sets vaultPlaintextMigrated status", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const crypto = await import("node:crypto");
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-mig004-"));

    let db = null;
    try {
      const { createNodeSqliteAdapter } = await import("../../src/lib/db/adapters/nodeSqliteAdapter.js");
      const { runMigrationOnce } = await import("../../src/lib/db/migrate.js");
      const { UNSEAL_ERROR_MSG } = await import("../../src/lib/vault/credentialVault.js");
      const { decryptVaultSecretsToPlaintext } = await import("../../src/lib/db/migrations/004-decrypt-vault-plaintext.js");
      const dbFile = path.join(tempDir, "mig004.sqlite");
      db = await createNodeSqliteAdapter(dbFile);
      await runMigrationOnce(db);

      expect(db.get(`SELECT value FROM _meta WHERE key = 'vaultPlaintextMigrated'`).value).toBe("1");

      setVaultMasterKey("local-mig-key");
      const okApiKey = sealCredential("sk-local-ok");
      const whitespaceKey = sealCredential("   ");

      setVaultMasterKey("foreign-mig-key");
      const foreignRefresh = sealCredential("rtk-foreign-fail");

      // Legacy 3-part AES-GCM KV config encrypted with test node-machine-id
      const encLegacy = (plaintext, salt) => {
        const key = crypto.createHash("sha256").update("test-nmid" + salt).digest();
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
        const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
        return `${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${enc.toString("hex")}`;
      };

      setVaultMasterKey("local-mig-key");
      const oldTs = "2025-01-01T00:00:00.000Z";
      db.run(
        `INSERT INTO providerConnections(id, provider, authType, name, priority, isActive, data, createdAt, updatedAt)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          "mig004-ok",
          "openai",
          "apikey",
          "ok-conn",
          1,
          0,
          JSON.stringify({
            apiKey: okApiKey,
            needsReauth: true,
            testStatus: "needs_reauth",
            lastError: UNSEAL_ERROR_MSG,
          }),
          oldTs,
          oldTs,
        ]
      );
      db.run(
        `INSERT INTO providerConnections(id, provider, authType, name, priority, isActive, data, createdAt, updatedAt)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          "mig004-blank",
          "openai",
          "apikey",
          "blank-cred-conn",
          2,
          0,
          JSON.stringify({
            apiKey: whitespaceKey,
            needsReauth: true,
            testStatus: "needs_reauth",
            lastError: UNSEAL_ERROR_MSG,
          }),
          oldTs,
          oldTs,
        ]
      );
      db.run(
        `INSERT INTO providerConnections(id, provider, authType, name, priority, isActive, data, createdAt, updatedAt)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          "mig004-partial",
          "openai",
          "oauth",
          "partial-conn",
          3,
          1,
          JSON.stringify({
            apiKey: okApiKey,
            refreshToken: foreignRefresh,
          }),
          oldTs,
          oldTs,
        ]
      );
      db.run(
        `INSERT OR REPLACE INTO kv(scope, key, value) VALUES('autoBackup', 'config', ?)`,
        [JSON.stringify({ tgBotToken: encLegacy("12345:tg-ok", "xrouter-backup-token-salt"), ghToken: "ghp_already_plain" })]
      );
      db.run(
        `INSERT OR REPLACE INTO kv(scope, key, value) VALUES('connection', 'config', ?)`,
        [JSON.stringify({ telegram: { botToken: encLegacy("67890:conn-ok", "xrouter-connection-token-salt") } })]
      );

      const summary = decryptVaultSecretsToPlaintext(db);
      expect(summary.decryptedConnections).toBe(2);
      expect(summary.failedConnections).toBe(1);
      expect(summary.decryptedKvConfigs).toBe(2);

      // 1) Full decrypt reactivates quarantine & bumps updatedAt
      const rowOk = db.get(`SELECT isActive, data, updatedAt FROM providerConnections WHERE id = 'mig004-ok'`);
      const dataOk = JSON.parse(rowOk.data);
      expect(rowOk.isActive).toBe(1);
      expect(rowOk.updatedAt === oldTs).toBe(false);
      expect(dataOk.apiKey).toBe("sk-local-ok");
      expect(dataOk.needsReauth).toBeUndefined();
      expect(dataOk.lastError).toBeNull();
      expect(dataOk.testStatus).toBe("unknown");

      // 2) Blank/whitespace credential clears stale lock message without blindly reactivating
      const rowBlank = db.get(`SELECT isActive, data FROM providerConnections WHERE id = 'mig004-blank'`);
      expect(rowBlank.isActive).toBe(0);
      expect(JSON.parse(rowBlank.data).apiKey).toBe("   ");

      // 3) Partial failure keeps decrypted apiKey & quarantines the row
      const rowPartial = db.get(`SELECT isActive, data, updatedAt FROM providerConnections WHERE id = 'mig004-partial'`);
      const dataPartial = JSON.parse(rowPartial.data);
      expect(rowPartial.isActive).toBe(0);
      expect(rowPartial.updatedAt === oldTs).toBe(false);
      expect(dataPartial.apiKey).toBe("sk-local-ok");
      expect(dataPartial.refreshToken).toBe(foreignRefresh);
      expect(dataPartial.needsReauth).toBe(true);
      expect(dataPartial.testStatus).toBe("needs_reauth");

      // 4) Re-running runMigrationOnce on fresh adapter marks partial once & stops scanning quarantined rows
      db.close();
      db = await createNodeSqliteAdapter(dbFile);
      db.run(`UPDATE _meta SET value = '0' WHERE key = 'vaultPlaintextMigrated'`);
      await runMigrationOnce(db);
      expect(db.get(`SELECT value FROM _meta WHERE key = 'vaultPlaintextMigrated'`).value).toBe("partial");

      // On next boot, unquarantined query skips already-quarantined partial row cleanly
      db.close();
      db = await createNodeSqliteAdapter(dbFile);
      await runMigrationOnce(db);
      expect(db.get(`SELECT value FROM _meta WHERE key = 'vaultPlaintextMigrated'`).value).toBe("partial");

      // 5) KV autoBackup & connection decrypted to plaintext
      const ab = JSON.parse(db.get(`SELECT value FROM kv WHERE scope = 'autoBackup' AND key = 'config'`).value);
      expect(ab.tgBotToken).toBe("12345:tg-ok");
      expect(ab.ghToken).toBe("ghp_already_plain");
      const connCfg = JSON.parse(db.get(`SELECT value FROM kv WHERE scope = 'connection' AND key = 'config'`).value);
      expect(connCfg.telegram.botToken).toBe("67890:conn-ok");

      // 6) SQL write error inside migration rolls back atomically via adapter.transaction
      db.close();
      const rollbackDbFile = path.join(tempDir, "rollback.sqlite");
      db = await createNodeSqliteAdapter(rollbackDbFile);
      await runMigrationOnce(db);
      db.run(
        `INSERT INTO providerConnections(id, provider, authType, name, priority, isActive, data, createdAt, updatedAt)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ["rb-conn", "openai", "apikey", "rb", 1, 1, JSON.stringify({ apiKey: okApiKey }), oldTs, oldTs]
      );
      db.run(
        `INSERT OR REPLACE INTO kv(scope, key, value) VALUES('autoBackup', 'config', ?)`,
        [JSON.stringify({ tgBotToken: encLegacy("12345:tg-rb", "xrouter-backup-token-salt") })]
      );
      db.exec(`CREATE TRIGGER abort_kv_mig BEFORE UPDATE ON kv BEGIN SELECT RAISE(ABORT, 'disk full sim'); END;`);
      db.run(`UPDATE _meta SET value = '0' WHERE key = 'vaultPlaintextMigrated'`);
      db.close();

      db = await createNodeSqliteAdapter(rollbackDbFile);
      await runMigrationOnce(db);
      // Transaction rolled back: connection remains sealed enc:v1 and flag remains '0'
      const rbConn = JSON.parse(db.get(`SELECT data FROM providerConnections WHERE id = 'rb-conn'`).data);
      expect(rbConn.apiKey).toBe(okApiKey);
      expect(db.get(`SELECT value FROM _meta WHERE key = 'vaultPlaintextMigrated'`).value).toBe("0");

      // 7) Upgrading schemaVersion 3 -> 4 executes plaintext pass ONCE (no duplicate scan in step 4)
      db.close();
      const singlePassDbFile = path.join(tempDir, "single-pass.sqlite");
      db = await createNodeSqliteAdapter(singlePassDbFile);
      await runMigrationOnce(db);
      db.run(
        `INSERT INTO providerConnections(id, provider, authType, name, priority, isActive, data, createdAt, updatedAt)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ["sp-conn", "openai", "apikey", "sp", 1, 1, JSON.stringify({ apiKey: okApiKey }), oldTs, oldTs]
      );
      db.run(`UPDATE _meta SET value = '3' WHERE key = 'schemaVersion'`);
      db.run(`DELETE FROM _meta WHERE key = 'vaultPlaintextMigrated'`);
      db.close();

      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      db = await createNodeSqliteAdapter(singlePassDbFile);
      await runMigrationOnce(db);
      const passLogs = logSpy.calls
        ? logSpy.calls.filter((args) => String(args[0] || "").includes("[DB][migrate] plaintext pass:"))
        : logSpy.mock.calls.filter((args) => String(args[0] || "").includes("[DB][migrate] plaintext pass:"));
      expect(passLogs).toHaveLength(1);
      expect(db.get(`SELECT value FROM _meta WHERE key = 'vaultPlaintextMigrated'`).value).toBe("1");
      const spConn = JSON.parse(db.get(`SELECT data FROM providerConnections WHERE id = 'sp-conn'`).data);
      expect(spConn.apiKey).toBe("sk-local-ok");
    } finally {
      try { db?.close?.(); } catch {}
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  });

  it("preserves unreadable enc:v1 ciphertext during updateProviderConnection metadata edits and cleanupProviderConnections", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-preserve-sealed-"));

    try {
      const { getAdapter, closeDb } = await import("../../src/lib/db/driver.js");
      const connRepo = await import("../../src/lib/db/repos/connectionsRepo.js");
      const db = await getAdapter();

      setVaultMasterKey("foreign-box-key");
      const foreignSealedApi = sealCredential("sk-foreign-keep-me");
      const foreignSealedRefresh = sealCredential("rtk-foreign-keep-me");

      setVaultMasterKey("local-box-key");
      const now = new Date().toISOString();
      db.run(
        `INSERT INTO providerConnections(id, provider, authType, name, priority, isActive, data, createdAt, updatedAt)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          "preserve-sealed-1",
          "openai",
          "oauth",
          "orig-name",
          1,
          0,
          JSON.stringify({
            apiKey: foreignSealedApi,
            refreshToken: foreignSealedRefresh,
            needsReauth: true,
            testStatus: "needs_reauth",
          }),
          now,
          now,
        ]
      );

      // Renaming, re-prioritizing, or passing undefined credentials must NOT overwrite ciphertext with null
      await connRepo.updateProviderConnection("preserve-sealed-1", {
        name: "renamed-conn",
        displayName: "Renamed Conn",
        priority: 9,
        apiKey: undefined,
      });

      let row = db.get(`SELECT name, priority, data FROM providerConnections WHERE id = 'preserve-sealed-1'`);
      let data = JSON.parse(row.data);
      expect(row.name).toBe("renamed-conn");
      expect(data.displayName).toBe("Renamed Conn");
      expect(data.apiKey).toBe(foreignSealedApi);
      expect(data.refreshToken).toBe(foreignSealedRefresh);

      // cleanupProviderConnections must also leave sealed credentials intact
      await connRepo.cleanupProviderConnections();
      row = db.get(`SELECT data FROM providerConnections WHERE id = 'preserve-sealed-1'`);
      data = JSON.parse(row.data);
      expect(data.apiKey).toBe(foreignSealedApi);
      expect(data.refreshToken).toBe(foreignSealedRefresh);

      // Explicit replacement overwrites with plaintext cleanly
      await connRepo.updateProviderConnection("preserve-sealed-1", {
        apiKey: "sk-new-replacement",
        needsReauth: false,
        testStatus: "active",
        isActive: true,
      });
      row = db.get(`SELECT isActive, data FROM providerConnections WHERE id = 'preserve-sealed-1'`);
      data = JSON.parse(row.data);
      expect(row.isActive).toBe(1);
      expect(data.apiKey).toBe("sk-new-replacement");
      expect(data.refreshToken).toBe(foreignSealedRefresh);

      await closeDb();
    } finally {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
  });

  it("invalidates route snapshot cache and normalizes legacy autoBackup secrets in importDb and importDbProgressive", async () => {
    const crypto = await import("node:crypto");
    const dbMod = await import("../../src/lib/db/index.js");
    const connRepo = await import("../../src/lib/db/repos/connectionsRepo.js");
    const autoBackupRepo = await import("../../src/lib/db/repos/autoBackupRepo.js");
    const { getAdapter } = await import("../../src/lib/db/driver.js");

    const encLegacyBackup = (plaintext) => {
      const key = crypto.createHash("sha256").update("test-nmidxrouter-backup-token-salt").digest();
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      return `${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${enc.toString("hex")}`;
    };

    const db = await getAdapter();
    const created = await connRepo.createProviderConnection({
      provider: "openai",
      authType: "apikey",
      name: "pre-import-snap",
      apiKey: "sk-pre-import",
    });

    // Warm snapshot cache before importDb
    const warmBefore = await connRepo.getRouteSnapshot();
    expect(warmBefore.byProvider.get("openai")?.some((c) => c.id === created.id)).toBe(true);

    const tgPlain = "123456:tg-import-secret";
    const ghPlain = "ghp_importSecretToken";
    const encTg = encLegacyBackup(tgPlain);
    const encGh = encLegacyBackup(ghPlain);

    await dbMod.importDb({
      providerConnections: [
        {
          id: "post-import-1",
          provider: "anthropic",
          authType: "apikey",
          name: "post-import",
          apiKey: "sk-post-import",
          isActive: true,
        },
      ],
      autoBackup: {
        config: {
          enabled: true,
          channel: "telegram",
          tgBotToken: encTg,
          ghToken: encGh,
        },
      },
    });

    // Snapshot cache must reflect newly imported connections immediately
    const snapAfterImportDb = await connRepo.getRouteSnapshot();
    expect(snapAfterImportDb.byProvider.get("openai")).toBeUndefined();
    expect(snapAfterImportDb.byProvider.get("anthropic")?.map((c) => c.id)).toEqual(["post-import-1"]);

    // Stored autoBackup KV config must be normalized to plaintext
    const abAfterImportDb = JSON.parse(
      db.get(`SELECT value FROM kv WHERE scope = 'autoBackup' AND key = 'config'`).value
    );
    expect(abAfterImportDb.tgBotToken).toBe(tgPlain);
    expect(abAfterImportDb.ghToken).toBe(ghPlain);
    const loadedAb = await autoBackupRepo.getAutoBackupConfig();
    expect(loadedAb.tgBotToken).toBe(tgPlain);
    expect(loadedAb.ghToken).toBe(ghPlain);

    // Warm snapshot again, then test importDbProgressive
    const tgProg = "999888:tg-progressive";
    const ghProg = "ghp_progressiveSecret";
    await dbMod.importDbProgressive({
      providerConnections: [
        {
          id: "post-prog-2",
          provider: "gemini",
          authType: "apikey",
          name: "post-prog",
          apiKey: "sk-post-prog",
          isActive: true,
        },
      ],
      autoBackup: {
        config: {
          enabled: false,
          channel: "github",
          tgBotToken: encLegacyBackup(tgProg),
          ghToken: encLegacyBackup(ghProg),
        },
      },
    });

    const snapAfterProg = await connRepo.getRouteSnapshot();
    expect(snapAfterProg.byProvider.get("anthropic")).toBeUndefined();
    expect(snapAfterProg.byProvider.get("gemini")?.map((c) => c.id)).toEqual(["post-prog-2"]);

    const abAfterProg = JSON.parse(
      db.get(`SELECT value FROM kv WHERE scope = 'autoBackup' AND key = 'config'`).value
    );
    expect(abAfterProg.tgBotToken).toBe(tgProg);
    expect(abAfterProg.ghToken).toBe(ghProg);

    // Direct exportDb() warns when autoBackup.config holds an unrecoverable encrypted secret
    const foreignHex = `${"0".repeat(24)}:${"1".repeat(32)}:cafebabe`;
    db.run(
      `INSERT OR REPLACE INTO kv(scope, key, value) VALUES('autoBackup', 'config', ?)`,
      [JSON.stringify({ enabled: true, channel: "github", tgBotToken: "", ghToken: foreignHex })]
    );
    const exportWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const exported = await dbMod.exportDb(["autoBackup"]);
    expect(exported.autoBackup.config.ghToken).toBe(foreignHex);
    const warnCalls = exportWarnSpy.calls
      ? exportWarnSpy.calls.map((args) => String(args[0] || ""))
      : exportWarnSpy.mock.calls.map((args) => String(args[0] || ""));
    expect(warnCalls.some((msg) => msg.includes("exported autoBackup field(s) [ghToken]") && !msg.includes(foreignHex))).toBe(true);
  });
});
