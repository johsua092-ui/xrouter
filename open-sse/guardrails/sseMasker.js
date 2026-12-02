/**
 * Streaming outbound masker with a hold window.
 *
 * A secret can straddle two SSE frames, so the tail of every frame is withheld
 * from the client until the next one arrives — a detector match then sees the
 * whole token before anything is emitted. At end of stream the window is flushed
 * through the same masker, so the last token is never left raw.
 */
import { detectorsFor, maskWithFindings, scanText, summarize } from "./engine.js";

const FENCE_FREE = true; // masking does not care about fences, only about token spans

function textSlots(obj) {
  const out = [];
  if (Array.isArray(obj?.choices)) {
    for (const c of obj.choices) {
      if (typeof c?.delta?.content === "string") out.push({ holder: c.delta, key: "content" });
      else if (typeof c?.message?.content === "string") out.push({ holder: c.message, key: "content" });
      else if (typeof c?.text === "string") out.push({ holder: c, key: "text" });
    }
  }
  if (obj?.delta && typeof obj.delta === "object" && typeof obj.delta.text === "string") {
    out.push({ holder: obj.delta, key: "text" });
  }
  if (typeof obj?.delta === "string" && typeof obj?.type === "string" && obj.type.startsWith("response.")) {
    out.push({ holder: obj, key: "delta" });
  }
  if (Array.isArray(obj?.candidates)) {
    for (const c of obj.candidates) {
      const parts = c?.content?.parts;
      if (!Array.isArray(parts)) continue;
      for (const p of parts) if (typeof p?.text === "string") out.push({ holder: p, key: "text" });
    }
  }
  return out;
}

function isTerminal(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (obj.type === "message_stop" || obj.type === "response.completed" || obj.type === "response.output_text.done" || obj.type === "content_block_stop") return true;
  if (Array.isArray(obj.choices) && obj.choices.some((c) => c?.finish_reason)) return true;
  if (Array.isArray(obj.candidates) && obj.candidates.some((c) => c?.finishReason)) return true;
  return false;
}

export function createGuardrailMasker(plan, { onFinding } = {}) {
  const detectors = detectorsFor(plan);
  const hold = Math.min(512, Math.max(0, plan?.holdChars ?? 64));
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let raw = "";
  let held = "";
  let template = null;
  let totalHits = 0;

  const drain = (flush) => {
    if (!held) return "";
    const buf = held;
    const cut = flush ? buf.length : Math.max(0, buf.length - hold);
    if (cut <= 0) return "";
    held = buf.slice(cut);
    const head = buf.slice(0, cut);
    const findings = scanText(head, detectors);
    if (findings.length) {
      totalHits += findings.length;
      onFinding?.(summarize(findings), plan?.scope);
    }
    return maskWithFindings(head, findings);
  };

  const serialize = (lines, obj) => {
    const head = lines.length ? `${lines.join("\n")}\n` : "";
    return `${head}data: ${JSON.stringify(obj)}\n\n`;
  };

  const trailingFrame = (text) => {
    if (!template || !text) return "";
    const clone = JSON.parse(JSON.stringify(template.obj));
    const slots = textSlots(clone);
    if (!slots.length) return "";
    slots[0].holder[slots[0].key] = text;
    return serialize(template.lines, clone);
  };

  const handleEvent = (event) => {
    if (!event.trim()) return "";
    const lines = event.split(/\r?\n/);
    const dataIdx = lines.findIndex((l) => l.startsWith("data:"));
    if (dataIdx === -1) return `${event}\n\n`;
    const payload = lines[dataIdx].slice(5).trim();
    const otherLines = lines.filter((_, i) => i !== dataIdx);

    if (payload === "[DONE]") {
      const tail = drain(true);
      return tail ? `${trailingFrame(tail)}${event}\n\n` : `${event}\n\n`;
    }

    let obj;
    try {
      obj = JSON.parse(payload);
    } catch {
      return `${event}\n\n`;
    }

    const slots = textSlots(obj);
    if (!slots.length) {
      const tail = isTerminal(obj) ? drain(true) : "";
      const extra = tail ? trailingFrame(tail) : "";
      return `${extra}${serialize(otherLines, obj)}`;
    }

    template = { obj: JSON.parse(payload), lines: otherLines };

    const slot = slots[0];
    held += slot.holder[slot.key];
    const emitted = drain(isTerminal(obj));
    slot.holder[slot.key] = emitted;
    // A frame whose only payload was withheld by the hold window carries nothing
    // for the client. Drop it instead of shipping an empty delta every few bytes.
    if (!emitted && !isTerminal(obj) && slots.length === 1) return "";
    return serialize(otherLines, obj);
  };

  const stream = new TransformStream({
    transform(chunk, controller) {
      raw += decoder.decode(chunk, { stream: true });
      const events = raw.split(/\r?\n\r?\n/);
      raw = events.pop() ?? "";
      let out = "";
      for (const ev of events) out += handleEvent(ev);
      if (out) controller.enqueue(encoder.encode(out));
    },
    flush(controller) {
      raw += decoder.decode();
      let out = "";
      if (raw.trim()) out += handleEvent(raw);
      raw = "";
      out += trailingFrame(drain(true));
      if (out) controller.enqueue(encoder.encode(out));
    },
  });

  return { stream, stats: () => ({ hits: totalHits }) };
}

/** Non-streaming equivalent: mask the whole completion body text. */
export function maskCompletionText(text, plan) {
  if (typeof text !== "string" || !text) return text;
  const detectors = detectorsFor(plan);
  if (!detectors.length) return text;
  const findings = scanText(text, detectors);
  if (!findings.length) return text;
  return maskWithFindings(text, findings);
}

export { FENCE_FREE };
