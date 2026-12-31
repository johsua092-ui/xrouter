/**
 * Build per-commit notification entries so N commits behind become N separate
 * notifications instead of merging multiple summaries into one item.
 * @param {object} info Result from getUpdateInfo()
 */
export function buildUpdateNotifications(info) {
  if (!info || !info.hasUpdate) return [];

  const commits = Array.isArray(info.pendingCommits) ? info.pendingCommits.filter((c) => c?.subject) : [];
  if (commits.length > 0) {
    // Oldest -> newest so newest lands first under ORDER BY createdAt DESC, rowid DESC
    return [...commits].reverse().map((commit) => {
      const sha = String(commit.sha || "").trim();
      const subject = String(commit.subject || "").trim();
      const dedupeKey = sha ? `commit:${sha}` : `subject:${subject.slice(0, 64)}`;
      const link = sha ? `/dashboard/profile?commit=${encodeURIComponent(sha)}` : "/dashboard/profile";
      return {
        kind: "update",
        severity: "info",
        title: "Update available",
        body: subject,
        link,
        dedupeKey,
      };
    });
  }

  const versionTag = info.latestVersion || info.currentRevision || info.currentVersion || "latest";
  const body =
    (typeof info.commitMessage === "string" && info.commitMessage.trim()) ||
    (Array.isArray(info.releaseNotes) && info.releaseNotes[0]) ||
    "A newer release is on the repository.";

  return [
    {
      kind: "update",
      severity: "info",
      title: `Update available: ${versionTag}`,
      body,
      link: "/dashboard/profile",
      dedupeKey: String(versionTag),
    },
  ];
}

/**
 * Extract target commit SHA from a notification link (`/dashboard/profile?commit=<sha>`).
 */
export function extractCommitShaFromLink(link) {
  if (typeof link !== "string" || !link.trim()) return "";
  try {
    const parsed = new URL(link, "http://localhost");
    return String(parsed.searchParams.get("commit") || "").trim();
  } catch {
    return "";
  }
}

/**
 * Resolve only the specific commit belonging to the clicked update notification.
 * Prevents N pending commits from all merging into one modal.
 */
export function selectCommitForNotification(notif, updateInfo) {
  const pending = Array.isArray(updateInfo?.pendingCommits) ? updateInfo.pendingCommits : [];
  if (!notif || pending.length === 0) {
    return { matchedCommit: null, commitsToRender: pending, isScopedCommit: false };
  }

  const sha = extractCommitShaFromLink(notif.link);
  if (sha) {
    const bySha = pending.find((c) => c?.sha === sha);
    if (bySha) {
      return { matchedCommit: bySha, commitsToRender: [bySha], isScopedCommit: true };
    }
    return {
      matchedCommit: {
        sha,
        subject: String(notif.body || notif.title || "Update available").trim(),
        summary: "",
        author: "",
        date: "",
      },
      commitsToRender: [
        {
          sha,
          subject: String(notif.body || notif.title || "Update available").trim(),
          summary: "",
          author: "",
          date: "",
        },
      ],
      isScopedCommit: true,
    };
  }

  // Legacy notification fallback: match exact single commit subject if present
  const bodyLines = String(notif.body || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (bodyLines.length === 1) {
    const bySubject = pending.find((c) => c?.subject === bodyLines[0]);
    if (bySubject) {
      return { matchedCommit: bySubject, commitsToRender: [bySubject], isScopedCommit: true };
    }
  }

  return { matchedCommit: null, commitsToRender: pending, isScopedCommit: false };
}
