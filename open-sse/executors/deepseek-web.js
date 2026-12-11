import crypto from "node:crypto";
import { BaseExecutor } from "./base.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { solveDeepSeekPowAsync } from "../lib/deepseek-pow-worker.js";
import { hasTools, buildToolSystemPrompt } from "./deepseekWebToolBridge.js";
import {
  DEEPSEEK_WEB_BASE,
  DEEPSEEK_API_BASE,
  DEEPSEEK_COMPLETION_PATH,
  DEEPSEEK_CONTINUE_PATH,
  DEEPSEEK_RESUME_PATH,
  MAX_DEEPSEEK_CONTINUES,
  extractUserToken,
  buildDeepSeekHeaders,
  readDeepSeekJson,
  probeDeepSeekAccount,
  resolveModelOptions,
  appendSearchCitations,
  mapDeepSeekFinishReason,
  messageSignature,
  messagesToPrompt,
  extractAttachments,
  prepareDeepSeekFiles,
  iterDeepSeekSse,
  DeepSeekPatchReader,
} from "./deepseekWebProtocol.js";

export {
  extractUserToken,
  messagesToPrompt,
  probeDeepSeekAccount,
  DeepSeekPatchReader,
};

const COMPLETION_URL = `${DEEPSEEK_WEB_BASE}${DEEPSEEK_COMPLETION_PATH}`;
const CONTINUE_URL = `${DEEPSEEK_WEB_BASE}${DEEPSEEK_CONTINUE_PATH}`;
const RESUME_URL = `${DEEPSEEK_WEB_BASE}${DEEPSEEK_RESUME_PATH}`;

const tokenCache = new Map();
const sessionCache = new Map();
const TOKEN_CACHE_MAX = 100;
const SESSION_CACHE_MAX = 128;
const TOKEN_TTL_SEC = 3600;
const SESSION_TTL_MS = 6 * 3600 * 1000;

function tokenFingerprint(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex").slice(0, 16);
}

function pruneCache(cache, maxSize, isExpired) {
  for (const [k, v] of cache) {
    if (isExpired(v)) cache.delete(k);
  }
  while (cache.size >= maxSize) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function errorResponse(status, message, dsCode) {
  return new Response(
    JSON.stringify({
      error: { message, type: "upstream_error", code: dsCode ?? `HTTP_${status}` },
    }),
    { status, headers: { "Content-Type": "application/json" } }
  );
}

async function solvePow(challenge, signal) {
  const {
    algorithm,
    challenge: challengeStr,
    salt,
    difficulty,
    expire_at,
    signature,
    target_path,
  } = challenge;
  if (algorithm !== "DeepSeekHashV1") {
    throw new Error(`Unsupported PoW algorithm: ${algorithm}`);
  }
  const prefix = `${salt}_${expire_at}_`;
  const answer = await solveDeepSeekPowAsync(
    prefix,
    challengeStr.toLowerCase(),
    difficulty,
    signal
  );
  if (answer < 0) throw new Error("PoW solver failed");
  return Buffer.from(
    JSON.stringify({
      algorithm,
      challenge: challengeStr,
      salt,
      answer,
      signature,
      target_path,
    })
  ).toString("base64");
}

async function acquireAccessToken(userToken, fetchFn, signal, log) {
  const fp = tokenFingerprint(userToken);
  const nowSec = Math.floor(Date.now() / 1000);
  const cached = tokenCache.get(fp);
  if (cached && cached.expiresAt > nowSec) {
    return cached.accessToken;
  }
  tokenCache.delete(fp);

  log?.info?.("DEEPSEEK-WEB", "Validating token via /users/current...");
  const probe = await probeDeepSeekAccount(userToken, { fetchFn, signal });
  if (!probe.valid) {
    const err = new Error(probe.error || "DeepSeek token invalid or expired");
    err.status = probe.status;
    err.code = probe.code;
    err.expired = probe.expired;
    throw err;
  }

  const accessToken = probe.accessToken || userToken;
  pruneCache(tokenCache, TOKEN_CACHE_MAX, (v) => v.expiresAt <= nowSec);
  tokenCache.set(fp, {
    accessToken,
    expiresAt: nowSec + TOKEN_TTL_SEC,
  });
  log?.info?.("DEEPSEEK-WEB", `Access token acquired (${accessToken.length} chars)`);
  return accessToken;
}

async function getPowChallenge(accessToken, targetPath, fetchFn, signal) {
  const resp = await fetchFn(`${DEEPSEEK_API_BASE}/v0/chat/create_pow_challenge`, {
    method: "POST",
    headers: buildDeepSeekHeaders(accessToken),
    body: JSON.stringify({ target_path: targetPath }),
    signal: signal ?? undefined,
  });
  const biz = await readDeepSeekJson(resp, "create_pow_challenge");
  const challenge = biz?.challenge;
  if (!challenge?.challenge) {
    throw new Error("DeepSeek PoW challenge missing from response");
  }
  return {
    ...challenge,
    target_path: challenge.target_path ?? targetPath,
  };
}

async function createSession(accessToken, fetchFn, signal) {
  const resp = await fetchFn(`${DEEPSEEK_API_BASE}/v0/chat_session/create`, {
    method: "POST",
    headers: buildDeepSeekHeaders(accessToken),
    body: JSON.stringify({}),
    signal: signal ?? undefined,
  });
  const biz = await readDeepSeekJson(resp, "chat_session/create");
  const id = biz?.chat_session?.id ?? biz?.id;
  if (!id) throw new Error("No session id returned by chat_session/create");
  return id;
}

async function deleteSessionOnDeepSeek(accessToken, sessionId, fetchFn) {
  if (!sessionId) return;
  try {
    await fetchFn(`${DEEPSEEK_API_BASE}/v0/chat_session/delete`, {
      method: "POST",
      headers: buildDeepSeekHeaders(accessToken),
      body: JSON.stringify({ chat_session_id: sessionId }),
    });
  } catch {}
}

function parseDeepSeekErrorPayload(payload) {
  if (!payload || typeof payload !== "object") return null;
  const code =
    typeof payload.code === "number"
      ? payload.code
      : typeof payload.data?.biz_code === "number"
        ? payload.data.biz_code
        : undefined;
  const messageRaw = payload.data?.biz_msg || payload.msg || "";
  if (code !== undefined && code !== 0) {
    return { code, message: messageRaw || `DeepSeek error ${code}` };
  }
  return null;
}

async function handleNonStreamFollowupJson(resp, patchReader) {
  const biz = await readDeepSeekJson(resp, "completion follow-up", { allow: [22] });
  if (biz?.response) {
    patchReader.apply({ v: { response: biz.response } });
    return true;
  }
  throw new Error("DeepSeek completion follow-up returned non-stream payload without response");
}

function formatOpenAIChunk(id, created, model, delta, finishReason = null) {
  return `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

export class DeepSeekWebExecutor extends BaseExecutor {
  constructor() {
    super("deepseek-web", { baseUrl: DEEPSEEK_WEB_BASE });
  }

  async execute({
    model,
    body,
    stream,
    credentials,
    providerSessionId,
    signal,
    log,
    proxyOptions = null,
    fetchImpl = null,
  }) {
    const bodyObj = body || {};
    const messages = Array.isArray(bodyObj.messages) ? bodyObj.messages : [];
    const rawCreds = credentials || {};
    const userToken = extractUserToken(rawCreds.apiKey || rawCreds.token);

    if (!userToken) {
      return {
        response: errorResponse(
          400,
          "Invalid credentials: paste your userToken from DeepSeek localStorage (DevTools -> Application -> Local Storage -> chat.deepseek.com -> userToken)"
        ),
        url: COMPLETION_URL,
        headers: {},
        transformedBody: body,
      };
    }

    const fetchFn =
      typeof fetchImpl === "function"
        ? fetchImpl
        : (url, init) => proxyAwareFetch(url, init, proxyOptions);

    const fp = tokenFingerprint(userToken);
    const psd = rawCreds.providerSpecificData || {};
    const persistSession = psd.persistSession === true || bodyObj.persist_session === true;
    const autoContinue = psd.autoContinue !== false && bodyObj.auto_continue !== false;
    const uploadAttachmentsEnabled = psd.uploadAttachments !== false;
    const historyWindow =
      typeof psd.historyWindow === "number" && psd.historyWindow > 0 ? psd.historyWindow : 0;

    const sessionScope =
      providerSessionId || rawCreds.connectionId || "default";
    const sessionCacheKey = `${fp}:${sessionScope}`;

    let activeAccessToken = null;
    let openedSessionId = null;
    let shouldDeleteSession = false;

    try {
      activeAccessToken = await acquireAccessToken(userToken, fetchFn, signal, log);
      const toolMode = hasTools(bodyObj);
      const requestedTools = toolMode ? bodyObj.tools : null;
      const toolPrompt = toolMode ? buildToolSystemPrompt(bodyObj.tools) : "";

      const nowMs = Date.now();
      let cachedSession = null;
      if (persistSession) {
        const entry = sessionCache.get(sessionCacheKey);
        if (entry && nowMs - entry.at <= SESSION_TTL_MS) {
          cachedSession = entry;
        } else if (entry) {
          sessionCache.delete(sessionCacheKey);
        }
      }

      let from = 0;
      let parentMessageId = null;
      let deepseekSessionId = null;
      if (cachedSession?.sessionId) {
        let foundIdx = -1;
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messageSignature(messages[i]) === cachedSession.anchor) {
            foundIdx = i;
            break;
          }
        }
        if (foundIdx !== -1 && foundIdx + 1 < messages.length) {
          deepseekSessionId = cachedSession.sessionId;
          parentMessageId = cachedSession.messageId ?? null;
          from = foundIdx + 1;
        }
      }

      const buildTurnInputs = async (fromIdx) => {
        let promptText = messagesToPrompt(messages, {
          from: fromIdx,
          historyWindow,
          toolMode,
          toolPrompt,
        });
        if (!promptText && fromIdx > 0 && messages.length > 0) {
          return null;
        }

        const existingIds = Array.isArray(bodyObj.ref_file_ids)
          ? bodyObj.ref_file_ids.filter(Boolean)
          : [];
        let refFileIds = [...existingIds];

        if (uploadAttachmentsEnabled) {
          const attachments = await extractAttachments(messages, fromIdx, {
            fetchFn,
            signal,
          });
          if (attachments.length > 0) {
            const prepared = await prepareDeepSeekFiles(
              activeAccessToken,
              attachments,
              {
                fetchFn,
                solvePowForPath: async (targetPath) => {
                  const ch = await getPowChallenge(
                    activeAccessToken,
                    targetPath,
                    fetchFn,
                    signal
                  );
                  return solvePow(ch, signal);
                },
                signal,
              }
            );
            refFileIds = [...refFileIds, ...prepared.refFileIds];
            if (prepared.notes.length > 0) {
              promptText = [promptText, ...prepared.notes]
                .filter(Boolean)
                .join("\n\n");
            }
          }
        }

        return { promptText, refFileIds };
      };

      let turnInputs = await buildTurnInputs(from);
      if (!turnInputs) {
        from = 0;
        deepseekSessionId = null;
        parentMessageId = null;
        sessionCache.delete(sessionCacheKey);
        turnInputs = await buildTurnInputs(0);
      }

      let modelOptions = resolveModelOptions(
        model,
        bodyObj,
        (turnInputs?.refFileIds?.length || 0) > 0
      );
      if (
        !bodyObj.search_enabled &&
        typeof bodyObj.search_enabled !== "boolean" &&
        typeof psd.searchEnabled === "boolean"
      ) {
        modelOptions = { ...modelOptions, searchEnabled: psd.searchEnabled };
      }

      const performInitialCompletion = async (sid, parentId, inputs, opts) => {
        const powChallenge = await getPowChallenge(
          activeAccessToken,
          DEEPSEEK_COMPLETION_PATH,
          fetchFn,
          signal
        );
        const powAnswer = await solvePow(powChallenge, signal);
        const reqHeaders = buildDeepSeekHeaders(activeAccessToken, {
          "x-ds-pow-response": powAnswer,
        });
        const requestPayload = {
          action: null,
          chat_session_id: sid,
          parent_message_id: parentId ?? null,
          model_type: opts.modelType,
          prompt: inputs.promptText,
          ref_file_ids: inputs.refFileIds,
          thinking_enabled: opts.thinkingEnabled,
          search_enabled: opts.searchEnabled,
          preempt: false,
        };
        const resp = await fetchFn(COMPLETION_URL, {
          method: "POST",
          headers: reqHeaders,
          body: JSON.stringify(requestPayload),
          signal: signal ?? undefined,
        });
        return { resp, reqHeaders, requestPayload };
      };

      const reusedExistingSession = Boolean(deepseekSessionId);
      if (!deepseekSessionId) {
        deepseekSessionId = await createSession(activeAccessToken, fetchFn, signal);
      }
      openedSessionId = deepseekSessionId;
      shouldDeleteSession = !persistSession;

      log?.info?.("DEEPSEEK-WEB", `POST ${COMPLETION_URL}`);
      let { resp, reqHeaders, requestPayload } = await performInitialCompletion(
        deepseekSessionId,
        parentMessageId,
        turnInputs,
        modelOptions
      );

      // Check whether a persisted session died before returning an SSE stream.
      const initialContentType = resp.headers.get("content-type") || "";
      let preParsedJsonError = null;
      if (resp.ok && initialContentType.includes("application/json")) {
        try {
          const json = await resp.json();
          const parsed = parseDeepSeekErrorPayload(json);
          if (parsed) {
            preParsedJsonError = parsed;
          } else {
            if (shouldDeleteSession) {
              deleteSessionOnDeepSeek(activeAccessToken, openedSessionId, fetchFn);
            }
            return {
              response: new Response(JSON.stringify(json), {
                status: 200,
                headers: { "Content-Type": "application/json" },
              }),
              url: COMPLETION_URL,
              headers: reqHeaders,
              transformedBody: requestPayload,
            };
          }
        } catch {}
      }

      if (
        reusedExistingSession &&
        (!resp.ok || preParsedJsonError?.code === 40003)
      ) {
        log?.warn?.(
          "DEEPSEEK-WEB",
          "Persisted session failed or expired; retrying once with fresh session & full history"
        );
        sessionCache.delete(sessionCacheKey);
        preParsedJsonError = null;
        from = 0;
        parentMessageId = null;
        turnInputs = await buildTurnInputs(0);
        modelOptions = resolveModelOptions(
          model,
          bodyObj,
          (turnInputs?.refFileIds?.length || 0) > 0
        );
        deepseekSessionId = await createSession(activeAccessToken, fetchFn, signal);
        openedSessionId = deepseekSessionId;
        ({ resp, reqHeaders, requestPayload } = await performInitialCompletion(
          deepseekSessionId,
          null,
          turnInputs,
          modelOptions
        ));
      }

      if (preParsedJsonError) {
        const errMsg = `DeepSeek error ${preParsedJsonError.code}: ${preParsedJsonError.message}`;
        const errStatus =
          preParsedJsonError.code === 40003
            ? 401
            : preParsedJsonError.code === 40002
              ? 429
              : 502;
        if (preParsedJsonError.code === 40003) tokenCache.delete(fp);
        if (persistSession) sessionCache.delete(sessionCacheKey);
        if (shouldDeleteSession) {
          deleteSessionOnDeepSeek(activeAccessToken, openedSessionId, fetchFn);
        }
        return {
          response: errorResponse(errStatus, errMsg, preParsedJsonError.code),
          url: COMPLETION_URL,
          headers: reqHeaders,
          transformedBody: requestPayload,
        };
      }

      if (!resp.ok) {
        const status = resp.status;
        let errMsg = `DeepSeek API error (${status})`;
        if (status === 401 || status === 403) {
          tokenCache.delete(fp);
          errMsg = "DeepSeek token expired. Get a fresh userToken from localStorage.";
        } else if (status === 429) {
          errMsg = "DeepSeek rate limited. Wait and retry.";
        }
        try {
          const errBody = await resp.json();
          if (errBody?.code && errBody.code !== 0) {
            errMsg = `DeepSeek error ${errBody.code}: ${errBody.msg || errBody?.data?.biz_msg || ""}`;
          }
        } catch {}

        if (persistSession) sessionCache.delete(sessionCacheKey);
        if (shouldDeleteSession) {
          deleteSessionOnDeepSeek(activeAccessToken, openedSessionId, fetchFn);
        }
        return {
          response: errorResponse(status, errMsg),
          url: COMPLETION_URL,
          headers: reqHeaders,
          transformedBody: requestPayload,
        };
      }

      const ctAfterRetry = resp.headers.get("content-type") || "";
      if (ctAfterRetry.includes("application/json")) {
        const json = await resp.json();
        const parsed = parseDeepSeekErrorPayload(json);
        if (parsed) {
          const errMsg = `DeepSeek error ${parsed.code}: ${parsed.message}`;
          const errStatus =
            parsed.code === 40003 ? 401 : parsed.code === 40002 ? 429 : 502;
          if (parsed.code === 40003) tokenCache.delete(fp);
          if (persistSession) sessionCache.delete(sessionCacheKey);
          if (shouldDeleteSession) {
            deleteSessionOnDeepSeek(activeAccessToken, openedSessionId, fetchFn);
          }
          return {
            response: errorResponse(errStatus, errMsg, parsed.code),
            url: COMPLETION_URL,
            headers: reqHeaders,
            transformedBody: requestPayload,
          };
        }
        if (shouldDeleteSession) {
          deleteSessionOnDeepSeek(activeAccessToken, openedSessionId, fetchFn);
        }
        return {
          response: new Response(JSON.stringify(json), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
          url: COMPLETION_URL,
          headers: reqHeaders,
          transformedBody: requestPayload,
        };
      }

      const clientModel =
        typeof model === "string" && model.trim() ? model.trim() : "deepseek-web";

      const savePersistedSession = (messageId) => {
        if (!persistSession || !openedSessionId || messages.length === 0) return;
        pruneCache(
          sessionCache,
          SESSION_CACHE_MAX,
          (v) => Date.now() - v.at > SESSION_TTL_MS
        );
        sessionCache.set(sessionCacheKey, {
          sessionId: openedSessionId,
          messageId: messageId ?? null,
          anchor: messageSignature(messages[messages.length - 1]),
          at: Date.now(),
        });
      };

      const cleanupSession = async () => {
        if (shouldDeleteSession && openedSessionId) {
          const sid = openedSessionId;
          openedSessionId = null;
          await deleteSessionOnDeepSeek(activeAccessToken, sid, fetchFn);
        }
      };

      const pumpTurnWithFollowups = async (firstResponse, onDelta) => {
        const patchReader = new DeepSeekPatchReader({
          model: clientModel,
          tools: toolMode,
          requestedTools,
        });

        let currentResp = firstResponse;
        let resumes = 0;
        let continues = 0;

        for (;;) {
          const ct = currentResp.headers.get("content-type") || "";
          if (!ct.includes("text/event-stream")) {
            await handleNonStreamFollowupJson(currentResp, patchReader);
            patchReader.flushHold();
            const deltas = patchReader.consumeDeltas();
            if (deltas.reasoningDelta || deltas.textDelta) {
              onDelta(deltas);
            }
            break;
          }

          patchReader.status = null;
          patchReader.closed = false;

          for await (const frame of iterDeepSeekSse(currentResp.body)) {
            if (signal?.aborted) break;
            if (frame.event === "close") {
              patchReader.closed = true;
              break;
            }
            if (frame.event === "done") break;
            if (frame.event !== "message" && frame.event !== "ready") continue;

            patchReader.apply(frame.data);
            const deltas = patchReader.consumeDeltas();
            if (deltas.reasoningDelta || deltas.textDelta) {
              onDelta(deltas);
            }
          }

          patchReader.flushHold();
          const tailDeltas = patchReader.consumeDeltas();
          if (tailDeltas.reasoningDelta || tailDeltas.textDelta) {
            onDelta(tailDeltas);
          }

          if (signal?.aborted) break;

          if (
            autoContinue &&
            patchReader.status === "FINISHED" &&
            !patchReader.text &&
            !patchReader.reasoning &&
            patchReader.toolCalls.length === 0 &&
            patchReader.messageId !== null &&
            resumes === 0
          ) {
            resumes += 1;
            log?.debug?.("DEEPSEEK-WEB", "Empty FINISHED reply, calling /chat/resume_stream");
            currentResp = await fetchFn(RESUME_URL, {
              method: "POST",
              headers: buildDeepSeekHeaders(activeAccessToken),
              body: JSON.stringify({
                chat_session_id: deepseekSessionId,
                message_id: patchReader.messageId,
              }),
              signal: signal ?? undefined,
            });
            if (!currentResp.ok) {
              throw new Error(`DeepSeek resume_stream HTTP ${currentResp.status}`);
            }
            continue;
          }

          if (
            autoContinue &&
            patchReader.status === "INCOMPLETE" &&
            patchReader.messageId !== null &&
            continues < MAX_DEEPSEEK_CONTINUES
          ) {
            continues += 1;
            log?.debug?.(
              "DEEPSEEK-WEB",
              `Reply INCOMPLETE, continuing (${continues}/${MAX_DEEPSEEK_CONTINUES})`
            );
            currentResp = await fetchFn(CONTINUE_URL, {
              method: "POST",
              headers: buildDeepSeekHeaders(activeAccessToken),
              body: JSON.stringify({
                chat_session_id: deepseekSessionId,
                message_id: patchReader.messageId,
                fallback_to_resume: true,
              }),
              signal: signal ?? undefined,
            });
            if (!currentResp.ok) {
              throw new Error(`DeepSeek continue HTTP ${currentResp.status}`);
            }
            continue;
          }

          break;
        }

        return patchReader;
      };

      if (stream !== false) {
        const encoder = new TextEncoder();
        const id = `chatcmpl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const created = Math.floor(Date.now() / 1000);
        let roleEmitted = false;
        let finished = false;

        const outStream = new ReadableStream(
          {
            async start(controller) {
              const enqueueStr = (str) => controller.enqueue(encoder.encode(str));
              const emitDelta = (delta, finishReason = null) => {
                enqueueStr(formatOpenAIChunk(id, created, clientModel, delta, finishReason));
              };
              const ensureRole = () => {
                if (!roleEmitted) {
                  roleEmitted = true;
                  emitDelta({ role: "assistant", content: "" });
                }
              };

              try {
                const patchReader = await pumpTurnWithFollowups(
                  resp,
                  ({ textDelta, reasoningDelta }) => {
                    ensureRole();
                    if (reasoningDelta) emitDelta({ reasoning_content: reasoningDelta });
                    if (textDelta) emitDelta({ content: textDelta });
                  }
                );

                const citations = appendSearchCitations(patchReader.searchResults, clientModel);
                if (citations) {
                  ensureRole();
                  emitDelta({ content: `\n\n${citations}` });
                }

                const calls = patchReader.toolCalls;
                if (calls.length > 0) {
                  ensureRole();
                  calls.forEach((call, index) => {
                    const callId =
                      call.id ||
                      `call_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
                    const argsStr =
                      typeof call.arguments === "string"
                        ? call.arguments
                        : JSON.stringify(call.arguments ?? {});
                    emitDelta({
                      tool_calls: [
                        {
                          index,
                          id: callId,
                          type: "function",
                          function: { name: call.name, arguments: argsStr },
                        },
                      ],
                    });
                  });
                }

                ensureRole();
                const finishReason = mapDeepSeekFinishReason(
                  patchReader.status,
                  calls.length > 0
                );
                emitDelta({}, finishReason);

                if (typeof patchReader.usage === "number" && patchReader.usage > 0) {
                  enqueueStr(
                    `data: ${JSON.stringify({
                      id,
                      object: "chat.completion.chunk",
                      created,
                      model: clientModel,
                      choices: [],
                      usage: {
                        prompt_tokens: 0,
                        completion_tokens: patchReader.usage,
                        total_tokens: patchReader.usage,
                      },
                    })}\n\n`
                  );
                }

                enqueueStr("data: [DONE]\n\n");
                savePersistedSession(patchReader.messageId);
                finished = true;
                controller.close();
              } catch (err) {
                if (!finished) {
                  try {
                    controller.error(err);
                  } catch {}
                }
              } finally {
                cleanupSession().catch(() => {});
              }
            },
            cancel() {
              cleanupSession().catch(() => {});
            },
          },
          { highWaterMark: 16384 }
        );

        return {
          response: new Response(outStream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
          }),
          url: COMPLETION_URL,
          headers: reqHeaders,
          transformedBody: requestPayload,
        };
      }

      const patchReader = await pumpTurnWithFollowups(resp, () => {});
      savePersistedSession(patchReader.messageId);
      await cleanupSession();

      let fullContent = patchReader.text;
      const citations = appendSearchCitations(patchReader.searchResults, clientModel);
      if (citations) {
        fullContent = fullContent ? `${fullContent}\n\n${citations}` : citations;
      }

      const calls = patchReader.toolCalls;
      const message = {
        role: "assistant",
        content: calls.length > 0 ? fullContent || null : fullContent,
      };
      if (patchReader.reasoning) message.reasoning_content = patchReader.reasoning;
      if (calls.length > 0) {
        message.tool_calls = calls.map((call) => ({
          id:
            call.id ||
            `call_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
          type: "function",
          function: {
            name: call.name,
            arguments:
              typeof call.arguments === "string"
                ? call.arguments
                : JSON.stringify(call.arguments ?? {}),
          },
        }));
      }

      const completionTokens =
        typeof patchReader.usage === "number" && patchReader.usage > 0 ? patchReader.usage : 0;

      const openaiResponse = {
        id: `chatcmpl-${Date.now()}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: clientModel,
        choices: [
          {
            index: 0,
            message,
            finish_reason: mapDeepSeekFinishReason(patchReader.status, calls.length > 0),
          },
        ],
        usage: {
          prompt_tokens: 0,
          completion_tokens: completionTokens,
          total_tokens: completionTokens,
        },
      };

      return {
        response: new Response(JSON.stringify(openaiResponse), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
        url: COMPLETION_URL,
        headers: reqHeaders,
        transformedBody: requestPayload,
      };
    } catch (err) {
      if (shouldDeleteSession && openedSessionId && activeAccessToken) {
        deleteSessionOnDeepSeek(activeAccessToken, openedSessionId, fetchFn).catch(() => {});
      }
      const msg = err instanceof Error ? err.message : String(err);
      log?.error?.("DEEPSEEK-WEB", `Execute failed: ${msg}`);
      if (err instanceof Error && err.name === "AbortError") {
        return {
          response: errorResponse(499, "Request cancelled"),
          url: COMPLETION_URL,
          headers: {},
          transformedBody: body,
        };
      }
      const status =
        typeof err?.status === "number" && err.status >= 400
          ? err.status
          : err?.expired || err?.code === 40003
            ? 401
            : 502;
      if (status === 401 || status === 403) tokenCache.delete(fp);
      return {
        response: errorResponse(status, `DeepSeek error: ${msg}`, err?.code),
        url: COMPLETION_URL,
        headers: {},
        transformedBody: body,
      };
    }
  }
}
