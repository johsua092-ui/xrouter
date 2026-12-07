// Node loader hooks so custom-server.js can import the Next.js source tree
// (src/* uses "@/..." aliases, plus a few CJS packages with named exports).
// Only used by the auth guard — Next.js itself bundles normally via webpack.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..") + path.sep;
const SRC = ROOT + "src" + path.sep;
const OPENSSE = ROOT + "open-sse" + path.sep;

function tryResolve(p) {
  if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  for (const ext of [".js", ".mjs"]) if (fs.existsSync(p + ext)) return p + ext;
  if (fs.existsSync(p) && fs.statSync(p).isDirectory()) {
    for (const idx of ["index.js", "index.mjs"]) {
      const q = path.join(p, idx);
      if (fs.existsSync(q)) return q;
    }
  }
  return null;
}

// node-machine-id is CJS whose named exports the ESM lexer cannot see. The
// previous shim bridged it with createRequire, but with the synchronous loader
// hooks that produced "Cannot require() ES Module ... in a cycle" (the package
// resolves to its npm "browser"/noop entry in that graph). Reimplement the two
// exports directly — Linux behaviour of node-machine-id: read the dbus/system
// machine-id, return it raw or its sha256. Callers persist the value to
// DATA_DIR/machine-id, so this only ever feeds the first run.
const NMID_SHIM = `
import fs from "node:fs";
import crypto from "node:crypto";
function readRaw() {
  for (const p of ["/var/lib/dbus/machine-id", "/etc/machine-id"]) {
    try {
      const v = fs.readFileSync(p, "utf8").trim();
      if (v) return v;
    } catch {}
  }
  return "";
}
export function machineIdSync(original) {
  const id = readRaw() || (globalThis.__xrouter_machine_id_fallback ||= crypto.randomUUID());
  return original ? id : crypto.createHash("sha256").update(id).digest("hex");
}
export function machineId(original) {
  return Promise.resolve(machineIdSync(original));
}
export default { machineIdSync, machineId };
`;

// Self-contained NextResponse shim so the auth guard doesn't depend on Next.js internal server.js
// which gets pruned in Next.js standalone tracing builds.
const NEXT_SERVER_SHIM = `
export class NextResponse extends Response {
  static json(body, init = {}) {
    const headers = new Headers(init.headers);
    headers.set("content-type", "application/json; charset=utf-8");
    return new NextResponse(JSON.stringify(body), { ...init, headers });
  }
  static redirect(url, status = 307) {
    const headers = new Headers();
    headers.set("location", typeof url === "string" ? url : (url.href || String(url)));
    return new NextResponse(null, { status: typeof status === "number" ? status : 307, headers });
  }
  static next(init = {}) {
    const headers = new Headers(init.headers);
    headers.set("x-middleware-next", "1");
    return new NextResponse(null, { status: 200, headers });
  }
}
export default { NextResponse };
`;

// UUID v4 fallback shim
const UUID_SHIM = `
import crypto from "node:crypto";
export const v4 = () => crypto.randomUUID();
export default { v4 };
`;

// data: URLs work with the worker-thread loader but not with the synchronous
// one (it stats the specifier as a path), so the sync flavour pairs the same
// data: URLs with a load() hook that returns the source inline.
// One alias table used by both hook flavours below.
// Returns a loader result to short-circuit, or null to fall through to the
// default resolver (including the "let Node resolve it normally" cases).
function aliasResult(specifier) {
  if (specifier.startsWith("@/")) {
    const r = tryResolve(SRC + specifier.slice(2));
    if (r) return { url: pathToFileURL(r).href, shortCircuit: true };
  }
  if (specifier === "open-sse" || specifier.startsWith("open-sse/")) {
    const sub = specifier === "open-sse" ? "index.js" : specifier.slice("open-sse/".length);
    const r = tryResolve(OPENSSE + sub);
    if (r) return { url: pathToFileURL(r).href, shortCircuit: true };
  }
  if (specifier === "next/server") {
    const nextServerPath = path.join(ROOT, "node_modules", "next", "server.js");
    if (fs.existsSync(nextServerPath)) {
      return { url: pathToFileURL(nextServerPath).href, shortCircuit: true };
    }
    return { url: "data:text/javascript," + encodeURIComponent(NEXT_SERVER_SHIM), shortCircuit: true };
  }
  if (specifier === "node-machine-id") {
    return { url: "data:text/javascript," + encodeURIComponent(NMID_SHIM), shortCircuit: true };
  }
  if (specifier === "uuid") {
    const uuidPath = path.join(ROOT, "node_modules", "uuid");
    if (fs.existsSync(uuidPath)) return null; // real package available
    return { url: "data:text/javascript," + encodeURIComponent(UUID_SHIM), shortCircuit: true };
  }
  return null;
}

// Async hooks, used by module.register() (worker-thread hooks).
export async function resolve(specifier, context, next) {
  const hit = aliasResult(specifier);
  return hit || next(specifier, context);
}

// Synchronous hooks, used by module.registerHooks() (Node >= 22.15).
// In-thread, so a resolve costs microseconds instead of a synchronous
// round-trip to the loader thread — that round-trip measured ~110 ms per
// dynamic request when module.register() was the only option.
export function resolveSync(specifier, context, nextResolve) {
  const hit = aliasResult(specifier);
  return hit || nextResolve(specifier, context);
}

// Companion load hook for the synchronous flavour: serve the shim sources we
// handed out as data: URLs above.
export function loadSync(url, context, nextLoad) {
  // Only text/javascript data: URLs are ours. Handle both the plain and the
  // base64 form, and ignore any parameters (;charset=...) a caller may add, so
  // a third-party data: import is served correctly instead of as garbage.
  if (typeof url === "string" && url.startsWith("data:text/javascript")) {
    const comma = url.indexOf(",");
    if (comma !== -1) {
      const meta = url.slice("data:".length, comma);
      const payload = url.slice(comma + 1);
      let source;
      try {
        source = /;base64$/i.test(meta)
          ? Buffer.from(payload, "base64").toString("utf8")
          : decodeURIComponent(payload);
      } catch {
        return nextLoad(url, context);
      }
      return { format: "module", source, shortCircuit: true };
    }
  }
  return nextLoad(url, context);
}