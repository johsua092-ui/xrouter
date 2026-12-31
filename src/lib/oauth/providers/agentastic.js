import {
  AGENTASTIC_SIGNUP_URL,
  AGENTASTIC_SUPABASE_ANON_KEY,
  AGENTASTIC_TOKEN_URL,
  AGENTASTIC_USER_AGENT,
  AGENTASTIC_USER_URL,
} from "open-sse/executors/agentastic.js";

const REQUEST_TIMEOUT_MS = 15_000;

export function normalizeAgentasticAuthCode(rawCode) {
  const clean = typeof rawCode === "string" ? rawCode.trim() : "";
  if (!clean) return "";
  if (clean.includes("://") || clean.includes("code=")) {
    try {
      const parsed = new URL(clean.includes("://") ? clean : `http://127.0.0.1/callback?${clean.replace(/^\?/, "")}`);
      const c = parsed.searchParams.get("code");
      if (c && c.trim()) return c.trim();
    } catch {
      // Fallback to raw handling
    }
  }
  const agentReturn = clean.match(/^agentastic:[A-Za-z0-9_-]{43}:([A-Za-z0-9_.~-]{1,2048})$/);
  if (agentReturn) return agentReturn[1];
  return clean;
}

export async function fetchAgentasticUserInfo(accessToken) {
  if (!accessToken || typeof accessToken !== "string") return null;
  try {
    const res = await fetch(AGENTASTIC_USER_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        "User-Agent": AGENTASTIC_USER_AGENT,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

const agentastic = {
  config: {
    authorizeUrl: AGENTASTIC_SIGNUP_URL,
    tokenUrl: AGENTASTIC_TOKEN_URL,
    codeChallengeMethod: "S256",
    callbackPath: "/callback",
  },
  flowType: "authorization_code_pkce",
  callbackPath: "/callback",
  buildAuthUrl: async (config, redirectUri, state, codeChallenge) => {
    if (!redirectUri) {
      throw new Error("Agentastic PKCE login requires a loopback redirect URL.");
    }
    const callbackWithState = new URL(redirectUri);
    if (state) callbackWithState.searchParams.set("state", state);

    const authUrl = new URL(config.authorizeUrl || AGENTASTIC_SIGNUP_URL);
    authUrl.searchParams.set("agent_callback", callbackWithState.toString());
    authUrl.searchParams.set("agent_challenge", codeChallenge);
    authUrl.searchParams.set("agent_flow", "3");
    return authUrl.toString();
  },
  exchangeToken: async (config, code, redirectUri, codeVerifier) => {
    const authCode = normalizeAgentasticAuthCode(code);
    if (!authCode) {
      throw new Error("Missing Agentastic authorization code.");
    }
    const res = await fetch(`${AGENTASTIC_TOKEN_URL}?grant_type=pkce`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        apikey: AGENTASTIC_SUPABASE_ANON_KEY,
        Authorization: `Bearer ${AGENTASTIC_SUPABASE_ANON_KEY}`,
        "User-Agent": AGENTASTIC_USER_AGENT,
      },
      body: JSON.stringify({
        auth_code: authCode,
        code_verifier: codeVerifier,
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    const text = await res.text().catch(() => "");
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = {};
    }

    if (!res.ok || !data?.access_token) {
      const msg = data?.msg || data?.error_description || data?.error?.message || data?.message || text.slice(0, 200) || `HTTP ${res.status}`;
      throw new Error(`Agentastic authentication error (${res.status}): ${msg}`);
    }

    const account = await fetchAgentasticUserInfo(data.access_token);
    return {
      ...data,
      account,
    };
  },
  mapTokens: (tokens) => {
    const account = tokens.account || null;
    const userMeta = tokens.user?.user_metadata || {};
    const email =
      (typeof account?.email === "string" && account.email.trim()) ||
      (typeof tokens.user?.email === "string" && tokens.user.email.trim()) ||
      null;
    const displayName =
      (typeof account?.profile_name === "string" && account.profile_name.trim()) ||
      (typeof account?.name === "string" && account.name.trim()) ||
      (typeof userMeta.full_name === "string" && userMeta.full_name.trim()) ||
      (typeof userMeta.name === "string" && userMeta.name.trim()) ||
      email ||
      "Agentastic";
    const userId =
      (typeof account?.id === "string" && account.id.trim()) ||
      (typeof tokens.user?.id === "string" && tokens.user.id.trim()) ||
      null;
    const tier = typeof account?.tier === "string" && account.tier.trim() ? account.tier.trim() : "free";

    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || null,
      expiresIn: Number.isFinite(Number(tokens.expires_in)) ? Number(tokens.expires_in) : 60_000,
      email,
      name: displayName,
      displayName,
      providerSpecificData: {
        userId,
        tier,
        authMethod: "supabase_pkce",
      },
    };
  },
};

export default agentastic;
