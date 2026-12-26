import "open-sse/index.js";
import crypto from "crypto";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
  shouldLogAuthFailure,
} from "../services/auth.js";
import { parseJsonBody } from "@/shared/utils/parseJsonBody.js";
import { handleAntigravityQuotaError, clearAntigravityStrikes } from "../services/antigravityQuota.js";
import { cooldownRegistry } from "../services/cooldownRegistry.js";
import { getSettings } from "@/lib/localDb";
import { getClientIp } from "@/lib/auth/loginLimiter";
import { getCombos } from "@/lib/db/index.js";
import { getModelInfo, getComboModels, parseModel } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { checkSemanticCache } from "open-sse/rtk/semanticCache.js";
import { classifyClaudeError } from "open-sse/utils/claudeCloaking.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities } from "open-sse/services/combo.js";
import {
  augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy,
  createCapabilityRanker, CAPABILITY_TIER,
} from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { deriveConversationKey, clearAffinity, setAffinityConnection } from "../services/conversationAffinity.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import { recordCircuitSuccess } from "../services/circuitBreaker.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { isValidModel } from "open-sse/config/providerModels.js";
import { resolveTokenmaxxingOrder } from "../services/tokenmaxxing.js";
import { detectClientTool } from "open-sse/utils/clientDetector.js";
import {
  CLAUDE_COMPACT_HEADER,
  CLAUDE_COMPACT_LEGACY_HEADER,
  CLAUDE_COMPACT_TRIGGERS,
  isValidClaudeCompactModel,
} from "@/shared/constants/cliTools.js";

export function resolveRoutableModel(rawModel) {
  const { model: stripped, contextMarker } = stripModelContextMarker(rawModel);
  if (contextMarker) {
    const parsed = parseModel(rawModel);
    if (Boolean(parsed.provider) && isValidModel(parsed.providerAlias, parsed.model)) {
      return { model: rawModel.trim(), contextMarker, markerRoutable: true };
    }
  }
  return { model: stripped, contextMarker: contextMarker || null, markerRoutable: false };
}

function getClaudeCompactModel(clientRawRequest, body) {
  const headers = clientRawRequest?.headers;
  const endpoint = clientRawRequest?.endpoint;
  const model = headers?.[CLAUDE_COMPACT_HEADER] ?? headers?.[CLAUDE_COMPACT_LEGACY_HEADER];
  if (!model || !isValidClaudeCompactModel(model)) return null;
  if (!/^\/(?:api\/)?v1\/(?:v1\/)?messages\/?$/.test(endpoint || "")) return null;
  if (detectClientTool(headers, body) !== "claude") return null;
  if (!CLAUDE_COMPACT_TRIGGERS.includes(headers["x-claude-code-compaction"])) return null;
  const requestClass = headers["x-claude-code-request-class"];
  if (requestClass && requestClass !== "compaction") return null;
  return model.trim();
}

function mapApiKeyValidationError(valid, targetModel, clientIp, apiKey, settings) {
  if (valid === "KEY_DISABLED") {
    log.warn("AUTH", "API key is disabled");
    return errorResponse(HTTP_STATUS.FORBIDDEN, "API key is disabled");
  }
  if (valid === "QUOTA_EXCEEDED") {
    log.warn("AUTH", "API key quota exceeded");
    return errorResponse(HTTP_STATUS.TOO_MANY_REQUESTS, "API key token limit exceeded");
  }
  if (valid === "RPM_EXCEEDED") {
    log.warn("AUTH", "API key RPM limit exceeded");
    return errorResponse(HTTP_STATUS.TOO_MANY_REQUESTS, "API key rate limit exceeded (RPM limit reached)");
  }
  if (valid === "TPM_EXCEEDED") {
    log.warn("AUTH", "API key TPM limit exceeded");
    return errorResponse(HTTP_STATUS.TOO_MANY_REQUESTS, "API key rate limit exceeded (TPM limit reached)");
  }
  if (valid === "IP_NOT_ALLOWED") {
    log.warn("AUTH", `IP "${clientIp}" not in whitelist for this API key`);
    return errorResponse(HTTP_STATUS.FORBIDDEN, `Client IP (${clientIp}) is not authorized to use this API key`);
  }
  if (valid === "MODEL_NOT_ALLOWED") {
    log.warn("AUTH", `Model "${targetModel}" not allowed for this API key`);
    return errorResponse(HTTP_STATUS.FORBIDDEN, `Model "${targetModel}" is not allowed for this API key`);
  }
  if (valid === "IP_BANNED") {
    log.warn("AUTH", `Banned client IP ${clientIp} refused`);
    return errorResponse(HTTP_STATUS.FORBIDDEN, "This client IP is banned");
  }
  if (valid === "MODEL_DENIED") {
    log.warn("AUTH", `Model "${targetModel}" is denied for this API key`);
    return errorResponse(HTTP_STATUS.FORBIDDEN, `Model "${targetModel}" is denied for this API key`);
  }
  if (valid === "PROVIDER_NOT_ALLOWED") {
    log.warn("AUTH", `Provider behind "${targetModel}" is not allowed for this API key`);
    return errorResponse(HTTP_STATUS.FORBIDDEN, `Provider behind "${targetModel}" is not allowed for this API key`);
  }
  if (valid === "KEY_EXPIRED") {
    log.warn("AUTH", "API key expired");
    return errorResponse(HTTP_STATUS.FORBIDDEN, "API key has expired");
  }
  if (!valid && settings.requireApiKey) {
    if (shouldLogAuthFailure("chat", clientIp, apiKey.slice(0, 8))) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
    }
    return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
  }
  return null;
}


/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null, options = {}) {
  let body;
  try {
    body = await parseJsonBody(request);
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  //
  // Exception: codex publishes real bracketed variants in the registry
  // (`gpt-6-astra[1m]` -> upstream `gpt-6-astra`), and there the marker is a
  // routing key rather than a client annotation. Stripping it routed the
  // request to the base model, so an extended-context request silently ran on
  // the base window. Only keep the marker when the registry resolves it.
  const initialResolution = resolveRoutableModel(body.model);
  const originalModel = initialResolution.model;
  if (originalModel && body.model !== originalModel) body.model = originalModel;

  const compactModel = getClaudeCompactModel(clientRawRequest, body);
  // Strip private per-client compact headers so they never reach upstream logs or payloads.
  if (
    clientRawRequest?.headers &&
    (clientRawRequest.headers[CLAUDE_COMPACT_HEADER] !== undefined ||
      clientRawRequest.headers[CLAUDE_COMPACT_LEGACY_HEADER] !== undefined)
  ) {
    const headers = { ...clientRawRequest.headers };
    delete headers[CLAUDE_COMPACT_HEADER];
    delete headers[CLAUDE_COMPACT_LEGACY_HEADER];
    clientRawRequest = { ...clientRawRequest, headers };
  }


  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  if (typeof originalModel !== "string" || !originalModel.trim()) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // Enforce API key for both originalModel and compactModel before bypass/cache/combo/account lookup.
  const settings = await getSettings();
  if (settings.requireApiKey && !apiKey && !options.dashboardSession) {
    if (shouldLogAuthFailure("chat", getClientIp(request), null)) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
    }
    return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
  }

  if (apiKey) {
    const clientIp = getClientIp(request);
    const valid = await isValidApiKey(apiKey, originalModel, clientIp);
    const denied = mapApiKeyValidationError(valid, originalModel, clientIp, apiKey, settings);
    if (denied) return denied;
  }

  const compactResolution = compactModel ? resolveRoutableModel(compactModel) : null;
  const activeResolution = compactResolution || initialResolution;
  const modelStr = activeResolution.model;
  if (modelStr !== originalModel) {
    if (apiKey) {
      const clientIp = getClientIp(request);
      const compactValid = await isValidApiKey(apiKey, modelStr, clientIp);
      const compactDenied = mapApiKeyValidationError(compactValid, modelStr, clientIp, apiKey, settings);
      if (compactDenied) return compactDenied;
    }
    body.model = modelStr;
  }

  // Early Semantic Cache check at top of handleChat before combo/capacity/account overhead
  if (settings.semanticCacheEnabled) {
    const cached = checkSemanticCache(body, modelStr);
    if (cached) {
      log.info("CACHE", `⚡ Instant semantic cache hit for ${modelStr}`);
      if (body.stream) {
        const { completionToSSEText } = await import("open-sse/transformer/jsonToStreamConverter.js");
        return new Response(completionToSSEText(cached), {
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
            "X-9Router-Cache": "HIT",
          },
        });
      }
      return new Response(JSON.stringify(cached), {
        headers: { "Content-Type": "application/json", "X-9Router-Cache": "HIT" },
      });
    }
  }

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return bypassResponse.response || bypassResponse;

  const requiredCapabilities = detectRequiredCapabilities(body);

  // Check if model is a combo (has multiple models with fallback)
  // A studio name may itself point at a combo; resolve it first so the combo
  // strategy applies, with a hop limit so a studio/combo cycle cannot recurse.
  let comboEntryName = modelStr;
  if (!modelStr.includes("/")) {
    try {
      const { getStudioModel } = await import("@/lib/db/repos/modelEditorRepo.js");
      const seenStudios = new Set([modelStr]);
      for (let hop = 0; hop < 3; hop += 1) {
        const studioTarget = await getStudioModel(comboEntryName);
        if (!studioTarget?.targetModel) break;
        const next = String(studioTarget.targetModel).trim();
        if (!next || next.includes("/") || seenStudios.has(next)) break;
        comboEntryName = next;
        seenStudios.add(next);
      }
    } catch { /* studio lookup is best-effort; fall through to the raw name */ }
  }
  const comboModels = await getComboModels(comboEntryName);

  // Gateway Guardrails (inbound): scan the prompt before it leaves the gateway.
  // A secret hit is a hard gate; other matches follow the policy action.
  try {
    const { applyInboundGuardrails, buildOutboundPlan } = await import("@/lib/guardrails/hook.js");
    let guardIp = "";
    try { guardIp = getClientIp(request) || ""; } catch { guardIp = ""; }
    const guardResult = await applyInboundGuardrails(body, {
      apiKey,
      model: modelStr,
      combo: comboModels ? comboEntryName : "",
      ip: guardIp,
      actor: apiKey ? apiKey.slice(0, 8) : null,
      userAgent,
      path: "/v1/chat/completions",
      guardrailsEnabled: settings?.guardrailsEnabled,
    });
    if (guardResult?.blocked) {
      log.warn("GUARDRAIL", `Blocked request on ${guardResult.policy?.id}: ${JSON.stringify(guardResult.findings)}`);
      return errorResponse(guardResult.status || 451, guardResult.reason || "Blocked by gateway guardrail policy");
    }
    if (guardResult?.policy) {
      const outboundPlan = buildOutboundPlan(guardResult.policy);
      if (outboundPlan) body._grOutbound = outboundPlan;
    }
    if (guardResult?.masked) log.info("GUARDRAIL", `Masked ${guardResult.masked} match(es) inbound (${guardResult.policy?.id})`);
  } catch { /* guardrails fail open — routing must not depend on the policy store */ }

  // Apply Gateway Prompt Injections for Combo or Model
  try {
    const { applyPromptInjectionsToBody } = await import("@/lib/db/repos/promptInjectionRepo.js");
    const injectionResult = await applyPromptInjectionsToBody(body, {
      modelStr,
      comboName: comboModels ? comboEntryName : "",
      apiKey,
    });
    if (injectionResult.modified) {
      log.info("CHAT", `[PromptInjection] Applied ${injectionResult.injectedRules.length} rule(s) (${injectionResult.injectedRules.join(", ")}) on "${modelStr}"`);
    }
  } catch { /* fail open */ }

  const context = { clientRawRequest, request, apiKey, settings };
  if (comboModels) return handleChatCombo(body, comboEntryName, comboModels, context, modelStr);

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const soloAugmented = augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    return handleComboChat({
      body,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, context),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings)
    });
  }

  // `modelStr` still carries the marker when it was routable as a variant, so
  // only rebuild the requested id from the stripped form in the other case.
  const requestedModel = activeResolution.contextMarker && !activeResolution.markerRoutable
    ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${activeResolution.contextMarker}]`
    : null;
  return handleSingleModelChat(body, modelStr, context, requestedModel);
}

// Top-level and nested combos share one request snapshot, but never share an active path.
async function handleChatCombo(body, comboEntryName, comboModels, context, rawComboName = comboEntryName) {
  const { clientRawRequest, request, apiKey, deferUnsupported } = context;
  const settings = context.settings || (await getSettings());
  if (!Array.isArray(comboModels)) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid combo members");
  const path = new Set(context.path).add(comboEntryName);
  const members = comboModels.filter((m) => typeof m === "string" && m && !path.has(m));
  if (!members.length) return errorResponse(HTTP_STATUS.BAD_REQUEST, "No reachable combo members");

  const comboCfg = settings.comboStrategies?.[comboEntryName] || {};
  const comboStrategy = comboCfg.fallbackStrategy || settings.comboStrategy || "fallback";
  const required = detectRequiredCapabilities(body);
  let comboLookup = context.comboLookup;
  if (!comboLookup && required.size && members.some((m) => !m.includes("/"))) {
    comboLookup = Object.fromEntries((await getCombos()).map((c) => [c.name, c.models]));
  }
  const capabilityRank = required.size ? createCapabilityRanker(required, comboLookup, path) : null;
  const child = { ...context, settings, path, comboLookup, deferUnsupported: null };

  if (comboStrategy === "fusion") {
    const panel = [];
    const remaining = [];
    for (const member of members) {
      if (deferUnsupported && capabilityRank?.(member) === CAPABILITY_TIER.UNSUPPORTED) remaining.push(member);
      else panel.push(member);
    }

    // Buffer by seat: parallel replies, retries and late arrivals must not reorder the parent queue.
    const deferred = new Map(panel.map((m) => [m, null]));
    log.info("CHAT", `Combo "${comboEntryName}" with ${panel.length} models (strategy: fusion)`);
    try {
      return await handleFusionChat({
        body,
        models: panel,
        handleSingleModel: (b, m, isPanel) => {
          const next = deferUnsupported && deferred.has(m)
            ? { ...child, deferUnsupported: (attempts) => deferred.set(m, attempts) }
            : child;
          if (!isPanel || !clientRawRequest) return handleSingleModelChat(b, m, next);
          const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
          return handleSingleModelChat(b, m, { ...next, clientRawRequest: { ...clientRawRequest, body: cleanBody } });
        },
        log,
        comboName: comboEntryName,
        judgeModel: comboCfg.judgeModel,
        tuning: comboCfg.fusionTuning,
      });
    } finally {
      // Send one batch per panel so the outer seat retains both child and local fallbacks.
      const later = [...deferred.values()].filter(Boolean).flat();
      if (remaining.length) {
        later.push({
          model: rawComboName,
          lastResort: true,
          run: (b) => handleChatCombo(b, comboEntryName, remaining, { ...context, settings, comboLookup, deferUnsupported: null }, rawComboName),
        });
      }
      if (later.length) deferUnsupported(later);
    }
  }

  const models = augmentModelsWithCapacityAdapter(members, required, settings, capabilityRank);
  const adapterAdded = models.filter((m) => !members.includes(m));
  const comboStickyLimit = settings.comboStickyRoundRobinLimit;
  // Stable per-conversation identity; smart routing keeps a conversation on the model
  // it picked so the session does not bounce between members and lose its prompt cache.
  const sessionId = resolveSessionIdentity({ headers: clientRawRequest?.headers, body })?.sessionId || null;
  log.info("CHAT", `Combo "${comboEntryName}" with ${models.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
  return handleComboChat({
    body,
    models,
    comboLookup,
    capabilityRank,
    deferUnsupported,
    handleSingleModel: withCapacityAdapterStripping(
      (b, m, defer) => handleSingleModelChat(b, m, defer ? { ...child, deferUnsupported: defer } : child),
      adapterAdded
    ),
    log,
    comboName: comboEntryName,
    comboStrategy,
    comboStickyLimit,
    sessionId,
    smartPolicy: comboCfg.smartPolicy || "smart",
    sessionSticky: comboCfg.sessionSticky !== false,
    confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
    resolveSmartChoice: comboStrategy === "smart"
      ? (b, m) => resolveSmartChoice({ body: b, models: m, routerModel: comboCfg.routerModel, log })
      : null,
    resolveQuotaOrder: comboStrategy === "tokenmaxxing"
      ? (ms) => resolveTokenmaxxingOrder(ms, log)
      : null,
  });
}

/**
 * Handle single model chat request
 */
async function handleSingleModelChat(body, modelStr, contextOrClientRawRequest = null, requestArg = null, apiKeyArg = null, requestedModelArg = null) {
  const isContext = contextOrClientRawRequest && typeof contextOrClientRawRequest === "object"
    && (Object.hasOwn(contextOrClientRawRequest, "clientRawRequest") || Object.hasOwn(contextOrClientRawRequest, "comboLookup"));
  const context = isContext
    ? contextOrClientRawRequest
    : { clientRawRequest: contextOrClientRawRequest, request: requestArg, apiKey: apiKeyArg, settings: null };
  let requestedModel = isContext ? requestArg : requestedModelArg;
  const { clientRawRequest, request, apiKey, comboLookup, path } = context;

  if (path?.has(modelStr)) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Circular combo reference");
  if (comboLookup && Object.hasOwn(comboLookup, modelStr) && !modelStr.includes("/")) {
    return handleChatCombo(body, modelStr, comboLookup[modelStr], context, modelStr);
  }

  const modelInfo = await getModelInfo(modelStr);
  if (!modelInfo.provider) {
    const comboEntryName = (!modelStr.includes("/") && modelInfo.model && modelInfo.model !== modelStr)
      ? modelInfo.model
      : modelStr;
    const comboModels = await getComboModels(comboEntryName);
    if (comboModels) {
      // A studio calling into a combo may carry its own system prompt; it is
      // applied here because this branch returns before the override block.
      try {
        const { getStudioModel } = await import("@/lib/db/repos/modelEditorRepo.js");
        const entryStudio = comboEntryName !== modelStr ? await getStudioModel(modelStr) : null;
        if (entryStudio?.systemPrompt) {
          if (Array.isArray(body.messages)) {
            body.messages.unshift({ role: "system", content: entryStudio.systemPrompt });
          } else if (typeof body.system === "string") {
            body.system = entryStudio.systemPrompt + "\n\n" + body.system;
          } else {
            body.system = entryStudio.systemPrompt;
          }
        }
      } catch { /* fail open */ }
      return handleChatCombo(body, comboEntryName, comboModels, context, modelStr);
    }
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  let { provider, model } = modelInfo;
 let effectiveModel = model;

 // Model overrides: a Model Studio name wins over a per-model override.
 try {
  const { getStudioModel, getModelOverride } = await import("@/lib/db/repos/modelEditorRepo.js");
  const studio = await getStudioModel(modelStr);
  const override = studio || (provider ? await getModelOverride(`${provider}|${model}`) : null);
  if (override) {
   if (!studio && override.targetModel) {
    // A model override may point at another provider, and then its target is a model
    // string too: resolving it keeps a `kr/...` prefix out of the upstream body.
    const target = String(override.targetModel).trim();
    const resolvedTarget = target.includes("/") ? await getModelInfo(target) : null;
    if (resolvedTarget?.provider) {
     provider = resolvedTarget.provider;
     model = resolvedTarget.model;
     effectiveModel = resolvedTarget.model;
    } else {
     effectiveModel = target;
    }
   }
   if (override.systemPrompt) {
    if (Array.isArray(body.messages)) {
     body.messages.unshift({ role: "system", content: override.systemPrompt });
    } else if (typeof body.system === "string") {
     body.system = override.systemPrompt + "\n\n" + body.system;
    } else {
     body.system = override.systemPrompt;
    }
   }
   if (studio) {
    log.info("CHAT", `Custom model ${modelStr} -> ${provider}/${effectiveModel}`);
   }
  }
 } catch { /* fail open */ }

  // Prompt injection targeting the resolved provider/model
  try {
    const { applyPromptInjectionsToBody } = await import("@/lib/db/repos/promptInjectionRepo.js");
    const injectionResult = await applyPromptInjectionsToBody(body, {
      modelStr,
      provider,
      model: effectiveModel,
      apiKey,
    });
    if (injectionResult.modified) {
      log.info("CHAT", `[PromptInjection] Applied ${injectionResult.injectedRules.length} rule(s) (${injectionResult.injectedRules.join(", ")}) on "${provider}/${effectiveModel}"`);
    }
  } catch { /* fail open */ }

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  // Derive conversation key for cache-aware affinity
  const conversationKey = deriveConversationKey({ body, request, apiKey, provider });

  // What the caller may be told: an alias never names the model that served it.
  // Alias callers may omit it; derive from the alias the same way upstream does.
  requestedModel = requestedModel || (modelStr && modelStr !== `${provider}/${effectiveModel}` ? modelStr : null);
  const calledModel = requestedModel || `${provider}/${effectiveModel}`;

  // If Semantic Cache hit, return immediately without touching accounts or upstream
  const chatSettingsEarly = await getSettings();
  if (chatSettingsEarly.semanticCacheEnabled) {
    const cached = checkSemanticCache(body, `${provider}/${effectiveModel}`);
    if (cached) {
      log.info("CACHE", `⚡ Instant semantic cache hit for ${provider}/${effectiveModel}`);
      if (body.stream) {
        const { completionToSSEText } = await import("open-sse/transformer/jsonToStreamConverter.js");
        return new Response(completionToSSEText(cached), {
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
            "X-9Router-Cache": "HIT",
          },
        });
      }
      return new Response(JSON.stringify(cached), {
        headers: { "Content-Type": "application/json", "X-9Router-Cache": "HIT" },
      });
    }
  }

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;
  // Set when the upstream told us the conversation belongs to another account. The
  // account that finally answers is the real owner, so it must become the pin —
  // otherwise the next turn picks by queue depth, lands on a stranger and 403s again.
  let healedPin = false;

  while (true) {
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, {
      requestedModel: requestedModel || model,
      conversationKey,
      body,
      apiKey,
    });

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${calledModel}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No credentials are serving ${calledModel} right now`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders);
    }

    // Account selection shown in the unified "▶" line (acc:...)
    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    const isLegacyFakePid = typeof refreshedCredentials.projectId === "string" &&
      /^(useful|bright|swift|calm|bold)-(fuze|wave|spark|flow|core)-[a-f0-9]+$/i.test(refreshedCredentials.projectId);
    if ((provider === "antigravity" || provider === "gemini-cli") && (!refreshedCredentials.projectId || isLegacyFakePid)) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Antigravity keeps two objects per account: the provisioned project and the
    // tier it was onboarded on. Both are captured at sign-in; a connection that
    // predates that capture has them only in providerSpecificData, so backfill
    // here rather than re-onboarding the account as free-tier on first use.
    if (provider === "antigravity") {
      const psd = credentials.providerSpecificData || {};
      if (!refreshedCredentials.projectId && psd.projectId) {
        refreshedCredentials.projectId = psd.projectId;
        // Promote the value captured at sign-in onto the top-level field so
        // routing no longer depends on providerSpecificData being present.
        updateProviderCredentials(credentials.connectionId, { projectId: psd.projectId }).catch(() => { });
      }
      if (!refreshedCredentials.tierId && psd.tierId) {
        refreshedCredentials.tierId = psd.tierId;
      }
    }

    // Use shared chatCore
    const chatSettings = await getSettings();
    const { active: activePromptName, presets: promptPresets } = chatSettings.customPromptConfig || {};
    const activePromptPreset = chatSettings.customPromptEnabled && Array.isArray(promptPresets)
      ? promptPresets.find((p) => p?.name === activePromptName)
      : null;
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    // Resolve active JB rule from Model Bypass (if any rule exists, it activates JB kernel)
    let activeKernelEnabled = false;
    let activeKernelPrompt = "";
    try {
      const { resolveActiveBypassRule } = await import("@/lib/db/repos/promptInjectionRepo.js");
      const matchedBypass = await resolveActiveBypassRule({
        modelStr,
        provider,
        model: effectiveModel,
        apiKey,
      });
      if (matchedBypass) {
        activeKernelEnabled = true;
        activeKernelPrompt = matchedBypass.content === "[DEFAULT_KERNEL_PROMPT]" ? "" : (matchedBypass.content || "");
      }
    } catch {}

    const result = await handleChatCore({
      body: { ...body, model: `${provider}/${effectiveModel}` },
      modelInfo: { provider, model: effectiveModel },
      accountChanged: excludeConnectionIds.size > 0,
      requestedModel,
      credentials: refreshedCredentials,
      log,
      clientRawRequest,
      // Client hang-up must abort the upstream turn (non-streaming too, where
      // there is no stream to cancel). `request` is null on the worker/internal
      // path, which simply has no client signal to bridge.
      signal: request?.signal,
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      rtkEnabled: !!chatSettings.rtkEnabled,
      contextPruningEnabled: !!chatSettings.contextPruningEnabled,
      maxMessagesLimit: chatSettings.maxMessagesLimit || 20,
      contextPruningLevel: chatSettings.contextPruningLevel || "full",
      semanticCacheEnabled: !!chatSettings.semanticCacheEnabled,
      semanticCacheTtlHours: chatSettings.semanticCacheTtlHours ?? 3,
      semanticCacheMaxEntries: chatSettings.semanticCacheMaxEntries ?? 1000,
      headroomEnabled: !!chatSettings.headroomEnabled,
      headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      headroomTimeoutMs: chatSettings.headroomTimeoutMs,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || undefined,
      kernelEnabled: activeKernelEnabled,
      kernelPrompt: activeKernelPrompt,
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      customPromptEnabled: !!chatSettings.customPromptEnabled,
      customPrompt: activePromptPreset?.system ?? chatSettings.customPrompt ?? "",
      customPromptPairs: activePromptPreset?.pairs || null,
      pxpipeEnabled: !!chatSettings.pxpipeEnabled,
      pxpipeMinChars: chatSettings.pxpipeMinChars,
      pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
      // Lazily warms the in-process module on first use; null when not installed (fail-open)
      pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
      onPxpipeEvent: appendPxpipeEvent,
      providerThinking,
      // Undefined means on: the fallback is opt-out so a malformed tool payload
      // never reaches the caller, and `toolCallFallback: false` restores the
      // previous pass-the-error-through behaviour.
      toolCallFallbackEnabled: chatSettings.toolCallFallback !== false,
      // Per-provider user overrides (custom headers / connect timeout) from settings
      providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
      // Detect source format by endpoint + body
      sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
        // "Consecutive" strikes: a success clears the breaker for this pair.
        clearAntigravityStrikes(credentials.connectionId, model);
        if (credentials?.connectionId) {
          recordCircuitSuccess(credentials.connectionId);
          cooldownRegistry.clear(credentials.connectionId);
          if (model) cooldownRegistry.clear(`${credentials.connectionId}|${model}`);
        }
      }
    });

    if (result.success) {
      if (healedPin && conversationKey) {
        setAffinityConnection(provider, conversationKey, credentials.connectionId);
        log.info("FREEPI", `Conversation owner found → pinned to ${credentials.connectionName || credentials.connectionId?.slice(0, 8)}`);
      }
      return result.response;
    }

    // Client aborted (499): stop immediately instead of cascading through every proxy/account
    if (result.status === 499 || request?.signal?.aborted) {
      return result.response;
    }

    // A request-scoped Claude failure (model-level 429, entitlement refusal,
    // transport error) belongs to this request. Rotating accounts or cooling
    // the credential down would evict a healthy connection.
    const claudeError = provider === "claude"
      ? classifyClaudeError(result.status, result.error, result.response?.headers)
      : null;
    if (claudeError?.requestScoped) return result.response;

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    let resetsAtMs = result.resetsAtMs || claudeError?.resetsAtMs;
    if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData
      );
      if (quotaResetMs) resetsAtMs = quotaResetMs;
    }

    // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
    // Do not persist a modelLock_* for this path.
    const shouldFallback = provider === "antigravity" && quotaResetMs
      ? true
      : (await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, resetsAtMs)).shouldFallback;

    if (shouldFallback) {
      // FreePI pins a conversation to the account that started it, so rotating mid-thread
      // normally breaks the next turn. The exception is the pin mismatch itself: the
      // upstream said this account does not own the conversation, which means the
      // current account is the wrong one and moving on is the only way to heal it.
      const isFreepi = (provider === "freepi" || provider === "fp") && credentials?.authType !== "apikey";
      const pinMismatch = isFreepi && typeof result.error === "string"
        && result.error.includes("belongs to another free-pi account");
      if (pinMismatch) {
        healedPin = true;
        log.warn("FREEPI", `Conversation is pinned to another account → trying the next one (not ${credentials.connectionName || credentials.connectionId?.slice(0, 8)})`);
      }
      if (isFreepi && conversationKey && !pinMismatch) {
        log.warn("FREEPI", `Prevented account rotation mid-conversation for ${credentials.connectionName || credentials.connectionId?.slice(0, 8)}`);
        return result.response;
      }

      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      if (conversationKey) clearAffinity(provider, conversationKey);
      lastError = result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      continue;
    }

    return result.response;
  }
}
