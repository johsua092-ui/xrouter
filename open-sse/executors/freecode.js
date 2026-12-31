import crypto from "node:crypto";
import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import {
  FREECODE_INFERENCE_URL,
  FREECODE_TURN_URL,
  freecodeFetch,
  getFreecodeRuntimeVersion,
  refreshFreecodeToken,
  syncFreecodeVersion,
} from "../services/freecodeClient.js";

const MAX_OUTPUT_TOKENS = 32_768;
const MAX_CONCURRENCY_PER_PROCESS = 2;
const ENVELOPE_WAIT_MS = 180_000;
const ENVELOPE_HARD_DEADLINE_MS = 600_000;

function createConcurrencyQueue(limit) {
  const waiting = [];
  let active = 0;
  const advance = () => {
    while (active < limit && waiting.length) {
      active++;
      waiting.shift()();
    }
  };
  return (signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason || new Error("Request aborted"));
        return;
      }
      const start = () => {
        signal?.removeEventListener("abort", onAbort);
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          active = Math.max(0, active - 1);
          advance();
        });
      };
      const onAbort = () => {
        const idx = waiting.indexOf(start);
        if (idx >= 0) waiting.splice(idx, 1);
        reject(signal?.reason || new Error("Request aborted"));
      };
      waiting.push(start);
      signal?.addEventListener("abort", onAbort, { once: true });
      advance();
    });
}

const acquireQueueSlot = createConcurrencyQueue(MAX_CONCURRENCY_PER_PROCESS);

function normalizeFreecodeBody(body, model) {
  const out = body && typeof body === "object" ? { ...body } : {};
  for (const key of Object.keys(out)) {
    if (key.startsWith("_")) delete out[key];
  }
  out.model = model || out.model || "free";
  out.stream = true;

  const rawMax = Number(out.max_tokens ?? out.max_completion_tokens);
  out.max_tokens = Number.isFinite(rawMax) && rawMax > 0
    ? Math.min(Math.floor(rawMax), MAX_OUTPUT_TOKENS)
    : MAX_OUTPUT_TOKENS;
  delete out.max_completion_tokens;

  // Strip cache_control blocks unsupported by Freecode's hosted Anthropic shim
  if (Array.isArray(out.system)) {
    const parts = out.system
      .map((item) => (typeof item === "string" ? item : item?.text || ""))
      .filter(Boolean);
    if (parts.length) out.system = parts.join("\n\n");
    else delete out.system;
  }
  if (Array.isArray(out.tools)) {
    out.tools = out.tools.map((t) => {
      if (!t || typeof t !== "object") return t;
      const { cache_control: _cc, ...rest } = t;
      return rest;
    });
    if (out.tools.length === 0) delete out.tools;
  }
  if (Array.isArray(out.messages)) {
    out.messages = out.messages.map((msg) => {
      if (!msg || !Array.isArray(msg.content)) return msg;
      return {
        ...msg,
        content: msg.content.map((block) => {
          if (!block || typeof block !== "object") return block;
          const { cache_control: _cc, ...rest } = block;
          return rest;
        }),
      };
    });
  }

  if (out.thinking?.type === "enabled") {
    if (out.max_tokens <= 2048) out.max_tokens = MAX_OUTPUT_TOKENS;
    if (out.thinking.budget_tokens >= out.max_tokens) {
      out.thinking = { ...out.thinking, budget_tokens: Math.max(1024, out.max_tokens - 1024) };
    }
    delete out.temperature;
    delete out.top_p;
  }
  return out;
}

export function formatFreecodeConversationId(seed = null) {
  const hex = seed
    ? crypto.createHash("sha256").update(String(seed)).digest("hex").slice(0, 32)
    : crypto.randomUUID().replace(/-/g, "");
  return `ses_freecode_chat_${hex}`;
}

/**
 * Unwrap Freecode `inference-progress` NDJSON envelope into a standard SSE Response.
 * Upstream sends `{"queued":bool}` lines followed by `{"status":N,"headers":[[k,v],...]}`,
 * then raw Anthropic SSE events or error JSON.
 */
export async function unwrapFreecodeEnvelope(res) {
  const ct = res.headers.get("content-type") || "";
  if (!ct.includes("inference-progress") || !res.body) return res;

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const enc = new TextEncoder();
  let buffer = "";
  let inner = null;

  const readUntilInner = (async () => {
    while (!inner) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof parsed?.status === "number") {
          inner = parsed;
          break;
        }
      }
    }
  })();

  let waitTimer;
  const winner = await Promise.race([
    readUntilInner.then(() => "inner"),
    new Promise((resolve) => {
      waitTimer = setTimeout(() => resolve("timeout"), ENVELOPE_WAIT_MS);
      waitTimer.unref?.();
    }),
  ]);
  clearTimeout(waitTimer);

  if (winner === "inner") {
    if (!inner) return new Response(buffer, { status: 502 });
    const headers = new Headers(inner.headers || []);
    const stream = new ReadableStream({
      start(controller) {
        if (buffer) controller.enqueue(enc.encode(buffer));
      },
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
    return new Response(stream, { status: inner.status, headers });
  }

  // Queued past 180s: emit SSE keepalive comments until inner frame arrives or 10m ceiling.
  const keepaliveStream = new ReadableStream({
    async start(controller) {
      const timer = setInterval(() => {
        try {
          controller.enqueue(enc.encode(": keepalive\n\n"));
        } catch {}
      }, 15_000);
      timer.unref?.();
      try {
        const gotInner = await Promise.race([
          readUntilInner.then(() => true),
          new Promise((resolve) => setTimeout(() => resolve(false), ENVELOPE_HARD_DEADLINE_MS).unref?.()),
        ]);
        clearInterval(timer);
        if (!gotInner) {
          reader.cancel().catch(() => {});
          controller.enqueue(
            enc.encode(`data: ${JSON.stringify({ type: "error", error: { type: "upstream_error", message: "Freecode queue timed out after 10 minutes" } })}\n\n`),
          );
          controller.close();
          return;
        }
        if (!inner) {
          controller.enqueue(
            enc.encode(`data: ${JSON.stringify({ type: "error", error: { type: "upstream_error", message: buffer || "Freecode envelope stream ended unexpectedly" } })}\n\n`),
          );
          controller.close();
          return;
        }
        if (inner.status >= 400) {
          let errText = buffer;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            errText += dec.decode(value, { stream: true });
          }
          controller.enqueue(
            enc.encode(`data: ${JSON.stringify({ type: "error", error: { type: "upstream_error", message: errText || `Freecode HTTP ${inner.status}`, code: inner.status } })}\n\n`),
          );
          controller.close();
          return;
        }
        if (buffer) controller.enqueue(enc.encode(buffer));
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          controller.enqueue(value);
        }
        controller.close();
      } catch (err) {
        clearInterval(timer);
        try {
          controller.error(err);
        } catch {}
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });

  return new Response(keepaliveStream, {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}

function wrapManagedStream(response, onDone) {
  if (!response?.body) {
    onDone();
    return response;
  }
  const reader = response.body.getReader();
  const enc = new TextEncoder();
  let keepalive = null;
  const resetKeepalive = (controller) => {
    clearTimeout(keepalive);
    keepalive = setTimeout(() => {
      try {
        controller.enqueue(enc.encode(": keepalive\n\n"));
      } catch {}
      resetKeepalive(controller);
    }, 20_000);
    keepalive.unref?.();
  };

  const managed = new ReadableStream({
    start(controller) {
      resetKeepalive(controller);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          clearTimeout(keepalive);
          onDone();
          controller.close();
        } else {
          resetKeepalive(controller);
          controller.enqueue(value);
        }
      } catch (err) {
        clearTimeout(keepalive);
        onDone();
        controller.error(err);
      }
    },
    cancel(reason) {
      clearTimeout(keepalive);
      onDone();
      return reader.cancel(reason).catch(() => {});
    },
  });

  return new Response(managed, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export class FreecodeExecutor extends BaseExecutor {
  constructor() {
    super("freecode", PROVIDERS.freecode || { id: "freecode", format: "claude", baseUrl: FREECODE_INFERENCE_URL });
  }

  buildUrl() {
    return FREECODE_INFERENCE_URL;
  }

  async execute({ model, body, credentials, signal, log, proxyOptions = null, providerSessionId = null }) {
    let activeCreds = credentials || {};
    const dpopPrivateJwk = activeCreds?.providerSpecificData?.dpopPrivateJwk;
    let accessToken = activeCreds?.accessToken || activeCreds?.apiKey || "";
    if (!accessToken || !dpopPrivateJwk) {
      throw new Error("Freecode connection is missing OAuth access token or DPoP private key. Please reconnect.");
    }

    const payload = normalizeFreecodeBody(body, model);
    const turn = crypto.randomUUID();
    const conversationId = formatFreecodeConversationId(providerSessionId || activeCreds?.connectionId);
    const conversationCreatedAt = String(Date.now());

    const releaseQueue = await acquireQueueSlot(signal);
    let turnTimer = null;
    let finished = false;
    let turnChain = Promise.resolve();

    const notifyTurn = (action) => {
      turnChain = turnChain.then(async () => {
        try {
          const r = await freecodeFetch(FREECODE_TURN_URL, {
            method: "POST",
            body: { turn, action },
            accessToken,
            dpopPrivateJwk,
            headers: { "x-freecode-surface": "desktop" },
            signal: AbortSignal.timeout(5000),
            proxyOptions,
          });
          await r.body?.cancel?.().catch(() => {});
        } catch {}
      });
      return turnChain;
    };

    const finish = () => {
      if (finished) return;
      finished = true;
      if (turnTimer) clearInterval(turnTimer);
      void notifyTurn("release");
      releaseQueue();
    };

    let response;
    let healedVersion = false;
    let rateRetries = 0;

    try {
      for (;;) {
        const ver = getFreecodeRuntimeVersion();
        response = await freecodeFetch(FREECODE_INFERENCE_URL, {
          method: "POST",
          body: payload,
          accessToken,
          dpopPrivateJwk,
          version: ver.clientVersion,
          signal,
          proxyOptions,
          headers: {
            accept: "application/json",
            "user-agent": `opencode/latest/${ver.engineVersion}/cli`,
            "x-freecode-surface": "desktop",
            "x-freecode-desktop-funded-catalog": "1",
            "x-freecode-conversation": conversationId,
            "x-freecode-conversation-created-at": conversationCreatedAt,
            "x-freecode-account-turn": turn,
            "x-freecode-ember-fallback-v1": "1",
            "x-freecode-ember-turn-id": `msg_${crypto.randomUUID()}`,
            "x-freecode-inference-progress": "1",
            "x-freecode-attention": "watching",
            "x-freecode-resumable": "1",
            "accept-encoding": "identity",
          },
        });

        response = await unwrapFreecodeEnvelope(response);
        if (response.ok) break;

        const errText = (await response.clone().text().catch(() => "")).slice(0, 4096);

        if (
          !healedVersion &&
          ((response.status === 409 && errText.includes("client_update_required")) ||
            (response.status === 403 && errText.includes("desktop_client_required")))
        ) {
          healedVersion = true;
          log?.info?.("FREECODE", "Refreshing desktop client version after gate response...");
          await response.body?.cancel?.().catch(() => {});
          await syncFreecodeVersion(proxyOptions);
          continue;
        }

        // Let 401 propagate to chatCore so refreshCredentials() + onCredentialsRefreshed persist rotated refresh tokens to DB.
        if (response.status === 401) {
          break;
        }

        if ([429, 529, 503].includes(response.status) && rateRetries < 3 && !/quota|exhausted|daily_limit/i.test(errText)) {
          const match = errText.match(/Try again in (\d+) seconds?/);
          const retryAfter = response.headers.get("retry-after");
          let secs = match ? Number(match[1]) : null;
          if (secs === null && retryAfter) {
            if (Number.isFinite(Number(retryAfter))) secs = Number(retryAfter);
            else {
              const ms = Date.parse(retryAfter);
              if (Number.isFinite(ms)) secs = Math.max(0, Math.ceil((ms - Date.now()) / 1000));
            }
          }
          if (secs === null && response.status !== 429) secs = 5 * (rateRetries + 1);
          if (secs !== null && secs <= 60) {
            rateRetries++;
            await response.body?.cancel?.().catch(() => {});
            const waitMs = (secs + 1) * 1000 + Math.random() * 5000 * rateRetries;
            const aborted = await new Promise((resolve) => {
              const t = setTimeout(() => resolve(false), waitMs);
              signal?.addEventListener("abort", () => {
                clearTimeout(t);
                resolve(true);
              }, { once: true });
            });
            if (aborted || signal?.aborted) {
              finish();
              throw new Error("Freecode request aborted during backoff");
            }
            continue;
          }
        }

        break;
      }
    } catch (err) {
      finish();
      throw err;
    }

    if (!response.ok) {
      finish();
      return { response, url: FREECODE_INFERENCE_URL, headers: {}, transformedBody: payload };
    }

    turnTimer = setInterval(() => void notifyTurn("renew"), 45_000);
    turnTimer.unref?.();

    return {
      response: wrapManagedStream(response, finish),
      url: FREECODE_INFERENCE_URL,
      headers: {},
      transformedBody: payload,
      responseFormat: "claude",
    };
  }

  parseError(response, bodyText) {
    const status = response?.status || 500;
    const now = Date.now();
    let message = "";
    let code = "";
    let resetsAtMs = null;

    if (bodyText) {
      try {
        const json = JSON.parse(bodyText);
        code = String(json?.code || json?.error?.code || json?.error?.type || "").trim();
        const rawMsg = json?.error?.message || json?.message || (typeof json?.error === "string" ? json.error : "");
        message = String(rawMsg || "").trim();

        const rawReset =
          json?.resetsAt ??
          json?.resetAt ??
          json?.resets_at ??
          json?.error?.resetsAt ??
          json?.error?.resetAt ??
          json?.error?.resets_at;
        if (typeof rawReset === "number" && Number.isFinite(rawReset) && rawReset > 0) {
          const ms = rawReset < 1e12 ? rawReset * 1000 : rawReset;
          if (ms > now) resetsAtMs = ms;
        } else if (typeof rawReset === "string" && rawReset.trim()) {
          const parsedMs = Date.parse(rawReset);
          if (Number.isFinite(parsedMs) && parsedMs > now) resetsAtMs = parsedMs;
        }

        if (!resetsAtMs) {
          const relSecs = Number(
            json?.retryAfter ??
              json?.retry_after ??
              json?.retry_after_seconds ??
              json?.resets_in_seconds ??
              json?.error?.retry_after_seconds ??
              json?.error?.resets_in_seconds,
          );
          if (Number.isFinite(relSecs) && relSecs > 0) {
            resetsAtMs = now + relSecs * 1000;
          }
        }
      } catch {
        // Non-JSON upstream error body
      }
    }

    if (!resetsAtMs) {
      const retryAfter = response?.headers?.get?.("retry-after");
      if (retryAfter) {
        const num = Number(retryAfter);
        if (Number.isFinite(num) && num > 0) {
          resetsAtMs = now + num * 1000;
        } else {
          const parsedMs = Date.parse(retryAfter);
          if (Number.isFinite(parsedMs) && parsedMs > now) resetsAtMs = parsedMs;
        }
      }
    }

    if (!message) {
      message = bodyText || `HTTP ${status}`;
    }
    if (code && !message.toLowerCase().includes(code.toLowerCase())) {
      message = `[${code}] ${message}`;
    }
    if (!resetsAtMs) {
      const match = message.match(/Try again in (\d+) seconds?/i);
      if (match) {
        const secs = Number(match[1]);
        if (Number.isFinite(secs) && secs > 0) resetsAtMs = now + secs * 1000;
      }
    }

    return {
      status,
      message,
      ...(resetsAtMs ? { resetsAtMs } : {}),
    };
  }

  async refreshCredentials(credentials, log, proxyOptions = null) {
    const updated = await refreshFreecodeToken(credentials?.refreshToken, credentials, log, proxyOptions);
    return updated?.accessToken ? updated : null;
  }

  async refreshToken(credentials, log, proxyOptions = null) {
    return this.refreshCredentials(credentials, log, proxyOptions);
  }
}

export default FreecodeExecutor;
