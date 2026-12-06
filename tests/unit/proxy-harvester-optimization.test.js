import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeHarvestCandidateLimit,
  readBoundedText,
  resolveHarvesterRuntimeConfig,
  yieldEventLoop,
} from "../../src/lib/network/harvesterUtils.js";

describe("proxy harvester low-vCPU optimizations", () => {
  it("streams response body and cancels reader immediately once maxBytes is reached", async () => {
    let cancelCalls = 0;
    let reads = 0;
    const chunk = new TextEncoder().encode("1.2.3.4:8080\n".repeat(100)); // 1300 bytes/chunk

    const res = {
      body: {
        getReader() {
          return {
            async read() {
              reads += 1;
              if (reads > 20) return { done: true, value: undefined };
              return { done: false, value: chunk };
            },
            async cancel() {
              cancelCalls += 1;
            },
            releaseLock() {},
          };
        },
      },
    };

    const result = await readBoundedText(res, 2048);
    assert.equal(result.truncated, true);
    assert.equal(result.bytesRead, 2048);
    assert.equal(cancelCalls, 1);
    assert.equal(reads, 2);
    assert.equal(Buffer.byteLength(result.text, "utf8"), 2048);
  });

  it("reads full stream cleanly without truncation when under maxBytes", async () => {
    const payload = "10.0.0.1:8080\n10.0.0.2:3128\n";
    let cancelCalls = 0;
    const encoded = new TextEncoder().encode(payload);
    let sent = false;

    const res = {
      body: {
        getReader() {
          return {
            async read() {
              if (sent) return { done: true, value: undefined };
              sent = true;
              return { done: false, value: encoded };
            },
            async cancel() {
              cancelCalls += 1;
            },
            releaseLock() {},
          };
        },
      },
    };

    const result = await readBoundedText(res, 4096);
    assert.equal(result.truncated, false);
    assert.equal(result.text, payload);
    assert.equal(cancelCalls, 0);
  });

  it("uses conservative low-vCPU defaults when cpuCount <= 1 and honors env overrides", () => {
    const lowCpu = resolveHarvesterRuntimeConfig({ env: {}, cpuCount: 1 });
    assert.equal(lowCpu.isLowCpu, true);
    assert.equal(lowCpu.tcpConcurrency, 24);
    assert.equal(lowCpu.maxActiveProbes, 8);
    assert.equal(lowCpu.autoScanBatchSize, 5);
    assert.equal(lowCpu.batchYieldMs, 20);
    assert.equal(lowCpu.maxFeedBytes, 320 * 1024);
    assert.equal(lowCpu.maxHealthyPool, 40);

    const overridden = resolveHarvesterRuntimeConfig({
      env: {
        HARVEST_TCP_CONCURRENCY: "16",
        HARVEST_MAX_PROBES: "6",
        AUTO_SCAN_BATCH_SIZE: "4",
        HARVEST_BATCH_YIELD_MS: "30",
        HARVEST_MAX_FEED_BYTES: "262144",
        HARVEST_MAX_HEALTHY_POOL: "35",
      },
      cpuCount: 8,
    });
    assert.equal(overridden.isLowCpu, false);
    assert.equal(overridden.tcpConcurrency, 16);
    assert.equal(overridden.maxActiveProbes, 6);
    assert.equal(overridden.autoScanBatchSize, 4);
    assert.equal(overridden.batchYieldMs, 30);
    assert.equal(overridden.maxFeedBytes, 262144);
    assert.equal(overridden.maxHealthyPool, 35);
  });

  it("bounds candidateLimit between 400 and 1000 proportionally to target * 40", () => {
    assert.equal(computeHarvestCandidateLimit(5), 400);
    assert.equal(computeHarvestCandidateLimit(10), 400);
    assert.equal(computeHarvestCandidateLimit(15), 600);
    assert.equal(computeHarvestCandidateLimit(50), 1000);
  });

  it("yields event loop asynchronously when yieldMs > 0", async () => {
    await yieldEventLoop(0);
    const start = Date.now();
    await yieldEventLoop(15);
    assert.ok(Date.now() - start >= 5);
  });
});
