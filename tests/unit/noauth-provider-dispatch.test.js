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

test("noAuth provider runtime dispatch refusal, sibling isolation, and catalog filtering", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-noauth-dispatch-"));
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

  const { AI_PROVIDERS } = await import("../../src/shared/constants/providers.js");
  const { getProviderCredentials } = await import("../../src/sse/services/auth.js");
  const { handleSystemone } = await import("../../src/sse/handlers/systemone.js");
  const { resolveSmartChoice } = await import("../../src/sse/services/systemoneRouter.js");
  const { handleTts } = await import("../../src/sse/handlers/tts.js");
  const { handleStt } = await import("../../src/sse/handlers/stt.js");
  const { handleSearch } = await import("../../src/sse/handlers/search.js");
  const { handleFetch } = await import("../../src/sse/handlers/fetch.js");
  const { handleImageGeneration } = await import("../../src/sse/handlers/imageGeneration.js");
  const { GET: getDashboardModels } = await import("../../src/app/api/models/route.js");
  const { buildModelsList, clearModelsCache } = await import("../../src/app/api/v1/models/route.js");

  const origFetch = globalThis.fetch;

  try {
    await dbIndex.createProviderConnection({
      provider: "opencode-zen",
      name: "Zen Key",
      authType: "apikey",
      apiKey: "test-placeholder-key",
      isActive: true,
      testStatus: "active",
    });

    await t.test("blocks opencode credentials when disabled while leaving sibling opencode-zen untouched", async () => {
      await dbIndex.updateSettings({
        requireApiKey: false,
        disabledProviders: ["opencode"],
        providerStrategies: {},
      });

      assert.equal(await getProviderCredentials("opencode"), null);
      assert.equal(await getProviderCredentials("oc"), null);

      const zenCreds = await getProviderCredentials("opencode-zen");
      assert.equal(zenCreds?.apiKey, "test-placeholder-key");

      await dbIndex.updateSettings({ disabledProviders: [] });
      const enabledCreds = await getProviderCredentials("opencode");
      assert.equal(enabledCreds?.id, "noauth-direct");
      assert.equal(enabledCreds?.isActive, true);
    });

    await t.test("blocks /v1/systemone and fails open in resolveSmartChoice for disabled opencode", async () => {
      let fetchCalls = 0;
      globalThis.fetch = async () => {
        fetchCalls += 1;
        throw new Error("upstream fetch must not run for disabled provider");
      };

      await dbIndex.updateSettings({ disabledProviders: ["opencode"] });

      const sysRes = await handleSystemone(
        new Request("http://localhost:20128/v1/systemone", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "opencode/big-pickle",
            state: "direct request",
            questions: { q: { type: "noul", instructions: "test" } },
          }),
        })
      );
      assert.equal(sysRes.status, 400);

      const choice = await resolveSmartChoice({
        body: { messages: [{ role: "user", content: "Route this query" }] },
        models: ["cx/gpt-5-mini", "ds/deepseek-v4"],
        routerModel: "opencode/big-pickle",
        log: { debug: () => {}, warn: () => {}, info: () => {} },
      });
      assert.equal(choice, null);
      assert.equal(fetchCalls, 0);
    });

    await t.test("filters disabled noAuth providers from /api/models and /v1/models", async () => {
      await dbIndex.updateSettings({ disabledProviders: ["opencode"] });
      clearModelsCache();

      const dashRes = await getDashboardModels();
      const dashBody = await dashRes.json();
      assert.equal(
        (dashBody.models || []).some((m) => m.provider === "opencode" || m.provider === "oc"),
        false
      );

      const v1Models = await buildModelsList(["llm"]);
      assert.equal(
        v1Models.some((m) => m.owned_by === "opencode" || m.owned_by === "oc"),
        false
      );
    });

    await t.test("rejects direct requests across media noAuth handlers with HTTP 400 before fetch", async () => {
      let fetchCalls = 0;
      globalThis.fetch = async () => {
        fetchCalls += 1;
        throw new Error("upstream fetch must not run for disabled media noAuth provider");
      };

      AI_PROVIDERS["__test_noauth_fetch__"] = {
        id: "__test_noauth_fetch__",
        alias: "__test_noauth_fetch__",
        noAuth: true,
        serviceKinds: ["webFetch"],
        fetchConfig: { baseUrl: "https://example.com/fetch" },
      };

      await dbIndex.updateSettings({
        requireApiKey: false,
        disabledProviders: [
          "edge-tts",
          "local-device",
          "searxng",
          "__test_noauth_fetch__",
          "sdwebui",
        ],
      });

      const ttsRes = await handleTts(
        new Request("http://localhost:20128/v1/audio/speech", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "edge-tts/en-US-AriaNeural", input: "Hello" }),
        })
      );
      assert.equal(ttsRes.status, 400);
      assert.match(await ttsRes.text(), /Provider is disabled: edge-tts/);

      const form = new FormData();
      form.set("model", "local-device/whisper-base");
      form.set("file", new Blob(["audio"], { type: "audio/wav" }), "test.wav");
      const sttRes = await handleStt(
        new Request("http://localhost:20128/v1/audio/transcriptions", {
          method: "POST",
          body: form,
        })
      );
      assert.equal(sttRes.status, 400);
      assert.match(await sttRes.text(), /Provider is disabled: local-device/);

      const searchRes = await handleSearch(
        new Request("http://localhost:20128/v1/search", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider: "searxng", query: "xrouter" }),
        })
      );
      assert.equal(searchRes.status, 400);
      assert.match(await searchRes.text(), /Provider is disabled: searxng/);

      const fetchRes = await handleFetch(
        new Request("http://localhost:20128/v1/web/fetch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider: "__test_noauth_fetch__", url: "https://example.com" }),
        })
      );
      assert.equal(fetchRes.status, 400);
      assert.match(await fetchRes.text(), /Provider is disabled: __test_noauth_fetch__/);

      const imgRes = await handleImageGeneration(
        new Request("http://localhost:20128/v1/images/generations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "sdwebui/sdxl", prompt: "A lighthouse" }),
        })
      );
      assert.equal(imgRes.status, 400);
      assert.match(await imgRes.text(), /Provider is disabled: sdwebui/);

      assert.equal(fetchCalls, 0);
    });
  } finally {
    delete AI_PROVIDERS["__test_noauth_fetch__"];
    globalThis.fetch = origFetch;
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
