import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const isLinux = os.platform() === "linux";

describe.skipIf(!isLinux)("tailscale daemon detection (#5988)", () => {
  let dataDir;
  let fakeBinDir;
  let daemon;
  let tailscale;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-ts-detect-"));
    fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-ts-fakebin-"));
    process.env.DATA_DIR = dataDir;
    vi.resetModules();
    daemon = null;
  });

  afterEach(() => {
    if (daemon) {
      try { process.kill(-daemon.pid, "SIGKILL"); } catch { /* already gone */ }
      daemon = null;
    }
    delete process.env.DATA_DIR;
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
  });

  async function loadModule() {
    tailscale = await import("../../src/lib/tunnel/tailscale/tailscale.js");
    return tailscale;
  }

  function startFakeDaemon(extraArgs) {
    const script = path.join(fakeBinDir, "tailscaled");
    fs.writeFileSync(script, "#!/bin/sh\nsleep 60\n", { mode: 0o755 });
    daemon = spawn(script, [`--socket=${tailscale.TAILSCALE_SOCKET}`, ...extraArgs], {
      detached: true,
      stdio: "ignore",
    });
    daemon.unref();
  }

  async function waitAlive(expected, timeoutMs = 3000) {
    const start = Date.now();
    for (;;) {
      if (tailscale.isDaemonAlive() === expected) return;
      if (Date.now() - start > timeoutMs) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  it("reports no daemon when nothing runs on the custom socket", async () => {
    await loadModule();
    expect(tailscale.isDaemonAlive()).toBe(false);
  });

  it("detects a running userspace-networking daemon", async () => {
    await loadModule();
    startFakeDaemon(["--tun=userspace-networking"]);
    await waitAlive(true);
    expect(tailscale.isDaemonAlive()).toBe(true);
  });

  it("detects a running TUN daemon", async () => {
    await loadModule();
    startFakeDaemon([]);
    await waitAlive(true);
    expect(tailscale.isDaemonAlive()).toBe(true);
  });
});
