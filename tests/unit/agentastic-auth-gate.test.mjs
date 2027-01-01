import test, { mock } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

// Isolate localDb/DATA_DIR to a throwaway directory before importing src/ modules.
process.env.DATA_DIR = path.join(os.tmpdir(), `xrouter-agt-gate-test-${process.pid}`);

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
  if (specifier.startsWith("@/")) {
    return next(resolveFileUrl(new URL("src/" + specifier.slice(2), root)), context);
  }
  if (specifier.startsWith("open-sse/")) {
    return next(resolveFileUrl(new URL(specifier, root)), context);
  }
  return next(specifier, context);
}
`;
register("data:text/javascript," + encodeURIComponent(hookCode));

const mockConnections = [];
const updateCalls = [];
let affinityConnId = null;

await mock.module("node-machine-id", {
  namedExports: {
    machineIdSync: () => "test-machine-id",
  },
});

await mock.module("@/lib/localDb", {
  namedExports: {
    getProviderConnections: async () => mockConnections,
    getProviderConnectionById: async (id) => mockConnections.find((c) => c.id === id) || null,
    validateApiKey: async () => true,
    updateProviderConnection: async (id, patch) => {
      updateCalls.push([id, patch]);
      return {};
    },
    getSettings: async () => ({ cacheAffinityEnabled: true }),
    getProxyPools: async () => [],
  },
});

await mock.module("@/lib/network/connectionProxy", {
  namedExports: {
    resolveConnectionProxyConfig: async () => ({}),
    pickProxyPoolId: () => null,
    quarantineProxy: () => {},
    isProxyQuarantined: () => false,
  },
});

await mock.module("../../src/sse/services/conversationAffinity.js", {
  namedExports: {
    hydrateAffinity: async () => {},
    getAffinityConnectionId: () => affinityConnId,
    setAffinityConnection: () => {},
    touchAffinity: () => {},
    clearAffinity: () => {},
  },
});

const {
  acquireAgentasticQueueLock,
  evictAgentasticSlot,
  noteAgentasticCooldown,
} = await import("../../open-sse/executors/agentastic.js");
const { getProviderCredentials, markAccountUnavailable } = await import("../../src/sse/services/auth.js");
const { cooldownRegistry } = await import("../../src/sse/services/cooldownRegistry.js");
const { isCircuitBreakerOpen } = await import("../../src/sse/services/circuitBreaker.js");

function agentasticConn(id, userId) {
  return {
    id,
    provider: "agentastic",
    authType: "oauth",
    isActive: true,
    accessToken: `tok-${userId}`,
    refreshToken: `rt-${userId}`,
    testStatus: "active",
    providerSpecificData: { userId },
  };
}

function resetState() {
  mockConnections.length = 0;
  mockConnections.push(agentasticConn("acc-1", "uid-1"), agentasticConn("acc-2", "uid-2"));
  updateCalls.length = 0;
  affinityConnId = null;
  cooldownRegistry.clear("acc-1");
  cooldownRegistry.clear("acc-2");
  evictAgentasticSlot("sub:uid-1");
  evictAgentasticSlot("sub:uid-2");
}

test("Agentastic drops sticky CACHE_AFFINITY when affinityConn is busy/cooling even if all accounts are non-idle", async () => {
  resetState();
  affinityConnId = "acc-1";

  const release1 = await acquireAgentasticQueueLock("sub:uid-1", null, { settlingDelayMs: 0 });
  const queued1 = acquireAgentasticQueueLock("sub:uid-1", null, { settlingDelayMs: 0 }).catch(() => {});
  noteAgentasticCooldown("sub:uid-2", 500);

  try {
    const selected = await getProviderCredentials("agentastic", null, "agentastic:mistral-flash", {
      conversationKey: "conv-1",
    });
    assert.equal(selected?.connectionId, "acc-2");
  } finally {
    evictAgentasticSlot("sub:uid-1");
    evictAgentasticSlot("sub:uid-2");
    await release1();
    await queued1;
  }
});

test("Agentastic 429 concurrency gate marks account-wide 4s cooldown across all models without tripping circuit breaker", async () => {
  resetState();
  const allModels = [
    "agentastic:free",
    "agentastic:fast",
    "agentastic:muse-ember",
    "agentastic:gpt-luna",
    "agentastic:flash-lite",
    "agentastic:mistral-flash",
  ];

  // Any Agentastic model hitting 429 locks the account for ALL other models
  for (const triggerModel of allModels) {
    resetState();
    const res = await markAccountUnavailable(
      "acc-1",
      429,
      "[429] You already have as many requests running as your plan allows. Try again in 1 second.",
      "agentastic",
      triggerModel,
    );

    assert.equal(res.shouldFallback, true);
    assert.equal(res.cooldownMs, 4000);
    assert.equal(cooldownRegistry.isCooling("acc-1"), true);
    assert.equal(isCircuitBreakerOpen("acc-1"), false);

    const lastCall = updateCalls.at(-1);
    assert.equal(lastCall?.[0], "acc-1");
    assert.ok(lastCall?.[1]?.modelLock___all);
    assert.equal(lastCall?.[1]?.testStatus, undefined);

    for (const targetModel of allModels) {
      const selectedOther = await getProviderCredentials("agentastic", null, targetModel);
      assert.equal(selectedOther?.connectionId, "acc-2");
    }
  }
});

test("Agentastic insufficient_quota locks only non-free models, keeps agentastic:free (Particle 1) active, and bypasses stale quota modelLock___all", async () => {
  resetState();
  const quotaMsg =
    "[insufficient_quota] You've used today's free amount for models other than Particle 1. Try again in 18 hours, switch to Particle 1, or see plans to keep going.";

  const res = await markAccountUnavailable(
    "acc-1",
    429,
    quotaMsg,
    "agentastic",
    "agentastic:mistral-flash",
  );

  assert.equal(res.shouldFallback, true);
  assert.equal(res.cooldownMs, 30 * 60 * 1000);
  assert.equal(isCircuitBreakerOpen("acc-1"), false);
  assert.equal(cooldownRegistry.isCooling("acc-1"), false);

  const lastCall = updateCalls.at(-1);
  assert.equal(lastCall?.[0], "acc-1");
  assert.equal(lastCall?.[1]?.modelLock___all, undefined);
  assert.equal(lastCall?.[1]?.["modelLock_agentastic:free"], undefined);
  assert.ok(lastCall?.[1]?.["modelLock_agentastic:mistral-flash"]);
  assert.ok(lastCall?.[1]?.["modelLock_agentastic:gpt-luna"]);
  assert.ok(lastCall?.[1]?.["modelLock_agentastic:flash-lite"]);
  assert.ok(lastCall?.[1]?.["modelLock_agentastic:fast"]);
  assert.ok(lastCall?.[1]?.["modelLock_agentastic:muse-ember"]);
  assert.equal(lastCall?.[1]?.testStatus, undefined);

  // acc-1 still serves agentastic:free (Particle 1), while quota models rotate to acc-2
  const freeCreds = await getProviderCredentials("agentastic", null, "agentastic:free");
  assert.equal(freeCreds?.connectionId, "acc-1");
  const paidCreds = await getProviderCredentials("agentastic", null, "agentastic:gpt-luna");
  assert.equal(paidCreds?.connectionId, "acc-2");

  // Stale DB modelLock___all + account cooldown from insufficient_quota is bypassed for agentastic:free
  resetState();
  const futureIso = new Date(Date.now() + 600_000).toISOString();
  mockConnections[0].modelLock___all = futureIso;
  mockConnections[0].errorCode = 429;
  mockConnections[0].lastError = quotaMsg;
  mockConnections[1].modelLock___all = futureIso;
  mockConnections[1].errorCode = 429;
  mockConnections[1].lastError = quotaMsg;
  cooldownRegistry.mark("acc-1", 600_000, quotaMsg);
  cooldownRegistry.mark("acc-2", 600_000, quotaMsg);

  const recoveredFree = await getProviderCredentials("agentastic", null, "agentastic:free");
  assert.equal(recoveredFree?.connectionId, "acc-1");
  const blockedOther = await getProviderCredentials("agentastic", null, "agentastic:mistral-flash");
  assert.equal(blockedOther?.allRateLimited, true);
});

test("Agentastic v0.25.1 / CLI v0.28.2 non-fatal 403 plan mismatch never marks connection unavailable", async () => {
  resetState();
  const planMismatchMsg =
    "On the Free plan, the CLI and other clients can use agentastic:particle and agentastic:code-free. Switch to one of them, use this model in the Agentastic app, or upgrade at https://www.agentastic.com/pricing.";

  const res = await markAccountUnavailable(
    "acc-1",
    403,
    planMismatchMsg,
    "agentastic",
    "agentastic:mistral-flash",
  );

  assert.equal(res.shouldFallback, true);
  assert.equal(res.cooldownMs, 0);
  assert.equal(updateCalls.length, 0);
  assert.equal(isCircuitBreakerOpen("acc-1"), false);
});
