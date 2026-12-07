import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { VeniceExecutor } = await import("../../open-sse/executors/venice.js");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "venice-proxies-"));

function writeProxyFile(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  return file;
}

function withEnv(vars, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("venice proxy file resolution", async (t) => {
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  await t.test("VENICE_PROXY_FILE wins and lines are trimmed + deduped", () => {
    const file = writeProxyFile(tmp, "explicit.txt", " 1.1.1.1:80 \n\n1.1.1.1:80\n2.2.2.2:81\n");
    const ex = withEnv({ VENICE_PROXY_FILE: file, DATA_DIR: path.join(tmp, "nope") }, () => new VeniceExecutor());
    assert.deepEqual(ex.localProxies, ["1.1.1.1:80", "2.2.2.2:81"]);
  });

  await t.test("falls back to <DATA_DIR>/venice-proxies.txt", () => {
    const dataDir = path.join(tmp, "data1");
    fs.mkdirSync(dataDir, { recursive: true });
    writeProxyFile(dataDir, "venice-proxies.txt", "3.3.3.3:82\n");
    const ex = withEnv({ VENICE_PROXY_FILE: undefined, DATA_DIR: dataDir }, () => new VeniceExecutor());
    assert.deepEqual(ex.localProxies, ["3.3.3.3:82"]);
  });

  await t.test("the checkout root is the next candidate", () => {
    const checkout = path.join(tmp, "checkout");
    fs.mkdirSync(checkout, { recursive: true });
    writeProxyFile(checkout, "venice-proxies.txt", "4.4.4.4:83\n");
    const cwd = process.cwd();
    try {
      process.chdir(checkout);
      const ex = withEnv({ VENICE_PROXY_FILE: undefined, DATA_DIR: path.join(tmp, "missing-dir") }, () => new VeniceExecutor());
      assert.deepEqual(ex.localProxies, ["4.4.4.4:83"]);
    } finally {
      process.chdir(cwd);
    }
  });

  await t.test("an empty file falls through to the next candidate instead of winning", () => {
    const dataDir = path.join(tmp, "data2");
    fs.mkdirSync(dataDir, { recursive: true });
    writeProxyFile(dataDir, "venice-proxies.txt", "\n  \n");
    const checkout = path.join(tmp, "checkout2");
    fs.mkdirSync(checkout, { recursive: true });
    writeProxyFile(checkout, "venice-proxies.txt", "5.5.5.5:84\n");
    const cwd = process.cwd();
    try {
      process.chdir(checkout);
      const ex = withEnv({ VENICE_PROXY_FILE: undefined, DATA_DIR: dataDir }, () => new VeniceExecutor());
      assert.deepEqual(ex.localProxies, ["5.5.5.5:84"]);
    } finally {
      process.chdir(cwd);
    }
  });

  await t.test("no file anywhere yields an empty pool, not a throw", () => {
    const empty = path.join(tmp, "empty");
    fs.mkdirSync(empty, { recursive: true });
    const cwd = process.cwd();
    try {
      process.chdir(empty);
      const ex = withEnv({ VENICE_PROXY_FILE: undefined, DATA_DIR: path.join(tmp, "absent") }, () => new VeniceExecutor());
      assert.deepEqual(ex.localProxies, []);
      assert.equal(ex.resolveProxy({}), null);
    } finally {
      process.chdir(cwd);
    }
  });
});
