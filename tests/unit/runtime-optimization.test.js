import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

const root = path.resolve(__dirname, "../..");

describe("Phase 1 & 2 Node.js runtime optimizations", () => {
  describe("custom-server.js getGuardModule() caching & single hook registration", () => {
    it("registers ESM auth-guard hooks once and only clears promise on failure", () => {
      const serverSrc = fs.readFileSync(path.join(root, "custom-server.js"), "utf8");
      const guardBlockStart = serverSrc.indexOf("function ensureAuthGuardHooksRegistered()");
      const guardBlockEnd = serverSrc.indexOf("const REPO_SEARCH_DIRS", 0) > -1
        ? serverSrc.indexOf("// Phase 3 Hybrid", guardBlockStart)
        : serverSrc.indexOf("const GUARD_SKIP", guardBlockStart);
      const guardBlock = serverSrc.slice(guardBlockStart, guardBlockEnd);

      expect(guardBlock).toContain("guardHooksRegistered");
      expect(guardBlock).toContain("if (!guardHooksRegistered)");
      expect(guardBlock).toContain("if (!mod && guardModulePromise === pending) guardModulePromise = null");
      expect(guardBlock).not.toContain("pending.finally(");
    });

    it("guards malformed cookie encoding without throwing", () => {
      const serverSrc = fs.readFileSync(path.join(root, "custom-server.js"), "utf8");
      const toGuardStart = serverSrc.indexOf("function toGuardRequest(req)");
      const toGuardEnd = serverSrc.indexOf("async function runAuthGuard", toGuardStart);
      const toGuardBlock = serverSrc.slice(toGuardStart, toGuardEnd);

      expect(toGuardBlock).toContain("if (!rawCookies) return undefined;");
      expect(toGuardBlock).toMatch(/decodeURIComponent\([\s\S]{0,120}catch\s*\{/);
    });
  });

  describe("SQLite settings & unconstrained API key validation cache", () => {
    const originalDataDir = process.env.DATA_DIR;
    let tempDir;
    let sqliteDb;

    beforeAll(async () => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-runtime-opt-"));
      process.env.DATA_DIR = tempDir;
      vi.resetModules();
      sqliteDb = await import("@/lib/db/index.js");
      await sqliteDb.initDb();
    });

    afterAll(async () => {
      try {
        const driverMod = await import("@/lib/db/driver.js");
        await driverMod.closeDb();
      } catch {}
      if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
      if (originalDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = originalDataDir;
    });

    it("caches getSettings() in memory within TTL and invalidates on updateSettings() / invalidateSettingsCache()", async () => {
      await sqliteDb.updateSettings({ cloudEnabled: true, rtkEnabled: false });
      const s1 = await sqliteDb.getSettings();
      expect(s1.cloudEnabled).toBe(true);
      expect(s1.rtkEnabled).toBe(false);

      // Caller mutating top-level returned object must not pollute cached snapshot
      s1.cloudEnabled = false;
      const s2 = await sqliteDb.getSettings();
      expect(s2.cloudEnabled).toBe(true);

      // Direct out-of-band DB update stays cached until invalidated or TTL expires
      const { getAdapter } = await import("@/lib/db/driver.js");
      const db = await getAdapter();
      const row = db.get("SELECT data FROM settings WHERE id = 1");
      const raw = JSON.parse(row.data);
      raw.rtkEnabled = true;
      db.run("UPDATE settings SET data = ? WHERE id = 1", [JSON.stringify(raw)]);

      const stillCached = await sqliteDb.getSettings();
      expect(stillCached.rtkEnabled).toBe(false);

      sqliteDb.invalidateSettingsCache();
      const refreshed = await sqliteDb.getSettings();
      expect(refreshed.rtkEnabled).toBe(true);

      await sqliteDb.updateSettings({ rtkEnabled: false });
      const afterUpdate = await sqliteDb.getSettings();
      expect(afterUpdate.rtkEnabled).toBe(false);
    });

    it("caches unconstrained validateApiKey(key) and invalidates on updateApiKey / deleteApiKey", async () => {
      const created = await sqliteDb.createApiKey("guard-cache-key", "machine-opt-1");
      expect(await sqliteDb.validateApiKey(created.key)).toBe(true);

      // Direct DB disable stays cached for unconstrained check until mutation invalidates
      const { getAdapter } = await import("@/lib/db/driver.js");
      const db = await getAdapter();
      db.run("UPDATE apiKeys SET isActive = 0 WHERE id = ?", [created.id]);
      expect(await sqliteDb.validateApiKey(created.key)).toBe(true);

      // Model-scoped / IP-scoped checks bypass guard cache and read live state
      expect(await sqliteDb.validateApiKey(created.key, "openai/gpt-4o", "127.0.0.1")).toBe("KEY_DISABLED");

      // Normal repo mutation immediately clears guard cache
      await sqliteDb.updateApiKey(created.id, { isActive: false });
      expect(await sqliteDb.validateApiKey(created.key)).toBe("KEY_DISABLED");

      await sqliteDb.updateApiKey(created.id, { isActive: true });
      expect(await sqliteDb.validateApiKey(created.key)).toBe(true);

      expect(await sqliteDb.deleteApiKey(created.id)).toBe(true);
      expect(await sqliteDb.validateApiKey(created.key)).toBe(false);
    });

    it("excludes keys with ipWhitelist from 1-arg guard cache and invalidates cache on ACL updates", async () => {
      const abuseRepo = await import("@/lib/db/repos/abuseRepo.js");
      const { getAdapter } = await import("@/lib/db/driver.js");
      const db = await getAdapter();

      // Keys with ipWhitelist must never enter unconstrained guard cache
      const ipKey = await sqliteDb.createApiKey("ip-guarded-key", "machine-opt-ip", {
        ipWhitelist: "10.0.0.1",
      });
      expect(await sqliteDb.validateApiKey(ipKey.key)).toBe(true);
      db.run("UPDATE apiKeys SET isActive = 0 WHERE id = ?", [ipKey.id]);
      expect(await sqliteDb.validateApiKey(ipKey.key)).toBe("KEY_DISABLED");

      // ACL changes via abuseRepo must invalidate cached 1-arg validation immediately
      const cleanKey = await sqliteDb.createApiKey("acl-cached-key", "machine-opt-acl");
      expect(await sqliteDb.validateApiKey(cleanKey.key)).toBe(true);
      expect(globalThis.__xrouterApiKeyGuardCache.has(cleanKey.key)).toBe(true);

      await abuseRepo.setKeyAcl(cleanKey.id, { deniedModels: "openai/*" });
      expect(globalThis.__xrouterApiKeyGuardCache.has(cleanKey.key)).toBe(false);

      await abuseRepo.deleteKeyAcl(cleanKey.id);
      expect(await sqliteDb.validateApiKey(cleanKey.key)).toBe(true);
      expect(globalThis.__xrouterApiKeyGuardCache.has(cleanKey.key)).toBe(true);
      await abuseRepo.setKeyAcl(cleanKey.id, { allowedProviders: "codex" });
      expect(globalThis.__xrouterApiKeyGuardCache.has(cleanKey.key)).toBe(false);
    });
  });

  describe("open-sse/executors lazy instantiation & WAL checkpoint tuning", () => {
    it("shares canonical executor instances across 0-arg aliases and keeps parameterized variants distinct", async () => {
      const execMod = await import("../../open-sse/executors/index.js");

      expect(execMod.hasSpecializedExecutor("cursor")).toBe(true);
      expect(execMod.hasSpecializedExecutor("cu")).toBe(true);
      expect(execMod.hasSpecializedExecutor("__proto__")).toBe(false);
      expect(execMod.hasSpecializedExecutor("nonexistent-provider-xyz")).toBe(false);

      expect(execMod.getExecutor("cursor")).toBe(execMod.getExecutor("cu"));
      expect(execMod.getExecutor("jetbrains")).toBe(execMod.getExecutor("jb"));
      expect(execMod.getExecutor("qoder")).not.toBe(execMod.getExecutor("qoder-cn"));
      expect(execMod.getExecutor("zcode")).not.toBe(execMod.getExecutor("glm"));
      const [c1, c2] = await Promise.all([
        execMod.getExecutorAsync("cursor"),
        execMod.getExecutorAsync("cu"),
      ]);
      expect(c1).toBe(c2);
      expect(c1).toBe(execMod.getExecutor("cursor"));
    });

    it("uses 5m PASSIVE checkpoints on timers while keeping TRUNCATE on shutdown/explicit checkpoint()", () => {
      for (const adapterRel of [
        "src/lib/db/adapters/nodeSqliteAdapter.js",
        "src/lib/db/adapters/betterSqliteAdapter.js",
      ]) {
        const src = fs.readFileSync(path.join(root, adapterRel), "utf8");
        expect(src).toContain("5 * 60 * 1000");
        expect(src).toContain("wal_checkpoint(PASSIVE)");
        expect(src).toContain("wal_checkpoint(TRUNCATE)");
      }
    });

    it("skips pending flush timer when console log emitter has no subscribers and trims in-place", async () => {
      const logMod = await import("@/lib/consoleLogBuffer.js");
      const src = fs.readFileSync(path.join(root, "src/lib/consoleLogBuffer.js"), "utf8");
      expect(src).toContain('state.emitter.listenerCount("lines") === 0');
      expect(src).toContain("state.logs.splice(");
      expect(typeof logMod.initConsoleLogCapture).toBe("function");
    });

    it("caps kiloTlsClient sessions at 16, closes retired 429 sessions after stream drain, and sweeps idle TTL", async () => {
      const prevWreq = globalThis.__xrouter_wreq__;
      const closedIds = [];
      let nextId = 0;
      globalThis.__xrouter_wreq__ = {
        async createSession() {
          const id = ++nextId;
          return {
            id,
            async fetch(url) {
              const status = String(url).includes("rate-limit") ? 429 : 200;
              return new Response(`ok-${id}`, { status });
            },
            close() {
              closedIds.push(id);
            },
          };
        },
      };

      try {
        vi.resetModules();
        const kiloMod = await import("../../open-sse/services/kiloTlsClient.js");
        kiloMod.__test__.clearAllSessions();
        closedIds.length = 0;
        expect(kiloMod.__test__.MAX_TLS_SESSIONS).toBe(16);

        // Fill past 16 proxies and verify LRU cap closes evicted sessions
        for (let i = 0; i < 18; i++) {
          const r = await kiloMod.kiloTlsFetch("https://api.kilo.ai/v1/chat/completions", {}, {
            proxy: `http://127.0.0.1:${8000 + i}`,
          });
          await r.text();
        }
        expect(kiloMod.__test__.getSessionCacheSize()).toBe(16);
        expect(closedIds.length).toBeGreaterThanOrEqual(2);

        // 429 response on cached proxy retires session and closes native handle once body drains
        const closedBefore429 = closedIds.length;
        const r429 = await kiloMod.kiloTlsFetch("https://api.kilo.ai/rate-limit", {}, {
          proxy: "http://127.0.0.1:8017",
        });
        expect(r429.status).toBe(429);
        expect(closedIds.length).toBe(closedBefore429); // Still reading body: must not close yet
        await r429.text();
        await Promise.resolve();
        expect(closedIds.length).toBe(closedBefore429 + 1);
        expect(kiloMod.__test__.getSessionCacheSize()).toBe(15);

        // Idle TTL sweep closes remaining cached sessions and clears timer
        const swept = kiloMod.__test__.sweepIdleTlsSessions(
          Date.now() + kiloMod.__test__.SESSION_IDLE_TTL_MS + 1000
        );
        expect(swept).toBe(15);
        expect(kiloMod.__test__.getSessionCacheSize()).toBe(0);
      } finally {
        if (prevWreq === undefined) delete globalThis.__xrouter_wreq__;
        else globalThis.__xrouter_wreq__ = prevWreq;
      }
    });

    it("unifies opencodeTlsClient, zcodeTlsClient, and VeniceExecutor on bounded wreqSessionPool with .close() cleanup and idle TTL", async () => {
      const prevWreq = globalThis.__xrouter_wreq__;
      const closedIds = [];
      let nextId = 0;
      globalThis.__xrouter_wreq__ = {
        async createSession() {
          const id = ++nextId;
          return {
            id,
            async fetch(url) {
              if (String(url).includes("client_attestation/mint")) {
                return new Response(
                  JSON.stringify({ tokens: ["tok-1", "tok-2"], expiresAt: Math.floor(Date.now() / 1000) + 300 }),
                  { status: 200, headers: { "Content-Type": "application/json" } }
                );
              }
              if (String(url).includes("venice.ai/api/inference/chat")) {
                return new Response(JSON.stringify({ kind: "content", content: "ok" }) + "\n", { status: 200 });
              }
              const status = String(url).includes("rate-limit") ? 429 : 200;
              return new Response(`ok-${id}`, { status });
            },
            close() {
              closedIds.push(id);
            },
          };
        },
      };

      try {
        vi.resetModules();
        const opencodeMod = await import("../../open-sse/services/opencodeTlsClient.js");
        const zcodeMod = await import("../../open-sse/services/zcodeTlsClient.js");
        const veniceMod = await import("../../open-sse/executors/venice.js");

        opencodeMod.__test__.clearAllSessions();
        zcodeMod.__test__.resetZcodeTlsSession();
        veniceMod.__test__.clearAllSessions();
        closedIds.length = 0;

        // 1. OpenCode & ZCode bounded cap=16, 429 retire+close after body drain, and idle TTL sweep
        for (const [mod, fetchFn] of [
          [opencodeMod, opencodeMod.opencodeTlsFetch],
          [zcodeMod, zcodeMod.zcodeTlsFetch],
        ]) {
          expect(mod.__test__.MAX_TLS_SESSIONS).toBe(16);
          for (let i = 0; i < 17; i++) {
            const r = await fetchFn("https://example.test/v1/chat", {}, { proxy: `http://127.0.0.1:${9000 + i}` });
            await r.text();
          }
          expect(mod.__test__.getSessionCacheSize()).toBe(16);

          const before429 = closedIds.length;
          const r429 = await fetchFn("https://example.test/rate-limit", {}, { proxy: "http://127.0.0.1:9016" });
          expect(r429.status).toBe(429);
          expect(closedIds.length).toBe(before429);
          await r429.text();
          await Promise.resolve();
          expect(closedIds.length).toBe(before429 + 1);
          expect(mod.__test__.getSessionCacheSize()).toBe(15);

          const sweepFn = mod.__test__.sweepIdleOpencodeTlsSessions || mod.__test__.sweepIdleZcodeTlsSessions;
          const swept = sweepFn(Date.now() + mod.__test__.SESSION_IDLE_TTL_MS + 1000);
          expect(swept).toBe(15);
          expect(mod.__test__.getSessionCacheSize()).toBe(0);
        }

        // 2. VeniceExecutor bounded cap=16, evictSession().close(), and idle TTL sweep
        const venice = new veniceMod.VeniceExecutor();
        expect(veniceMod.__test__.MAX_TLS_SESSIONS).toBe(16);
        for (let i = 0; i < 17; i++) {
          const out = await venice.execute({
            model: "deepseek-v4-1-flash-uncensored",
            body: { messages: [{ role: "user", content: "hi" }] },
            stream: false,
            proxyOptions: { connectionProxyUrl: `http://127.0.0.1:${9500 + i}`, connectionProxyEnabled: true },
          });
          expect(out.response.status).toBe(200);
          await out.response.text();
        }
        expect(veniceMod.__test__.getSessionCacheSize()).toBe(16);
        const beforeEvict = closedIds.length;
        venice.evictSession("http://127.0.0.1:9516");
        await Promise.resolve();
        expect(closedIds.length).toBe(beforeEvict + 1);
        expect(veniceMod.__test__.getSessionCacheSize()).toBe(15);

        const sweptVenice = veniceMod.__test__.sweepIdleVeniceTlsSessions(
          Date.now() + veniceMod.__test__.SESSION_IDLE_TTL_MS + 1000
        );
        expect(sweptVenice).toBe(15);
        expect(veniceMod.__test__.getSessionCacheSize()).toBe(0);
      } finally {
        if (prevWreq === undefined) delete globalThis.__xrouter_wreq__;
        else globalThis.__xrouter_wreq__ = prevWreq;
      }
    });
  });
});
