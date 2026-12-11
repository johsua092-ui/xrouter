import { Buffer } from "node:buffer";
import { decodePcmAudio, MAX_AUDIO_SECONDS } from "./codexSttAudio.js";

// Gemini Live API realtime STT transport.
//
// The REST generateContent path (sttCore.transcribeGemini) only transcribes
// whole files inline. The Live API's `:bidiGenerateContent` WebSocket is the
// streaming counterpart: audio goes up as realtimeInput.audio and the
// server pushes incremental `serverContent.inputTranscription` events back.
// This module owns the socket lifecycle only — envelope/response shaping
// stays in sttCore so the engine's single STT exit shape is preserved.
//
// Marker contract: dispatched from sttCore's format-switch when the model
// entry carries `transport: "gemini-live"` (registry) or the caller passes a
// transport string (custom models). Never keyed on a hardcoded model id here.

const SETUP_TIMEOUT_MS = 10_000;  // open → setupComplete
const TURN_TIMEOUT_MS = 60_000;   // audio streamed → turnComplete
const MAX_TIMEOUT_MS = 300_000;   // clamp ceiling for client-supplied lifecycle knobs
const CHUNK_BYTES = 16_384;       // ~0.5s of 16-bit 16kHz mono PCM
const SAMPLE_RATE = 16_000;
const PCM_MIME = `audio/pcm;rate=${SAMPLE_RATE}`;

class GeminiLiveError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "GeminiLiveError";
    this.status = status || 502;
  }
}

function toLiveWsUrl(baseUrl, token) {
  const url = new URL(baseUrl);
  url.protocol = "wss:";
  url.pathname = "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
  url.search = "";
  url.searchParams.set("key", token);
  return url.href;
}

function bindSocket(ws, { onOpen, onMessage, onError, onClose }) {
  if (typeof ws.addEventListener === "function") {
    ws.addEventListener("open", onOpen);
    ws.addEventListener("message", onMessage);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onClose);
    return;
  }
  ws.onopen = onOpen;
  ws.onmessage = onMessage;
  ws.onerror = onError;
  ws.onclose = onClose;
}

function parseFrame(data) {
  try {
    return JSON.parse(typeof data === "string" ? data : String(data));
  } catch {
    return null;
  }
}

function firstStringField(formData, key) {
  const v = typeof formData?.get === "function" ? formData.get(key) : null;
  return typeof v === "string" && v.trim() ? v.trim() : "";
}

function firstNumberField(formData, key, fallback) {
  const n = Number(firstStringField(formData, key));
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_TIMEOUT_MS) : fallback;
}

export async function transcribeGeminiLive({ cfg, file, model, token, formData, mimeType, signal }) {
  const WS = globalThis.WebSocket;
  if (!WS) throw new GeminiLiveError("Gemini Live transport needs global WebSocket (Node >= 22)", 502);

  if (!file.size) throw new GeminiLiveError("Empty audio file", 400);
  const rawPcm = mimeType?.replace(/\s/g, "").toLowerCase() === PCM_MIME;
  if (rawPcm && (file.size % 2 || file.size > MAX_AUDIO_SECONDS * SAMPLE_RATE * 2)) {
    throw new GeminiLiveError("Invalid PCM audio length", 400);
  }
  const buf = rawPcm
    ? Buffer.from(await file.arrayBuffer())
    : await decodePcmAudio(file, signal, SAMPLE_RATE);

  const instruction = firstStringField(formData, "prompt") || "Transcribe the spoken audio verbatim.";
  const language = firstStringField(formData, "language");
  const setupTimeoutMs = firstNumberField(formData, "setup_timeout_ms", SETUP_TIMEOUT_MS);
  const turnTimeoutMs = firstNumberField(formData, "turn_timeout_ms", TURN_TIMEOUT_MS);
  const instructionOverride = firstStringField(formData, "system_instruction");
  const systemText = instructionOverride
    || (language ? `${instruction} Language: ${language}.` : instruction);
  const wsUrl = toLiveWsUrl(cfg.baseUrl, token);
  const transcriptionOnly = model.startsWith("gemini-3.5-transcribe-live");

  return await new Promise((resolve, reject) => {
    let text = "";
    const chunks = [];
    let settled = false;
    let timer = null;
    let ws = null;
    let setupComplete = false;

    const arm = (ms, message) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => fail(new GeminiLiveError(message, 504)), ms);
    };
    const shutdown = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      signal?.removeEventListener("abort", onAbort);
      if (!ws) return;
      try {
        if (ws.readyState === WS.OPEN || ws.readyState === WS.CONNECTING) ws.close(1000);
      } catch { /* socket already dead — outcome is already settled */ }
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      shutdown();
      resolve({ text, chunks });
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      shutdown();
      reject(err);
    };
    const onAbort = () => fail(new GeminiLiveError("Transcription cancelled", 504));
    const send = (frame) => {
      if (ws.readyState !== WS.OPEN) return false;
      try {
        ws.send(JSON.stringify(frame));
      } catch {
        return false;
      }
      return true;
    };

    const streamAudio = () => {
      for (let off = 0; off < buf.length; off += CHUNK_BYTES) {
        const mediaChunk = buf.subarray(off, off + CHUNK_BYTES).toString("base64");
        if (!send({ realtimeInput: { audio: { mimeType: PCM_MIME, data: mediaChunk } } })) {
          fail(new GeminiLiveError("Gemini Live socket closed while streaming audio", 502));
          return;
        }
      }
      if (!send({ realtimeInput: { audioStreamEnd: true } })) {
        fail(new GeminiLiveError("Gemini Live socket closed before audio ended", 502));
      }
    };

    const open = () => {
      try {
        ws = new WS(wsUrl);
      } catch {
        fail(new GeminiLiveError("Gemini Live websocket connection failed", 502));
        return;
      }
      bindSocket(ws, {
        onOpen: () => {
          if (settled) return;
          if (!send({
            setup: {
              model: `models/${model}`,
              generationConfig: { responseModalities: [transcriptionOnly ? "TEXT" : "AUDIO"] },
              inputAudioTranscription: {},
              ...(!transcriptionOnly && { systemInstruction: { parts: [{ text: systemText }] } }),
            },
          })) fail(new GeminiLiveError("Gemini Live setup could not be sent", 502));
        },
        onMessage: (ev) => {
          if (settled) return;
          const frame = parseFrame(ev?.data);
          if (!frame) return;

          if (frame.error) {
            const e = frame.error;
            fail(new GeminiLiveError(`Gemini Live error${e.status ? ` (${e.status})` : ""}: ${e.message || "unknown"}`, 502));
            return;
          }
          if (frame.setupComplete && !setupComplete) {
            setupComplete = true;
            arm(turnTimeoutMs, "Gemini Live transcription timed out");
            streamAudio();
            return;
          }

          const sc = frame.serverContent;
          if (!setupComplete || !sc) return;

          const delta = typeof sc.inputTranscription?.text === "string" ? sc.inputTranscription.text : "";
          if (delta.trim()) {
            text += delta;
            chunks.push(delta);
          }

          if (sc.turnComplete) succeed();
        },
        onError: () => {
          fail(new GeminiLiveError("Gemini Live websocket connection failed", 502));
        },
        onClose: (ev) => {
          if (settled) return;
          if (ev?.code === 1000 && text.trim()) succeed();
          else fail(new GeminiLiveError(`Gemini Live socket closed before completion${ev?.code ? ` (code ${ev.code})` : ""}`, 502));
        },
      });
    };

    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    arm(setupTimeoutMs, "Gemini Live timed out waiting for setupComplete");
    open();
  });
}
