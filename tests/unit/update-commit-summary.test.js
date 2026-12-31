import test from "node:test";
import assert from "node:assert/strict";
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
`;
register(`data:text/javascript;base64,${Buffer.from(hookCode).toString("base64")}`);

test("parseCommitEntry extracts short sha, subject, summary, author, and date", async () => {
  const { __test__ } = await import("../../src/lib/updateCheck.js");
  const longTail = "Final feature item that must remain visible without truncation";
  const entry = __test__.parseCommitEntry({
    sha: "12c77a74abcdef1234567890abcdef1234567890",
    commit: {
      message: `feat(release): v0.3.1\n\n### Summary\n- **Large-Scale Pools**: Added \\providerConnections\\ pagination, \\getProviderConnectionsPage()\\, \\PATCH\\/\\DELETE\\ bulk actions, and ${"x ".repeat(220)}${longTail}`,
      author: { name: "naummi", date: "2026-12-29T14:00:00Z" },
    },
  });

  assert.equal(entry.sha, "12c77a7");
  assert.equal(entry.subject, "feat(release): v0.3.1");
  assert.doesNotMatch(entry.summary, /^#{0,6}\s*Summary\s*$/im);
  assert.doesNotMatch(entry.summary, /\\/);
  assert.match(entry.summary, /- \*\*Large-Scale Pools\*\*: Added `providerConnections` pagination, `getProviderConnectionsPage\(\)`, `PATCH`\/`DELETE` bulk actions/);
  assert.ok(entry.summary.includes(longTail), "Full summary must not be truncated");
  assert.equal(entry.author, "naummi");
  assert.equal(entry.date, "2026-12-29T14:00:00Z");

  const singleLine = __test__.parseCommitEntry({
    sha: "cf4d029900000000000000000000000000000000",
    commit: {
      message: "fix(ui): minor polish",
      committer: { date: "2026-12-29T15:00:00Z" },
    },
    author: { login: "johsua092-ui" },
  });
  assert.equal(singleLine.sha, "cf4d029");
  assert.equal(singleLine.subject, "fix(ui): minor polish");
  assert.equal(singleLine.summary, "");
  assert.equal(singleLine.author, "johsua092-ui");
});
