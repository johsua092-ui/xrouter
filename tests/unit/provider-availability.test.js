import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

// Self-contained resolver for `@/`, `open-sse/`, extensionless JS files, and `next/server` under Node ESM.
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
  if (specifier === "next/server") return next("next/server.js", context);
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

test("providerAvailability helper normalizes, toggles, and checks aliases accurately", async () => {
  const {
    filterEnabledNoAuthProviderIds,
    isProviderDisabled,
    normalizeDisabledProviders,
    toggleDisabledProvider,
  } = await import("../../src/shared/utils/providerAvailability.js");
  assert.deepEqual(normalizeDisabledProviders(null), []);
  assert.deepEqual(normalizeDisabledProviders(undefined), []);
  assert.deepEqual(
    normalizeDisabledProviders(["oc", " opencode ", "searxng", "edge-tts"]),
    ["edge-tts", "opencode", "searxng"]
  );
  assert.deepEqual(normalizeDisabledProviders(["oc"]), ["opencode"]);
  assert.deepEqual(normalizeDisabledProviders(["ocz"]), ["opencode-zen"]);
  assert.deepEqual(normalizeDisabledProviders(["ocg"]), ["opencode-go"]);

  assert.equal(isProviderDisabled("opencode", { disabledProviders: ["opencode"] }), true);
  assert.equal(isProviderDisabled("oc", { disabledProviders: ["opencode"] }), true);
  assert.equal(isProviderDisabled("opencode", { disabledProviders: ["oc"] }), true);
  assert.equal(isProviderDisabled("opencode-zen", { disabledProviders: ["opencode"] }), false);
  assert.equal(isProviderDisabled("ocz", { disabledProviders: ["opencode"] }), false);

  // Legacy wildcard compatibility
  assert.equal(
    isProviderDisabled("opencode", { disabledProviders: [], disabledModels: { oc: ["*"] } }),
    true
  );
  assert.equal(
    isProviderDisabled("opencode", { disabledProviders: [], disabledModels: { oc: ["big-pickle"] } }),
    false
  );

  // Immutable toggle
  const initial = ["searxng"];
  const withDisabled = toggleDisabledProvider(initial, "oc", false);
  assert.deepEqual(withDisabled, ["opencode", "searxng"]);
  assert.deepEqual(initial, ["searxng"]);
  assert.deepEqual(toggleDisabledProvider(["oc", "searxng"], "opencode", true), ["searxng"]);

  assert.deepEqual(
    filterEnabledNoAuthProviderIds(["opencode", "google-tts", "edge-tts", "searxng"], {
      disabledProviders: ["opencode"],
      disabledModels: { "edge-tts": ["*"] },
    }),
    ["google-tts", "searxng"]
  );
});

test("status filter & selectableModels reflect disabled noAuth providers", async () => {
  const {
    getConnectionStatus,
    matchesStatusFilter,
  } = await import("../../src/app/(dashboard)/dashboard/providers/utils.js");
  const { buildModelGroups } = await import("../../src/shared/utils/selectableModels.js");
  assert.equal(getConnectionStatus({ total: 0, allDisabled: false }, true), "active");
  assert.equal(getConnectionStatus({ total: 0, allDisabled: true }, true), "inactive");
  assert.equal(matchesStatusFilter("inactive", { total: 0, allDisabled: true }, true), true);
  assert.equal(matchesStatusFilter("active", { total: 0, allDisabled: true }, true), false);

  const groupsEnabled = buildModelGroups({
    connections: [{ id: "c1", provider: "claude", isActive: true }],
    disabledProviders: [],
  });
  assert.ok(groupsEnabled.opencode, "opencode should appear when enabled");

  const groupsDisabled = buildModelGroups({
    connections: [{ id: "c1", provider: "claude", isActive: true }],
    disabledProviders: ["opencode"],
  });
  assert.equal(groupsDisabled.opencode, undefined);
  assert.ok(groupsDisabled.claude);
});

test("settings.disabledProviders persistence, PATCH /api/settings validation, and GET /api/providers", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-provider-avail-"));
  const prevDataDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tempDir;

  try {
    global._dbAdapter?.instance?.close?.();
  } catch {}
  global._dbAdapter = { instance: null, initPromise: null, logged: false };

  const dbIndex = await import("../../src/lib/db/index.js");
  const { invalidateSettingsCache } = await import("../../src/lib/db/repos/settingsRepo.js");
  invalidateSettingsCache();
  await dbIndex.initDb();

  const disabledModelsDb = await import("../../src/lib/disabledModelsDb.js");
  const settingsRoute = await import("../../src/app/api/settings/route.js");
  const providersRoute = await import("../../src/app/api/providers/route.js");

  try {
    const initial = await dbIndex.getSettings();
    assert.deepEqual(initial.disabledProviders, []);

    await disabledModelsDb.disableModels("oc", ["big-pickle"]);

    const disableRes = await settingsRoute.PATCH(
      new Request("http://localhost:20128/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ disabledProviders: ["oc", "searxng"] }),
      })
    );
    assert.equal(disableRes.status, 200);
    const disableJson = await disableRes.json();
    assert.deepEqual(disableJson.disabledProviders, ["opencode", "searxng"]);

    // Default GET /api/providers
    const defaultGet = await providersRoute.GET(new Request("http://localhost:20128/api/providers"));
    assert.equal(defaultGet.status, 200);
    const defaultBody = await defaultGet.json();
    assert.ok(Array.isArray(defaultBody.connections));
    assert.deepEqual(defaultBody.disabledProviders, ["opencode", "searxng"]);

    // Summary GET /api/providers?summary=1
    const summaryGet = await providersRoute.GET(new Request("http://localhost:20128/api/providers?summary=1"));
    assert.equal(summaryGet.status, 200);
    const summaryBody = await summaryGet.json();
    assert.ok(Array.isArray(summaryBody.summary));
    assert.deepEqual(summaryBody.disabledProviders, ["opencode", "searxng"]);

    // Re-enabling preserves per-model disabledModels
    const enableRes = await settingsRoute.PATCH(
      new Request("http://localhost:20128/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ disabledProviders: [] }),
      })
    );
    assert.equal(enableRes.status, 200);
    assert.deepEqual((await enableRes.json()).disabledProviders, []);
    assert.deepEqual(await disabledModelsDb.getDisabledModels(), { oc: ["big-pickle"] });

    // Validation rejects bad payloads
    for (const bad of ["opencode", [123], [""], ["   "]]) {
      const badRes = await settingsRoute.PATCH(
        new Request("http://localhost:20128/api/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ disabledProviders: bad }),
        })
      );
      assert.equal(badRes.status, 400);
    }
  } finally {
    try {
      global._dbAdapter?.instance?.close?.();
    } catch {}
    global._dbAdapter = { instance: null, initPromise: null, logged: false };
    invalidateSettingsCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
  }
});
