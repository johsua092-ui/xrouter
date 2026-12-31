import crypto from "node:crypto";
import os from "node:os";
import {
  ALYSIS_ACCOUNT_STATUS_URL,
  ALYSIS_CONNECT_URL,
  ALYSIS_DESKTOP_SIGNIN_URL,
  ALYSIS_USER_AGENT,
} from "open-sse/executors/alysis.js";

const REQUEST_TIMEOUT_MS = 15_000;

export function buildAlysisClientName() {
  return `alysis-cli @ ${os.hostname() || "unknown-host"}`.slice(0, 80);
}

async function postDesktopSignIn(payload) {
  const res = await fetch(ALYSIS_DESKTOP_SIGNIN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": ALYSIS_USER_AGENT,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const text = await res.text().catch(() => "");
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = {};
  }

  if (!res.ok) {
    const message = data?.error?.message || data?.message || text.slice(0, 200) || `HTTP ${res.status}`;
    throw new Error(`Alysis authentication error (${res.status}): ${message}`);
  }
  return data;
}

export async function fetchAlysisAccountInfo(key) {
  if (!key) return null;
  try {
    const res = await fetch(ALYSIS_ACCOUNT_STATUS_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: "application/json",
        "User-Agent": ALYSIS_USER_AGENT,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function isHexOrUuidIdentifier(value) {
  const s = String(value || "").trim();
  if (!s) return true;
  return /^[0-9a-f]{8,}$/i.test(s) || /^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(s);
}

const alysis = {
  config: {
    authorizeUrl: ALYSIS_CONNECT_URL,
    tokenUrl: ALYSIS_DESKTOP_SIGNIN_URL,
    codeChallengeMethod: "S256",
    callbackPath: "/callback",
  },
  flowType: "authorization_code_pkce",
  callbackPath: "/callback",
  prepareConfig: (baseConfig) => ({
    ...baseConfig,
    clientName: buildAlysisClientName(),
  }),
  buildAuthUrl: async (config, redirectUri, state, codeChallenge) => {
    let redirectPort = 0;
    try {
      redirectPort = Number(new URL(redirectUri).port) || 0;
    } catch {
      redirectPort = 0;
    }
    if (!redirectPort) {
      throw new Error("Alysis PKCE login requires a loopback redirect URL with an explicit port.");
    }

    const started = await postDesktopSignIn({
      action: "start",
      code_challenge: codeChallenge,
      redirect_port: redirectPort,
      state,
      client_name: config.clientName || buildAlysisClientName(),
      installation_id: crypto.randomUUID(),
    });

    const sessionId = String(started?.session_id || "").trim();
    if (!sessionId) {
      throw new Error("Alysis login service did not return a session_id.");
    }
    return `${ALYSIS_CONNECT_URL}?session=${encodeURIComponent(sessionId)}`;
  },
  exchangeToken: async (config, code, redirectUri, codeVerifier) => {
    const body = await postDesktopSignIn({
      action: "token",
      code,
      code_verifier: codeVerifier,
    });

    const status = String(body?.status || "").trim().toLowerCase();
    const key = String(body?.key || "").trim();
    if (status !== "approved" || !key) {
      throw new Error(body?.error?.message || body?.message || "Alysis sign-in did not return an approved key.");
    }

    const account = await fetchAlysisAccountInfo(key);
    return {
      access_token: key,
      api_key: key,
      client_name: config.clientName || buildAlysisClientName(),
      account,
    };
  },
  mapTokens: (tokens) => {
    const key = tokens.access_token || tokens.api_key;
    const account = tokens.account || null;
    const email = typeof account?.email === "string" && account.email.trim() ? account.email.trim() : null;
    const rawDisplay = typeof account?.display_name === "string" ? account.display_name.trim() : "";
    const displayName =
      (rawDisplay && !isHexOrUuidIdentifier(rawDisplay) ? rawDisplay : "") ||
      email ||
      "Alysis Code";
    const tier = typeof account?.billing?.tier === "string" ? account.billing.tier.trim() : "free";

    return {
      accessToken: key,
      apiKey: key,
      refreshToken: null,
      expiresIn: null,
      email,
      name: displayName,
      displayName,
      providerSpecificData: {
        tier,
        authMethod: "pkce_desktop_sign_in",
        clientName: tokens.client_name || buildAlysisClientName(),
      },
    };
  },
};

export default alysis;
