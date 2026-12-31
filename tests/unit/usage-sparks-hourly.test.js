import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

const repoRootHref = new URL("../../", import.meta.url).href;
const hookCode = `
import fs from "node:fs";
import { fileURLToPath } from "node:url";
const root = new URL(${JSON.stringify(repoRootHref)});
function resolveFileUrl(baseUrl) {
  for (const suffix of ["", ".js", "/index.js"]) {
    const candidate = new URL(baseUrl.href + suffix);
    try {
      if (fs.statSync(fileURLToPath(candidate)).isFile()) return candidate.href;
    } catch {}
  }
  return baseUrl.href;
}
export async function resolve(specifier, context, next) {
  if (specifier === "node-machine-id") return { url: "xrouter-stub:node-machine-id", shortCircuit: true };
  if (specifier.startsWith("@/")) {
    return next(resolveFileUrl(new URL("src/" + specifier.slice(2), root)), context);
  }
  if (specifier === "open-sse" || specifier.startsWith("open-sse/")) {
    return next(resolveFileUrl(new URL(specifier, root)), context);
  }
  if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
    const target = new URL(specifier, context.parentURL);
    if (!/\\.[a-z0-9]+$/i.test(target.pathname)) {
      return next(resolveFileUrl(target), context);
    }
  }
  return next(specifier, context);
}
export async function load(url, context, next) {
  if (url === "xrouter-stub:node-machine-id") {
    return {
      format: "module",
      shortCircuit: true,
      source: "export const machineIdSync = () => 'test-machine-id'; export default { machineIdSync };",
    };
  }
  return next(url, context);
}
`;
register(`data:text/javascript;base64,${Buffer.from(hookCode).toString("base64")}`);

test("getSparks returns 24 hourly buckets for today and 24h periods with scoped metrics", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-sparks-hourly-"));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tempDir;

  try {
    global._dbAdapter?.instance?.close?.();
  } catch {}
  global._dbAdapter = { instance: null, initPromise: null, logged: false };

  const { initDb } = await import("../../src/lib/db/index.js");
  const { getAdapter } = await import("../../src/lib/db/driver.js");
  await initDb();
  const db = await getAdapter();
  const { getSparks } = await import("../../src/lib/db/repos/usageRepo.js");

  try {
    const now = Date.now();
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);

    // Place one event at hour 0 of today (+5m) and one near current time (-2m)
    const tsEarlyToday = new Date(startOfToday.getTime() + 5 * 60 * 1000).toISOString();
    const tsRecent = new Date(now - 2 * 60 * 1000).toISOString();

    db.run(
      `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens, meta)
       VALUES(?, 'openai', 'gpt-4o', 'c1', 'key-a', '/v1/chat/completions', 1000, 200, 0.05, 'success', ?, '{}')`,
      [tsEarlyToday, JSON.stringify({ prompt_tokens: 1000, completion_tokens: 200, cached_tokens: 120 })]
    );
    db.run(
      `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens, meta)
       VALUES(?, 'claude', 'claude-sonnet-4', 'c2', 'key-b', '/v1/chat/completions', 500, 100, 0.03, 'success', ?, '{}')`,
      [tsRecent, JSON.stringify({ prompt_tokens: 500, completion_tokens: 100, cache_read_input_tokens: 80 })]
    );

    const todaySparks = await getSparks("today");
    assert.equal(todaySparks.granularity, "hour");
    assert.equal(todaySparks.buckets, 24);
    for (const metric of ["requests", "input", "output", "cached", "cost"]) {
      assert.equal(todaySparks.totals[metric].length, 24, `today.${metric} must have 24 points`);
    }
    assert.equal(todaySparks.totals.requests.reduce((a, b) => a + b, 0), 2);
    assert.equal(todaySparks.totals.input.reduce((a, b) => a + b, 0), 1500);
    assert.equal(todaySparks.totals.output.reduce((a, b) => a + b, 0), 300);
    assert.equal(todaySparks.totals.cached.reduce((a, b) => a + b, 0), 200);

    const h24Sparks = await getSparks("24h");
    assert.equal(h24Sparks.granularity, "hour");
    assert.equal(h24Sparks.totals.requests.length, 24);
    assert.equal(h24Sparks.totals.requests.reduce((a, b) => a + b, 0), 2);
    assert.equal(h24Sparks.totals.cached.reduce((a, b) => a + b, 0), 200);

    // Scoped by apiKey + allowedModels
    const scoped = await getSparks("24h", "key-a", "gpt-*");
    assert.equal(scoped.totals.requests.reduce((a, b) => a + b, 0), 1);
    assert.equal(scoped.totals.input.reduce((a, b) => a + b, 0), 1000);
    assert.equal(scoped.totals.cached.reduce((a, b) => a + b, 0), 120);

    // 7d remains daily granularity
    const d7Sparks = await getSparks("7d");
    assert.equal(d7Sparks.granularity, "day");
    assert.equal(d7Sparks.totals.requests.length, 7);
  } finally {
    try {
      global._dbAdapter?.instance?.close?.();
    } catch {}
    global._dbAdapter = { instance: null, initPromise: null, logged: false };
    fs.rmSync(tempDir, { recursive: true, force: true });
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
  }
});
