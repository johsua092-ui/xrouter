import { BaseExecutor } from "./base.js";
import { repairToolSequence } from "../utils/toolSequence.js";
import { PROVIDERS, PROVIDER_OAUTH } from "../config/providers.js";
import { ANTHROPIC_API_VERSION, OPENAI_COMPAT_BASE, ANTHROPIC_COMPAT_BASE, mergeAnthropicBeta } from "../providers/shared.js";
import { resolveOpenAICompatibleApiType } from "../services/provider.js";
import { OAUTH_ENDPOINTS, buildKimiHeaders, NOUS_ATTRIBUTION } from "../config/appConstants.js";
import { buildClineHeaders } from "../shared/clineAuth.js";
import { buildKiroIdentityHeaders } from "../shared/kiroIdentity.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { injectReasoningContent } from "../utils/reasoningContentInjector.js";
import { stripUnsupportedParams } from "../translator/concerns/paramSupport.js";
import { extractClaudeSessionIdFromUserId, finalizeClaudeRequest, applyClaudeRequestHeaders, isOfficialAnthropicBase, needsClaudeIdentity, ensureClaudeAccountIdentity } from "../utils/claudeCloaking.js";
import { getGeminiLongDecodeHops, withGeminiLongDecode } from "../utils/geminiLongDecode.js";
import { claudeTlsFetch, isClaudeTlsReady, isClaudeTlsCertError, disableClaudeTls } from "../services/claudeTlsClient.js";
import { randomUUID } from "node:crypto";

// wreq-js drives the proxy tunnel itself, so proxyAwareFetch hands it the resolved proxy URL.
// A cert failure (TLS-inspecting proxy/antivirus) replays once on the native path, which owns the insecure fallback.
const CLAUDE_TLS_DIRECT_FETCH = Object.assign(
  async (url, options, proxyUrl) => {
    try {
      return await claudeTlsFetch(url, options, proxyUrl);
    } catch (error) {
      if (!isClaudeTlsCertError(error)) throw error;
      disableClaudeTls(error.message);
      const { directFetch, proxyUrl: _proxyUrl, ...nativeOptions } = options;
      return proxyAwareFetch(url, nativeOptions, proxyUrl ? { enabled: true, url: proxyUrl } : null);
    }
  },
  { proxyCapable: true }
);

// Auth header descriptors — derived from registry transport.auth, fallback to hardcoded defaults.
const BEARER = { combined: true, header: "Authorization", scheme: "bearer" };
const XAPIKEY = { combined: true, header: "x-api-key", scheme: "raw" };
const AUTH_DESCRIPTORS = Object.fromEntries(
  Object.entries(PROVIDERS)
    .filter(([, t]) => t.auth)
    .map(([id, t]) => [id, t.auth])
);

// Apply a token to a header per scheme (matches legacy: combined always sets, even when undefined).
function setAuth(headers, spec, token) {
  if (!spec || !spec.header) return;
  headers[spec.header] = spec.scheme === "bearer" ? `Bearer ${token}` : token;
}

// Resolve auth onto headers from a descriptor.
function applyAuth(headers, desc, credentials) {
  if (!desc) return;
  const token = credentials.cookie || credentials.apiKey || credentials.accessToken;
  if (desc.combined || desc.header) {
    // combined providers always set the header (legacy behavior, incl. noAuth → "Bearer undefined")
    setAuth(headers, desc, token);
    if (desc.anthropicVersion && !headers["anthropic-version"]) headers["anthropic-version"] = ANTHROPIC_API_VERSION;
    return;
  }
  // split apiKey/oauth: set only the matching branch (legacy: anthropic-compatible skips when both absent)
  if (desc.apiKey && (credentials.apiKey || credentials.cookie)) {
    setAuth(headers, desc.apiKey, credentials.cookie || credentials.apiKey);
  } else if (desc.oauth && credentials.accessToken) {
    setAuth(headers, desc.oauth, credentials.accessToken);
  } else if (desc.header) {
    setAuth(headers, desc, token);
  }
  if (desc.anthropicVersion && !headers["anthropic-version"]) headers["anthropic-version"] = ANTHROPIC_API_VERSION;
}

// Provider-specific header quirks kept as small hooks (not pure auth).
const HEADER_HOOKS = {
  // CodeBuddy: attach official plugin channel headers so requests pass upstream channel verification.
  codebuddyHeaders: (h) => {
    const requestId = randomUUID();
    h["X-Request-ID"] = requestId;
    h["X-Conversation-ID"] = randomUUID();
    h["X-Conversation-Request-ID"] = requestId;
    h["X-Conversation-Message-ID"] = requestId;
  },
  // Stable device_id from OAuth connection (CLIProxyAPI KimiTokenStorage.DeviceID)
  kimiHeaders: (h, c) => Object.assign(h, buildKimiHeaders(c?.providerSpecificData?.deviceId)),
  minimaxHeaders: (h) => {
    h["x-api-key"] = "sk-xxx";
    h["X-Mavis-Timezone-Offset"] = String(new Date().getTimezoneOffset() * -60);
    if (!h["X-Mavis-Session-Id"]) h["X-Mavis-Session-Id"] = randomUUID();
  },
  // Muse: x-api-version only on subscription (minted key) requests — plain
  // Model API keys already work without it
  museHeaders: (h, c) => { if (c?.accessToken && !c?.apiKey) h["x-api-version"] = "1.0.0"; },
  clineHeaders: (h, c) => Object.assign(h, buildClineHeaders(c.apiKey || c.accessToken)),
  kilocodeOrg: (h, c) => { if (c.providerSpecificData?.orgId) h["X-Kilocode-OrganizationID"] = c.providerSpecificData.orgId; },
};

// Config-driven OAuth refresh grants — derived from registry oauth.refresh.
const REFRESH_GRANTS = Object.fromEntries(
  Object.entries(PROVIDER_OAUTH)
    .filter(([, o]) => o.refresh)
    .map(([id, o]) => {
      const tokenUrl = o.tokenUrl;
      const encoding = o.refresh.encoding;
      const extraParams = o.refresh.scope ? { scope: o.refresh.scope } : {};
      return [id, {
        encoding,
        url: () => tokenUrl,
        params: (ex) => id === "gemini"
          ? { client_id: ex.config.clientId, client_secret: ex.config.clientSecret, ...extraParams }
          : { client_id: o.clientId, ...extraParams },
      }];
    })
);

// Replace image parts whose mime type the provider rejects (Cerebras: 400 invalid_multimodal_input
// on image/gif). The text note keeps the turn coherent instead of failing the whole request.
function sanitizeImageParts(messages, allowed) {
  if (!Array.isArray(messages) || !Array.isArray(allowed) || allowed.length === 0) return messages;
  const ok = new Set(allowed.map((f) => String(f).toLowerCase()));
  let changed = 0;
  const out = messages.map((msg) => {
    if (!msg || !Array.isArray(msg.content)) return msg;
    const parts = [];
    for (const part of msg.content) {
      const url = part?.image_url?.url || part?.image_url;
      if (part?.type === "image_url" && typeof url === "string" && url.startsWith("data:")) {
        const m = /^data:image\/([a-z0-9.+-]+)[;,]/i.exec(url);
        const fmt = m ? m[1].toLowerCase() : "";
        if (fmt && !ok.has(fmt)) {
          changed += 1;
          parts.push({ type: "text", text: `[1 gambar ${fmt} tidak dikirim: format tidak didukung model ini]` });
          continue;
        }
      }
      parts.push(part);
    }
    return { ...msg, content: parts };
  });
  if (changed) console.log(`[SANITIZE] ${changed} image part diubah (format tidak didukung provider)`);
  return out;
}

export class DefaultExecutor extends BaseExecutor {
  constructor(provider) {
    super(provider, PROVIDERS[provider] || PROVIDERS.openai);
  }

  // Gemini 4 long decode: a gemini-format request asking for more than one hop's output
  // re-sends the same body with the top-level continuationToken until the model finishes.
  async execute(args) {
    if (needsClaudeIdentity(this.provider, this.config.format, args.credentials)) {
      await ensureClaudeAccountIdentity(args.credentials, args.proxyOptions, args.log);
    }
    if (!args.directFetch && this.usesClaudeCodeWire(args)) {
      args = { ...args, directFetch: CLAUDE_TLS_DIRECT_FETCH };
    }
    const result = await super.execute(args);
    if (this.config.format !== "gemini" || !result?.response?.ok) return result;
    const maxHops = getGeminiLongDecodeHops(this.provider, args.model, result.transformedBody?.generationConfig, args.stream);
    if (!maxHops) return result;
    const nextHop = async (continuationToken) =>
      (await super.execute({ ...args, body: { ...args.body, continuationToken } })).response;
    return withGeminiLongDecode(result, { stream: args.stream, maxHops, nextHop, signal: args.signal, log: args.log });
  }

  // Claude OAuth to first-party Anthropic rides the Claude Code TLS/header wire once wreq-js is loaded.
  usesClaudeCodeWire({ model, stream, credentials }) {
    if (this.provider !== "claude") return false;
    if (!isOfficialAnthropicBase(this.buildUrl(model, stream, 0, credentials))) return false;
    return isClaudeTlsReady();
  }

  transformRequest(model, body, stream, credentials) {
    let transformed = this.applyJsonSchemaFallback(this.applyNousAttribution(model, body, stream, credentials));

    if (transformed && typeof transformed === "object") {
      // OpenAI-compatible upstreams (NVIDIA NIM, DeepSeek) reject `stream_options` on
      // non-streaming requests with 400 "Stream options can only be defined when stream=True".
      if (stream !== true && transformed.stream_options !== undefined && transformed.stream !== true) {
        if (transformed === body) transformed = { ...transformed };
        delete transformed.stream_options;
      }
      // quirk: some openai-compatible providers reject Anthropic's client_metadata field
      const quirks = this.config?.quirks;
      if (quirks?.dropClientMetadata && transformed.client_metadata !== undefined) {
        if (transformed === body) transformed = { ...transformed };
        delete transformed.client_metadata;
      }
      const forceNonEmptyModels = quirks?.forceNonEmptyContentModels;
      const targetModel = transformed.model || model;
      if (Array.isArray(forceNonEmptyModels) && forceNonEmptyModels.includes(targetModel)) {
        if (transformed === body) transformed = { ...transformed };
        const existingKwargs =
          transformed.chat_template_kwargs &&
          typeof transformed.chat_template_kwargs === "object" &&
          !Array.isArray(transformed.chat_template_kwargs)
            ? transformed.chat_template_kwargs
            : {};
        transformed.chat_template_kwargs = {
          ...existingKwargs,
          force_nonempty_content: true,
        };
      }
      // quirk: providers that only accept certain image mime types (Cerebras: no image/gif)
      if (this.config.quirks?.imageFormats?.length) {
        transformed.messages = sanitizeImageParts(transformed.messages, this.config.quirks.imageFormats);
      }
      // quirk: providers that validate tool_call/tool pairing (Cerebras: 400 wrong_api_format)
      if (this.config.quirks?.strictToolSequence) {
        const rep = repairToolSequence(transformed.messages);
        if (rep.changed) {
          console.log(`[TOOLSEQ] ${rep.changed} pesan diperbaiki (tool pairing)`);
          transformed.messages = rep.messages;
        }
      }
    }

    // Order matters: inject first (the DeepSeek/Kimi model rules re-add reasoning_content
    // on every assistant turn), then strip what this provider rejects. Stripping first and
    // injecting after let the model rule put the field straight back into a provider that
    // its own strip rule had just removed it from — Mistral answers 422 extra_forbidden
    // (body.messages[i].assistant.reasoning_content), Groq 400, on every multi-turn call.
    const injected = injectReasoningContent({ provider: this.provider, model, body: transformed });
    if (injected && typeof injected === "object") {
      stripUnsupportedParams(this.provider, model, injected);
    }

    // Fingerprint work must happen on the final business body: token savers,
    // schema fallbacks and reasoning injection can all reshape it.
    return finalizeClaudeRequest(
      injected,
      this.provider,
      this.config.format,
      credentials
    );
  }

  applyNousAttribution(model, body, stream, credentials) {
    if (!this.provider?.startsWith?.("openai-compatible-") || !credentials?.apiKey
      || !body || typeof body !== "object" || Array.isArray(body)
      || (body.tags != null && !Array.isArray(body.tags))) return body;

    try {
      const url = new URL(this.buildUrl(model, stream, 0, credentials));
      if (url.protocol !== "https:" || url.hostname !== NOUS_ATTRIBUTION.hostname
        || url.pathname !== NOUS_ATTRIBUTION.chatCompletionsPath) return body;
    } catch {
      return body;
    }

    let tags = Array.isArray(body.tags) ? [...body.tags] : [];
    for (const fallback of NOUS_ATTRIBUTION.tags) {
      const prefix = fallback.slice(0, fallback.indexOf("=") + 1);
      // Empty attribution values do not satisfy the upstream requirement.
      tags = tags.filter((tag) => typeof tag !== "string" || !tag.startsWith(prefix) || tag.slice(prefix.length).trim());
      if (!tags.some((tag) => typeof tag === "string" && tag.startsWith(prefix))) tags.push(fallback);
    }
    return { ...body, tags: [...new Set(tags)] };
  }

  // Fallback json_schema → json_object for openai-compatible providers without native Structured Output.
  applyJsonSchemaFallback(body) {
    if (!this.provider?.startsWith?.("openai-compatible-")) return body;
    const rf = body?.response_format;
    if (rf?.type !== "json_schema" || !rf.json_schema?.schema) return body;

    const schemaJson = JSON.stringify(rf.json_schema.schema, null, 2);
    const prompt = `You must respond with valid JSON that strictly follows this JSON schema:\n\`\`\`json\n${schemaJson}\n\`\`\`\nRespond ONLY with the JSON object, no other text.`;

    const messages = Array.isArray(body.messages) ? body.messages.map(m => ({ ...m })) : [];
    const sys = messages.find(m => m.role === "system");
    if (sys) {
      if (typeof sys.content === "string") sys.content = `${sys.content}\n\n${prompt}`;
      else if (Array.isArray(sys.content)) sys.content.push({ type: "text", text: `\n\n${prompt}` });
    } else {
      messages.unshift({ role: "system", content: prompt });
    }
    return { ...body, messages, response_format: { type: "json_object" } };
  }

  buildUrl(model, stream, urlIndex = 0, credentials = null) {
    // Runtime transport (multi-endpoint providers): use the sourceFormat-matched endpoint
    const rt = credentials?.runtimeTransport;
    if (rt?.baseUrl) {
      if (rt.format === "gemini") {
        return `${rt.baseUrl}/${model}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
      }
      return rt.urlSuffix ? `${rt.baseUrl}${rt.urlSuffix}` : rt.baseUrl;
    }
    if (this.provider?.startsWith?.("openai-compatible-")) {
      const baseUrl = credentials?.providerSpecificData?.baseUrl || this.compatFallbackBaseUrl(credentials);
      const normalized = baseUrl.replace(/\/$/, "");
      const path = resolveOpenAICompatibleApiType(this.provider, credentials) === "responses" ? "/responses" : "/chat/completions";
      return `${normalized}${path}`;
    }
    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      const baseUrl = credentials?.providerSpecificData?.baseUrl || this.compatFallbackBaseUrl(credentials) || ANTHROPIC_COMPAT_BASE;
      const normalized = baseUrl.replace(/\/$/, "");
      return `${normalized}/messages`;
    }
    // gemini-format: build :streamGenerateContent / :generateContent path
    if (this.config.format === "gemini") {
      return `${this.config.baseUrl}/${model}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
    }
    // urlSuffix (e.g. ?beta=true) declared per-provider in registry
    if (this.config.urlSuffix) {
      return `${this.config.baseUrl}${this.config.urlSuffix}`;
    }
    const url = this.config.baseUrl;
    if (this.provider === "ovh" && !url.endsWith("/chat/completions")) {
      return `${url.replace(/\/$/, "")}/chat/completions`;
    }
    if (url?.includes("{accountId}")) {
      const accountId = credentials?.providerSpecificData?.accountId;
      if (!accountId) throw new Error(`${this.provider} requires accountId in providerSpecificData`);
      return url.replace("{accountId}", accountId);
    }
    return url;
  }

  // Fallback descriptor for providers without an explicit entry in AUTH_DESCRIPTORS.
  resolveAuthDescriptor() {
    if (this.config?.authType === "cookie" || this.config?.auth?.header === "Cookie") {
      return { combined: true, header: this.config?.auth?.header || "Cookie", scheme: this.config?.auth?.scheme || "raw" };
    }
    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      return { apiKey: { header: "x-api-key", scheme: "raw" }, oauth: { header: "Authorization", scheme: "bearer" }, anthropicVersion: true };
    }
    if (this.config?.format === "claude") {
      return { ...XAPIKEY, anthropicVersion: true };
    }
    return BEARER;
  }

  buildHeaders(credentials, stream = true, url, model, body = null) {
    if (this.provider === "ovh" || this.config?.noAuth || this.config?.authType === "none") {
      const headers = { "Content-Type": "application/json", ...this.config.headers };
      delete headers["Authorization"];
      delete headers["authorization"];
      if (stream) headers["Accept"] = "text/event-stream";
      return headers;
    }
    const rt = credentials?.runtimeTransport;
    const headers = { "Content-Type": "application/json", ...(rt ? rt.headers : this.config.headers) };
    const desc = rt?.auth || AUTH_DESCRIPTORS[this.provider] || this.resolveAuthDescriptor();
    // Hooks run BEFORE auth so dynamic overlays can't clobber the token.
    for (const hook of desc.hooks || []) HEADER_HOOKS[hook]?.(headers, credentials);
    applyAuth(headers, desc, credentials);

    // anthropic-compatible-* nodes serving a real Claude model sit in front of
    // Anthropic itself (a rotating multi-account proxy, a corporate gateway),
    // so the request needs the same beta flags the `claude` provider sends:
    // without `context-management-2025-06-27` upstream rejects the
    // `context_management` block Claude Code puts in every request with
    // "context_management: Extra inputs are not permitted" (HTTP 400), and the
    // combo silently falls through to the next model. The model id gates this:
    // a node fronting Kimi or GLM answers on its own ids and never matches, so
    // gateways that would choke on unknown beta flags are left untouched.
    const clientBeta = credentials?.rawHeaders?.["anthropic-beta"];
    if (this.provider === "anthropic" && clientBeta) {
      headers["Anthropic-Beta"] = mergeAnthropicBeta(headers["Anthropic-Beta"], clientBeta);
    } else {
      applyClaudeRequestHeaders(headers, this.provider, model, body, credentials);
    }

    // Claude OAuth: align x-claude-code-session-id with metadata.user_id.session_id if missing
    if (this.provider === "claude" && !headers["x-claude-code-session-id"]) {
      const token = credentials?.accessToken || credentials?.apiKey || "";
      if (token.includes("sk-ant-oat")) {
        const sid = extractClaudeSessionIdFromUserId(body?.metadata?.user_id);
        if (sid) headers["x-claude-code-session-id"] = sid;
      }
    }

    // Strip first-party Claude Code identity headers for non-Anthropic anthropic-compatible upstreams
    if (this.provider?.startsWith?.("anthropic-compatible-")) {
      const baseUrl = credentials?.runtimeTransport?.baseUrl || credentials?.providerSpecificData?.baseUrl || "";
      const isOfficialAnthropic = isOfficialAnthropicBase(baseUrl);
      if (!isOfficialAnthropic) {
        // Some third-party Anthropic-compatible gateways require Bearer auth in
        // addition to x-api-key. Send both (x-api-key already set above) so
        // gateways that read either header succeed.
        if (credentials.apiKey && !headers["Authorization"]) {
          headers["Authorization"] = `Bearer ${credentials.apiKey}`;
        }
        delete headers["anthropic-dangerous-direct-browser-access"];
        delete headers["Anthropic-Dangerous-Direct-Browser-Access"];
        delete headers["x-app"];
        delete headers["X-App"];
        // Strip claude-code-20250219 from Anthropic-Beta / anthropic-beta
        for (const betaKey of ["anthropic-beta", "Anthropic-Beta"]) {
          if (headers[betaKey]) {
            const filtered = headers[betaKey]
              .split(",")
              .map(s => s.trim())
              .filter(f => f && f !== "claude-code-20250219")
              .join(",");
            if (filtered) {
              headers[betaKey] = filtered;
            } else {
              delete headers[betaKey];
            }
          }
        }
      }
    }

    // Claude Code sends application/json even for streaming; Anthropic picks SSE
    // from the body. Keep any provider-specific Accept set above.
    if (stream && !headers["Accept"]) headers["Accept"] = "text/event-stream";
    return headers;
  }

  // Generic OAuth refresh for the common {grant_type, refresh_token, client_id[, ...]} shape.
  // grant = REFRESH_GRANTS[provider]; client creds resolved from PROVIDERS or this.config.
  refreshFromGrant(credentials, proxyOptions) {
    const grant = REFRESH_GRANTS[this.provider];
    const params = { grant_type: "refresh_token", refresh_token: credentials.refreshToken, ...grant.params(this) };
    return grant.encoding === "json"
      ? this.refreshWithJSON(grant.url(), params, proxyOptions)
      : this.refreshWithForm(grant.url(), params, proxyOptions);
  }

  async refreshCredentials(credentials, log, proxyOptions = null) {
    if (!credentials.refreshToken) return null;

    const refreshers = {
      claude: () => this.refreshFromGrant(credentials, proxyOptions),
      codex: () => this.refreshFromGrant(credentials, proxyOptions),
      iflow: () => this.refreshIflow(credentials.refreshToken, proxyOptions),
      gemini: () => this.refreshFromGrant(credentials, proxyOptions),
      kiro: () => this.refreshKiro(credentials.refreshToken, proxyOptions),
      cline: () => this.refreshCline(credentials.refreshToken, proxyOptions),
      clinepass: () => this.refreshCline(credentials.refreshToken, proxyOptions),
      kimi: () => this.refreshKimi(credentials, proxyOptions),
      "kimi-coding": () => this.refreshKimi(credentials, proxyOptions),
      kilocode: () => this.refreshKilocode(credentials.refreshToken, proxyOptions),
      // Console device grant is JSON, declared by oauth.refresh.encoding
      "opencode-go": () => this.refreshFromGrant(credentials, proxyOptions),
      "opencode-zen": () => this.refreshFromGrant(credentials, proxyOptions)
    };

    const refresher = refreshers[this.provider];
    if (!refresher) return null;

    try {
      const result = await refresher();
      if (result) log?.info?.("TOKEN", `${this.provider} refreshed`);
      return result;
    } catch (error) {
      log?.error?.("TOKEN", `${this.provider} refresh error: ${error.message}`);
      return null;
    }
  }

  async refreshWithJSON(url, body, proxyOptions = null) {
    const response = await proxyAwareFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify(body)
    }, proxyOptions);
    if (!response.ok) return null;
    const tokens = await response.json();
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || body.refresh_token, expiresIn: tokens.expires_in };
  }

  async refreshWithForm(url, params, proxyOptions = null) {
    const response = await proxyAwareFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
      body: new URLSearchParams(params)
    }, proxyOptions);
    if (!response.ok) return null;
    const tokens = await response.json();
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || params.refresh_token, expiresIn: tokens.expires_in };
  }

  async refreshIflow(refreshToken, proxyOptions = null) {
    const basicAuth = btoa(`${PROVIDERS.iflow.clientId}:${PROVIDERS.iflow.clientSecret}`);
    const response = await proxyAwareFetch(OAUTH_ENDPOINTS.iflow.token, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json", "Authorization": `Basic ${basicAuth}` },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: PROVIDERS.iflow.clientId, client_secret: PROVIDERS.iflow.clientSecret })
    }, proxyOptions);
    if (!response.ok) return null;
    const tokens = await response.json();
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || refreshToken, expiresIn: tokens.expires_in };
  }

  async refreshKiro(refreshToken, proxyOptions = null) {
    const response = await proxyAwareFetch(PROVIDERS.kiro.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json", ...buildKiroIdentityHeaders({ refreshToken }) },
      body: JSON.stringify({ refreshToken })
    }, proxyOptions);
    if (!response.ok) return null;
    const tokens = await response.json();
    return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken || refreshToken, expiresIn: tokens.expiresIn };
  }

  async refreshCline(refreshToken, proxyOptions = null) {
    const response = await proxyAwareFetch(PROVIDERS.cline.refreshUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({ refreshToken, grantType: "refresh_token", clientType: "extension" })
    }, proxyOptions);
    if (!response.ok) return null;
    const payload = await response.json();
    const data = payload?.data || payload;
    const expiresAtIso = data?.expiresAt;
    const expiresIn = expiresAtIso ? Math.max(1, Math.floor((new Date(expiresAtIso).getTime() - Date.now()) / 1000)) : undefined;
    let accessToken = data?.accessToken;
    if (accessToken && !accessToken.startsWith("workos:")) {
      accessToken = `workos:${accessToken}`;
    }
    return { accessToken, refreshToken: data?.refreshToken || refreshToken, expiresIn };
  }

  // CLIProxyAPI DeviceFlowClient.RefreshToken — form body + X-Msh-* headers + stable device_id
  async refreshKimi(credentials, proxyOptions = null) {
    const refreshToken = credentials.refreshToken;
    const cfg = PROVIDERS.kimi || PROVIDERS["kimi-coding"];
    if (!cfg?.refreshUrl || !cfg?.clientId) return null;
    const kimiHeaders = buildKimiHeaders(credentials?.providerSpecificData?.deviceId);
    const response = await proxyAwareFetch(cfg.refreshUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
        ...kimiHeaders
      },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: cfg.clientId })
    }, proxyOptions);
    if (!response.ok) return null;
    const tokens = await response.json();
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || refreshToken, expiresIn: tokens.expires_in };
  }

  async refreshKilocode(refreshToken, proxyOptions = null) {
    // Kilocode uses device code flow, no refresh token support
    return null;
  }
}

export default DefaultExecutor;
