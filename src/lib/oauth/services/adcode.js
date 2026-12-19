import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { createProviderConnection } from "@/models";
import {
  ADCODE_API_ORIGIN,
  ADCODE_USAGE_URL,
  getAdcodeFirebaseKey,
} from "open-sse/executors/adcode.js";

const SESSION_TIMEOUT_MS = 3 * 60 * 1000;
const GITHUB_SESSION_TIMEOUT_MS = 15 * 60 * 1000;
const FINISHED_REAP_MS = 2 * 60 * 1000;
const MAX_SESSIONS = 64;
const MAX_CALLBACK_BODY_BYTES = 20_000;
const EXCHANGE_TIMEOUT_MS = 15_000;

export const ADCODE_GITHUB_CLIENT_ID = "Ov23lienZUTAiNKAM0UV";
const GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code";
const GITHUB_ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";

// state -> { method, status: "pending"|"done"|"error", expiresAt, timeout, reapTimer, closeServer, result, deviceCode?, intervalSec? }
const sessions = new Map();

function pruneSessions(now = Date.now()) {
  for (const [state, entry] of sessions) {
    if (!entry || now >= entry.expiresAt) {
      cleanupEntry(state, entry);
    }
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    cleanupEntry(oldest, sessions.get(oldest));
  }
}

function cleanupEntry(state, entry) {
  if (!entry) {
    sessions.delete(state);
    return;
  }
  if (entry.timeout) {
    clearTimeout(entry.timeout);
    entry.timeout = null;
  }
  if (entry.reapTimer) {
    clearTimeout(entry.reapTimer);
    entry.reapTimer = null;
  }
  if (entry.closeServer) {
    try { entry.closeServer(); } catch { /* already closed */ }
    entry.closeServer = null;
  }
  sessions.delete(state);
}

function constantTimeEquals(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderResultHtml(title, message, ok) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; display: grid; place-items: center; min-height: 100vh; margin: 0; background: #171717; color: #f3f3f1; }
    .card { max-width: 420px; padding: 28px 32px; border: 1px solid #333; border-radius: 16px; background: #212121; text-align: center; }
    h2 { margin: 0 0 12px; color: ${ok ? "#4ade80" : "#f87171"}; }
    p { margin: 0; color: #a6a6a1; font-size: 14px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h2>${escapeHtml(title)}</h2>
    <p>${escapeHtml(message)}</p>
  </div>
  ${ok ? "<script>setTimeout(() => { try { window.close(); } catch {} }, 1200);</script>" : ""}
</body>
</html>`;
}

function httpsJsonWithTimeout(url, init = {}, timeoutMs = EXCHANGE_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const body = init.body ? String(init.body) : "";
    const headers = { ...(init.headers || {}) };
    if (body && !headers["content-length"] && !headers["Content-Length"]) {
      headers["content-length"] = Buffer.byteLength(body);
    }

    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };

    const req = https.request(
      parsed,
      {
        method: init.method || "GET",
        headers,
        family: 4,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", (err) => done(reject, err));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = {};
          try {
            data = text ? JSON.parse(text) : {};
          } catch {
            data = {};
          }
          const status = res.statusCode || 0;
          done(resolve, { ok: status >= 200 && status < 300, status, data });
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy(new Error("ADCode auth request timed out"));
    }, timeoutMs);
    timer.unref?.();

    req.on("error", (err) => done(reject, err));
    if (body) req.write(body);
    req.end();
  });
}

async function fetchJsonWithTimeout(url, init, timeoutMs = EXCHANGE_TIMEOUT_MS) {
  if (process.env.VITEST) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("ADCode auth request timed out")), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data };
    } finally {
      clearTimeout(timer);
    }
  }
  return httpsJsonWithTimeout(url, init, timeoutMs);
}

async function exchangeIdpWithFirebase(postBody, label = "PKCE") {
  const fbKey = getAdcodeFirebaseKey();
  const { ok, status, data } = await fetchJsonWithTimeout(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=${encodeURIComponent(fbKey)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        postBody,
        requestUri: "http://localhost",
        returnIdpCredential: true,
        returnSecureToken: true,
      }),
    },
  );

  if (!ok || data?.errorMessage || data?.needConfirmation || !data?.refreshToken || !data?.idToken) {
    const code = data?.error?.message || data?.errorMessage || (data?.needConfirmation ? "NEED_CONFIRMATION" : `HTTP_${status}`);
    throw new Error(`ADCode Firebase ${label} exchange failed: ${code}`);
  }
  return data;
}

async function exchangeGoogleIdToken(googleIdToken) {
  return exchangeIdpWithFirebase(
    `id_token=${encodeURIComponent(googleIdToken)}&providerId=google.com`,
    "PKCE",
  );
}

async function exchangeGithubAccessToken(githubAccessToken) {
  return exchangeIdpWithFirebase(
    `access_token=${encodeURIComponent(githubAccessToken)}&providerId=github.com`,
    "GitHub",
  );
}

async function persistAdcodeConnection(fb, method, persistFn) {
  const email = fb.email || `adcode-${String(fb.localId || "").slice(0, 8)}`;
  const expiresAt = Date.now() + Math.max(60, Number(fb.expiresIn || 3600)) * 1000;
  const save = persistFn || createProviderConnection;
  const connection = await save({
    provider: "adcode",
    authType: "oauth",
    name: `ADCode (${email})`,
    email,
    apiKey: fb.refreshToken,
    accessToken: fb.idToken,
    expiresAt: new Date(expiresAt).toISOString(),
    providerSpecificData: {
      refreshToken: fb.refreshToken,
      idToken: fb.idToken,
      localId: fb.localId,
      email,
      method,
      connectedAt: new Date().toISOString(),
    },
    testStatus: "active",
    isActive: true,
  });
  return { email, connection };
}

async function verifyAdcodeGatewayAccount(idToken) {
  const { ok, status, data } = await fetchJsonWithTimeout(ADCODE_USAGE_URL, {
    method: "GET",
    headers: { authorization: `Bearer ${idToken}`, accept: "application/json" },
  });
  if (status === 403 && data?.error?.code === "verify-account") {
    throw new Error("Akun ADCode belum terverifikasi. Verifikasi email/Google terlebih dahulu.");
  }
  if (status === 401 || status === 403) {
    throw new Error(data?.error?.message || "Token ADCode ditolak oleh server.");
  }
  if (!ok) {
    return { available: false, warningStatus: status };
  }
  return data;
}

export function buildAdcodePkceAuthUrl(port, state) {
  const url = new URL("/desktop-sign-in", ADCODE_API_ORIGIN);
  url.searchParams.set("port", String(port));
  url.searchParams.set("state", state);
  return url.href;
}

export async function startAdcodePkceSession({ onComplete } = {}) {
  pruneSessions();

  const state = crypto.randomBytes(32).toString("hex");
  let settled = false;
  let server = null;

  const closeServer = () => {
    if (!server) return;
    const srv = server;
    server = null;
    try { srv.closeAllConnections?.(); } catch {}
    try { srv.close(); } catch {}
  };

  const finish = (outcome) => {
    if (settled) return;
    settled = true;
    const entry = sessions.get(state);
    if (entry) {
      if (entry.timeout) {
        clearTimeout(entry.timeout);
        entry.timeout = null;
      }
      entry.status = outcome.status;
      entry.result = outcome;
      entry.expiresAt = Date.now() + FINISHED_REAP_MS;
      entry.reapTimer = setTimeout(() => cleanupEntry(state, sessions.get(state)), FINISHED_REAP_MS);
      entry.reapTimer.unref?.();
    }
    closeServer();
  };

  server = http.createServer(async (req, res) => {
    try {
      const origin = req.headers.origin;
      const allowedOrigin = origin === ADCODE_API_ORIGIN || origin === "null";
      if (
        req.method !== "POST" ||
        req.url !== "/google-complete" ||
        !allowedOrigin ||
        !req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded")
      ) {
        res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
        res.end("Invalid ADCode callback request.");
        return;
      }

      let raw = "";
      let totalBytes = 0;
      for await (const chunk of req) {
        totalBytes += Buffer.byteLength(chunk);
        if (totalBytes > MAX_CALLBACK_BODY_BYTES) {
          res.writeHead(413, { "content-type": "text/plain; charset=utf-8" });
          res.end("Payload too large.");
          return;
        }
        raw += chunk.toString();
      }

      const params = new URLSearchParams(raw);
      const callbackState = params.get("state") || "";
      const googleIdToken = params.get("idToken") || "";
      if (
        !constantTimeEquals(callbackState, state) ||
        !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(googleIdToken) ||
        googleIdToken.length > 16_000
      ) {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
        res.end(renderResultHtml("Sign-in invalid", "State or token mismatch. Restart PKCE login in X Router.", false));
        finish({ status: "error", error: "Invalid callback state or idToken" });
        return;
      }

      const fb = await exchangeGoogleIdToken(googleIdToken);
      await verifyAdcodeGatewayAccount(fb.idToken);

      const { email, connection } = await persistAdcodeConnection(fb, "pkce_loopback", onComplete);

      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        renderResultHtml(
          "ADCode Connected",
          `Signed in as ${email}. You can return to X Router now.`,
          true,
        ),
      );

      finish({
        status: "done",
        connectionId: connection?.id || null,
        email,
        name: connection?.name || `ADCode (${email})`,
      });
    } catch (error) {
      const errMsg = error?.message || "ADCode PKCE login failed";
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/html; charset=utf-8" });
        res.end(renderResultHtml("Sign-in failed", errMsg, false));
      }
      finish({ status: "error", error: errMsg });
    }
  });

  const port = await new Promise((resolve, reject) => {
    const onError = (err) => {
      closeServer();
      reject(err);
    };
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", onError);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        closeServer();
        reject(new Error("Could not bind loopback listener"));
        return;
      }
      resolve(addr.port);
    });
  });

  const timeout = setTimeout(() => {
    finish({ status: "error", error: "PKCE sign-in timed out. Please try again." });
  }, SESSION_TIMEOUT_MS);
  timeout.unref?.();

  server.on("error", () => {
    finish({ status: "error", error: "Loopback listener error during PKCE sign-in." });
  });

  sessions.set(state, {
    status: "pending",
    expiresAt: Date.now() + SESSION_TIMEOUT_MS + FINISHED_REAP_MS,
    timeout,
    reapTimer: null,
    closeServer,
    result: { status: "pending" },
  });

  return {
    state,
    port,
    authUrl: buildAdcodePkceAuthUrl(port, state),
    expiresInMs: SESSION_TIMEOUT_MS,
  };
}

export function getAdcodePkceStatus(state, { consumeFinished = false } = {}) {
  if (!state || typeof state !== "string") return { status: "unknown" };
  const entry = sessions.get(state);
  if (!entry) return { status: "unknown" };
  if (entry.status === "pending" && Date.now() >= entry.expiresAt) {
    cleanupEntry(state, entry);
    return { status: "error", error: "PKCE session expired." };
  }
  const payload = entry.result ? { ...entry.result } : { status: entry.status };
  if (consumeFinished && (entry.status === "done" || entry.status === "error")) {
    cleanupEntry(state, entry);
  }
  return payload;
}

export function cancelAdcodePkceSession(state) {
  if (!state || typeof state !== "string") return false;
  const entry = sessions.get(state);
  if (!entry) return false;
  cleanupEntry(state, entry);
  return true;
}

export function clearAllAdcodePkceSessions() {
  for (const [state, entry] of [...sessions.entries()]) {
    cleanupEntry(state, entry);
  }
}

export async function startAdcodeGithubSession({ onComplete } = {}) {
  pruneSessions();

  const { ok, status, data } = await fetchJsonWithTimeout(GITHUB_DEVICE_CODE_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: ADCODE_GITHUB_CLIENT_ID,
      scope: "read:user user:email",
    }).toString(),
  });

  if (!ok || !data?.device_code || !data?.user_code || !data?.verification_uri) {
    throw new Error(
      data?.error_description || data?.error || `Failed to start GitHub Device Flow (${status})`,
    );
  }

  const state = crypto.randomBytes(32).toString("hex");
  const expiresInMs = Math.min(
    GITHUB_SESSION_TIMEOUT_MS,
    Math.max(60, Number(data.expires_in || 900)) * 1000,
  );
  const intervalSec = Math.max(5, Number(data.interval || 5));

  const timeout = setTimeout(() => {
    cleanupEntry(state, sessions.get(state));
  }, expiresInMs);
  timeout.unref?.();

  sessions.set(state, {
    method: "github",
    status: "pending",
    deviceCode: data.device_code,
    intervalSec,
    expiresAt: Date.now() + expiresInMs,
    timeout,
    reapTimer: null,
    closeServer: null,
    persistFn: onComplete || null,
    result: { status: "pending" },
  });

  const verificationUriComplete =
    data.verification_uri_complete ||
    `${data.verification_uri}${data.verification_uri.includes("?") ? "&" : "?"}user_code=${encodeURIComponent(data.user_code)}`;

  return {
    state,
    method: "github",
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    verificationUriComplete,
    expiresInMs,
    intervalSec,
  };
}

export async function pollAdcodeGithubSession(state, { onComplete } = {}) {
  if (!state || typeof state !== "string") {
    return { status: "error", error: "Missing GitHub auth session state." };
  }
  const entry = sessions.get(state);
  if (!entry || entry.method !== "github") {
    return { status: "error", error: "GitHub auth session not found or expired." };
  }
  if (Date.now() >= entry.expiresAt) {
    cleanupEntry(state, entry);
    return { status: "error", error: "GitHub device code expired. Please try again." };
  }
  if (entry.status !== "pending") {
    const out = entry.result ? { ...entry.result } : { status: entry.status };
    cleanupEntry(state, entry);
    return out;
  }

  const { ok, status, data } = await fetchJsonWithTimeout(GITHUB_ACCESS_TOKEN_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: ADCODE_GITHUB_CLIENT_ID,
      device_code: entry.deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString(),
  });

  if (!ok) {
    return { status: "error", error: `GitHub token poll failed (${status})` };
  }

  if (data?.error === "authorization_pending") {
    return { status: "pending", intervalSec: entry.intervalSec };
  }
  if (data?.error === "slow_down") {
    entry.intervalSec = Math.min(30, Math.max(entry.intervalSec + 5, Number(data.interval || 0)));
    return { status: "pending", slowDown: true, intervalSec: entry.intervalSec };
  }
  if (data?.error) {
    cleanupEntry(state, entry);
    return { status: "error", error: data.error_description || data.error };
  }
  if (!data?.access_token) {
    return { status: "pending", intervalSec: entry.intervalSec };
  }

  try {
    const fb = await exchangeGithubAccessToken(data.access_token);
    await verifyAdcodeGatewayAccount(fb.idToken);
    const { email, connection } = await persistAdcodeConnection(
      fb,
      "github_device",
      onComplete || entry.persistFn,
    );
    cleanupEntry(state, entry);
    return {
      status: "done",
      connectionId: connection?.id || null,
      email,
      name: connection?.name || `ADCode (${email})`,
    };
  } catch (error) {
    cleanupEntry(state, entry);
    return { status: "error", error: error?.message || "ADCode GitHub auth failed" };
  }
}
