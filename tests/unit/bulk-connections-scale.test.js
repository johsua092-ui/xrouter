import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register("./helpers/alias-hook.mjs", import.meta.url);
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("Bulk Connections Scale Optimization (10,000+ keys)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-bulk-scale-"));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmpDir;

  // Reset global DB adapter singleton so this test uses its own isolated SQLite file.
  const prevAdapterState = global._dbAdapter;
  global._dbAdapter = { instance: null, initPromise: null, logged: false };

  const {
    bulkCreateProviderConnections,
    bulkUpdateProviderConnections,
    getActiveRefreshableConnections,
    getExistingConnectionNames,
    getProviderConnections,
    getProviderConnectionsPage,
    getProviderConnectionSummary,
    invalidateConnectionSnapshot,
  } = await import("../../src/lib/db/repos/connectionsRepo.js");
  const { closeDb } = await import("../../src/lib/db/driver.js");

  try {
    await t.test("bulkCreateProviderConnections inserts 10,000 keys fast and deduplicates", async () => {
      const totalKeys = 10_000;
      const batch = Array.from({ length: totalKeys }, (_, i) => ({
        name: `Key ${i + 1}`,
        apiKey: `sk-scale-${String(i).padStart(6, "0")}`,
      }));

      const t0 = performance.now();
      const res = await bulkCreateProviderConnections("openai", batch);
      const insertMs = performance.now() - t0;

      assert.equal(res.created.length, totalKeys);
      assert.equal(res.duplicates.length, 0);
      assert.equal(res.failed.length, 0);
      assert.ok(insertMs < 5000, `Expected 10k bulk insert < 5000ms, got ${insertMs.toFixed(1)}ms`);

      // Re-submitting overlapping keys + auto-naming with omitted names
      const resDup = await bulkCreateProviderConnections("openai", [
        { apiKey: "sk-scale-000001" }, // duplicate
        { apiKey: "sk-scale-unique-1" }, // auto-named without collision (case-insensitive)
      ]);
      assert.equal(resDup.duplicates.length, 1);
      assert.equal(resDup.created.length, 1);

      const names = await getExistingConnectionNames(["openai"]);
      assert.equal(names.length, totalKeys + 1);
      assert.ok(names.includes("Key 10001"));
      console.log(`[SCALE] 10,000 insert=${insertMs.toFixed(1)}ms`);
    });

    await t.test("paginated queries & summary stay instant on 10,000+ rows", async () => {
      const tPage = performance.now();
      const page100 = await getProviderConnectionsPage({
        providers: ["openai"],
        page: 100,
        limit: 50,
      });
      const pageMs = performance.now() - tPage;

      assert.equal(page100.connections.length, 50);
      assert.equal(page100.total, 10_001);
      assert.equal(page100.page, 100);
      assert.equal(page100.totalPages, 201);
      assert.equal(page100.connections[0].name, "Key 4951");
      // Secret stripping doesn't apply at repo level, check lazy hydration integrity:
      assert.equal(page100.connections[0].apiKey, "sk-scale-004950");

      const searchPage = await getProviderConnectionsPage({
        providers: ["openai"],
        search: "Key 999",
        page: 1,
        limit: 50,
      });
      assert.ok(searchPage.matchingTotal >= 11);

      const tSum = performance.now();
      const summary = await getProviderConnectionSummary();
      const sumMs = performance.now() - tSum;
      const openaiSum = summary.find((s) => s.provider === "openai" && s.authType === "apikey");
      assert.equal(openaiSum.total, 10_001);

      const sumCached = await getProviderConnectionSummary();
      assert.equal(sumCached.find((s) => s.provider === "openai")?.total, 10_001);

      // Cursor + skipStats infinite scroll verification
      const batch1 = await getProviderConnectionsPage({
        providers: ["openai"],
        page: 1,
        limit: 50,
      });
      assert.equal(batch1.hasMore, true);
      assert.ok(batch1.nextCursor?.id);

      const tCur = performance.now();
      const batch2 = await getProviderConnectionsPage({
        providers: ["openai"],
        limit: 50,
        skipStats: true,
        cursor: batch1.nextCursor,
      });
      const curMs = performance.now() - tCur;
      assert.equal(batch2.connections.length, 50);
      assert.equal(batch2.connections[0].name, "Key 51");
      assert.equal(batch2.stats, undefined);
      assert.equal(batch2.hasMore, true);

      // Per-provider active snapshot cache hit
      const tSnap1 = performance.now();
      const active1 = await getProviderConnections({ provider: "openai", isActive: true });
      const snapMissMs = performance.now() - tSnap1;
      const tSnap2 = performance.now();
      const active2 = await getProviderConnections({ provider: "openai", isActive: true });
      const snapHitMs = performance.now() - tSnap2;
      assert.equal(active1.length, 10_001);
      assert.equal(active2.length, 10_001);

      const refreshable = await getActiveRefreshableConnections();
      assert.equal(refreshable.length, 0);

      console.log(`[SCALE] page100=${pageMs.toFixed(2)}ms cursor=${curMs.toFixed(2)}ms summary=${sumMs.toFixed(2)}ms snapMiss=${snapMissMs.toFixed(1)}ms snapHit=${snapHitMs.toFixed(2)}ms`);
    });

    await t.test("bulkUpdateProviderConnections updates/deletes 10,000+ rows in 1 transaction", async () => {
      const tDisable = performance.now();
      const dis = await bulkUpdateProviderConnections({
        providers: ["openai"],
        action: "setActive",
        isActive: false,
      });
      const disMs = performance.now() - tDisable;
      assert.equal(dis.affected, 10_001);

      const statsDisabled = await getProviderConnectionsPage({
        providers: ["openai"],
        status: "disabled",
        page: 1,
        limit: 10,
      });
      assert.equal(statsDisabled.stats.disabled, 10_001);
      assert.equal(statsDisabled.matchingTotal, 10_001);

      const tProxy = performance.now();
      const px = await bulkUpdateProviderConnections({
        providers: ["openai"],
        action: "setProxyPool",
        proxyPoolId: "pool_fast_1",
      });
      const pxMs = performance.now() - tProxy;
      assert.equal(px.affected, 10_001);

      const p1 = await getProviderConnectionsPage({ providers: ["openai"], page: 1, limit: 1 });
      assert.equal(p1.connections[0].providerSpecificData?.proxyPoolId, "pool_fast_1");

      const tDel = performance.now();
      const del = await bulkUpdateProviderConnections({
        providers: ["openai"],
        action: "delete",
      });
      const delMs = performance.now() - tDel;
      assert.equal(del.affected, 10_001);

      const after = await getProviderConnectionsPage({ providers: ["openai"], page: 1, limit: 50 });
      assert.equal(after.total, 0);
      console.log(`[SCALE] disable10k=${disMs.toFixed(1)}ms proxy10k=${pxMs.toFixed(1)}ms delete10k=${delMs.toFixed(1)}ms`);
    });

    await t.test("planBulkAdd + bulkCreateProviderConnections + sanitizeConnectionResponse end-to-end", async () => {
      const { planBulkAdd } = await import("../../src/shared/utils/bulkAdd.js");
      const { sanitizeConnectionResponse } = await import("../../src/lib/providerNormalization.js");

      const lines = Array.from({ length: 120 }, (_, i) => `PoolKey|sk-http-${i + 1}`);
      const plan = planBulkAdd(lines, []);
      assert.equal(plan.length, 120);
      assert.equal(plan[0].name, "PoolKey 1");

      const created = await bulkCreateProviderConnections("openai", plan);
      assert.equal(created.created.length, 120);

      const page2 = await getProviderConnectionsPage({
        providers: ["openai"],
        search: "PoolKey",
        page: 2,
        limit: 25,
      });
      assert.equal(page2.connections.length, 25);
      assert.equal(page2.matchingTotal, 120);
      assert.equal(page2.totalPages, 5);
      assert.equal(page2.connections[0].name, "PoolKey 26");

      const sanitized = sanitizeConnectionResponse(page2.connections[0]);
      assert.equal(sanitized.apiKey, undefined);
      assert.equal(sanitized.name, "PoolKey 26");

      const dis = await bulkUpdateProviderConnections({
        providers: ["openai"],
        action: "setActive",
        isActive: false,
      });
      assert.equal(dis.affected, 120);

      const del = await bulkUpdateProviderConnections({
        providers: ["openai"],
        action: "delete",
      });
      assert.equal(del.affected, 120);
    });
  } finally {
    invalidateConnectionSnapshot();
    await closeDb().catch(() => {});
    global._dbAdapter = prevAdapterState;
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
