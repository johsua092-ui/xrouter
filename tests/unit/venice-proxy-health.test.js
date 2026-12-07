import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Set a throwaway health file BEFORE importing the executor: the constructor
// resolves VENICE_HEALTH_FILE at construction time.
const healthFile = path.join(os.tmpdir(), `venice-health-${process.pid}-${Date.now()}.json`);
process.env.VENICE_HEALTH_FILE = healthFile;

const { VeniceExecutor } = await import("../../open-sse/executors/venice.js");

function makeExecutor(proxies) {
  const ex = new VeniceExecutor();
  ex.localProxies = proxies;
  ex.health.clear();
  return ex;
}

test("venice proxy health ranking", async (t) => {
  await t.test("returns null when the pool is empty", () => {
    const ex = makeExecutor([]);
    assert.equal(ex.resolveProxy({}), null);
  });

  await t.test("adds the http scheme to bare host:port lanes", () => {
    const ex = makeExecutor(["1.2.3.4:8080"]);
    assert.equal(ex.resolveProxy({}), "http://1.2.3.4:8080");
  });

  await t.test("a per-connection proxy wins over the rotating pool", () => {
    const ex = makeExecutor(["http://a:1", "http://b:1"]);
    assert.equal(ex.resolveProxy({ connectionProxyUrl: "http://fixed:9" }), "http://fixed:9");
    // ...unless it is explicitly disabled for the connection
    assert.notEqual(ex.resolveProxy({ connectionProxyUrl: "http://fixed:9", connectionProxyEnabled: false }), "http://fixed:9");
  });

  await t.test("burned lanes (>= VENICE_PROXY_MAX_FAIL failures) are skipped", () => {
    delete process.env.VENICE_PROXY_MAX_FAIL;
    const ex = makeExecutor(["http://burned1:1", "http://burned2:1", "http://good:1"]);
    for (let i = 0; i < 3; i++) {
      ex.recordProxy("http://burned1:1", false);
      ex.recordProxy("http://burned2:1", false);
    }
    for (let i = 0; i < 40; i++) {
      assert.equal(ex.resolveProxy({}), "http://good:1");
    }
  });

  await t.test("a success clears the failure count for that lane", () => {
    const ex = makeExecutor(["http://a:1", "http://b:1"]);
    ex.recordProxy("http://a:1", false);
    ex.recordProxy("http://a:1", false);
    ex.recordProxy("http://a:1", true);
    const rec = ex.health.get("a:1");
    assert.equal(rec.fail, 0);
    assert.equal(rec.ok, 1);
    assert.ok(rec.lastOk > 0);
  });

  await t.test("when every lane is burned the table resets instead of returning nothing", () => {
    const proxies = ["http://a:1", "http://b:1"];
    const ex = makeExecutor(proxies);
    for (const p of proxies) {
      for (let i = 0; i < 3; i++) ex.recordProxy(p, false);
    }
    const picked = ex.resolveProxy({});
    assert.ok(proxies.includes(picked), `expected a pool lane, got ${picked}`);
    assert.equal(ex.health.size, 0, "health table should be cleared once every lane is burned");
  });

  await t.test("saveHealth prunes lanes that left the pool and keeps the rest", () => {
    const ex = makeExecutor(["http://keep:1"]);
    ex.health.set("keep:1", { ok: 1, fail: 0, lastOk: 1, lastFail: 0 });
    ex.health.set("gone:1", { ok: 0, fail: 3, lastOk: 0, lastFail: 1 });
    ex.saveHealth();
    const saved = JSON.parse(fs.readFileSync(healthFile, "utf8"));
    assert.deepEqual(Object.keys(saved), ["keep:1"]);
  });

  await t.test("loadHealth restores what saveHealth wrote", () => {
    const ex = makeExecutor(["http://keep:1"]);
    ex.loadHealth();
    assert.equal(ex.health.get("keep:1").ok, 1);
  });

  await t.test("a corrupt health file is ignored, not fatal", () => {
    fs.writeFileSync(healthFile, "{not json");
    const ex = makeExecutor(["http://keep:1"]);
    assert.equal(ex.health.size, 0);
  });

  t.after(() => fs.rmSync(healthFile, { force: true }));
});
