import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

export function copyStandaloneAssets({ projectRoot = process.cwd(), distDir = process.env.NEXT_DIST_DIR || ".next" } = {}) {
  if (process.env.NEXT_TRACING_ROOT_MODE === "workspace") {
    console.log("[standalone-assets] Skipping workspace-traced CLI build; CLI packaging handles assets");
    return;
  }

  const buildDir = resolve(projectRoot, distDir);
  const standaloneDir = resolve(buildDir, "standalone");

  if (!existsSync(standaloneDir)) {
    console.log(`[standalone-assets] No standalone build found at ${standaloneDir}`);
    return;
  }

  const staticSource = resolve(buildDir, "static");
  const staticDestination = resolve(standaloneDir, distDir, "static");
  if (existsSync(staticSource)) {
    cpSync(staticSource, staticDestination, { recursive: true, force: true });
    console.log(`[standalone-assets] Copied static assets to ${staticDestination}`);
  }

  // Next.js standalone requires the entire server artifact directory (including app & pages)
  const serverSource = resolve(buildDir, "server");
  const serverDestination = resolve(standaloneDir, distDir, "server");
  if (existsSync(serverSource)) {
    cpSync(serverSource, serverDestination, { recursive: true, force: true });
    console.log(`[standalone-assets] Copied server build artifacts to ${serverDestination}`);
  }

  const publicSource = resolve(projectRoot, "public");
  const publicDestination = resolve(standaloneDir, "public");
  if (existsSync(publicSource)) {
    cpSync(publicSource, publicDestination, { recursive: true, force: true });
    console.log(`[standalone-assets] Copied public assets to ${publicDestination}`);
  }

  // Without it beside server.js the standalone build serves requests unsanitized.
  const serverWrapperSource = resolve(projectRoot, "custom-server.js");
  const serverWrapperDestination = resolve(standaloneDir, "custom-server.js");
  if (existsSync(serverWrapperSource)) {
    cpSync(serverWrapperSource, serverWrapperDestination, { force: true });
    console.log(`[standalone-assets] Copied custom-server.js to ${serverWrapperDestination}`);
  }

  // Ensure server.js in standalone exposes native require to global scope even if launched directly
  const standaloneServer = resolve(standaloneDir, "server.js");
  if (existsSync(standaloneServer)) {
    try {
      let serverCode = readFileSync(standaloneServer, "utf8");
      // Strip any previous hook cleanly
      serverCode = serverCode.replace(/^if \(typeof globalThis !== "undefined"\) \{[\s\S]*?\}\n\}\n/, "");
      serverCode = serverCode.replace(/^if \(typeof globalThis !== "undefined"\) \{[\s\S]*?\}\n/, "");
      const hook = `if (typeof globalThis !== "undefined") {\n  globalThis.__xrouter_native_require__ = require;\n  globalThis.__non_webpack_require__ = require;\n  try { globalThis.__xrouter_wreq__ = require("wreq-js"); } catch {}\n}\n`;
      writeFileSync(standaloneServer, hook + serverCode, "utf8");
      console.log(`[standalone-assets] Injected native require hook into ${standaloneServer}`);
    } catch {}
  }

  // Copy src/lib/mimoReverseProxy.js and src/lib/mimoLoginSession.js so Xiaomi MiMo login reverse proxy works in standalone
  const proxySrc = resolve(projectRoot, "src", "lib", "mimoReverseProxy.js");
  const proxyDest = resolve(standaloneDir, "src", "lib", "mimoReverseProxy.js");
  if (existsSync(proxySrc)) {
    cpSync(proxySrc, proxyDest, { force: true });
  }
  const mimoSrc = resolve(projectRoot, "src", "lib", "mimoLoginSession.js");
  const mimoDest = resolve(standaloneDir, "src", "lib", "mimoLoginSession.js");
  if (existsSync(mimoSrc)) {
    cpSync(mimoSrc, mimoDest, { force: true });
  }

  const guardSrc = resolve(projectRoot, "src", "dashboardGuard.js");
  const guardDest = resolve(standaloneDir, "src", "dashboardGuard.js");
  if (existsSync(guardSrc)) {
    cpSync(guardSrc, guardDest, { force: true });
  }

  const hooksSrc = resolve(projectRoot, "scripts", "auth-guard-hooks.mjs");
  const hooksDest = resolve(standaloneDir, "scripts", "auth-guard-hooks.mjs");
  if (existsSync(hooksSrc)) {
    cpSync(hooksSrc, hooksDest, { force: true });
    console.log(`[standalone-assets] Copied scripts/auth-guard-hooks.mjs to ${hooksDest}`);
  }

  // Copy the whole open-sse source tree into standalone. Code in src/ resolves it
// through the jsconfig alias (`open-sse/*` → ./open-sse/*), and the dynamic
// imports inside that chain (`await import("open-sse/rtk/kernelPrompt.js")`) are
// not always picked up by the file tracer. A missing file there makes AuthGuard
// fail closed and the gateway answers 503 on every route, so keep the runtime
// copy exact rather than relying on tracing alone.
const openSseSrc = resolve(projectRoot, "open-sse");
const openSseDest = resolve(standaloneDir, "open-sse");
if (existsSync(openSseSrc)) {
  cpSync(openSseSrc, openSseDest, {
    recursive: true,
    force: true,
    filter: (src) => !/[\\/](node_modules|\.old|\.cache)([\\/]|$)/.test(src),
  });
  console.log(`[standalone-assets] Copied open-sse source to ${openSseDest}`);
}

// Copy agy-mcp-server.mjs so the opt-in Antigravity ACP transport can spawn its stdio MCP shim in standalone mode
const agyMcpSrc = resolve(projectRoot, "open-sse", "lib", "agy-mcp-server.mjs");
const agyMcpDest = resolve(standaloneDir, "open-sse", "lib", "agy-mcp-server.mjs");
if (existsSync(agyMcpSrc)) {
  cpSync(agyMcpSrc, agyMcpDest, { force: true });
  console.log(`[standalone-assets] Copied agy-mcp-server.mjs to ${agyMcpDest}`);
}

  // Copy wreq-js and @wreq-js native bindings so TLS fingerprint impersonation works in standalone mode
  const standaloneDirs = [standaloneDir];
  try {
    const pkgJson = resolve(projectRoot, "package.json");
    if (existsSync(pkgJson)) {
      const pkg = JSON.parse(readFileSync(pkgJson, "utf8"));
      if (pkg.name) {
        const nested = resolve(standaloneDir, pkg.name);
        if (existsSync(nested) && !standaloneDirs.includes(nested)) {
          standaloneDirs.push(nested);
        }
      }
    }
  } catch {}

  const wreqSrc = resolve(projectRoot, "node_modules", "wreq-js");
  const wreqBindingSrc = resolve(projectRoot, "node_modules", "@wreq-js");

  for (const targetDir of standaloneDirs) {
    const wreqDest = resolve(targetDir, "node_modules", "wreq-js");
    if (existsSync(wreqSrc)) {
      cpSync(wreqSrc, wreqDest, { recursive: true, force: true });
      console.log(`[standalone-assets] Copied wreq-js to ${wreqDest}`);
    }
    const wreqBindingDest = resolve(targetDir, "node_modules", "@wreq-js");
    if (existsSync(wreqBindingSrc)) {
      cpSync(wreqBindingSrc, wreqBindingDest, { recursive: true, force: true });
      console.log(`[standalone-assets] Copied @wreq-js to ${wreqBindingDest}`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(dirname(fileURLToPath(import.meta.url)), "copy-standalone-assets.mjs")) {
  copyStandaloneAssets();
}
