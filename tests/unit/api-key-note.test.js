import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_KEY_NAME_MAX_LENGTH, API_KEY_NOTE_MAX_LENGTH } from "@/shared/constants/apiKeys.js";

const tempDirs = [];
const prevDataDir = process.env.DATA_DIR;

function mkTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-key-note-"));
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

describe("API key note: additive schema migration, CRUD, and validation", () => {
  it("adds note column on upgrade while preserving existing rows and triggering schema backup", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const dir = mkTempDir();
    const dbDir = path.join(dir, "db");
    fs.mkdirSync(dbDir, { recursive: true });
    const dbPath = path.join(dbDir, "data.sqlite");

    // Simulate a pre-note schema (v18 without note column)
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE _meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO _meta (key, value) VALUES ('schemaVersion', '4'), ('backupSchemaVersion', '18'), ('vaultPlaintextMigrated', '1');
      CREATE TABLE apiKeys (
        id TEXT PRIMARY KEY,
        key TEXT UNIQUE NOT NULL,
        name TEXT,
        machineId TEXT,
        isActive INTEGER DEFAULT 1,
        createdAt TEXT NOT NULL,
        tokenLimit INTEGER DEFAULT 0,
        usedTokens INTEGER DEFAULT 0,
        resetInterval TEXT DEFAULT 'never',
        lastResetAt TEXT,
        allowedModels TEXT DEFAULT '*',
        rpmLimit INTEGER DEFAULT 0,
        tpmLimit INTEGER DEFAULT 0,
        ipWhitelist TEXT DEFAULT '',
        expiresAt TEXT,
        systemPrompt TEXT DEFAULT '',
        permissions TEXT DEFAULT '',
        createdBy TEXT DEFAULT ''
      );
      INSERT INTO apiKeys (id, key, name, machineId, isActive, createdAt)
      VALUES ('k-legacy', 'sk-legacy-1234', 'Legacy Key', 'm1', 1, '2026-12-01T00:00:00.000Z');
    `);
    raw.close();

    vi.resetModules();
    const { getAdapter } = await import("@/lib/db/driver.js");
    const adapter = await getAdapter();
    const { SCHEMA_VERSION } = await import("@/lib/db/schema.js");
    const cols = adapter.all(`PRAGMA table_info(apiKeys)`).map((c) => c.name);
    expect(cols).toContain("note");

    const { getApiKeyById, updateApiKey } = await import("@/lib/db/repos/apiKeysRepo.js");
    const legacy = await getApiKeyById("k-legacy");
    expect(legacy).toMatchObject({ id: "k-legacy", name: "Legacy Key", note: null, isActive: true });

    const backups = fs.readdirSync(path.join(dir, "db", "backups"));
    expect(backups.some((d) => d.startsWith(`schema-18-to-${SCHEMA_VERSION}`))).toBe(true);

    const updated = await updateApiKey("k-legacy", { name: "Renamed", note: "Production webhook key" });
    expect(updated).toMatchObject({ name: "Renamed", note: "Production webhook key" });
  });

  it("round-trips note through exportDb and importDb and validates PUT /api/keys/[id]", async () => {
    mkTempDir();
    vi.resetModules();
    const { createApiKey, getApiKeyById } = await import("@/lib/db/repos/apiKeysRepo.js");
    const { exportDb, importDb } = await import("@/lib/db/index.js");

    const created = await createApiKey("Key One", "m1", { note: "Initial note" });
    expect(created.note).toBe("Initial note");

    const exported = await exportDb({ sections: ["apiKeys"] });
    expect(exported.apiKeys[0].note).toBe("Initial note");

    // Re-importing a backup missing `note` preserves the existing note.
    const { note: _omitted, ...withoutNote } = exported.apiKeys[0];
    await importDb({ apiKeys: [withoutNote] });
    expect((await getApiKeyById(created.id)).note).toBe("Initial note");

    vi.doMock("@/lib/auth/dashboardPermissions", () => ({
      getSessionContext: async () => ({ session: { role: "admin" }, permissions: {} }),
      DEFAULT_PERMISSIONS: {},
    }));
    vi.doMock("@/lib/auth/sessionVersions", () => ({ bumpVersion: vi.fn() }));
    vi.doMock("@/lib/auth/auditLog", () => ({ audit: vi.fn() }));

    const { PUT } = await import("@/app/api/keys/[id]/route.js");
    const put = (payload) => PUT(
      new Request(`http://localhost/api/keys/${created.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
      { params: Promise.resolve({ id: created.id }) }
    );

    expect((await put({ note: 123 })).status).toBe(400);
    expect((await put({ note: "x".repeat(API_KEY_NOTE_MAX_LENGTH + 1) })).status).toBe(400);
    expect((await put({ name: "y".repeat(API_KEY_NAME_MAX_LENGTH + 1) })).status).toBe(400);

    const okRes = await put({ name: "Key Renamed", note: "  Used by billing cron  " });
    expect(okRes.status).toBe(200);
    expect((await okRes.json()).key).toMatchObject({ name: "Key Renamed", note: "Used by billing cron" });

    const clearedRes = await put({ note: "   " });
    expect(clearedRes.status).toBe(200);
    expect((await clearedRes.json()).key.note).toBeNull();
  });

  it("validates and persists note on POST /api/keys", async () => {
    mkTempDir();
    vi.resetModules();

    vi.doMock("@/lib/auth/dashboardPermissions", () => ({
      getSessionContext: async () => ({ session: { role: "admin" }, permissions: {} }),
      DEFAULT_PERMISSIONS: {},
    }));
    vi.doMock("@/shared/utils/machineId", () => ({
      getConsistentMachineId: async () => "m1",
    }));

    const { POST } = await import("@/app/api/keys/route.js");
    const post = (payload) => POST(
      new Request("http://localhost/api/keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      })
    );

    expect((await post({ name: "Bad Note Type", note: 123 })).status).toBe(400);
    expect((await post({ name: "Long Note", note: "x".repeat(API_KEY_NOTE_MAX_LENGTH + 1) })).status).toBe(400);

    const trimmedRes = await post({ name: "With Note", note: "  CI deploy token  " });
    expect(trimmedRes.status).toBe(201);
    const trimmedJson = await trimmedRes.json();
    expect(trimmedJson.note).toBe("CI deploy token");

    const blankRes = await post({ name: "Blank Note", note: "   " });
    expect(blankRes.status).toBe(201);
    expect((await blankRes.json()).note).toBeNull();

    const omittedRes = await post({ name: "No Note" });
    expect(omittedRes.status).toBe(201);
    expect((await omittedRes.json()).note).toBeNull();
  });
});
