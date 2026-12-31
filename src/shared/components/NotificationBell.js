"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import ReactMarkdown from "react-markdown";
import ChangelogModal from "./ChangelogModal";
import Modal from "./Modal";
import Button from "./Button";
import { useSessionStore } from "@/store/sessionStore";
import { useTaskStore } from "@/store/taskStore";
import { revealBackgroundedTasks } from "./LongTaskBanner";
import { selectCommitForNotification } from "@/shared/utils/updateNotification";

const POLL_MS = 60000;

const SEVERITY_STYLE = {
  error: { dot: "bg-red-500", text: "text-red-500", icon: "error" },
  warning: { dot: "bg-amber-500", text: "text-amber-500", icon: "warning" },
  info: { dot: "bg-primary", text: "text-primary", icon: "info" },
};

const COMMIT_MD_COMPONENTS = {
  h1: ({ children }) => <h4 className="mt-2 first:mt-0 text-xs font-semibold text-text-main">{children}</h4>,
  h2: ({ children }) => <h4 className="mt-2 first:mt-0 text-xs font-semibold text-primary">{children}</h4>,
  h3: ({ children }) => <h5 className="mt-1.5 first:mt-0 text-[11px] font-semibold text-text-main">{children}</h5>,
  p: ({ children }) => <p className="my-1 first:mt-0 last:mb-0 leading-relaxed">{children}</p>,
  ul: ({ children }) => <ul className="my-1 list-disc pl-4 space-y-0.5">{children}</ul>,
  ol: ({ children }) => <ol className="my-1 list-decimal pl-4 space-y-0.5">{children}</ol>,
  li: ({ children }) => <li className="leading-relaxed">{children}</li>,
  strong: ({ children }) => <strong className="font-semibold text-text-main">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  code: ({ className, children, ...props }) => {
    if (className) {
      return <code className={className} {...props}>{children}</code>;
    }
    return (
      <code className="rounded bg-surface px-1 py-0.5 font-mono text-[10px] text-primary border border-border-subtle/70 break-words">
        {children}
      </code>
    );
  },
  pre: ({ children }) => (
    <pre className="my-1.5 overflow-x-auto rounded bg-surface p-2 font-mono text-[10px] text-text-main border border-border-subtle">
      {children}
    </pre>
  ),
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-primary underline break-all hover:opacity-80"
    >
      {children}
    </a>
  ),
  blockquote: ({ children }) => (
    <blockquote className="my-1 border-l-2 border-primary/40 pl-2 text-text-muted/90">
      {children}
    </blockquote>
  ),
};

/**
 * Notification bell: quota pressure, updates and anything the scan route
 * derives. A key-signed session gets nothing - these messages describe this
 * install, not the caller's own key.
 */
export default function NotificationBell() {
  const router = useRouter();
  const role = useSessionStore((state) => state.role);
  const isAdmin = role !== "apikey";
  const [open, setOpen] = useState(false);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateInfo, setUpdateInfo] = useState(null);
  const [updateLoading, setUpdateLoading] = useState(false);
  const [selectedUpdateNotif, setSelectedUpdateNotif] = useState(null);
  const [items, setItems] = useState([]);
  const [unread, setUnread] = useState(0);
  const [jobs, setJobs] = useState([]);
  const [popoverLayout, setPopoverLayout] = useState(null);
  const ref = useRef(null);
  const popoverRef = useRef(null);

  const computePopoverLayout = useCallback(() => {
    if (typeof window === "undefined") return null;
    const btnRect = ref.current?.getBoundingClientRect();
    const vw = window.visualViewport?.width || window.innerWidth;
    const vh = window.visualViewport?.height || window.innerHeight;
    const margin = vw < 640 ? 12 : 16;
    const width = Math.max(240, Math.min(360, vw - margin * 2));
    const top = btnRect
      ? Math.min(Math.max(margin, btnRect.bottom + 8), Math.max(margin, vh - 180))
      : margin + 48;
    const idealLeft = btnRect ? btnRect.right - width : vw - width - margin;
    const left = Math.max(margin, Math.min(idealLeft, vw - width - margin));
    const maxHeight = Math.max(180, vh - top - margin);
    return { top, left, width, maxHeight };
  }, []);

  const load = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const res = await fetch("/api/notifications", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      setItems(Array.isArray(data.notifications) ? data.notifications : []);
      setUnread(Number(data.unread) || 0);
    } catch {
      // A failed poll must not disturb the header.
    }
  }, [isAdmin]);

  // Conditions are derived server-side (deduped); polling keeps the badge fresh
  // without a socket, and the scan is cheap because nothing new is written twice.
  useEffect(() => {
    if (!isAdmin) return undefined;
    load();
    fetch("/api/notifications/scan", { cache: "no-store" }).catch(() => {});
    const timer = setInterval(() => {
      load();
      fetch("/api/notifications/scan", { cache: "no-store" }).catch(() => {});
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [isAdmin, load]);

  useEffect(() => {
    if (!open) return undefined;
    const updatePosition = () => {
      setPopoverLayout(computePopoverLayout());
    };
    updatePosition();
    const onPointerDown = (e) => {
      const inTrigger = ref.current && ref.current.contains(e.target);
      const inPopover = popoverRef.current && popoverRef.current.contains(e.target);
      if (!inTrigger && !inPopover) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    window.visualViewport?.addEventListener("resize", updatePosition);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      window.visualViewport?.removeEventListener("resize", updatePosition);
    };
  }, [open, computePopoverLayout]);

  // Running server-side operations. Listed here so a job that outlived the page
  // that started it is still reachable: the banner sits collapsed in a corner
  // with nothing pointing at it, and "where did that import go" has no answer
  // without this list.
  const loadJobs = useCallback(async () => {
    if (!isAdmin) return;
    const live = [];
    try {
      // The proxy-import job predates the generic runner and keeps its own
      // store, so both lists are read and shown as one queue: to the operator
      // "an operation I started is still running" does not depend on which
      // subsystem happens to own it.
      const [imports, generic] = await Promise.all([
        fetch("/api/proxy-pools/import-jobs", { cache: "no-store" })
          .then((r) => (r.ok ? r.json() : { jobs: [] }))
          .catch(() => ({ jobs: [] })),
        fetch("/api/dashboard-jobs", { cache: "no-store" })
          .then((r) => (r.ok ? r.json() : { jobs: [] }))
          .catch(() => ({ jobs: [] })),
      ]);

      for (const job of Array.isArray(imports.jobs) ? imports.jobs : []) {
        if (job.status === "queued" || job.status === "running") {
          live.push({
            id: job.id,
            taskId: "proxy-pools-import",
            title: "Importing proxies",
            message: job.message || "",
            progress: Number(job.progress) || 0,
            href: "/dashboard/proxy-pools",
          });
        }
      }
      for (const job of Array.isArray(generic.jobs) ? generic.jobs : []) {
        if (job.status === "queued" || job.status === "running") {
          live.push({
            id: job.id,
            // The banner for this job is keyed the same way on the task store,
            // which is how the click below knows whether to reopen a banner it
            // is already rendering or to navigate to the page that owns it.
            taskId: `dashboard-job-${job.kind}`,
            title: job.title || job.kind,
            message: job.message || "",
            progress: Number(job.progress) || 0,
            href: "/dashboard/proxy-pools",
          });
        }
      }
      live.sort((a, b) => (a.id < b.id ? 1 : -1));
      setJobs(live);
    } catch {
      // A failed poll must not disturb the header.
    }
  }, [isAdmin]);

  useEffect(() => {
    if (!isAdmin) return undefined;
    loadJobs();
    const timer = setInterval(loadJobs, 4000);
    return () => clearInterval(timer);
  }, [isAdmin, loadJobs]);

  // The task store holds whatever banner is mounted; when a job is showing there
  // already the bell only mirrors its state, and clicking must not expand two
  // cards for one operation. (The selector returns the store array itself, not
  // a derived .map(): a derived array is a new reference every render, which
  // re-subscribes the component on every paint and loops the page to death.)
  const tasks = useTaskStore((state) => state.tasks);
  const taskIds = useMemo(() => tasks.map((t) => t.id), [tasks]);

  const markAllRead = async () => {
    setUnread(0);
    setItems((prev) => prev.map((n) => ({ ...n, read: true })));
    try {
      const res = await fetch("/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "read", id: "all" }),
      });
      if (res.ok) {
        const data = await res.json();
        if (Number.isFinite(data.unread)) setUnread(data.unread);
      }
    } catch {
      load();
    }
  };

  const markOneRead = async (notif) => {
    if (!notif?.id || notif.read) return;
    setUnread((prev) => Math.max(0, prev - 1));
    setItems((prev) => prev.map((item) => (item.id === notif.id ? { ...item, read: true } : item)));
    try {
      const res = await fetch("/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "read", id: notif.id }),
      });
      if (res.ok) {
        const data = await res.json();
        if (Number.isFinite(data.unread)) setUnread(data.unread);
      }
    } catch {
      load();
    }
  };

  const openUpdateDetails = async (notif) => {
    setSelectedUpdateNotif(notif);
    setUpdateModalOpen(true);
    setUpdateLoading(true);
    try {
      const res = await fetch("/api/version", { cache: "no-store" });
      if (res.ok) {
        const data = await res.json();
        setUpdateInfo(data);
      }
    } catch {
      // Keep notification fallback details if live version lookup fails.
    } finally {
      setUpdateLoading(false);
    }
  };

  const handleNotificationClick = (notif) => {
    setOpen(false);
    markOneRead(notif);
    if (notif.kind === "update") {
      openUpdateDetails(notif);
      return;
    }
    if (notif.link) {
      router.push(notif.link);
    }
  };

  if (!isAdmin) return null;

  const visible = items.filter((n) => !n.cleared);
  const {
    matchedCommit: modalCommit,
    commitsToRender: modalCommits,
    isScopedCommit,
  } = selectCommitForNotification(selectedUpdateNotif, updateInfo);

  return (
    <div className="relative z-[60]" ref={ref}>
      <button
        type="button"
        onClick={() =>
          setOpen((v) => {
            // Refresh on open: a poll interval is right for the badge, but a
            // user opening the panel is asking "what is running right now"
            // and must not wait out the remainder of a 4s tick.
            if (!v) {
              setPopoverLayout(computePopoverLayout());
              loadJobs();
            }
            return !v;
          })
        }
        className="relative flex items-center justify-center size-8 rounded-lg text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors"
        title="Notifications"
        aria-label={`Notifications${unread ? `, ${unread} unread` : ""}`}
        aria-expanded={open}
      >
        <span className="material-symbols-outlined text-[20px]">notifications</span>
        {unread > 0 && (
          <span
            className={`absolute -top-0.5 -right-0.5 min-w-[15px] h-[15px] px-1 rounded-full text-[9px] font-bold leading-[15px] text-white ${
              items.some((n) => !n.read && n.severity === "error") ? "bg-red-500" : "bg-primary"
            }`}
          >
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>

      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popoverRef}
            style={{
              top: popoverLayout?.top ?? 56,
              left: popoverLayout?.left ?? 12,
              width: popoverLayout?.width ?? "min(360px, calc(100vw - 24px))",
              maxHeight: popoverLayout?.maxHeight ?? "calc(100dvh - 72px)",
            }}
            className="fixed z-[9999] flex flex-col rounded-xl border border-border-subtle bg-surface shadow-2xl overflow-hidden"
          >
            <div className="shrink-0 flex items-center justify-between px-3.5 py-2.5 border-b border-border-subtle">
              <span className="text-xs font-semibold uppercase tracking-wide text-text-muted">
                Notifications
              </span>
              {unread > 0 && (
                <button
                  type="button"
                  onClick={markAllRead}
                  className="text-[11px] text-primary hover:underline"
                >
                  Mark all read
                </button>
              )}
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain custom-scrollbar">

          {jobs.length > 0 && (
            <>
              <div className="px-3.5 pt-3 pb-1">
                <span className="text-xs font-semibold uppercase tracking-wide text-text-muted">
                  Running in background
                </span>
              </div>
              {jobs.map((job) => {
                const pct = Number(job.progress) || 0;
                const alreadyShown = taskIds.includes(job.taskId);
                return (
                  <button
                    key={job.id}
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      // Expand the collapsed corner card instead of rendering a
                      // second copy of it. Navigation lands where the operator
                      // started the run, so the task store reconnects and the
                      // banner reopens on the run itself.
                      revealBackgroundedTasks();
                      if (!alreadyShown && typeof window !== "undefined") {
                        window.location.assign(job.href || "/dashboard/proxy-pools");
                      } else if (typeof window !== "undefined") {
                        window.dispatchEvent(new CustomEvent("9r:reveal-tasks"));
                      }
                    }}
                    className="block w-full text-left border-b border-border-subtle/60 last:border-0"
                  >
                    <span className="flex items-start gap-2 px-3.5 py-2.5 transition-colors hover:bg-surface-2">
                      <span className="material-symbols-outlined text-[16px] mt-0.5 shrink-0 text-primary">
                        progress_activity
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-xs font-medium text-text-main">
                          {job.title}
                        </span>
                        <span className="block text-[11px] text-text-muted mt-0.5 break-words">
                          {job.message || `${pct}%`}
                        </span>
                        <span className="mt-1.5 block h-1 overflow-hidden rounded bg-border">
                          <span
                            className="block h-full bg-primary transition-[width] duration-300"
                            style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                          />
                        </span>
                      </span>
                      <span className="shrink-0 font-mono text-[11px] font-semibold tabular-nums text-primary">
                        {pct}%
                      </span>
                    </span>
                  </button>
                );
              })}
            </>
          )}
            <div>
            {visible.length === 0 ? (
              // Only claim "nothing" when the panel really is empty: a running
              // job listed just above contradicts it.
              <div className="px-4 py-5 text-center">
                <p className="text-xs text-text-muted">
                  {jobs.length > 0 ? "No notifications." : "No new notifications."}
                </p>
              </div>
            ) : (
              visible.map((n) => {
                const style = SEVERITY_STYLE[n.severity] || SEVERITY_STYLE.info;
                const body = (
                  <>
                    <span className={`flex items-start gap-2 px-3.5 py-2.5 transition-colors hover:bg-surface-2 ${n.read ? "opacity-65" : ""}`}>
                      <span className={`material-symbols-outlined text-[16px] mt-0.5 shrink-0 ${style.text}`}>
                        {style.icon}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-xs font-medium text-text-main">{n.title}</span>
                        {n.body && (
                          <span className="block text-[11px] text-text-muted mt-0.5 break-words whitespace-pre-line">
                            {n.body}
                          </span>
                        )}
                        <span className="block text-[10px] text-text-muted/70 mt-1">
                          {new Date(n.at).toLocaleString()}
                        </span>
                      </span>
                      {!n.read && <span className={`size-1.5 rounded-full mt-1.5 shrink-0 ${style.dot}`} />}
                    </span>
                  </>
                );
                return (
                  <button
                    key={n.id}
                    type="button"
                    onClick={() => handleNotificationClick(n)}
                    className="block w-full text-left border-b border-border-subtle/60 last:border-0 cursor-pointer"
                  >
                    {body}
                  </button>
                );
              })
            )}
            </div>
            </div>
            <div className="shrink-0 border-t border-border-subtle bg-surface-2/40 px-3.5 py-2">
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  setChangelogOpen(true);
                }}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-2.5 py-1.5 text-[11px] font-medium text-text-main hover:border-primary/40 hover:text-primary transition-colors cursor-pointer"
              >
                <span className="material-symbols-outlined text-[14px]">history</span>
                <span>View Changelog</span>
              </button>
            </div>
          </div>,
          document.body
        )}

      <Modal
        isOpen={updateModalOpen}
        onClose={() => setUpdateModalOpen(false)}
        title={selectedUpdateNotif?.title || "Update Available"}
        size="md"
      >
        <div className="flex flex-col gap-3">
          {updateLoading && !updateInfo ? (
            <p className="text-xs text-text-muted">Loading commit summary...</p>
          ) : (
            <>
              {updateInfo && (
                <div className="flex flex-wrap items-center gap-2 text-xs text-text-muted font-mono">
                  {updateInfo.currentRevision && <span>Current: {updateInfo.currentRevision}</span>}
                  {isScopedCommit && modalCommit?.sha ? (
                    <span>Commit: {modalCommit.sha}</span>
                  ) : (
                    <>
                      {updateInfo.latestVersion && (
                        <span>Target: {String(updateInfo.latestVersion).replace(/^git-/i, "")}</span>
                      )}
                      {Number.isFinite(updateInfo.behindBy) && updateInfo.behindBy > 0 && (
                        <span className="text-primary font-semibold">
                          ({updateInfo.behindBy} commit{updateInfo.behindBy > 1 ? "s" : ""} behind)
                        </span>
                      )}
                    </>
                  )}
                </div>
              )}

              {Array.isArray(modalCommits) && modalCommits.length > 0 ? (
                <div className="flex flex-col gap-2 max-h-72 overflow-y-auto pr-1 custom-scrollbar">
                  {modalCommits.map((commit, idx) => (
                    <div
                      key={`${commit.sha || idx}-${commit.subject}`}
                      className="rounded-lg border border-border-subtle bg-surface-2 p-2.5"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="text-xs font-medium text-text-main break-words">
                          {commit.subject}
                        </span>
                        {commit.sha && (
                          <code className="shrink-0 rounded bg-surface px-1.5 py-0.5 font-mono text-[10px] text-primary border border-border-subtle">
                            {commit.sha}
                          </code>
                        )}
                      </div>
                      {commit.summary && (
                        <div className="mt-1.5 text-[11px] text-text-muted break-words">
                          <ReactMarkdown components={COMMIT_MD_COMPONENTS}>
                            {commit.summary}
                          </ReactMarkdown>
                        </div>
                      )}
                      {(commit.author || commit.date) && (
                        <p className="mt-1 text-[10px] text-text-muted/70">
                          {[commit.author, commit.date ? new Date(commit.date).toLocaleString() : ""].filter(Boolean).join(" · ")}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rounded-lg border border-border-subtle bg-surface-2 p-3 text-xs text-text-muted break-words">
                  <ReactMarkdown components={COMMIT_MD_COMPONENTS}>
                    {updateInfo?.releaseNotes?.length
                      ? updateInfo.releaseNotes.map((n) => (String(n).trim().startsWith("-") ? n : `- ${n}`)).join("\n")
                      : (selectedUpdateNotif?.body || "No additional commit summary available.")}
                  </ReactMarkdown>
                </div>
              )}
            </>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <Button
              size="sm"
              variant="secondary"
              icon="history"
              onClick={() => {
                setUpdateModalOpen(false);
                setChangelogOpen(true);
              }}
            >
              View Changelog
            </Button>
          </div>
        </div>
      </Modal>

      <ChangelogModal isOpen={changelogOpen} onClose={() => setChangelogOpen(false)} />
    </div>
  );
}