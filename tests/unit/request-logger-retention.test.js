import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createRequestLogger,
  pruneRequestLogs,
  resolveLogsDir,
  __test__,
} from "../../open-sse/utils/requestLogger.js";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeSession(logsDir, name, sizeBytes, mtimeMs) {
  const dir = path.join(logsDir, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "1_req_client.json");
  fs.writeFileSync(file, Buffer.alloc(sizeBytes, 97));
  const t = new Date(mtimeMs);
  fs.utimesSync(file, t, t);
  fs.utimesSync(dir, t, t);
  return dir;
}

describe("requestLogger location & FIFO retention", () => {
  const origEnv = { ...process.env };
  const tempRoots = [];

  beforeEach(() => {
    __test__.resetState();
  });

  afterEach(async () => {
    await __test__.waitForIdle();
    process.env = { ...origEnv };
    __test__.resetState();
    for (const root of tempRoots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it("returns no-op logger without creating folders when ENABLE_REQUEST_LOGS !== 'true'", async () => {
    const tmp = makeTempDir("xr-reqlog-off-");
    tempRoots.push(tmp);
    process.env.ENABLE_REQUEST_LOGS = "false";
    process.env.DATA_DIR = tmp;
    delete process.env.REQUEST_LOGS_DIR;

    const logger = await createRequestLogger("openai", "openai", "gpt-test");
    expect(logger.sessionPath).toBeNull();
    logger.logRawRequest({ hello: "world" });
    expect(fs.existsSync(path.join(tmp, "logs"))).toBe(false);
  });

  it("defaults logs directory to <DATA_DIR>/logs and respects REQUEST_LOGS_DIR override", async () => {
    const dataRoot = makeTempDir("xr-datadir-");
    const customLogs = makeTempDir("xr-customlogs-");
    tempRoots.push(dataRoot, customLogs);

    process.env.ENABLE_REQUEST_LOGS = "true";
    process.env.DATA_DIR = dataRoot;
    delete process.env.REQUEST_LOGS_DIR;

    const resolvedDefault = await resolveLogsDir();
    expect(resolvedDefault).toBe(path.join(dataRoot, "logs"));

    const logger = await createRequestLogger("openai", "adcode", "adc/flash");
    expect(logger.sessionPath).toBeTruthy();
    expect(logger.sessionPath.startsWith(path.join(dataRoot, "logs"))).toBe(true);
    logger.logRawRequest({ test: 1 });
    expect(fs.existsSync(path.join(logger.sessionPath, "2_req_source.json"))).toBe(true);

    process.env.REQUEST_LOGS_DIR = customLogs;
    const resolvedOverride = await resolveLogsDir();
    expect(resolvedOverride).toBe(customLogs);
  });

  it("prunes expired sessions by maxAgeHours while preserving translator/ and recent sessions", async () => {
    const tmp = makeTempDir("xr-age-");
    tempRoots.push(tmp);
    const logsDir = path.join(tmp, "logs");
    fs.mkdirSync(path.join(logsDir, "translator"), { recursive: true });
    fs.writeFileSync(path.join(logsDir, "translator", "1_req_client.json"), "{}");

    const now = Date.now();
    const h = 3600 * 1000;
    createFakeSession(logsDir, "openai_openai_m_20260101_000001_001", 1024, now - 30 * h);
    createFakeSession(logsDir, "openai_openai_m_20260101_000002_001", 1024, now - 25 * h);
    createFakeSession(logsDir, "openai_openai_m_20260102_000003_001", 1024, now - 2 * h);

    // Also test legacy provider-date.log cleanup
    const oldErrLog = path.join(logsDir, "adcode-2026-01-01.log");
    fs.writeFileSync(oldErrLog, "err\n");
    fs.utimesSync(oldErrLog, new Date(now - 26 * h), new Date(now - 26 * h));

    const res = await pruneRequestLogs({
      dir: logsDir,
      maxAgeHours: 24,
      maxSessions: 500,
      maxSizeMb: 256,
      nowMs: now,
      force: true,
    });

    expect(res.deletedCount).toBe(3);
    expect(fs.existsSync(path.join(logsDir, "translator", "1_req_client.json"))).toBe(true);
    expect(fs.existsSync(path.join(logsDir, "openai_openai_m_20260102_000003_001"))).toBe(true);
    expect(fs.existsSync(oldErrLog)).toBe(false);
  });

  it("evicts oldest sessions FIFO to honor maxSessions and maxSizeMb", async () => {
    const tmp = makeTempDir("xr-fifo-");
    tempRoots.push(tmp);
    const logsDir = path.join(tmp, "logs");

    const now = Date.now();
    createFakeSession(logsDir, "s_01_oldest", 600 * 1024, now - 50_000);
    createFakeSession(logsDir, "s_02_second", 600 * 1024, now - 40_000);
    createFakeSession(logsDir, "s_03_third", 600 * 1024, now - 30_000);
    createFakeSession(logsDir, "s_04_newest", 600 * 1024, now - 20_000);

    // Total = 2.4MB; cap at 1.5MB and 3 sessions -> should evict s_01 and s_02 leaving 2 newest (1.2MB)
    const res = await pruneRequestLogs({
      dir: logsDir,
      maxAgeHours: 24,
      maxSessions: 3,
      maxSizeMb: 1.5,
      nowMs: now,
      force: true,
    });

    expect(res.deletedCount).toBe(2);
    expect(res.remainingCount).toBe(2);
    expect(fs.existsSync(path.join(logsDir, "s_01_oldest"))).toBe(false);
    expect(fs.existsSync(path.join(logsDir, "s_02_second"))).toBe(false);
    expect(fs.existsSync(path.join(logsDir, "s_03_third"))).toBe(true);
    expect(fs.existsSync(path.join(logsDir, "s_04_newest"))).toBe(true);
  });

  it("deduplicates concurrent pruneRequestLogs calls via single-flight promise", async () => {
    const tmp = makeTempDir("xr-singleflight-");
    tempRoots.push(tmp);
    const logsDir = path.join(tmp, "logs");
    createFakeSession(logsDir, "s_01", 1024, Date.now() - 10_000);

    const p1 = pruneRequestLogs({ dir: logsDir, force: true });
    const p2 = pruneRequestLogs({ dir: logsDir, force: true });
    expect(p1).toBe(p2);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
  });

  it("ignores Unix absolute DATA_DIR on win32 without creating root-drive folders", async () => {
    if (process.platform !== "win32") return;
    process.env.DATA_DIR = "/var/lib/xrouter";
    delete process.env.REQUEST_LOGS_DIR;
    const resolved = await resolveLogsDir({ createIfMissing: false });
    if (resolved) {
      expect(resolved.startsWith("\\var\\lib")).toBe(false);
      expect(resolved).not.toMatch(/^[A-Za-z]:\\var\\lib\\xrouter/);
    }
  });

  it("handles ENOSPC on session write gracefully without throwing or spamming", async () => {
    const tmp = makeTempDir("xr-enospc-");
    tempRoots.push(tmp);
    process.env.ENABLE_REQUEST_LOGS = "true";
    process.env.DATA_DIR = tmp;
    delete process.env.REQUEST_LOGS_DIR;

    const logger = await createRequestLogger("openai", "adcode", "adc/flash");
    expect(logger.sessionPath).toBeTruthy();

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const enospcErr = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    const writeSpy = vi.spyOn(fs, "writeFileSync").mockImplementation(() => {
      throw enospcErr;
    });
    const appendSpy = vi.spyOn(fs, "appendFileSync").mockImplementation(() => {
      throw enospcErr;
    });

    // First ENOSPC logs once (rate-limited) and marks sessionDisabled = true
    expect(() => logger.logRawRequest({ step: 1 })).not.toThrow();
    // Subsequent writes on the same failed session become instant no-ops (no repeated fs calls)
    expect(() => logger.logOpenAIRequest({ step: 2 })).not.toThrow();
    expect(() => logger.appendProviderChunk("data: {}\n")).not.toThrow();

    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(appendSpy).toHaveBeenCalledTimes(0);
    expect(logSpy).toHaveBeenCalledTimes(1);
  });
});
