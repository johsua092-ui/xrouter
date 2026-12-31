import { translateResponse, initState } from "../translator/index.js";
import { indexDeclaredTools, rescueStreamedNames } from "../translator/concerns/toolCallRescue.js";
import { FORMATS } from "../translator/formats.js";
import { trackPendingRequest, appendRequestLog } from "@/lib/usageDb.js";
import { extractUsage, mergeUsage, hasValidUsage, estimateUsage, logUsage, addBufferToUsage, filterUsageForFormat, COLORS } from "./usageTracking.js";
import { parseSSELine, hasValuableContent, fixInvalidId, formatSSE } from "./streamHelpers.js";
import { getOpenAIResponsesEventName, isOpenAIResponsesTerminalEvent, formatIncompleteOpenAIResponsesStreamFailure } from "./responsesStreamHelpers.js";
import { dbg, isDebugEnabled } from "./debugLog.js";
import { applyModelAlias } from "./modelAlias.js";

import { SSE_DONE, SSE_HEADERS, SSE_HEADERS_NO_BUFFER, SSE_DATA_PREFIX, SSE_DONE_DATA } from "./sseConstants.js";

export { COLORS, formatSSE };
export { SSE_DONE, SSE_HEADERS, SSE_HEADERS_NO_BUFFER };

// sharedEncoder is stateless — safe to share across streams
const sharedEncoder = new TextEncoder();

/**
 * Stream modes
 */
const STREAM_MODE = {
  TRANSLATE: "translate",    // Full translation between formats
  PASSTHROUGH: "passthrough" // No translation, normalize output, extract usage
};

/**
 * Frame payload carried by one upstream line, or null when the line carries none.
 * Spec-shaped upstreams prefix every frame with "data:", but an upstream streaming
 * NDJSON under a text/event-stream label puts a bare object on the line — dropping
 * those makes the whole stream parse to zero frames.
 * @param {string} line
 * @returns {string|null}
 */
export function framePayload(line) {
  const trimmed = line.trim();
  if (trimmed.startsWith(SSE_DATA_PREFIX)) return trimmed.slice(SSE_DATA_PREFIX.length).trim();
  // SSE field lines ("event:", "id:", "retry:") and ":" comments never start with
  // "{", so only a whole JSON document can be taken for a frame here.
  return trimmed.startsWith("{") ? trimmed : null;
}

/**
 * Parse one line of an upstream body into a chunk. parseSSELine only accepts a
 * bare object for Ollama, so whatever it rejected for want of a prefix is retried
 * with one — Ollama's own path stays as it was.
 * @param {string} line
 * @param {string} targetFormat
 * @returns {object|null}
 */
export function parseFrameLine(line, targetFormat) {
  const trimmed = line.trim();
  const parsed = parseSSELine(trimmed, targetFormat);
  if (parsed) return parsed;
  const payload = framePayload(trimmed);
  return payload === trimmed ? parseSSELine(`${SSE_DATA_PREFIX} ${payload}`, targetFormat) : null;
}

/**
 * Create unified SSE transform stream
 * @param {object} options
 * @param {string} options.mode - Stream mode: translate, passthrough
 * @param {string} options.targetFormat - Provider format (for translate mode)
 * @param {string} options.sourceFormat - Client format (for translate mode)
 * @param {string} options.provider - Provider name
 * @param {object} options.reqLogger - Request logger instance
 * @param {string} options.model - Model name
 * @param {string} options.connectionId - Connection ID for usage tracking
 * @param {object} options.body - Request body (for input token estimation)
 * @param {function} options.onStreamComplete - Callback when stream completes (content, usage)
 * @param {string} options.apiKey - API key for usage tracking
 */
export function createSSEStream(options = {}) {
  const {
    mode = STREAM_MODE.TRANSLATE,
    targetFormat,
    sourceFormat,
    provider = null,
    reqLogger = null,
    toolNameMap = null,
    customToolNames = null,
    model = null,
    connectionId = null,
    body = null,
    onStreamComplete = null,
    apiKey = null,
    credentials = null,
    aliasModel = null
  } = options;

  // The live request panel and the usage log name the model the caller spoke.
  const trackedModel = aliasModel || model;
  let buffer = "";
  let usage = null;

  // Tool names a model emits in the wrong case land on no tool at all, since
  // clients match declared names exactly. A name arrives whole in the first
  // delta, so it can be corrected as it streams at no latency cost. Arguments
  // are left alone here: they arrive in fragments and only become a parseable
  // object at the end, and buffering them would hold back every tool call.
  // Their recovery happens on the following turn instead, via the history.
  const toolNameIndex = indexDeclaredTools(body?.tools);
  const toolNamesRescued = new Map();
  const fixStreamedToolNames = (chunk) => {
    if (toolNameIndex.size === 0) return;
    const fixed = rescueStreamedNames(chunk, toolNameIndex, toolNamesRescued);
    if (fixed) dbg("SSE", `rescued ${fixed} streamed tool name(s): ${[...toolNamesRescued.entries()].map(([k, v]) => `${k}->${v}`).join(", ")}`);
  };

  // Per-stream decoder with stream:true to correctly handle multi-byte chars split across chunks
  const decoder = new TextDecoder("utf-8", { fatal: false });

  const state = mode === STREAM_MODE.TRANSLATE
    ? { ...initState(sourceFormat), provider, toolNameMap, customToolNames: new Set(customToolNames || []), model, sessionId: credentials?._clientSessionId || null,
        // Which upstream format this stream came from. A response translator can be
        // reached either directly (target === its registered source) or as the second
        // hop of a pivot, and on the terminal null chunk the pivot drops it — so a
        // translator that defers closing events until flush needs to know which case
        // it is in. Absent/undefined means "unknown", i.e. do not defer.
        targetFormat }
    : null;

  let totalContentLength = 0;
  let accumulatedContent = "";
  let accumulatedThinking = "";
  let hasToolCalls = false;
  let upstreamError = null;
  // Track the first seen tool_call ID per index so continuation argument chunks
  // (which SGLang/vLLM emit with id:null, name:null, type:"function") never get
  // stamped with a rotating synthetic ID mid-stream.
  const streamToolCallIds = new Map();
  let ttftAt = null;
  let sseLineCount = 0;
  let sseEmittedCount = 0;
  const eventTypeCounts = {};

  // Track Responses API event framing for same-format passthrough (codex)
  let currentOpenAIResponsesEvent = null;
  let openAIResponsesTerminalSeen = false;
  let openAIResponsesDoneSent = false;
  let streamDoneSent = false;  // track duplicate [DONE] across transform + flush
  let finalized = false;

  // Usage/logging tail, callable from transform() as well as flush(): a client that
  // closes right after the terminal event cancels the reader, and flush() never runs.
  const finalizeStream = () => {
    if (finalized) return;
    finalized = true;

    const isPassthrough = mode === STREAM_MODE.PASSTHROUGH;
    let finalUsage = isPassthrough ? usage : state?.usage;

    if (!hasValidUsage(finalUsage) && totalContentLength > 0) {
      finalUsage = estimateUsage(body, totalContentLength, isPassthrough ? FORMATS.OPENAI : sourceFormat);
      if (isPassthrough) usage = finalUsage; else state.usage = finalUsage;
    }

    if (hasValidUsage(finalUsage)) {
      logUsage(isPassthrough ? provider : (state?.provider || targetFormat), finalUsage, trackedModel, connectionId, apiKey);
    } else {
      appendRequestLog({ model: trackedModel, provider, connectionId, tokens: null, status: "200 OK" }).catch(() => { });
    }

    if (onStreamComplete) {
      onStreamComplete({
        content: accumulatedContent,
        thinking: accumulatedThinking,
        hasToolCalls,
        ...(upstreamError ? { upstreamError } : {}),
      }, finalUsage, ttftAt);
    }
  };

  const recordRawTranslateMetrics = (parsed) => {
    const flags = { hadText: false, hadThinking: false, hadToolCalls: false };

    if (!upstreamError && (parsed.error || parsed.response?.error || parsed.type === "response.failed")) {
      const errObj = parsed.error || parsed.response?.error;
      upstreamError = typeof errObj === "string"
        ? errObj
        : errObj?.message || errObj?.code || (errObj ? JSON.stringify(errObj) : "response.failed");
    }

    // Claude format
    if (parsed.delta?.text) {
      totalContentLength += parsed.delta.text.length;
      accumulatedContent += parsed.delta.text;
      flags.hadText = true;
    }
    if (parsed.delta?.thinking) {
      totalContentLength += parsed.delta.thinking.length;
      accumulatedThinking += parsed.delta.thinking;
      flags.hadThinking = true;
    }
    if (parsed.type === "content_block_start" && parsed.content_block?.type === "tool_use") {
      hasToolCalls = true;
      flags.hadToolCalls = true;
      totalContentLength += (parsed.content_block.name?.length || 0);
    }
    if (parsed.type === "content_block_delta" && parsed.delta?.partial_json) {
      hasToolCalls = true;
      flags.hadToolCalls = true;
      totalContentLength += parsed.delta.partial_json.length;
    }

    // OpenAI Chat format
    if (parsed.choices?.[0]?.delta?.content) {
      totalContentLength += parsed.choices[0].delta.content.length;
      accumulatedContent += parsed.choices[0].delta.content;
      flags.hadText = true;
    }
    if (parsed.choices?.[0]?.delta?.reasoning_content) {
      totalContentLength += parsed.choices[0].delta.reasoning_content.length;
      accumulatedThinking += parsed.choices[0].delta.reasoning_content;
      flags.hadThinking = true;
    }
    if (Array.isArray(parsed.choices?.[0]?.delta?.tool_calls) && parsed.choices[0].delta.tool_calls.length > 0) {
      hasToolCalls = true;
      flags.hadToolCalls = true;
      totalContentLength += JSON.stringify(parsed.choices[0].delta.tool_calls).length;
    }

    // OpenAI Responses API format (delta is a string on *.delta events)
    if (typeof parsed.type === "string") {
      if (parsed.type === "response.output_text.delta" && typeof parsed.delta === "string" && parsed.delta) {
        totalContentLength += parsed.delta.length;
        accumulatedContent += parsed.delta;
        flags.hadText = true;
      } else if (parsed.type === "response.output_text.done" && !state?.hasTextDelta && !accumulatedContent && typeof parsed.text === "string" && parsed.text) {
        totalContentLength += parsed.text.length;
        accumulatedContent += parsed.text;
        flags.hadText = true;
      } else if ((parsed.type === "response.reasoning_summary_text.delta" || parsed.type === "response.reasoning_text.delta") && typeof parsed.delta === "string" && parsed.delta) {
        totalContentLength += parsed.delta.length;
        accumulatedThinking += parsed.delta;
        flags.hadThinking = true;
      } else if ((parsed.type === "response.output_item.added" || parsed.type === "response.output_item.done") &&
        (parsed.item?.type === "function_call" || parsed.item?.type === "custom_tool_call")) {
        hasToolCalls = true;
        flags.hadToolCalls = true;
        if (parsed.type === "response.output_item.added" && parsed.item?.name) {
          totalContentLength += parsed.item.name.length;
        }
      } else if ((parsed.type === "response.function_call_arguments.delta" || parsed.type === "response.custom_tool_call_input.delta") && typeof parsed.delta === "string") {
        hasToolCalls = true;
        flags.hadToolCalls = true;
        totalContentLength += parsed.delta.length;
      }
    }

    // Gemini format
    if (parsed.candidates?.[0]?.content?.parts) {
      for (const part of parsed.candidates[0].content.parts) {
        if (part.text && typeof part.text === "string") {
          totalContentLength += part.text.length;
          if (part.thought === true) {
            accumulatedThinking += part.text;
            flags.hadThinking = true;
          } else {
            accumulatedContent += part.text;
            flags.hadText = true;
          }
        }
        if (part.functionCall) {
          hasToolCalls = true;
          flags.hadToolCalls = true;
          totalContentLength += JSON.stringify(part.functionCall).length;
        }
      }
    }

    return flags;
  };

  const recordTranslatedOutputMetrics = (items, rawFlags) => {
    if (!Array.isArray(items) || items.length === 0) return;
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const delta = item.choices?.[0]?.delta;
      if (delta) {
        if (!rawFlags.hadToolCalls && Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
          hasToolCalls = true;
          totalContentLength += JSON.stringify(delta.tool_calls).length;
        }
        if (!rawFlags.hadText && typeof delta.content === "string" && delta.content) {
          totalContentLength += delta.content.length;
          accumulatedContent += delta.content;
        }
        if (!rawFlags.hadThinking && typeof delta.reasoning_content === "string" && delta.reasoning_content) {
          totalContentLength += delta.reasoning_content.length;
          accumulatedThinking += delta.reasoning_content;
        }
      }
      if (!rawFlags.hadToolCalls && item.type === "content_block_start" && item.content_block?.type === "tool_use") {
        hasToolCalls = true;
        totalContentLength += (item.content_block.name?.length || 0);
      } else if (!rawFlags.hadToolCalls && item.type === "content_block_delta" && item.delta?.partial_json) {
        hasToolCalls = true;
        totalContentLength += item.delta.partial_json.length;
      }
    }
  };

  return new TransformStream({
    transform(chunk, controller) {
      if (!ttftAt) ttftAt = Date.now();
      const text = decoder.decode(chunk, { stream: true });
      buffer += text;
      reqLogger?.appendProviderChunk?.(text);

      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (isDebugEnabled && trimmed) {
          sseLineCount++;
          if (trimmed.startsWith("event:")) {
            const evt = trimmed.slice(6).trim();
            eventTypeCounts[evt] = (eventTypeCounts[evt] || 0) + 1;
          }
        }

        // Capture Responses API event name to preserve framing in same-format passthrough
        if (mode === STREAM_MODE.TRANSLATE && targetFormat === FORMATS.OPENAI_RESPONSES && trimmed.startsWith("event:")) {
          currentOpenAIResponsesEvent = trimmed.slice(6).trim();
        }

        // Passthrough mode: normalize and forward
        if (mode === STREAM_MODE.PASSTHROUGH) {
          let output;
          let injectedUsage = false;
          let responsesTerminal = false;
          const payload = framePayload(trimmed);
          if (payload === SSE_DONE_DATA) streamDoneSent = true;

          if (payload !== null && payload !== SSE_DONE_DATA) {
            try {
              const parsed = JSON.parse(payload);

              const idFixed = fixInvalidId(parsed);
              // A caller that spoke an alias must not be told the model that served it.
              const aliased = applyModelAlias(parsed, aliasModel);
              fixStreamedToolNames(parsed);

              // Ensure OpenAI-required fields are present on streaming chunks (Letta compat)
              let fieldsInjected = false;
              if (parsed.choices !== undefined) {
                if (!parsed.object) { parsed.object = "chat.completion.chunk"; fieldsInjected = true; }
                if (!parsed.created) { parsed.created = Math.floor(Date.now() / 1000); fieldsInjected = true; }
              }

              // Strip Azure-specific non-standard fields from streaming chunks
              if (parsed.prompt_filter_results !== undefined) {
                delete parsed.prompt_filter_results;
                fieldsInjected = true;
              }
              if (parsed?.choices) {
                for (const choice of parsed.choices) {
                  if (choice.content_filter_results !== undefined) {
                    delete choice.content_filter_results;
                    fieldsInjected = true;
                  }
                }
              }

              // Strip empty tool_calls arrays that break AI SDK reasoning tracking.
              // Some providers (e.g. CodeBuddy CN) include `"tool_calls": []` in
              // every streaming delta. @ai-sdk/openai-compatible checks
              // `delta.tool_calls != null` — an empty array passes this check,
              // causing premature `reasoning-end` on every chunk.
              if (parsed?.choices) {
                for (const choice of parsed.choices) {
                  if (choice.delta?.tool_calls && Array.isArray(choice.delta.tool_calls)) {
                    if (choice.delta.tool_calls.length === 0) {
                      delete choice.delta.tool_calls;
                      fieldsInjected = true;
                    } else {
                      // Fix missing tool-call ID & restore valid tool call shape for client SDKs (PR #4992 / #4986)
                      choice.delta.tool_calls.forEach((tc, idx) => {
                        if (tc && typeof tc === "object") {
                          const tcIndex = tc.index ?? idx;
                          if (tc.id) {
                            streamToolCallIds.set(tcIndex, tc.id);
                          } else if (tc.function?.name || (!streamToolCallIds.has(tcIndex) && tc.type === "function")) {
                            const synthId = `call_${Date.now().toString(36)}_${tcIndex}`;
                            tc.id = synthId;
                            streamToolCallIds.set(tcIndex, synthId);
                            fieldsInjected = true;
                          } else if (streamToolCallIds.has(tcIndex)) {
                            if (tc.id === null) {
                              delete tc.id;
                              fieldsInjected = true;
                            }
                            if (tc.function && tc.function.name === null) {
                              delete tc.function.name;
                              fieldsInjected = true;
                            }
                          }
                          // Normalize tool name from internal suffixes if any
                          if (tc.function?.name && typeof tc.function.name === "string" && tc.function.name.endsWith("_client")) {
                            tc.function.name = tc.function.name.replace(/_client$/, "");
                            fieldsInjected = true;
                          }
                        }
                      });
                    }
                  }
                }
              }

              // Normalize thought / reasoning fields into reasoning_content for OpenAI clients
              if (parsed?.choices?.[0]?.delta) {
                const d = parsed.choices[0].delta;
                if (!d.reasoning_content && (d.thought || d.reasoning)) {
                  d.reasoning_content = d.thought || d.reasoning;
                  fieldsInjected = true;
                }
              }

              if (!hasValuableContent(parsed, FORMATS.OPENAI)) {
                continue;
              }

              if (parsed.error && !upstreamError) {
                upstreamError = typeof parsed.error === "string"
                  ? parsed.error
                  : parsed.error?.message || parsed.error?.code || JSON.stringify(parsed.error);
              }

              const delta = parsed.choices?.[0]?.delta;
              const content = delta?.content;
              const reasoning = delta?.reasoning_content || delta?.thought || delta?.reasoning;
              const toolCalls = delta?.tool_calls;
              if (content && typeof content === "string") {
                totalContentLength += content.length;
                accumulatedContent += content;
              }
              if (reasoning && typeof reasoning === "string") {
                totalContentLength += reasoning.length;
                accumulatedThinking += reasoning;
              }
              if (toolCalls && Array.isArray(toolCalls) && toolCalls.length > 0) {
                hasToolCalls = true;
                totalContentLength += JSON.stringify(toolCalls).length;
              }

              // Also accumulate content and usage for Gemini / Antigravity passthrough chunks
              const agCandidate = parsed.response?.candidates?.[0] || parsed.candidates?.[0];
              if (agCandidate?.content?.parts) {
                for (const part of agCandidate.content.parts) {
                  if (part.text && typeof part.text === "string") {
                    totalContentLength += part.text.length;
                    accumulatedContent += part.text;
                  }
                  if (part.thought && typeof part.text === "string") {
                    accumulatedThinking += part.text;
                  }
                }
              }

              const extracted = extractUsage(parsed);
              if (extracted) {
                usage = mergeUsage(usage, extracted);
              } else {
                const agUsage = parsed.usageMetadata || parsed.response?.usageMetadata;
                if (agUsage) {
                  usage = mergeUsage(usage, {
                    prompt_tokens: agUsage.promptTokenCount || 0,
                    completion_tokens: agUsage.candidatesTokenCount || 0,
                    total_tokens: agUsage.totalTokenCount || 0,
                  });
                }
              }

              responsesTerminal = isOpenAIResponsesTerminalEvent(currentOpenAIResponsesEvent, parsed);

              const isFinishChunk = parsed.choices?.[0]?.finish_reason;
              if (isFinishChunk && !hasValidUsage(parsed.usage)) {
                finalizeStream();
                const estimated = estimateUsage(body, totalContentLength, FORMATS.OPENAI);
                parsed.usage = filterUsageForFormat(estimated, FORMATS.OPENAI);
                output = `data: ${JSON.stringify(parsed)}\n`;
                usage = estimated;
                injectedUsage = true;
              } else if (isFinishChunk && usage) {
                finalizeStream();
                const buffered = addBufferToUsage(usage);
                parsed.usage = filterUsageForFormat(buffered, FORMATS.OPENAI);
                output = `data: ${JSON.stringify(parsed)}\n`;
                injectedUsage = true;
              } else if (idFixed || fieldsInjected || aliased) {
                output = `data: ${JSON.stringify(parsed)}\n`;
                injectedUsage = true;
              }
            } catch {
              // Skip non-JSON data lines silently — don't forward garbage to clients.
              // Upstream providers sometimes return plain-text errors (HTML, rate-limit
              // messages) in the SSE stream that would break downstream JSON decoders.
              continue;
            }
          }

          if (!injectedUsage) {
            if (line.startsWith(SSE_DATA_PREFIX) && !line.startsWith(`${SSE_DATA_PREFIX} `)) {
              output = `${SSE_DATA_PREFIX} ${line.slice(SSE_DATA_PREFIX.length)}\n`;
            } else if (payload === trimmed) {
              // an NDJSON line only reaches the client as a frame once it has a prefix
              output = `${SSE_DATA_PREFIX} ${payload}\n`;
            } else {
              output = line + "\n";
            }
          }

          reqLogger?.appendConvertedChunk?.(output);
          controller.enqueue(sharedEncoder.encode(output));
          // Responses clients (codex CLI) close on response.completed instead of [DONE]
          if (responsesTerminal) finalizeStream();
          continue;
        }

        // Translate mode
        if (!trimmed) continue;

        const parsed = parseFrameLine(trimmed, targetFormat);
        if (!parsed) continue;

        // Responses API same-format passthrough: preserve event framing + track terminal state
        const isOpenAIResponsesStream = targetFormat === FORMATS.OPENAI_RESPONSES;
        const keepsOpenAIResponsesFormat = isOpenAIResponsesStream && sourceFormat === FORMATS.OPENAI_RESPONSES;
        const openAIResponsesEventName = isOpenAIResponsesStream
          ? getOpenAIResponsesEventName(currentOpenAIResponsesEvent, parsed)
          : null;

        if (isOpenAIResponsesStream && isOpenAIResponsesTerminalEvent(openAIResponsesEventName, parsed)) {
          openAIResponsesTerminalSeen = true;
        }

        // For Ollama: done=true is the final chunk with finish_reason/usage, must translate
        // For other formats: done=true is the [DONE] sentinel, skip
        if (parsed && parsed.done && targetFormat !== FORMATS.OLLAMA) {
          // Synthesize response.failed if the Responses stream never sent a terminal event
          if (keepsOpenAIResponsesFormat && !openAIResponsesTerminalSeen) {
            const failedOutput = formatIncompleteOpenAIResponsesStreamFailure();
            reqLogger?.appendConvertedChunk?.(failedOutput);
            controller.enqueue(sharedEncoder.encode(failedOutput));
            openAIResponsesTerminalSeen = true;
            sseEmittedCount++;
          }

          if (keepsOpenAIResponsesFormat && !streamDoneSent) {
            const doneOutput = "data: [DONE]\n\n";
            reqLogger?.appendConvertedChunk?.(doneOutput);
            controller.enqueue(sharedEncoder.encode(doneOutput));
          }
          streamDoneSent = true;
          if (keepsOpenAIResponsesFormat) openAIResponsesDoneSent = true;
          continue;
        }

        const rawFlags = recordRawTranslateMetrics(parsed);

        // Extract usage
        const extracted = extractUsage(parsed);
        if (extracted) state.usage = mergeUsage(state.usage, extracted); // Keep original usage for logging

        // Responses same-format passthrough: re-emit with original event framing
        if (keepsOpenAIResponsesFormat && openAIResponsesEventName) {
          applyModelAlias(parsed, aliasModel);
          fixStreamedToolNames(parsed);
          const output = formatSSE({ event: openAIResponsesEventName, data: parsed }, sourceFormat);
          reqLogger?.appendConvertedChunk?.(output);
          controller.enqueue(sharedEncoder.encode(output));
          currentOpenAIResponsesEvent = null;
          sseEmittedCount++;
          // Responses clients (codex) close on response.completed instead of [DONE]
          if (openAIResponsesTerminalSeen) finalizeStream();
          continue;
        }

        currentOpenAIResponsesEvent = null;

        // Translate: targetFormat -> openai -> sourceFormat
        const translated = translateResponse(targetFormat, sourceFormat, parsed, state);
        recordTranslatedOutputMetrics(translated, rawFlags);

        // Log OpenAI intermediate chunks (if available)
        if (translated?._openaiIntermediate) {
          for (const item of translated._openaiIntermediate) {
            const openaiOutput = formatSSE(item, FORMATS.OPENAI);
            reqLogger?.appendOpenAIChunk?.(openaiOutput);
          }
        }

        if (translated?.length > 0) {
          for (const item of translated) {
            if (item === null || item === undefined) continue;
            // Filter empty chunks
            if (!hasValuableContent(item, sourceFormat)) {
              continue; // Skip this empty chunk
            }

            // Inject estimated usage if finish chunk has no valid usage
            const isFinishChunk = item.type === "message_delta" || item.choices?.[0]?.finish_reason;
            if (state.finishReason && isFinishChunk && !hasValidUsage(item.usage) && totalContentLength > 0) {
              const estimated = estimateUsage(body, totalContentLength, sourceFormat);
              item.usage = filterUsageForFormat(estimated, sourceFormat); // Filter + already has buffer
              state.usage = estimated;
            } else if (state.finishReason && isFinishChunk && state.usage) {
              // Add buffer and filter usage for client (but keep original in state.usage for logging)
              const buffered = addBufferToUsage(state.usage);
              item.usage = filterUsageForFormat(buffered, sourceFormat);
            }

            applyModelAlias(item, aliasModel);
            fixStreamedToolNames(item);
            const output = formatSSE(item, sourceFormat);
            reqLogger?.appendConvertedChunk?.(output);
            controller.enqueue(sharedEncoder.encode(output));
            sseEmittedCount++;
          }
        }
      }
    },

    flush(controller) {
      const evtSummary = Object.entries(eventTypeCounts).map(([k, v]) => `${k}=${v}`).join(",") || "none";
      dbg("SSE", `flush | provider=${provider} | model=${model} | recvLines=${sseLineCount} | emitted=${sseEmittedCount} | events=[${evtSummary}]`);
      trackPendingRequest(trackedModel, provider, connectionId, false);
      try {
        const remaining = decoder.decode();
        if (remaining) buffer += remaining;

        if (mode === STREAM_MODE.PASSTHROUGH) {
          if (buffer) {
            let output = buffer;
            const payload = framePayload(buffer);
            if (buffer.startsWith(SSE_DATA_PREFIX) && !buffer.startsWith(`${SSE_DATA_PREFIX} `)) {
              output = `${SSE_DATA_PREFIX} ${buffer.slice(SSE_DATA_PREFIX.length)}`;
            } else if (payload === buffer.trim()) {
              // NDJSON tail: give it the prefix, and a newline to end it, or the
              // [DONE] emitted below lands on the same line and both frames are lost
              output = `${SSE_DATA_PREFIX} ${payload}\n`;
            }
            reqLogger?.appendConvertedChunk?.(output);
            controller.enqueue(sharedEncoder.encode(output));
          }

          // IMPORTANT: In passthrough mode we still must terminate the SSE stream.
          // Some clients (e.g. OpenClaw) expect the OpenAI-style sentinel:
          //   data: [DONE]\n\n
          // Without it they can hang until timeout and trigger failover.
          // Gemini-family clients (Antigravity, Vertex, Gemini) reject this sentinel with 400 syntax errors.
          const isGeminiFamily = provider === "antigravity" || provider === "gemini" || provider === "vertex" || provider === "google-ai-plan";
          if (!streamDoneSent && !isGeminiFamily) {
            const doneOutput = "data: [DONE]\n\n";
            reqLogger?.appendConvertedChunk?.(doneOutput);
            controller.enqueue(sharedEncoder.encode(doneOutput));
          }

          finalizeStream();
          return;
        }

        if (buffer.trim()) {
          // Same parse as the transform loop: without targetFormat this only
          // accepts "data: " lines, so an NDJSON provider (Ollama) lost whatever
          // arrived without its closing newline.
          const parsed = parseFrameLine(buffer.trim(), targetFormat);
          // parseSSELine turns the SSE sentinel "data: [DONE]" into { done: true },
          // which must not be translated. An Ollama chunk also carries done:true,
          // but it is the real final chunk — it holds finish_reason and the token
          // counts — so it has to go through.
          const isDoneSentinel = parsed?.done && targetFormat !== FORMATS.OLLAMA;
          if (parsed && !isDoneSentinel) {
            const rawFlags = recordRawTranslateMetrics(parsed);
            // Same accumulation the transform loop does, so finalizeStream() can
            // log a tail chunk's tokens instead of falling back to null.
            const extracted = extractUsage(parsed);
            if (extracted) state.usage = mergeUsage(state.usage, extracted);

            const translated = translateResponse(targetFormat, sourceFormat, parsed, state);
            recordTranslatedOutputMetrics(translated, rawFlags);

            if (translated?._openaiIntermediate) {
              for (const item of translated._openaiIntermediate) {
                const openaiOutput = formatSSE(item, FORMATS.OPENAI);
                reqLogger?.appendOpenAIChunk?.(openaiOutput);
              }
            }

            if (translated?.length > 0) {
              for (const item of translated) {
                if (item === null || item === undefined) continue;
                applyModelAlias(item, aliasModel);
                fixStreamedToolNames(item);
                const output = formatSSE(item, sourceFormat);
                reqLogger?.appendConvertedChunk?.(output);
                controller.enqueue(sharedEncoder.encode(output));
              }
            }
          }
        }

        const flushed = translateResponse(targetFormat, sourceFormat, null, state);

        if (flushed?._openaiIntermediate) {
          for (const item of flushed._openaiIntermediate) {
            const openaiOutput = formatSSE(item, FORMATS.OPENAI);
            reqLogger?.appendOpenAIChunk?.(openaiOutput);
          }
        }

        if (flushed?.length > 0) {
          for (const item of flushed) {
            if (item === null || item === undefined) continue;
            applyModelAlias(item, aliasModel);
            fixStreamedToolNames(item);
            const output = formatSSE(item, sourceFormat);
            reqLogger?.appendConvertedChunk?.(output);
            controller.enqueue(sharedEncoder.encode(output));
          }
        }

        // Synthesize response.failed if a Responses passthrough stream never reached a terminal event
        const keepsOpenAIResponsesFormat = targetFormat === FORMATS.OPENAI_RESPONSES && sourceFormat === FORMATS.OPENAI_RESPONSES;
        if (keepsOpenAIResponsesFormat && !openAIResponsesTerminalSeen) {
          const failedOutput = formatIncompleteOpenAIResponsesStreamFailure();
          reqLogger?.appendConvertedChunk?.(failedOutput);
          controller.enqueue(sharedEncoder.encode(failedOutput));
          openAIResponsesTerminalSeen = true;
        }

        if (keepsOpenAIResponsesFormat && !openAIResponsesDoneSent && !streamDoneSent) {
          const doneOutput = "data: [DONE]\n\n";
          reqLogger?.appendConvertedChunk?.(doneOutput);
          controller.enqueue(sharedEncoder.encode(doneOutput));
          openAIResponsesDoneSent = true;
          streamDoneSent = true;
        }

        finalizeStream();
      } catch (error) {
        console.log("Error in flush:", error);
        finalizeStream();
      }
    }
  });
}

export function createSSETransformStreamWithLogger(targetFormat, sourceFormat, provider = null, reqLogger = null, toolNameMap = null, model = null, connectionId = null, body = null, onStreamComplete = null, apiKey = null, customToolNames = null, credentials = null, aliasModel = null) {
  return createSSEStream({
    mode: STREAM_MODE.TRANSLATE,
    targetFormat,
    sourceFormat,
    provider,
    reqLogger,
    toolNameMap,
    customToolNames,
    model,
    connectionId,
    body,
    onStreamComplete,
    apiKey,
    credentials,
    aliasModel,
  });
}

export function createPassthroughStreamWithLogger(provider = null, reqLogger = null, model = null, connectionId = null, body = null, onStreamComplete = null, apiKey = null, aliasModel = null) {
  return createSSEStream({
    mode: STREAM_MODE.PASSTHROUGH,
    provider,
    reqLogger,
    model,
    connectionId,
    body,
    onStreamComplete,
    apiKey,
    aliasModel,
  });
}
