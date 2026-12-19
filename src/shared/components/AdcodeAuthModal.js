"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import PropTypes from "prop-types";
import { Modal, Button, Input } from "@/shared/components";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";

const AUTH_METHODS = [
  {
    id: "google",
    badge: "G",
    title: "Google (PKCE)",
    subtitle: "Sign in via browser (adcode.bluethenics.com/desktop-sign-in)",
  },
  {
    id: "github",
    badge: "GH",
    title: "GitHub (Device)",
    subtitle: "Authorize via GitHub Device Flow (github.com/login/device)",
  },
];

/**
 * ADCode Authentication Modal.
 * Uses the same visual layout and tokens as OAuthModal.js (Login URL box,
 * green Your Code card for GitHub Device Flow, and waiting/error steps)
 * while offering a clean method picker and auto-closing on success.
 */
export default function AdcodeAuthModal({ isOpen, providerInfo, onSuccess, onClose }) {
  const [phase, setPhase] = useState("choose"); // choose | waiting | error
  const [method, setMethod] = useState("google"); // google | github
  const [authUrl, setAuthUrl] = useState("");
  const [githubData, setGithubData] = useState(null); // { userCode, verificationUri, verificationUriComplete, intervalSec }
  const [sessionState, setSessionState] = useState("");
  const [error, setError] = useState(null);
  const { copied, copy } = useCopyToClipboard();

  const stateRef = useRef("");
  const onSuccessRef = useRef(onSuccess);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onSuccessRef.current = onSuccess;
    onCloseRef.current = onClose;
  }, [onSuccess, onClose]);

  const cancelActiveSession = useCallback((useKeepalive = false) => {
    const activeState = stateRef.current;
    if (!activeState) return;
    stateRef.current = "";
    fetch(`/api/oauth/adcode?state=${encodeURIComponent(activeState)}`, {
      method: "DELETE",
      ...(useKeepalive ? { keepalive: true } : {}),
    }).catch(() => {});
  }, []);

  const resetToChooser = useCallback(() => {
    cancelActiveSession(false);
    setPhase("choose");
    setAuthUrl("");
    setGithubData(null);
    setSessionState("");
    setError(null);
  }, [cancelActiveSession]);

  const handleClose = useCallback(() => {
    cancelActiveSession(false);
    setPhase("choose");
    setAuthUrl("");
    setGithubData(null);
    setSessionState("");
    setError(null);
    onCloseRef.current?.();
  }, [cancelActiveSession]);

  const startGoogleFlow = useCallback(async () => {
    cancelActiveSession(false);
    setMethod("google");
    setPhase("waiting");
    setAuthUrl("");
    setGithubData(null);
    setSessionState("");
    setError(null);

    try {
      const res = await fetch("/api/oauth/adcode", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "start" }),
      });
      const data = await res.json();
      if (!res.ok || !data.success || !data.state || !data.authUrl) {
        throw new Error(data.error || "Failed to start ADCode PKCE listener");
      }
      stateRef.current = data.state;
      setSessionState(data.state);
      setAuthUrl(data.authUrl);
      if (typeof window !== "undefined") {
        window.open(data.authUrl, "_blank", "noopener,noreferrer");
      }
    } catch (err) {
      setError(err?.message || "Failed to start Google PKCE authentication");
      setPhase("error");
    }
  }, [cancelActiveSession]);

  const startGithubFlow = useCallback(async () => {
    cancelActiveSession(false);
    setMethod("github");
    setPhase("waiting");
    setAuthUrl("");
    setGithubData(null);
    setSessionState("");
    setError(null);

    try {
      const res = await fetch("/api/oauth/adcode", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "start_github" }),
      });
      const data = await res.json();
      if (!res.ok || !data.success || !data.state || !data.userCode || !data.verificationUri) {
        throw new Error(data.error || "Failed to start GitHub Device Flow");
      }
      stateRef.current = data.state;
      setSessionState(data.state);
      const completeUrl =
        data.verificationUriComplete ||
        `${data.verificationUri}?user_code=${encodeURIComponent(data.userCode)}`;
      setGithubData({
        userCode: data.userCode,
        verificationUri: data.verificationUri,
        verificationUriComplete: completeUrl,
        intervalSec: Math.max(5, Number(data.intervalSec || 5)),
      });
      if (typeof window !== "undefined") {
        window.open(completeUrl, "_blank", "noopener,noreferrer");
      }
    } catch (err) {
      setError(err?.message || "Failed to start GitHub Device Flow");
      setPhase("error");
    }
  }, [cancelActiveSession]);

  // Reset to chooser cleanly whenever the modal closes externally.
  useEffect(() => {
    if (isOpen) return;
    if (stateRef.current) {
      cancelActiveSession(true);
    }
    setPhase("choose");
    setAuthUrl("");
    setGithubData(null);
    setSessionState("");
    setError(null);
  }, [isOpen, cancelActiveSession]);

  // Poll Google PKCE listener status cleanly with AbortController & teardown.
  useEffect(() => {
    if (!isOpen || method !== "google" || phase !== "waiting" || !sessionState) return;

    let cancelled = false;
    const controller = new AbortController();

    const poll = async () => {
      if (cancelled) return;
      try {
        const res = await fetch(`/api/oauth/adcode?state=${encodeURIComponent(sessionState)}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;

        if (data.status === "done") {
          stateRef.current = "";
          onSuccessRef.current?.();
        } else if (data.status === "error") {
          stateRef.current = "";
          setError(data.error || "Google PKCE authentication failed");
          setPhase("error");
        }
      } catch (err) {
        if (err?.name !== "AbortError" && !cancelled) {
          // Transient poll error; next tick retries until server timeout.
        }
      }
    };

    const intervalId = setInterval(poll, 1500);
    return () => {
      cancelled = true;
      clearInterval(intervalId);
      controller.abort();
    };
  }, [isOpen, method, phase, sessionState]);

  // Poll GitHub Device Flow honoring server interval/slow_down with clean teardown.
  useEffect(() => {
    if (!isOpen || method !== "github" || phase !== "waiting" || !sessionState || !githubData) return;

    let cancelled = false;
    let timerId = null;
    let delayMs = Math.max(5000, githubData.intervalSec * 1000);
    const controller = new AbortController();

    const scheduleNext = () => {
      if (cancelled) return;
      timerId = setTimeout(tick, delayMs);
    };

    const tick = async () => {
      if (cancelled) return;
      try {
        const res = await fetch("/api/oauth/adcode", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "poll_github", state: sessionState }),
          signal: controller.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;

        if (data.status === "done") {
          stateRef.current = "";
          onSuccessRef.current?.();
          return;
        }
        if (data.status === "error") {
          stateRef.current = "";
          setError(data.error || "GitHub authentication failed");
          setPhase("error");
          return;
        }
        if (Number.isFinite(data.intervalSec) && data.intervalSec > 0) {
          delayMs = Math.max(5000, data.intervalSec * 1000);
        }
      } catch (err) {
        if (err?.name === "AbortError" || cancelled) return;
      }
      scheduleNext();
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timerId) clearTimeout(timerId);
      controller.abort();
    };
  }, [isOpen, method, phase, sessionState, githubData]);

  // Ensure any active session is cancelled on unmount.
  useEffect(() => {
    return () => {
      if (stateRef.current) cancelActiveSession(true);
    };
  }, [cancelActiveSession]);

  const modalTitle = `Connect ${providerInfo?.name || "ADCode Tagflow"}`;
  const deviceLoginUrl = githubData?.verificationUriComplete || githubData?.verificationUri || "";

  return (
    <Modal isOpen={isOpen} title={modalTitle} onClose={handleClose} size="lg">
      <div className="flex flex-col gap-4">
        {phase === "choose" && (
          <>
            <p className="text-sm text-text-muted">Choose an authentication method:</p>
            <div className="flex flex-col gap-2">
              {AUTH_METHODS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={opt.id === "github" ? startGithubFlow : startGoogleFlow}
                  className="p-3 rounded-lg border border-border hover:border-primary hover:bg-primary/5 transition-all text-left flex items-start gap-3 group cursor-pointer"
                >
                  <span className="w-9 h-9 rounded-lg bg-sidebar border border-border flex items-center justify-center text-xs font-bold text-text-main shrink-0 group-hover:border-primary/40 group-hover:text-primary transition-colors">
                    {opt.badge}
                  </span>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-semibold text-text-main group-hover:text-primary transition-colors">
                      {opt.title}
                    </div>
                    <div className="text-xs text-text-muted mt-0.5">{opt.subtitle}</div>
                  </div>
                </button>
              ))}
            </div>
            <Button type="button" variant="ghost" fullWidth onClick={handleClose}>
              Cancel
            </Button>
          </>
        )}

        {/* Google PKCE Loopback — matches OAuthModal browser layout */}
        {phase === "waiting" && method === "google" && (
          <>
            <div className="flex items-center gap-2 px-3 py-2 border border-border rounded-lg bg-sidebar/50">
              <span className="material-symbols-outlined text-base text-primary animate-spin">
                progress_activity
              </span>
              <span className="text-sm">Waiting for browser authorization…</span>
            </div>

            <div className="space-y-2">
              <p className="text-sm font-medium">Sign-in URL</p>
              <div className="flex gap-2">
                <Input
                  value={authUrl}
                  readOnly
                  placeholder="Starting local PKCE listener..."
                  className="flex-1 font-mono text-xs"
                />
                <Button
                  variant="secondary"
                  icon={copied === "auth_url" ? "check" : "content_copy"}
                  onClick={() => copy(authUrl, "auth_url")}
                  disabled={!authUrl}
                >
                  Copy
                </Button>
                <Button
                  variant="secondary"
                  icon="open_in_new"
                  onClick={() => window.open(authUrl, "_blank", "noopener,noreferrer")}
                  disabled={!authUrl}
                >
                  Open
                </Button>
              </div>
            </div>

            <div className="flex gap-2">
              <Button onClick={resetToChooser} variant="ghost" fullWidth>
                Switch Method
              </Button>
              <Button onClick={handleClose} variant="ghost" fullWidth>
                Cancel
              </Button>
            </div>
          </>
        )}

        {/* GitHub Device Code Flow — 1:1 visual parity with OAuthModal.js */}
        {phase === "waiting" && method === "github" && (
          <>
            <div className="text-center py-4">
              <p className="text-sm text-text-muted mb-4">
                Visit the login URL below and authorize:
              </p>
              {githubData ? (
                <>
                  <div className="bg-sidebar p-4 rounded-lg mb-4">
                    <p className="text-xs text-text-muted mb-1">Login URL</p>
                    <div className="flex items-center gap-2">
                      <code className="flex-1 text-sm break-all">{deviceLoginUrl}</code>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={copied === "login_url" ? "check" : "content_copy"}
                        onClick={() => copy(deviceLoginUrl, "login_url")}
                        disabled={!deviceLoginUrl}
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="open_in_new"
                        onClick={() => window.open(deviceLoginUrl, "_blank", "noopener,noreferrer")}
                        disabled={!deviceLoginUrl}
                      >
                        Open
                      </Button>
                    </div>
                  </div>
                  <div className="bg-primary/10 p-4 rounded-lg">
                    <p className="text-xs text-text-muted mb-1">Your Code</p>
                    <div className="flex items-center justify-center gap-2">
                      <p className="text-2xl font-mono font-bold text-primary">
                        {githubData.userCode}
                      </p>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={copied === "user_code" ? "check" : "content_copy"}
                        onClick={() => copy(githubData.userCode, "user_code")}
                      />
                    </div>
                  </div>
                </>
              ) : (
                <div className="bg-sidebar p-4 rounded-lg text-sm text-text-muted">
                  Requesting GitHub device code...
                </div>
              )}
            </div>

            <div className="flex items-center justify-center gap-2 text-sm text-text-muted">
              <span className="material-symbols-outlined animate-spin">progress_activity</span>
              Waiting for authorization...
            </div>

            <div className="flex gap-2">
              <Button onClick={resetToChooser} variant="ghost" fullWidth>
                Switch Method
              </Button>
              <Button onClick={handleClose} variant="ghost" fullWidth>
                Cancel
              </Button>
            </div>
          </>
        )}

        {/* Error Step — matches OAuthModal.js */}
        {phase === "error" && (
          <div className="text-center py-6">
            <div className="size-16 mx-auto mb-4 rounded-full bg-danger-bg flex items-center justify-center">
              <span className="material-symbols-outlined text-3xl text-danger">error</span>
            </div>
            <h3 className="text-lg font-semibold mb-2">Connection Failed</h3>
            <p className="text-sm text-danger mb-4">{error}</p>
            <div className="flex gap-2">
              <Button
                onClick={method === "github" ? startGithubFlow : startGoogleFlow}
                variant="secondary"
                fullWidth
              >
                Try Again
              </Button>
              <Button onClick={resetToChooser} variant="ghost" fullWidth>
                Switch Method
              </Button>
              <Button onClick={handleClose} variant="ghost" fullWidth>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

AdcodeAuthModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  providerInfo: PropTypes.shape({ name: PropTypes.string }),
  onSuccess: PropTypes.func,
  onClose: PropTypes.func.isRequired,
};
