import http from "node:http";

const AGENTASTIC_PROXY_TIMEOUT_MS = 600_000;
const MAX_AGENTASTIC_SESSIONS = 128;

let proxyServer = null;
let proxyTimeout = null;
let proxyPort = null;
const sessions = new Map();

function isLoopbackOrigin(origin) {
  if (!origin) return true;
  return /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
}

function renderResultPage(success, message) {
  const safe = String(message || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  const title = success ? "Agentastic Connected" : "Agentastic Sign-In Error";
  const color = success ? "#22c55e" : "#ef4444";
  const icon = success ? "&#10003;" : "&#10007;";
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:system-ui;display:flex;justify-content:center;align-items:center;height:100vh;margin:0;background:#0f172a;color:#e2e8f0}.card{text-align:center;padding:2rem;background:#1e293b;border-radius:12px;max-width:420px}.ic{color:${color};font-size:3rem}</style>
</head>
<body><div class="card"><div class="ic">${icon}</div><h2>${title}</h2><p>${safe}</p>${success ? "<script>setTimeout(()=>window.close(),1500)</script>" : ""}</div></body>
</html>`;
}

export function registerAgentasticSession({ state, codeVerifier, redirectUri, reconnectConnectionId }) {
  if (!state || !codeVerifier || !redirectUri) return false;
  const expectedRedirect = proxyPort ? `http://127.0.0.1:${proxyPort}/callback` : null;
  if (!expectedRedirect || redirectUri !== expectedRedirect) return false;

  const now = Date.now();
  for (const [key, entry] of sessions) {
    if (now - entry.createdAt > AGENTASTIC_PROXY_TIMEOUT_MS) sessions.delete(key);
  }
  while (sessions.size >= MAX_AGENTASTIC_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    sessions.delete(oldest);
  }
  sessions.set(state, {
    codeVerifier,
    redirectUri,
    reconnectConnectionId: reconnectConnectionId || null,
    status: "pending",
    createdAt: now,
  });
  return true;
}

export function getAgentasticSessionStatus(state) {
  const session = sessions.get(state);
  if (!session) return null;
  if (Date.now() - session.createdAt > AGENTASTIC_PROXY_TIMEOUT_MS && !session.completion) {
    sessions.delete(state);
    return null;
  }
  return session;
}

export function clearAgentasticSession(state) {
  sessions.delete(state);
}

async function saveAgentasticReconnect(connectionId, tokenData) {
  const { getProviderConnectionById, updateProviderConnection } = await import("@/models");
  const existing = await getProviderConnectionById(connectionId);
  if (!existing || existing.provider !== "agentastic") {
    throw new Error("Connection to reconnect not found for Agentastic");
  }
  const { providerSpecificData, expiresAt, ...tokenFields } = tokenData;
  const fresh = Object.fromEntries(Object.entries(tokenFields).filter(([, v]) => v != null));
  const updated = await updateProviderConnection(existing.id, {
    ...fresh,
    expiresAt: expiresAt || null,
    testStatus: "active",
    ...(providerSpecificData
      ? { providerSpecificData: { ...(existing.providerSpecificData || {}), ...providerSpecificData } }
      : {}),
  });
  return updated || existing;
}

export async function completeAgentasticSession(state, code) {
  const session = getAgentasticSessionStatus(state);
  if (!session) throw new Error("Agentastic sign-in expired. Start sign-in again.");
  if (session.status === "done") return session;
  if (session.status === "error") throw new Error(session.error);
  if (!code) throw new Error("No authorization code received");

  if (!session.completion) {
    session.completion = (async () => {
      try {
        const { exchangeTokens } = await import("../providers.js");
        const { createProviderConnection } = await import("@/models");
        const tokenData = await exchangeTokens("agentastic", code, session.redirectUri, session.codeVerifier, state);
        const expiresAt = tokenData.expiresIn
          ? new Date(Date.now() + tokenData.expiresIn * 1000).toISOString()
          : null;
        const connection = session.reconnectConnectionId
          ? await saveAgentasticReconnect(session.reconnectConnectionId, { ...tokenData, expiresAt })
          : await createProviderConnection({
              provider: "agentastic",
              authType: "oauth",
              ...tokenData,
              expiresAt,
              testStatus: "active",
            });
        session.status = "done";
        session.connectionId = connection.id;
        session.email = connection.email;
        return session;
      } catch (err) {
        session.status = "error";
        session.error = err.message;
        throw err;
      } finally {
        delete session.completion;
        delete session.codeVerifier;
      }
    })();
  }
  return session.completion;
}

export function startAgentasticProxy() {
  return new Promise((resolve) => {
    if (proxyServer) {
      if (proxyTimeout) clearTimeout(proxyTimeout);
      proxyTimeout = setTimeout(() => stopAgentasticProxy(), AGENTASTIC_PROXY_TIMEOUT_MS);
      proxyTimeout.unref?.();
      resolve({
        success: true,
        port: proxyPort,
        callbackUrl: `http://127.0.0.1:${proxyPort}/callback`,
      });
      return;
    }

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname !== "/callback") {
        res.writeHead(404);
        res.end("Not found");
        return;
      }

      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const errorParam = url.searchParams.get("error");
      const session = state ? getAgentasticSessionStatus(state) : null;

      if (!session) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderResultPage(false, "No active Agentastic sign-in for this callback. Start sign-in again."));
        return;
      }
      if (!isLoopbackOrigin(req.headers.origin)) {
        res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderResultPage(false, "Cross-origin callback rejected"));
        return;
      }
      if (session.status === "done") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderResultPage(true, "Sign-in already completed. You can close this window."));
        return;
      }

      try {
        if (errorParam) throw new Error(url.searchParams.get("error_description") || errorParam);
        if (!code) throw new Error("No authorization code received");
        await completeAgentasticSession(state, code);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderResultPage(true, "Connected! You can close this window."));
        stopAgentasticProxy();
      } catch (err) {
        session.status = "error";
        session.error = err.message;
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderResultPage(false, err.message));
      }
    });

    server.on("error", (err) => {
      if (proxyTimeout) { clearTimeout(proxyTimeout); proxyTimeout = null; }
      if (proxyServer === server) {
        proxyServer = null;
        proxyPort = null;
      }
      resolve({ success: false, reason: err.message });
    });

    server.listen(0, "127.0.0.1", () => {
      proxyServer = server;
      proxyPort = server.address().port;
      proxyTimeout = setTimeout(() => stopAgentasticProxy(), AGENTASTIC_PROXY_TIMEOUT_MS);
      proxyTimeout.unref?.();
      resolve({
        success: true,
        port: proxyPort,
        callbackUrl: `http://127.0.0.1:${proxyPort}/callback`,
      });
    });
  });
}

export function stopAgentasticProxy() {
  if (proxyTimeout) { clearTimeout(proxyTimeout); proxyTimeout = null; }
  if (proxyServer) {
    const srv = proxyServer;
    proxyServer = null;
    srv.closeAllConnections?.();
    srv.close();
  }
  proxyPort = null;
}
