import { RIVERPILOT_CONFIG } from "../constants/oauth.js";

// River Pilot — Authorization Code Flow with PKCE, loopback redirect (RFC 8252).
// Public client `river-pilot` (token_endpoint_auth_methods_supported: ["none"]):
// no client secret is sent on either the code exchange or the refresh grant.
// The authorization server only accepts loopback redirect URIs, so the sign-in
// link must carry http://127.0.0.1:<port>/auth/callback (OAuthModal builds it).
function decodeIdTokenClaims(idToken) {
  try {
    const payload = String(idToken || "").split(".")[1];
    if (!payload) return null;
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function describeTokenError(status, data, fallbackText) {
  const code = data?.error || `http_${status}`;
  const desc = data?.error_description || fallbackText || "token request failed";
  return `River Pilot token request failed (${code}): ${desc}`;
}

const riverpilot = {
  config: RIVERPILOT_CONFIG,
  flowType: "authorization_code_pkce",
  buildAuthUrl: (config, redirectUri, state, codeChallenge) => {
    const params = new URLSearchParams({
      client_id: config.clientId,
      response_type: "code",
      redirect_uri: redirectUri,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: config.codeChallengeMethod || "S256",
    });
    return `${config.authorizationUrl}?${params.toString()}`;
  },
  exchangeToken: async (config, code, redirectUri, codeVerifier) => {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: config.clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    });
    const response = await fetch(config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
    });
    let data = null;
    let text = "";
    try {
      text = await response.text();
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!response.ok || !data?.access_token) {
      throw new Error(describeTokenError(response.status, data, text));
    }
    return { ...data, _config: config };
  },
  mapTokens: (tokens) => {
    const claims = decodeIdTokenClaims(tokens.id_token);
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || null,
      expiresIn: tokens.expires_in,
      idToken: tokens.id_token || null,
      scope: tokens.scope || null,
      providerSpecificData: {
        authKind: "oauth",
        issuer: tokens._config?.issuer || null,
        email: claims?.email || null,
        subject: claims?.sub || null,
      },
    };
  },
};

export default riverpilot;
