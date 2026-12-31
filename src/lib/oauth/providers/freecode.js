import {
  FREECODE_API_ORIGIN,
  FREECODE_CLIENT_ID,
  FREECODE_DEVICE_CODE_URL,
  FREECODE_SCOPE,
  FREECODE_TOKEN_URL,
  freecodeFetch,
  generateDpopPrivateJwk,
  getFreecodeRuntimeVersion,
  readFreecodeSession,
} from "open-sse/services/freecodeClient.js";

const freecode = {
  config: {
    clientId: FREECODE_CLIENT_ID,
    deviceCodeUrl: FREECODE_DEVICE_CODE_URL,
    tokenUrl: FREECODE_TOKEN_URL,
    scope: FREECODE_SCOPE,
    resource: FREECODE_API_ORIGIN,
  },
  flowType: "device_code",
  requestDeviceCode: async (config) => {
    const dpopPrivateJwk = await generateDpopPrivateJwk();
    const res = await freecodeFetch(config.deviceCodeUrl, {
      method: "POST",
      body: {
        client_id: config.clientId,
        scope: config.scope,
        resource: config.resource,
      },
      signal: AbortSignal.timeout(15_000),
    });

    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.device_code || !data?.user_code) {
      throw new Error(data?.error_description || data?.error || `Freecode device code request failed (HTTP ${res.status})`);
    }

    return {
      ...data,
      codeVerifier: JSON.stringify(dpopPrivateJwk),
    };
  },
  pollToken: async (config, deviceCode, codeVerifier) => {
    let dpopPrivateJwk = null;
    try {
      dpopPrivateJwk = codeVerifier ? JSON.parse(codeVerifier) : null;
    } catch {
      dpopPrivateJwk = null;
    }
    if (!dpopPrivateJwk) {
      return {
        ok: false,
        data: { error: "missing_dpop_key", error_description: "Missing Freecode DPoP key in poll session." },
      };
    }

    const res = await freecodeFetch(config.tokenUrl, {
      method: "POST",
      form: {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: deviceCode,
        client_id: config.clientId,
      },
      dpopPrivateJwk,
      signal: AbortSignal.timeout(15_000),
    });

    let data;
    try {
      data = await res.json();
    } catch {
      const text = await res.text().catch(() => "");
      data = { error: "invalid_response", error_description: text };
    }

    if (res.ok && data?.access_token) {
      data._dpopPrivateJwk = dpopPrivateJwk;
    }
    return { ok: res.ok, data };
  },
  postExchange: async (tokens) => {
    const user = await readFreecodeSession(tokens.access_token, tokens._dpopPrivateJwk);
    return { user };
  },
  mapTokens: (tokens, extra) => {
    const user = extra?.user || {};
    const ver = getFreecodeRuntimeVersion();
    const email = typeof user.email === "string" && user.email.trim() ? user.email.trim() : null;
    const displayName =
      (typeof user.name === "string" && user.name.trim()) ||
      email ||
      "Freecode";

    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || null,
      expiresIn: tokens.expires_in || 3600,
      email,
      name: displayName,
      displayName,
      providerSpecificData: {
        dpopPrivateJwk: tokens._dpopPrivateJwk,
        userId: user.id || null,
        clientVersion: ver.clientVersion,
        engineVersion: ver.engineVersion,
      },
    };
  },
};

export default freecode;
