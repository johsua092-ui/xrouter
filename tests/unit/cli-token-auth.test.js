import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterAll } from "vitest";

let ownedTempDir = null;
if (!process.env.DATA_DIR) {
  ownedTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "xrouter-cli-auth-test-"));
  process.env.DATA_DIR = ownedTempDir;
}

const { CLI_TOKEN_HEADER, CLI_TOKEN_SALT, NO_STORE_HEADERS, isValidCliToken, isCliRequest } =
  await import("../../src/lib/auth/cliToken.js");
const { createDashboardAuthToken } = await import("@/lib/auth/dashboardSession");
const { recordSuccess } = await import("@/lib/auth/loginLimiter");
const { getConsistentMachineId } = await import("@/shared/utils/machineId");
const { GET: databaseGet, POST: databasePost } = await import(
  "../../src/app/api/settings/database/route.js"
);
const { POST: jobsPost } = await import("../../src/app/api/settings/database/jobs/route.js");
const { GET: jobByIdGet } = await import("../../src/app/api/settings/database/jobs/[jobId]/route.js");

function assertNoStoreHeaders(res) {
  expect(res.headers.get("cache-control")).toBe("no-store, private");
  expect(res.headers.get("pragma")).toBe("no-cache");
}

describe("CLI token auth helper & /api/settings/database* routes", () => {
  afterAll(async () => {
    try {
      recordSuccess("127.0.0.1");
      recordSuccess("198.51.100.77");
      recordSuccess("198.51.100.78");
    } catch {}
    try {
      const { closeDb } = await import("../../src/lib/db/driver.js");
      await closeDb?.();
    } catch {}
    if (ownedTempDir) {
      delete process.env.DATA_DIR;
      try {
        fs.rmSync(ownedTempDir, { recursive: true, force: true });
      } catch {}
    }
  });

  it("verifies CLI tokens in constant time against getConsistentMachineId('9r-cli-auth')", async () => {
    expect(CLI_TOKEN_SALT).toBe("9r-cli-auth");
    expect(NO_STORE_HEADERS).toEqual({
      "Cache-Control": "no-store, private",
      Pragma: "no-cache",
    });

    const validToken = await getConsistentMachineId("9r-cli-auth");
    const lastChar = validToken.slice(-1) === "a" ? "b" : "a";
    const sameLengthInvalid = validToken.slice(0, -1) + lastChar;

    expect(await isValidCliToken(validToken)).toBe(true);
    expect(await isValidCliToken(sameLengthInvalid)).toBe(false);
    expect(await isValidCliToken("apa-saja")).toBe(false);
    expect(await isValidCliToken(`${validToken}x`)).toBe(false);
    expect(await isValidCliToken("")).toBe(false);
    expect(await isValidCliToken(null)).toBe(false);
    expect(await isValidCliToken(undefined)).toBe(false);
    expect(await isValidCliToken({ value: validToken })).toBe(false);

    const validReq = new Request("http://localhost/api/settings/database", {
      headers: { [CLI_TOKEN_HEADER]: validToken },
    });
    const bogusReq = new Request("http://localhost/api/settings/database", {
      headers: { [CLI_TOKEN_HEADER]: "apa-saja" },
    });
    expect(await isCliRequest(validReq)).toBe(true);
    expect(await isCliRequest(bogusReq)).toBe(false);
    expect(await isCliRequest(null)).toBe(false);
  });

  it("rejects bogus x-9r-cli-token and sets no-store headers on GET/POST /api/settings/database", async () => {
    const validToken = await getConsistentMachineId("9r-cli-auth");

    const bogusGet = await databaseGet(
      new Request("http://localhost/api/settings/database", {
        headers: { [CLI_TOKEN_HEADER]: "apa-saja" },
      })
    );
    expect(bogusGet.status).toBe(401);
    assertNoStoreHeaders(bogusGet);

    const bogusPost = await databasePost(
      new Request("http://localhost/api/settings/database", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [CLI_TOKEN_HEADER]: "apa-saja",
        },
        body: JSON.stringify({}),
      })
    );
    expect(bogusPost.status).toBe(401);
    assertNoStoreHeaders(bogusPost);

    const validGet = await databaseGet(
      new Request("http://localhost/api/settings/database", {
        headers: { [CLI_TOKEN_HEADER]: validToken },
      })
    );
    expect(validGet.status).toBe(200);
    assertNoStoreHeaders(validGet);

    const summaryAnon = await databaseGet(
      new Request("http://localhost/api/settings/database?summary=true")
    );
    expect(summaryAnon.status).toBe(401);
    assertNoStoreHeaders(summaryAnon);

    const apiKeyJwt = await createDashboardAuthToken({ role: "apikey", keyId: "k1" });
    const summaryApiKey = await databaseGet(
      new Request("http://localhost/api/settings/database?summary=true", {
        headers: { cookie: `auth_token=${apiKeyJwt}` },
      })
    );
    expect(summaryApiKey.status).toBe(401);
    assertNoStoreHeaders(summaryApiKey);

    const adminJwt = await createDashboardAuthToken({ role: "admin" });
    const summaryAdmin = await databaseGet(
      new Request("http://localhost/api/settings/database?summary=true", {
        headers: { cookie: `auth_token=${adminJwt}` },
      })
    );
    expect(summaryAdmin.status).toBe(200);
    assertNoStoreHeaders(summaryAdmin);

    const summaryCli = await databaseGet(
      new Request("http://localhost/api/settings/database?summary=true", {
        headers: { [CLI_TOKEN_HEADER]: validToken },
      })
    );
    expect(summaryCli.status).toBe(200);
    assertNoStoreHeaders(summaryCli);

    const validPost = await databasePost(
      new Request("http://localhost/api/settings/database", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [CLI_TOKEN_HEADER]: validToken,
        },
        body: JSON.stringify({}),
      })
    );
    expect(validPost.status).toBe(200);
    assertNoStoreHeaders(validPost);
  });

  it("rejects bogus x-9r-cli-token and honors valid CLI token + pollToken on jobs routes with no-store headers", async () => {
    const validToken = await getConsistentMachineId("9r-cli-auth");

    const bogusCreate = await jobsPost(
      new Request("http://localhost/api/settings/database/jobs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [CLI_TOKEN_HEADER]: "apa-saja",
        },
        body: JSON.stringify({}),
      })
    );
    expect(bogusCreate.status).toBe(401);
    assertNoStoreHeaders(bogusCreate);

    const validCreate = await jobsPost(
      new Request("http://localhost/api/settings/database/jobs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [CLI_TOKEN_HEADER]: validToken,
        },
        body: JSON.stringify({}),
      })
    );
    expect(validCreate.status).toBe(202);
    assertNoStoreHeaders(validCreate);
    const created = await validCreate.json();
    expect(typeof created.jobId).toBe("string");
    expect(typeof created.pollToken).toBe("string");

    const ctx = { params: Promise.resolve({ jobId: created.jobId }) };

    const bogusPoll = await jobByIdGet(
      new Request(`http://localhost/api/settings/database/jobs/${created.jobId}`, {
        headers: { [CLI_TOKEN_HEADER]: "apa-saja" },
      }),
      ctx
    );
    expect(bogusPoll.status).toBe(401);
    assertNoStoreHeaders(bogusPoll);

    const cliPoll = await jobByIdGet(
      new Request(`http://localhost/api/settings/database/jobs/${created.jobId}`, {
        headers: { [CLI_TOKEN_HEADER]: validToken },
      }),
      ctx
    );
    expect(cliPoll.status).toBe(200);
    assertNoStoreHeaders(cliPoll);

    const tokenPoll = await jobByIdGet(
      new Request(`http://localhost/api/settings/database/jobs/${created.jobId}`, {
        headers: { "x-9r-poll-token": created.pollToken },
      }),
      ctx
    );
    expect(tokenPoll.status).toBe(200);
    assertNoStoreHeaders(tokenPoll);

    // Let background import job settle cleanly before temp dir teardown
    await new Promise((r) => setTimeout(r, 25));
  });

  it("rate-limits repeated password failures across database routes without blocking CLI or poll tokens", async () => {
    const validToken = await getConsistentMachineId("9r-cli-auth");
    const attackerIp = "198.51.100.77";
    recordSuccess(attackerIp);

    for (let i = 0; i < 4; i++) {
      const failRes = await databaseGet(
        new Request("http://localhost/api/settings/database", {
          headers: {
            "cf-connecting-ip": attackerIp,
            "x-9r-password": `wrong-guess-${i}`,
          },
        })
      );
      expect(failRes.status).toBe(401);
      assertNoStoreHeaders(failRes);
    }

    const fifthRes = await databaseGet(
      new Request("http://localhost/api/settings/database", {
        headers: {
          "cf-connecting-ip": attackerIp,
          "x-9r-password": "wrong-guess-5",
        },
      })
    );
    expect(fifthRes.status).toBe(429);
    assertNoStoreHeaders(fifthRes);
    expect(Number(fifthRes.headers.get("retry-after"))).toBeGreaterThan(0);

    // Even the default/correct password is blocked while IP is locked
    const lockedGet = await databaseGet(
      new Request("http://localhost/api/settings/database", {
        headers: {
          "cf-connecting-ip": attackerIp,
          "x-9r-password": process.env.INITIAL_PASSWORD || "xrouter123",
        },
      })
    );
    expect(lockedGet.status).toBe(429);
    assertNoStoreHeaders(lockedGet);

    const lockedJobsPost = await jobsPost(
      new Request("http://localhost/api/settings/database/jobs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": attackerIp,
        },
        body: JSON.stringify({ password: process.env.INITIAL_PASSWORD || "xrouter123" }),
      })
    );
    expect(lockedJobsPost.status).toBe(429);
    assertNoStoreHeaders(lockedJobsPost);

    // Valid CLI token still works even when IP is password-locked
    const cliGet = await databaseGet(
      new Request("http://localhost/api/settings/database", {
        headers: {
          "cf-connecting-ip": attackerIp,
          [CLI_TOKEN_HEADER]: validToken,
        },
      })
    );
    expect(cliGet.status).toBe(200);
    assertNoStoreHeaders(cliGet);

    // Verify jobs/[jobId] route also enforces password lockout while keeping pollToken fast-path open
    const jobCreate = await jobsPost(
      new Request("http://localhost/api/settings/database/jobs", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [CLI_TOKEN_HEADER]: validToken,
        },
        body: JSON.stringify({}),
      })
    );
    expect(jobCreate.status).toBe(202);
    const { jobId, pollToken } = await jobCreate.json();
    const ctx = { params: Promise.resolve({ jobId }) };

    const pollIp = "198.51.100.78";
    recordSuccess(pollIp);
    for (let i = 0; i < 4; i++) {
      const res = await jobByIdGet(
        new Request(`http://localhost/api/settings/database/jobs/${jobId}`, {
          headers: { "cf-connecting-ip": pollIp, "x-9r-password": `bad-${i}` },
        }),
        ctx
      );
      expect(res.status).toBe(401);
      assertNoStoreHeaders(res);
    }
    const fifthPoll = await jobByIdGet(
      new Request(`http://localhost/api/settings/database/jobs/${jobId}`, {
        headers: { "cf-connecting-ip": pollIp, "x-9r-password": "bad-5" },
      }),
      ctx
    );
    expect(fifthPoll.status).toBe(429);
    assertNoStoreHeaders(fifthPoll);

    const pollTokenRes = await jobByIdGet(
      new Request(`http://localhost/api/settings/database/jobs/${jobId}`, {
        headers: { "cf-connecting-ip": pollIp, "x-9r-poll-token": pollToken },
      }),
      ctx
    );
    expect(pollTokenRes.status).toBe(200);
    assertNoStoreHeaders(pollTokenRes);

    // Export warns via header when autoBackup contains unrecoverable foreign encrypted secrets
    const { getAdapter } = await import("../../src/lib/db/driver.js");
    const db = await getAdapter();
    const fakeHexBlob = `${"a".repeat(24)}:${"b".repeat(32)}:deadbeef`;
    db.run(
      `INSERT OR REPLACE INTO kv(scope, key, value) VALUES('autoBackup', 'config', ?)`,
      [JSON.stringify({ enabled: true, channel: "telegram", tgBotToken: fakeHexBlob, ghToken: "" })]
    );
    const warnExportRes = await databaseGet(
      new Request("http://localhost/api/settings/database", {
        headers: { [CLI_TOKEN_HEADER]: validToken },
      })
    );
    expect(warnExportRes.status).toBe(200);
    expect(warnExportRes.headers.get("x-autobackup-unrecoverable")).toBe("tgBotToken");

    await new Promise((r) => setTimeout(r, 25));
  });
});
