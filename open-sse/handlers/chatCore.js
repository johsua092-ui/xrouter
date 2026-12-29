import { detectFormat, getTargetFormat, resolveTransport } from "../services/provider.js";
import { translateRequest } from "../translator/index.js";
import { AntigravityInlineDataError } from "../translator/errors.js";
import { applyThinking, extractThinking, stripThinkingSuffix } from "../translator/concerns/thinkingUnified.js";
import { FORMATS } from "../translator/formats.js";
import { normalizeClaudePassthrough, anchorClaudeCache, addDefaultThinking } from "../translator/formats/claude.js";
import { createStreamController } from "../utils/streamHandler.js";
import { refreshWithRetry } from "../services/tokenRefresh.js";
import { createRequestLogger } from "../utils/requestLogger.js";
import { getModelTargetFormat, getModelSupportedFormats, getModelStrip, getModelUpstreamId, getModelType, PROVIDER_ID_TO_ALIAS } from "../config/providerModels.js";
import { PROVIDERS } from "../config/providers.js";
import { prepareToolMessages } from "../translator/webTools.js";
import { createErrorResult, parseUpstreamError, formatProviderError } from "../utils/error.js";
import { upstreamResponseHeaders } from "../utils/upstreamHeaders.js";
import { HTTP_STATUS, TOKEN_SAVER_HEADER } from "../config/runtimeConfig.js";
import { handleBypassRequest } from "../utils/bypassHandler.js";
import { trackPendingRequest, appendRequestLog, saveRequestDetail } from "@/lib/usageDb.js";
import * as executorsMod from "../executors/index.js";
import { supportsGrokCliReasoningEffort } from "../config/grokCli.js";
import { buildRequestDetail, extractRequestConfig, saveFailedUsage } from "./chatCore/requestDetail.js";
import { handleForcedSSEToJson } from "./chatCore/sseToJsonHandler.js";
import { handleNonStreamingResponse } from "./chatCore/nonStreamingHandler.js";
import {
  isEventStreamResponse,
  isChatCompletionBody,
  readJsonBody,
  jsonResponseFromBody,
  sseResponseFromCompletion,
} from "../transformer/jsonToStreamConverter.js";
import { handleStreamingResponse, buildOnStreamComplete } from "./chatCore/streamingHandler.js";
import { applyModelAlias, calledModelName } from "../utils/modelAlias.js";
import { detectClientTool, isNativePassthrough } from "../utils/clientDetector.js";
import { dedupeTools } from "../utils/toolDeduper.js";
import { takeRenamedToolNames } from "../utils/opencodeFingerprint.js";
import { injectCaveman } from "../rtk/caveman.js";
import { injectPonytail } from "../rtk/ponytail.js";
import { injectCustomPrompt } from "../rtk/customPrompt.js";
import { injectKernel } from "../rtk/kernel.js";
import { pruneContextMessages, resolvePruningLimit } from "../rtk/contextPruning.js";
import { checkSemanticCache, saveToSemanticCache, setSemanticCacheTtlMs, setSemanticCacheMaxEntries } from "../rtk/semanticCache.js";
import { getAdapter } from "@/lib/db/driver.js";
import { recordTokenSavings, measurePruningSavings, measureRtkSavings, measureCacheSavings } from "../rtk/tokenSaverStats.js";
import { compressMessages, formatRtkLog } from "../rtk/index.js";
import { compressWithHeadroom, formatHeadroomLog, formatHeadroomSizeLog, isHeadroomPhantomSavings } from "../rtk/headroom.js";
import { compressWithPxpipe } from "../rtk/pxpipe.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { stripUnsupportedModalities } from "../translator/concerns/modality.js";
import { prefetchRemoteImages } from "../translator/concerns/prefetch.js";
import { normalizeImageFormats, describeImages } from "../translator/concerns/imageFormat.js";
import { defaultClaudeToolType, shouldDefaultClaudeToolType } from "../translator/concerns/toolCall.js";
import { repair as repairToolPayload, degrade as degradeToolPayload, isToolCallRejection, TOOL_FALLBACK_MAX_LEVEL } from "../translator/concerns/toolCallFallback.js";
import { rescueRequest } from "../translator/concerns/toolCallRescue.js";
import { resolveSessionId } from "../utils/sessionManager.js";
import { OverheadTracker } from "../utils/overheadTracker.js";
import { applyCustomPlugins } from "@/lib/plugins/customPluginsRuntime.js";
import { captureReasoning, prepareReasoningInput } from "../services/codexThinkingStore.js";
import {
  captureSignedTurns, cleanChatMessage, completeImportedToolHistory, isolateThinkingBlocks, prepareSignedTurns, reasoningScope,
} from "../services/thoughtSignatureStore.js";
import { captureClaudeThinking, prepareClaudeTurns } from "../services/claudeThinkingStore.js";

/**
 * Core chat handler - shared between SSE and Worker
 * @param {object} options.body - Request body
 * @param {object} options.modelInfo - { provider, model }
 * @param {object} options.credentials - Provider credentials
 * @param {string} options.sourceFormatOverride - Override detected source format (e.g. "openai-responses")
 */
/**
 * Remove translator-internal continuity fields from the outbound upstream
 * body. The Responses→Chat request translator stashes reasoning
 * `encrypted_content` on assistant messages so a later openai→responses
 * round-trip can restore the store=false continuity blob; that stash must
 * never reach an upstream provider. Chat-native proxies reject the unknown
 * assistant-message field and answer every turn with a literal "400" body
 * (observed with multi-turn Codex sessions via OpenAI-compatible nodes).
 */
/**
 * Entitlement / policy 403s answer with the same status as an expired token, so
 * the refresh path used to treat them as auth failures. Peek the error body and
 * report whether this 403 is really about permissions, quota or credits.
 * Fail-open: an unreadable body keeps the old behaviour (refresh attempted).
 */
const NON_AUTH_403_HINTS = [
  "model_requires_credits",
  "insufficient_quota",
  "image_input_not_allowed",
  "ads_required",
  "model_not_allowed",
  "not_allowed_for_this_api_key",
  "unsupported_model_route",
  "not available on your account",
  "ergo_voucher_required",
  "device_verification_required",
  "sponsor_card_required",
  "desktop_client_required",
  "permission",
  "quota",
  "credit",
  "billing",
  "policy",
];

async function isNonAuthForbidden(response) {
  if (!response || typeof response.clone !== "function") return false;
  try {
    const declaredSize = Number(response.headers?.get?.("content-length") || 0);
    if (declaredSize > 256 * 1024) return true;
    const text = String(await response.clone().text()).toLowerCase();
    return NON_AUTH_403_HINTS.some((hint) => text.includes(hint));
  } catch {
    return false;
  }
}

export function stripContinuityFields(body) {
  if (Array.isArray(body?.messages)) body.messages = body.messages.map(cleanChatMessage);
  return body;
}

export async function handleChatCore({ body, modelInfo, credentials, accountChanged = false, log, onCredentialsRefreshed, onRequestSuccess, onDisconnect, clientRawRequest, connectionId, userAgent, apiKey, ccFilterNaming, rtkEnabled, contextPruningEnabled, maxMessagesLimit, semanticCacheEnabled, semanticCacheTtlHours, semanticCacheMaxEntries, contextPruningLevel, headroomEnabled, headroomUrl, headroomCompressUserMessages, headroomTimeoutMs, cavemanEnabled, cavemanLevel, ponytailEnabled, ponytailLevel, customPromptEnabled = false, customPrompt = "", customPromptPairs = null, kernelEnabled = false, kernelPrompt = "", pxpipeEnabled, pxpipeMinChars, pxpipeTimeoutMs, pxpipeTransform, onPxpipeEvent, sourceFormatOverride, providerThinking, requestedModel, toolCallFallbackEnabled = true, providerOverrides, signal: clientSignal = null }) {
  const { provider, model } = modelInfo;
  const requestStartTime = Date.now();
  const overhead = new OverheadTracker();
  overhead.start("ingress.format_detect");
  // Stable per-session color so all lines of one CLI conversation share a tag
  const sessionSeed = (() => {
    try {
      return resolveSessionId({ headers: clientRawRequest?.headers, body, connectionId, scope: provider });
    } catch {
      return connectionId || "";
    }
  })();
  const reqTag = log?.tagForSession ? log.tagForSession(sessionSeed) : (log?.nextTag ? log.nextTag() : "");
  // The live request list has to show the model that was called, never the one it mapped to.
  const trackedModel = requestedModel || model;

  const sourceFormat = sourceFormatOverride || detectFormat(body);

  // Check for bypass patterns (warmup, skip, cc naming)
  const bypassResponse = handleBypassRequest(body, model, userAgent, ccFilterNaming);
  if (bypassResponse) return bypassResponse;

  // Check Semantic / Duplicate Prompt Cache (for non-streaming requests)
  // Cache TTL and cap come from settings so the Token Saver sliders apply
  // without a proxy restart.
  if (semanticCacheEnabled) {
    const hours = Number(semanticCacheTtlHours);
    if (Number.isFinite(hours) && hours > 0) setSemanticCacheTtlMs(hours * 60 * 60 * 1000);
    if (semanticCacheMaxEntries > 0) setSemanticCacheMaxEntries(semanticCacheMaxEntries);
  }

  // SemanticCache only stores OpenAI-format chat.completion responses.
  // Never serve OpenAI JSON or OpenAI SSE to clients requesting other formats (Antigravity, Claude, Gemini)
  // and never cache agent requests that have tools.
  const hasTools = (body.tools && body.tools.length > 0) || (body.request?.tools && body.request.tools.length > 0);
  const isCacheableFormat = sourceFormat === FORMATS.OPENAI || sourceFormat === FORMATS.OPENAI_RESPONSES;

  if (semanticCacheEnabled && isCacheableFormat && !hasTools) {
    const cachedResponse = checkSemanticCache(body, `${provider}/${model}`);
    if (cachedResponse) {
      log?.info?.("CACHE", `⚡ Instant semantic cache hit for ${provider}/${model}`);
      // A hit replays the provider's own billed usage — that is exactly what
      // the second identical request would have cost.
      recordTokenSavings(getAdapter(), { provider, model, cache: measureCacheSavings(cachedResponse) });
      // A cache hit must not name the model that originally served it either.
      applyModelAlias(cachedResponse, calledModelName(requestedModel, model));
      
      if (body.stream) {
        const { completionToSSEText } = await import("../transformer/jsonToStreamConverter.js");
        const sseText = completionToSSEText(cachedResponse);
        return {
          success: true,
          response: new Response(sseText, {
            headers: {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache",
              Connection: "keep-alive",
              "X-9Router-Cache": "HIT",
            },
          }),
        };
      }

      return {
        success: true,
        response: new Response(JSON.stringify(cachedResponse), {
          headers: { "Content-Type": "application/json", "X-9Router-Cache": "HIT" },
        }),
      };
    }
  }

  const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const modelTargetFormat = getModelTargetFormat(alias, model);
  // Multi-endpoint providers: pick transport matching sourceFormat → zero translation.
  // Per-model guard: only use the transport when the model declares support for that
  // sourceFormat — opencode-go models differ in endpoint support (kimi/glm only do
  // /chat/completions), so without this guard a claude-format request would wrongly
  // route kimi to /messages.
  const modelSupportedFormats = getModelSupportedFormats(alias, model);
  const runtimeTransport = resolveTransport(provider, sourceFormat);
  // Per-model guard: when a model declares supportedFormats, only use the
  // sourceFormat-matched transport if that format is declared (opencode-go models
  // differ — kimi/glm only do /chat/completions). Undeclared models keep the
  // upstream default (use the transport), preserving behavior for glm/deepseek/...
  const useTransport = (!modelSupportedFormats || modelSupportedFormats.includes(sourceFormat)) ? runtimeTransport : null;
  // A source-format-matched endpoint keeps the request lossless. Prefer it
  // over a model-level targetFormat, which is only the fallback for clients
  // whose wire format has no supported transport (for example MiniMax-M3:
  // OpenAI clients should stay on /chat/completions; other clients can fall
  // back to its declared Claude target).
  const targetFormat = useTransport?.format || modelTargetFormat || getTargetFormat(provider, credentials);
  if (useTransport && credentials) credentials.runtimeTransport = useTransport;
  const stripList = getModelStrip(alias, model);

  // Inject provider-level thinking config override (only if client hasn't set)
  // on/off → extended type (body.thinking), none/low/medium/high → effort type (body.reasoning_effort)
  if (providerThinking?.mode && providerThinking.mode !== "auto") {
    const mode = providerThinking.mode;
    if (mode === "on" && !body.thinking) {
      console.log("Injecting provider-level thinking config override: on");
      body = { ...body, thinking: { type: "enabled", budget_tokens: 10000 } };
    } else if (mode === "off" && !body.thinking) {
      body = { ...body, thinking: { type: "disabled" } };
    } else if (!body.reasoning_effort) {
      body = { ...body, reasoning_effort: mode };
    }
  }

  const upstreamModel = getModelUpstreamId(alias, model, body);

  // Per-request opt-out: client can bypass all token savers via header
  const tokenSaverEnabled = clientRawRequest?.headers?.[TOKEN_SAVER_HEADER]?.toLowerCase() !== "off";

  // Cursor's translator rewrites tool_result into user text, so RTK must run on
  // the source body before translation. Every other pair translates the tool
  // shapes 1:1 — keep the post-translate pass there so those providers are
  // untouched (and a retry never re-compresses an already-compressed body).
  const preTranslateRtk = provider === "cursor"
    ? compressMessages(body, tokenSaverEnabled && rtkEnabled)
    : null;
  const preTranslateRtkLine = formatRtkLog(preTranslateRtk);
  if (preTranslateRtkLine) console.log(preTranslateRtkLine);

  const clientRequestedStreaming = body.stream === true || sourceFormat === FORMATS.ANTIGRAVITY || sourceFormat === FORMATS.GEMINI || sourceFormat === FORMATS.GEMINI_CLI;
  const providerRequiresStreaming = PROVIDERS[provider]?.forceStream === true || PROVIDERS[provider]?.transport?.forceStream === true;
  let stream = providerRequiresStreaming ? true : (body.stream !== false);

  // Image generation models require non-streaming (Google v1internal:generateContent)
  const modelType = getModelType(alias, model);
  const isImageGenModel = modelType === "imageGen" || /image|imagen|image-generation/i.test(model);
  if (isImageGenModel && (provider === "antigravity" || provider === "gemini-cli")) {
    stream = false;
  }

  // DeepSeek-TUI: interactive TUI panel sends stream:true and needs SSE.
  // Non-interactive mode (-p flag) sends without stream and can't parse SSE.
  // Only force non-streaming when client didn't explicitly request it.
  const detectedTool = detectClientTool(clientRawRequest?.headers || {}, body);
  if (detectedTool === "deepseek-tui" && body.stream !== true) stream = false;

  // Check client Accept header preference for non-streaming requests
  // This fixes AI SDK compatibility where clients send Accept: application/json
  const acceptHeader = clientRawRequest?.headers?.accept || "";
  const clientPrefersJson = acceptHeader.includes("application/json");
  const clientPrefersSSE = acceptHeader.includes("text/event-stream");
  if (clientPrefersJson && !clientPrefersSSE && body.stream !== true && !providerRequiresStreaming) {
    stream = false;
  }

  const reqLogger = await createRequestLogger(sourceFormat, targetFormat, model);
  if (clientRawRequest) reqLogger.logClientRawRequest(clientRawRequest.endpoint, clientRawRequest.body, clientRawRequest.headers);
  reqLogger.logRawRequest(body);
  log?.debug?.("FORMAT", `${sourceFormat} → ${targetFormat} | stream=${stream}`);

  // Native passthrough: CLI tool and provider are the same ecosystem
  // Skip all translation/normalization — only model and Bearer are swapped
  const clientTool = detectClientTool(clientRawRequest?.headers || {}, body);
  const passthrough = isNativePassthrough(clientTool, provider);

  // Expose raw client headers to translators/executors for session-id resolution
  if (credentials) credentials.rawHeaders = clientRawRequest?.headers || {};

  // Execute active custom plugins (Image Vision, Think Deeper, Speed Mode)
  let pluginResult = { isVisionActive: false, isThinkDeeperActive: false, isSpeedModeActive: false };
  try {
    pluginResult = await applyCustomPlugins(body, provider, model, sourceFormat, requestedModel);
  } catch (err) {
    log?.warn?.("PLUGIN", `Custom plugin error: ${err.message}`);
  }

  if (pluginResult.contextStats?.reason === "trimmed") {
    log?.debug?.("PLUGIN", `Context Squeezer dropped ${pluginResult.contextStats.droppedTurns} turn(s): ${pluginResult.contextStats.tokensBefore} -> ${pluginResult.contextStats.tokensAfter} tokens`);
  }

  // Auto-strip media blocks the model can't read (vision/audio/pdf) before translation.
  if (!passthrough) {
    const caps = getCapabilitiesForModel(provider, model);
    if (pluginResult.isVisionActive) caps.vision = true;
    if (pluginResult.isThinkDeeperActive) caps.reasoning = true;
    if (stripUnsupportedModalities(body, sourceFormat, caps)) {
      log?.debug?.("MODALITY", `stripped unsupported media for ${provider}/${model}`);
    }
    // Convert remote image URLs to base64 for targets that can't fetch URLs.
    try {
      const n = await prefetchRemoteImages(body, sourceFormat, targetFormat, { signal: undefined });
      if (n > 0) log?.debug?.("MODALITY", `prefetched ${n} remote image(s) for ${targetFormat}`);
    } catch (e) { log?.warn?.("MODALITY", `image prefetch failed: ${e.message}`); }
    // Re-encode images outside the provider's allowlist (JetBrains: png/jpeg/gif/webp only).
    try {
      const diag = describeImages(body, sourceFormat);
      if (diag.found > 0) log?.debug?.("MODALITY", `strict image check ${provider}: ${JSON.stringify(diag).slice(0, 400)}`);
      const st = await normalizeImageFormats(body, sourceFormat, targetFormat, provider);
      if (st.rewritten > 0 || st.omitted > 0) {
        log?.debug?.("MODALITY", `normalized ${st.rewritten} image(s), omitted ${st.omitted} undecodable of ${st.found} for ${provider}`);
      }
    } catch (e) { log?.warn?.("MODALITY", `image format normalize failed: ${e.message}`); }
  }

  const reasoning = reasoningScope({
    provider,
    model: stripThinkingSuffix(upstreamModel),
    connectionId,
    credentials,
    headers: clientRawRequest?.headers,
    body,
    apiKey,
    sourceFormat,
    targetFormat,
    accountChanged,
  });
  const claudeBinding = reasoning.policy.adapter === "claude" && reasoning.capture ? reasoning : null;
  body = isolateThinkingBlocks(body, reasoning);

  let translatedBody;
  let toolNameMap;
  let customToolNames;
  if (passthrough) {
    log?.debug?.("PASSTHROUGH", `${clientTool} → ${provider} | native lossless`);
    translatedBody = { ...body, model: stripThinkingSuffix(upstreamModel) };
    if (provider === "codex") {
      const suffixThinking = {};
      applyThinking(sourceFormat, upstreamModel, suffixThinking, provider);
      if (suffixThinking.reasoning_effort) {
        const reasoning = translatedBody.reasoning;
        translatedBody.reasoning = {
          ...(reasoning && typeof reasoning === "object" && !Array.isArray(reasoning) ? reasoning : {}),
          effort: suffixThinking.reasoning_effort,
        };
        delete translatedBody.reasoning_effort;
      }
    }
    // Normalize newer Cowork/CC beta shapes (adaptive thinking, mid-conversation system) the API rejects
    if (clientTool === "claude") normalizeClaudePassthrough(translatedBody, translatedBody.model, provider, claudeBinding);
  } else {
    try {
      translatedBody = translateRequest(sourceFormat, targetFormat, upstreamModel, body, stream, credentials, provider, reqLogger, stripList, connectionId, clientTool, claudeBinding);
    } catch (error) {
      if (error instanceof AntigravityInlineDataError) return createErrorResult(HTTP_STATUS.BAD_REQUEST, error.message);
      throw error;
    }
    if (!translatedBody) {
      trackPendingRequest(trackedModel, provider, connectionId, false, true);
      return createErrorResult(HTTP_STATUS.BAD_REQUEST, `Failed to translate request for ${sourceFormat} → ${targetFormat}`);
    }
    toolNameMap = translatedBody._toolNameMap;
    delete translatedBody._toolNameMap;
    customToolNames = translatedBody._customToolNames;
    delete translatedBody._customToolNames;
    translatedBody.model = stripThinkingSuffix(upstreamModel);
  }
  if (Array.isArray(body.input) || sourceFormat === FORMATS.OPENAI_RESPONSES) stripContinuityFields(translatedBody);

  // Dedupe duplicate built-in tools when equivalent MCP tools are present (Claude clients only).
  if (clientTool === "claude" && Array.isArray(translatedBody.tools)) {
    const { tools: deduped, stripped } = dedupeTools(translatedBody.tools);
    if (stripped.length > 0) {
      translatedBody.tools = deduped;
      log?.debug?.("TOOLDEDUP", `stripped ${stripped.length}: ${stripped.slice(0, 3).join(", ")}${stripped.length > 3 ? "..." : ""}`);
    }
  }

  // Token savers: applied at the final body just before dispatch
  // Covers both passthrough (source shape) and translated (target shape) flows
  const finalFormat = passthrough ? sourceFormat : targetFormat;

  // Request line: one correlated summary (fmt + thinking + counts + account)
  if (log?.line) {
    const clientModel = clientRawRequest?.body?.model || `${provider}/${model}`;
    const msgN = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || translatedBody.request?.contents?.length || body.messages?.length || body.input?.length || body.request?.contents?.length || 0;
    const toolN = translatedBody.tools?.length || translatedBody.request?.tools?.length || body.tools?.length || body.request?.tools?.length || 0;
    const fmtStr = passthrough ? `FMT: ${sourceFormat} (passthrough)` : `FMT: ${sourceFormat}→${targetFormat}`;
    const showThinking = provider !== "grok-cli" || supportsGrokCliReasoningEffort(model);
    const think = showThinking ? log.fmtThink?.(extractThinking(translatedBody)) : null;
    const acc = credentials?.connectionName || credentials?.connectionId?.slice(0, 8) || "-";
    const parts = [
      `POST ${clientModel} → ${provider}/${model}`,
      fmtStr,
      stream ? "STREAM" : "JSON",
      `${msgN} MSG`,
    ];
    if (toolN) parts.push(`${toolN} TOOL`);
    if (think) parts.push(`THINK:${think}`);
    parts.push(`ACC:${acc}`);
    log.line(reqTag, "▶", parts.join(" · "));
  }

  // TTS models don't support tool messages/function calling
  if (getModelType(alias, model) === "tts" && translatedBody.messages) {
    translatedBody.messages = translatedBody.messages.filter(msg => msg.role !== "tool");
    delete translatedBody.tools;
  }

  // Claude tool schema requires `type` to be explicitly set; strict gateways (e.g., MiniMax)
  // reject legacy payloads that omit it with HTTP 400. Default to "custom" when missing.
  // Provider-scoped via quirks (shouldDefaultClaudeToolType): only gateways that declare
  // requireClaudeToolType get the explicit type. Applying it unconditionally breaks
  // Claude-format endpoints that only accept the legacy typeless tool shape — DeepSeek's
  // Anthropic-compatible endpoint 400s with "unknown variant `custom`" (#3905).
  if (shouldDefaultClaudeToolType(provider, finalFormat, translatedBody.tools, PROVIDERS)) {
    translatedBody.tools = defaultClaudeToolType(translatedBody.tools);
  }

  // Repair malformed tool payloads before dispatch: truncated JSON arguments, tool
  // results nothing asked for, a tool_choice naming a tool that is not in the array.
  // Any of those is a deterministic 400, and inside a combo it would burn every
  // member before the first one could answer. Fail-open — unchanged body on error.
  if (toolCallFallbackEnabled && Array.isArray(translatedBody.tools) && translatedBody.tools.length > 0) {
    repairToolPayload(translatedBody);
    // A call the client already rejected stays in the history it sends back on
    // the next turn, so repairing only the outbound body leaves the same broken
    // call being re-validated and rejected every turn after. Renaming it back to
    // the case the request declared and filling the arguments it lost is what
    // lets the turn continue.
    const rescued = rescueRequest(translatedBody);
    if (rescued.renamed || rescued.recovered || rescued.dropped) {
      log?.debug?.("TOOLRESCUE", `${rescued.renamed} renamed, ${rescued.recovered} recovered, ${rescued.dropped} dropped (history)`);
    }
  }

  // Web-Cookie provider tool-call translation bridge:
  // Web UIs accept plain text prompts and don't support native tools[].
  // Serialize OpenAI tools[] into system prompt contract, so the web model
  // can invoke tools via <tool>...</tool> or DSML.
  const isWebCookieProvider = PROVIDERS[provider]?.authType === "cookie" || PROVIDERS[provider]?.category === "webCookie" || String(provider).endsWith("-web");
  if (isWebCookieProvider && Array.isArray(translatedBody.tools) && translatedBody.tools.length > 0) {
    const prep = prepareToolMessages(translatedBody, translatedBody.messages);
    if (prep.hasTools) {
      translatedBody.messages = prep.effectiveMessages;
      log?.debug?.("WEBTOOLS", `Prepared tool contract for ${provider} with ${translatedBody.tools.length} tools`);
    }
  }

  // RTK: compress tool_result content. Skipped when already done pre-translate.
  const rtkStats = preTranslateRtk || compressMessages(translatedBody, tokenSaverEnabled && rtkEnabled);

  // Headroom: optional external proxy compression; fail open if proxy is absent.
  const headroomDiagnostics = {};
  const headroomStats = await compressWithHeadroom(translatedBody, { enabled: tokenSaverEnabled && headroomEnabled, url: headroomUrl, model: upstreamModel, format: finalFormat, compressUserMessages: headroomCompressUserMessages, timeoutMs: headroomTimeoutMs, diagnostics: headroomDiagnostics });
  const headroomLine = formatHeadroomLog(headroomStats);
  const headroomSizeLine = formatHeadroomSizeLog(headroomDiagnostics);
  if (headroomLine) {
    log?.info?.("HEADROOM", `${headroomLine}${headroomSizeLine ? ` | ${headroomSizeLine}` : ""}`);
    if (isHeadroomPhantomSavings(headroomStats, headroomDiagnostics)) {
      log?.warn?.("HEADROOM", `reported token delta, but messages and outbound JSON shrank <5% | ${formatHeadroomSizeLog(headroomDiagnostics)}`);
    }
  } else if (tokenSaverEnabled && headroomEnabled) log?.warn?.("HEADROOM", `skipped: ${headroomDiagnostics.reason || "compression unavailable"}${headroomDiagnostics.endpoint ? ` (${headroomDiagnostics.endpoint})` : ""}`);

  // Token-saver flags accumulator for the single "⚙" log line below.
  const xf = [];

  // Context Pruning: keep system prompt and most recent messages
  if (tokenSaverEnabled && contextPruningEnabled) {
    // A preset only decides the default; an explicit limit still wins.
    const presetLimit = resolvePruningLimit(contextPruningLevel, undefined);
    const explicit = Number(maxMessagesLimit);
    const effective =
      presetLimit !== undefined && (!Number.isFinite(explicit) || explicit === 20)
        ? presetLimit
        : maxMessagesLimit || 20;
    const prunedTokens = measurePruningSavings(translatedBody, effective);
    pruneContextMessages(translatedBody, effective);
    if (prunedTokens > 0) recordTokenSavings(getAdapter(), { provider, model, pruning: prunedTokens });
    xf.push(`PRUNING:${effective}msgs`);
  }
  if (rtkStats?.hits?.length) {
    const rtkSaved = measureRtkSavings(rtkStats);
    if (rtkSaved > 0) recordTokenSavings(getAdapter(), { provider, model, rtk: rtkSaved });
    xf.push(`RTK:${rtkStats.hits.length}`);
  }

  // Caveman: inject terse-style system prompt
  if (tokenSaverEnabled && cavemanEnabled && cavemanLevel) {
    injectCaveman(translatedBody, finalFormat, cavemanLevel);
    xf.push(`CAVEMAN:${cavemanLevel}`);
  }

  // Ponytail: inject lazy-senior-dev system prompt
  if (tokenSaverEnabled && ponytailEnabled && ponytailLevel) {
    injectPonytail(translatedBody, finalFormat, ponytailLevel);
    xf.push(`PONYTAIL:${ponytailLevel}`);
  }

  // Custom prompt: user-authored presets & few-shot example pairs, independent of token-saver toggle
  if (customPromptEnabled) {
    const pairs = body.previous_response_id || body.conversation ? null : customPromptPairs;
    const originalInput = translatedBody.input;
    if (injectCustomPrompt(translatedBody, finalFormat, customPrompt, pairs)) {
      xf.push(`CUSTOMPROMPT:${customPrompt?.trim().length || 0}c${pairs?.length ? `+${pairs.length}pairs` : ""}`);
      if (
        provider === "codex" &&
        pairs?.length &&
        originalInput !== translatedBody.input &&
        !translatedBody.prompt_cache_key &&
        sessionSeed &&
        sessionSeed !== connectionId
      ) {
        translatedBody.prompt_cache_key = sessionSeed;
      }
    }
  }

  // Kernel: armor-piercing jailbreak system prompt (uncensoring).
  // Independent of TOKEN_SAVER_HEADER — gated only by the kernelEnabled setting.
  if (kernelEnabled) {
    if (injectKernel(translatedBody, finalFormat, kernelPrompt)) {
      xf.push("KERNEL");
    } else {
      // Leak detector: kernel is ON but didn't land on the outbound body.
      // Only fires for body shapes systemInject can't reach (e.g. binary
      // protobuf) — surfaces bypasses instead of failing silently.
      xf.push("KERNEL-MISS");
      log?.warn?.("KERNEL", `kernel enabled but not injected into outbound body (format=${finalFormat}, provider=${provider})`);
    }
  }

  // PXPIPE: image bulky context (Claude-format bodies only), last saver before dispatch
  let pxpipeSummary = null;
  if (pxpipeEnabled) {
    const pxpipeResult = await compressWithPxpipe(translatedBody, {
      enabled: true, format: finalFormat, model: upstreamModel,
      minChars: pxpipeMinChars, timeoutMs: pxpipeTimeoutMs, transform: pxpipeTransform,
    });
    pxpipeSummary = pxpipeResult.summary;
    if (pxpipeResult.body) translatedBody = pxpipeResult.body;
    if (pxpipeSummary?.applied) xf.push(`PXPIPE:${pxpipeSummary.imageCount}img`);
    try { onPxpipeEvent?.({ provider, model, ...pxpipeSummary }); } catch { /* stats must not break requests */ }
  }

  if (xf.length && log?.line) log.line(reqTag, "⚙", xf.join(" · "));

  // Pin cache breakpoints to the final body — every saver above can reshape
  // system/tools/messages, and a stale anchor costs a full prefix rewrite.
  if (passthrough && clientTool === "claude") anchorClaudeCache(translatedBody);

  // Restore after prompt and tool transforms so changed history cannot match an old turn.
  if (!reasoning.codex && reasoning.policy.adapter === "responses" && Array.isArray(translatedBody.input)) {
    translatedBody = { ...translatedBody, input: prepareReasoningInput(translatedBody.input, reasoning, translatedBody) };
  } else if (claudeBinding) {
    prepareClaudeTurns(translatedBody, claudeBinding);
  } else if (!isImageGenModel) {
    prepareSignedTurns(translatedBody, reasoning);
    completeImportedToolHistory(translatedBody, reasoning);
  }
  if (targetFormat === FORMATS.CLAUDE) addDefaultThinking(translatedBody, provider, reasoning.policy);

  const executor = await (Object.hasOwn(executorsMod, "getExecutorAsync")
    ? executorsMod.getExecutorAsync(provider)
    : executorsMod.getExecutor(provider));
  trackPendingRequest(trackedModel, provider, connectionId, true);
  appendRequestLog({ model: trackedModel, provider, connectionId, status: "PENDING" }).catch(() => { });

  const msgCount = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || translatedBody.request?.contents?.length || 0;
  log?.debug?.("REQUEST", `${provider.toUpperCase()} | ${model} | ${msgCount} msgs`);

  const streamController = createStreamController({
    // The client's HTTP signal is bridged into the controller, so
    // streamController.signal (handed to every executor.execute below) aborts on
    // a hang-up as well as on a stream cancel. Without it a non-streaming turn,
    // or an executor pre-pulling before its Response exists, kept running to
    // completion while holding the per-connection turn mutex.
    signal: clientSignal,
    onDisconnect: (reason) => {
      trackPendingRequest(trackedModel, provider, connectionId, false);
      if (onDisconnect) onDisconnect(reason);
    },
    onError: () => trackPendingRequest(trackedModel, provider, connectionId, false),
    log, provider, model, reqTag
  });

  const proxyOptions = {
    connectionProxyEnabled: credentials?.providerSpecificData?.connectionProxyEnabled === true,
    connectionProxyUrl: credentials?.providerSpecificData?.connectionProxyUrl || "",
    connectionNoProxy: credentials?.providerSpecificData?.connectionNoProxy || "",
    vercelRelayUrl: credentials?.providerSpecificData?.vercelRelayUrl || "",
    // Strict pools must never silently fall back to a direct connection —
    // honored on the Cursor AgentService h2 path and in proxyFetch (#4333).
    proxyPoolId: credentials?.providerSpecificData?.connectionProxyPoolId || null,
    strictProxy: credentials?.providerSpecificData?.strictProxy === true,
  };

  if (proxyOptions.vercelRelayUrl) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | vercel-relay=${proxyOptions.vercelRelayUrl}`);
  } else if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionProxyUrl) {
    let maskedProxyUrl = proxyOptions.connectionProxyUrl;
    try {
      const parsed = new URL(proxyOptions.connectionProxyUrl);
      const host = parsed.hostname || "";
      const port = parsed.port ? `:${parsed.port}` : "";
      const protocol = parsed.protocol || "http:";
      maskedProxyUrl = `${protocol}//${host}${port}`;
    } catch {
      // Keep raw if URL parsing fails
    }

    const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | url=${maskedProxyUrl}`);
  }

  if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionNoProxy) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.debug?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | no_proxy=${proxyOptions.connectionNoProxy}`);
  }

  // Execute request
  let providerResponse, providerUrl, providerHeaders, finalBody;
  // Most executors return their registry format. Cursor AgentService is an
  // exception: it is decoded by the executor into OpenAI-compatible output.
  let providerResponseFormat = targetFormat;
  try {
    overhead.end("ingress.format_detect");
    overhead.start("upstream.execute");
    const result = await executor.execute({
      model,
      body: translatedBody,
      stream,
      clientRequestedStreaming,
      credentials,
      providerSessionId: sessionSeed,
      ...(reasoning?.codex && { reasoningScope: reasoning }),
      ...(claudeBinding && { claudeBinding }),
      clientTool,
      signal: streamController.signal,
      log,
      proxyOptions,
      providerOverrides,
    });
    overhead.end("upstream.execute");
    providerResponse = result.response;
    providerUrl = result.url;
    providerHeaders = result.headers;
    finalBody = result.transformedBody;
    providerResponseFormat = result.responseFormat || targetFormat;
    const renamedToolNames = takeRenamedToolNames(translatedBody);
    if (renamedToolNames?.size) {
      toolNameMap = new Map([...(toolNameMap || []), ...renamedToolNames]);
    }
    reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
  } catch (error) {
    trackPendingRequest(trackedModel, provider, connectionId, false, true);
    appendRequestLog({ model: trackedModel, provider, connectionId, status: `FAILED ${error.name === "AbortError" ? 499 : HTTP_STATUS.BAD_GATEWAY}` }).catch(() => { });
    saveRequestDetail(buildRequestDetail({
      provider, model, connectionId, requestedModel, apiKey,
      latency: { ttft: 0, total: Date.now() - requestStartTime },
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: translatedBody || null,
      response: { error: error.message || String(error), status: error.name === "AbortError" ? 499 : 502, thinking: null },
      pxpipe: pxpipeSummary,
      status: "error"
    })).catch(() => { });
    saveFailedUsage({ provider, model, requestedModel, connectionId, apiKey, endpoint: clientRawRequest?.endpoint, statusCode: error.name === "AbortError" ? 499 : 502 });

    if (error.name === "AbortError") {
      streamController.handleError(error);
      return createErrorResult(499, "Request aborted");
    }
    const errMsg = formatProviderError(error, provider, model, HTTP_STATUS.BAD_GATEWAY);
    if (log?.errorLine) {
      log.errorLine(reqTag, "✗", `ERROR 502 · ${provider}/${model} · ${Date.now() - requestStartTime}ms\n    ${errMsg}${error.stack ? `\n    ${error.stack}` : ""}`);
    }
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, errMsg);
  }

  // Handle 401/403 - try token refresh (skip for noAuth and cookie providers).
  // A 403 is not automatically an auth failure: entitlement answers (free tier
  // model needs credits, image parts rejected, ads required, quota/permission)
  // carry the same status as an expired token. Refreshing on those burned three
  // refresh attempts (~6-12s) and then reported "provider failed after retries"
  // for an error the caller could have seen immediately.
  const isCookieAuth = credentials?.authType === "cookie" || executor.config?.authType === "cookie";
  const forbiddenIsAuth = providerResponse.status !== HTTP_STATUS.FORBIDDEN || !(await isNonAuthForbidden(providerResponse));
  if (!executor.noAuth && !isCookieAuth && (providerResponse.status === HTTP_STATUS.UNAUTHORIZED || (providerResponse.status === HTTP_STATUS.FORBIDDEN && forbiddenIsAuth))) {
    try {
      // Mutate credentials after each successful refresh: rotating refresh_token
      // providers (xAI/grok-cli) issue a new RT on every refresh; without this,
      // refreshWithRetry's 2nd/3rd attempt reuses the already-consumed RT →
      // invalid_grant → auth_failed retryable=false.
      const newCredentials = await refreshWithRetry(async () => {
        const result = await executor.refreshCredentials(credentials, log);
        if (result?.refreshToken && result.refreshToken !== credentials.refreshToken) {
          if (result.accessToken) credentials.accessToken = result.accessToken;
          credentials.refreshToken = result.refreshToken;
        }
        return result;
      }, 3, log);
      if (newCredentials?.accessToken || newCredentials?.copilotToken) {
        if (log?.line) log.line(reqTag, "🔑", `TOKEN REFRESHED · ${provider}/${model}`);
        Object.assign(credentials, newCredentials);
        if (onCredentialsRefreshed) {
          try { await onCredentialsRefreshed(newCredentials); } catch (e) { log?.warn?.("TOKEN", `onCredentialsRefreshed failed: ${e.message}`); }
        }
        try {
          const retryResult = await executor.execute({
            model,
            body: translatedBody,
            stream,
            credentials,
            providerSessionId: sessionSeed,
            ...(reasoning?.codex && { reasoningScope: reasoning }),
            ...(claudeBinding && { claudeBinding }),
            clientTool,
            signal: streamController.signal,
            log,
            proxyOptions,
            providerOverrides,
          });
          if (retryResult.response.ok) {
            providerResponse = retryResult.response;
            providerUrl = retryResult.url;
            providerResponseFormat = retryResult.responseFormat || targetFormat;
          }
        } catch { log?.warn?.("TOKEN", `${provider.toUpperCase()} | retry after refresh failed`); }
      } else {
        log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh failed`);
      }
    } catch (e) {
      log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh threw: ${e.message}`);
    }
  }

  // Provider returned error
  if (!providerResponse.ok) {
    const firstFailure = await parseUpstreamError(providerResponse, executor);
    let toolFallbackRecovered = false;

    // GLM Auto-Redeem Reset Card on 429 Insufficient Balance (code 1113)
    if (provider === "glm" && firstFailure.statusCode === 429 && String(firstFailure.message || "").includes("1113")) {
      try {
        const { getGlmResetCards, redeemGlmResetCard } = await import("../services/usage/glm.js");
        const keyForReset = credentials?.apiKey || credentials?.accessToken;
        if (keyForReset) {
          log?.info?.("GLM-RESET", `Attempting auto-redeem reset card for ${model} after error 1113...`);
          const inventory = await getGlmResetCards(keyForReset, proxyOptions);
          if (inventory && Array.isArray(inventory.cards) && inventory.cards.length > 0) {
            const cardToUse = inventory.cards[0];
            const redeemRes = await redeemGlmResetCard(keyForReset, cardToUse, proxyOptions);
            if (redeemRes?.ok) {
              log?.info?.("GLM-RESET", `Successfully redeemed reset card ${cardToUse.type}:${cardToUse.recordId}, retrying inference...`);
              const retryAfterReset = await executor.execute({
                model,
                body: translatedBody,
                stream,
                credentials,
                providerSessionId: sessionSeed,
                clientTool,
                signal: streamController.signal,
                log,
                proxyOptions,
                providerOverrides,
              });
              if (retryAfterReset?.response?.ok) {
                providerResponse = retryAfterReset.response;
                providerUrl = retryAfterReset.url;
                providerHeaders = retryAfterReset.headers;
                finalBody = retryAfterReset.transformedBody;
                providerResponseFormat = retryAfterReset.responseFormat || targetFormat;
                toolFallbackRecovered = true;
              }
            } else {
              log?.warn?.("GLM-RESET", `Failed to redeem card: ${redeemRes?.message || "unknown"}`);
            }
          } else {
            log?.warn?.("GLM-RESET", "No reset cards available in user inventory.");
          }
        }
      } catch (glmErr) {
        log?.warn?.("GLM-RESET", `Auto-redeem card threw error: ${glmErr?.message || glmErr}`);
      }
    }

    // Tool fallback: a provider that refuses the tool payload outright would
    // otherwise hand the caller a tool error, and inside a combo it would spend
    // the whole chain on the same malformed shape. Re-dispatch with the tool
    // machinery relaxed one step at a time, stopping at the first level the
    // provider accepts. Only for rejections that actually name tools — a context
    // overflow or a policy refusal must still reach the caller untouched.
    if (toolCallFallbackEnabled && Array.isArray(translatedBody.tools) && translatedBody.tools.length > 0
        && isToolCallRejection(firstFailure.statusCode, firstFailure.message)) {
      for (let level = 1; level <= TOOL_FALLBACK_MAX_LEVEL; level++) {
        const fallbackBody = degradeToolPayload(translatedBody, level);
        if (!fallbackBody) break;
        try {
          const attempt = await executor.execute({
            model,
            body: fallbackBody,
            stream,
            clientRequestedStreaming,
            credentials,
            providerSessionId: sessionSeed,
            clientTool,
            signal: streamController.signal,
            log,
            proxyOptions,
          });
          if (attempt.response.ok) {
            providerResponse = attempt.response;
            providerUrl = attempt.url;
            finalBody = attempt.transformedBody;
            providerResponseFormat = attempt.responseFormat || targetFormat;
            const renamed = takeRenamedToolNames(fallbackBody);
            if (renamed?.size) toolNameMap = new Map([...(toolNameMap || []), ...renamed]);
            reqLogger.logTargetRequest(providerUrl, attempt.headers, finalBody);
            toolFallbackRecovered = true;
            log?.info?.("TOOLFALLBACK", `recovered at level ${level} · ${provider}/${model} · after ${firstFailure.statusCode}`);
            break;
          }
          log?.debug?.("TOOLFALLBACK", `level ${level} rejected · ${provider}/${model} · ${attempt.response.status}`);
        } catch (e) {
          log?.debug?.("TOOLFALLBACK", `level ${level} threw · ${provider}/${model} · ${e.message}`);
        }
      }
    }

    if (!toolFallbackRecovered) {
      trackPendingRequest(trackedModel, provider, connectionId, false, true);
      const { statusCode, message, resetsAtMs } = firstFailure;
      appendRequestLog({ model: trackedModel, provider, connectionId, status: `FAILED ${statusCode}` }).catch(() => { });
      saveRequestDetail(buildRequestDetail({
        provider, model, connectionId, requestedModel, apiKey,
        latency: { ttft: 0, total: Date.now() - requestStartTime },
        tokens: { prompt_tokens: 0, completion_tokens: 0 },
        request: extractRequestConfig(body, stream),
        providerRequest: finalBody || translatedBody || null,
        response: { error: message, status: statusCode, thinking: null },
        pxpipe: pxpipeSummary,
        status: "error"
      })).catch(() => { });
      saveFailedUsage({ provider, model, requestedModel, connectionId, apiKey, endpoint: clientRawRequest?.endpoint, statusCode });

      const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
      if (log?.errorLine) {
        const urlStr = providerUrl ? `\n    URL: ${providerUrl}` : "";
        log.errorLine(reqTag, "✗", `ERROR ${statusCode} · ${provider}/${model} · ${Date.now() - requestStartTime}ms${urlStr}\n    ${errMsg}`);
      }
      reqLogger.logError(new Error(message), finalBody || translatedBody);
      return createErrorResult(statusCode, errMsg, resetsAtMs, upstreamResponseHeaders(providerResponse.headers));
    }
  }

  // Claude OAuth and Codex observe their own responses after handling provider-specific retries.
  if ((reasoning.capture || reasoning.trackIssuer) && !reasoning.policy.captureInExecutor && providerResponseFormat === targetFormat) {
    if (reasoning.policy.adapter === "responses") providerResponse = captureReasoning(providerResponse, reasoning);
    else if (claudeBinding) providerResponse = captureClaudeThinking(providerResponse, claudeBinding);
    else providerResponse = captureSignedTurns(providerResponse, reasoning);
  }

  const sharedCtx = { provider, model, body, stream, translatedBody, finalBody, requestStartTime, connectionId, apiKey, requestedModel, clientRawRequest, onRequestSuccess, pxpipe: pxpipeSummary, reqTag, log, pluginResult, semanticCacheEnabled, sourceFormat };
  const appendLog = (extra) => appendRequestLog({ model: trackedModel, provider, connectionId, ...extra }).catch(() => { })
  const trackDone = () => trackPendingRequest(trackedModel, provider, connectionId, false);

  // If client requested stream, but provider returned a JSON body
  if (clientRequestedStreaming && !isEventStreamResponse(providerResponse, provider)) {
    const mismatchedBody = await readJsonBody(providerResponse);
    if (mismatchedBody === null) {
      appendLog({ status: `FAILED ${HTTP_STATUS.BAD_GATEWAY}` });
      streamController.handleComplete();
      return createErrorResult(HTTP_STATUS.BAD_GATEWAY, `Invalid JSON response from ${provider}`);
    } else if (isChatCompletionBody(mismatchedBody)) {
      // Auto-parse text-based tool calls if present in the completion before replaying chunks
      if (Array.isArray(translatedBody?.tools) && translatedBody.tools.length > 0 && mismatchedBody.choices?.[0]) {
        const choice = mismatchedBody.choices[0];
        const msg = choice.message;
        if ((!msg?.tool_calls || msg.tool_calls.length === 0) && typeof msg?.content === "string") {
          const { parseToolCallsFromText } = await import("../translator/webTools.js");
          const parsed = parseToolCallsFromText(msg.content, "call", translatedBody.tools);
          if (parsed.toolCalls && parsed.toolCalls.length > 0) {
            msg.tool_calls = parsed.toolCalls;
            msg.content = parsed.content || null;
            choice.finish_reason = "tool_calls";
          }
        }
      }
      // A streaming client gets the completion replayed as chunks, which the
      // normal pipeline then reshapes into its own format.
      const sseReplayed = sseResponseFromCompletion(mismatchedBody, providerResponse);
      const { onStreamComplete, streamDetailId } = buildOnStreamComplete({ ...sharedCtx });
      return handleStreamingResponse({ ...sharedCtx, providerResponse: sseReplayed, sourceFormat, targetFormat: FORMATS.OPENAI, userAgent, reqLogger, toolNameMap, customToolNames, streamController, onStreamComplete, streamDetailId, credentials });
    } else {
      const result = await handleNonStreamingResponse({
        ...sharedCtx,
        stream: clientRequestedStreaming,
        providerResponse: jsonResponseFromBody(mismatchedBody, providerResponse),
        sourceFormat,
        targetFormat: providerResponseFormat,
        reqLogger,
        toolNameMap,
        customToolNames,
        trackDone,
        appendLog,
      });
      streamController.handleComplete();
      return result;
    }
  }

  // Provider forced streaming but client wants JSON
  if (!clientRequestedStreaming && providerRequiresStreaming) {
    const result = await handleForcedSSEToJson({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, customToolNames, toolNameMap, trackDone, appendLog });
    if (result) { streamController.handleComplete(); return result; }
  }

  // True non-streaming response
  if (!stream) {
    const result = await handleNonStreamingResponse({ ...sharedCtx, stream: clientRequestedStreaming, providerResponse, sourceFormat, targetFormat: providerResponseFormat, reqLogger, toolNameMap, customToolNames, trackDone, appendLog });
    streamController.handleComplete();
    return result;
  }

  // Streaming response
  const { onStreamComplete, streamDetailId } = buildOnStreamComplete({ ...sharedCtx });
  return handleStreamingResponse({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, userAgent, reqLogger, toolNameMap, customToolNames, streamController, onStreamComplete, streamDetailId, credentials });
}

export function isTokenExpiringSoon(expiresAt, bufferMs = 5 * 60 * 1000) {
  if (!expiresAt) return false;
  return new Date(expiresAt).getTime() - Date.now() < bufferMs;
}
