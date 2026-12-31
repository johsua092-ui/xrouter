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

test("buildUpdateNotifications splits N commits behind into N distinct notifications and scopes modal to clicked commit", async () => {
  const { buildUpdateNotifications, selectCommitForNotification } = await import(
    "../../src/shared/utils/updateNotification.js"
  );

  const twoBehind = {
    hasUpdate: true,
    behindBy: 2,
    currentRevision: "12c77a7",
    latestVersion: "git-84f0f62",
    pendingCommits: [
      { sha: "84f0f62", subject: "feat(release): v0.3.2", summary: "## Summary 2", author: "naummi", date: "2026-12-31T06:13:57Z" },
      { sha: "0062dca", subject: "feat(release): v0.3.1", summary: "## Summary 1", author: "naummi", date: "2026-12-29T13:58:39Z" },
    ],
  };

  const entries = buildUpdateNotifications(twoBehind);
  assert.equal(entries.length, 2);
  // Oldest inserted first, newest inserted last so newest stays at top on DESC read
  assert.equal(entries[0].dedupeKey, "commit:0062dca");
  assert.equal(entries[0].title, "Update available");
  assert.equal(entries[0].body, "feat(release): v0.3.1");
  assert.equal(entries[0].link, "/dashboard/profile?commit=0062dca");

  assert.equal(entries[1].dedupeKey, "commit:84f0f62");
  assert.equal(entries[1].body, "feat(release): v0.3.2");
  assert.equal(entries[1].link, "/dashboard/profile?commit=84f0f62");

  // Clicking notification #1 shows ONLY commit 0062dca (never 84f0f62)
  const pickedFirst = selectCommitForNotification(entries[0], twoBehind);
  assert.equal(pickedFirst.isScopedCommit, true);
  assert.equal(pickedFirst.commitsToRender.length, 1);
  assert.equal(pickedFirst.commitsToRender[0].sha, "0062dca");
  assert.equal(pickedFirst.commitsToRender[0].summary, "## Summary 1");

  // Clicking notification #2 shows ONLY commit 84f0f62
  const pickedSecond = selectCommitForNotification(entries[1], twoBehind);
  assert.equal(pickedSecond.isScopedCommit, true);
  assert.equal(pickedSecond.commitsToRender.length, 1);
  assert.equal(pickedSecond.commitsToRender[0].sha, "84f0f62");
  assert.equal(pickedSecond.commitsToRender[0].summary, "## Summary 2");

  // 10 commits behind produces 10 separate commit notifications
  const tenBehind = {
    hasUpdate: true,
    behindBy: 10,
    pendingCommits: Array.from({ length: 10 }, (_, idx) => ({
      sha: `000000${idx}`,
      subject: `commit ${idx}`,
      summary: `body ${idx}`,
    })),
  };
  const tenEntries = buildUpdateNotifications(tenBehind);
  assert.equal(tenEntries.length, 10);
  const pickedSeventh = selectCommitForNotification(tenEntries[3], tenBehind);
  assert.equal(pickedSeventh.commitsToRender.length, 1);
  assert.equal(pickedSeventh.commitsToRender[0].sha, tenEntries[3].link.split("commit=")[1]);
});
