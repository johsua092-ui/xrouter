// Normalize image payloads into a MIME type the upstream will actually accept.
//
// Some providers hard-reject anything outside a tiny allowlist. JetBrains AI is
// the loud one: `400 You uploaded an unsupported image. Please make sure your
// image has of one the following formats: ['png', 'jpeg', 'gif', 'webp']`, and
// for a data URI whose MIME is not `image/*` at all it answers
// `400 Invalid MIME type. Only image types are supported.`
//
// Clients send AVIF/TIFF/BMP/HEIC, or base64 with a wrong/absent MIME. Those
// bytes are fine images — they just need re-encoding before dispatch. Runs on
// the SOURCE body (before translation), same as the image prefetch concern.
import { FORMATS } from "../formats.js";
import { parseDataUri, fetchImageAsBase64 } from "./image.js";
import { MAX_IMAGE_BYTES } from "../../config/mediaConfig.js";

// The four types JetBrains lists in its rejection message.
const ALLOWED = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

// Providers with a hard image allowlist. Extend as more upstreams get found.
export const STRICT_IMAGE_PROVIDERS = new Set(["jetbrains"]);

// Magic-byte sniff for formats the shared detector does not know (avif/tiff).
function sniffMime(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return "image/gif";
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
      && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return "image/webp";
  if (buf[0] === 0x42 && buf[1] === 0x4d) return "image/bmp";
  // ISO-BMFF: size(4) "ftyp" brand(4) — avif/avis/heic/mif1
  if (buf.slice(4, 8).toString("latin1") === "ftyp") {
    const brand = buf.slice(8, 12).toString("latin1");
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (brand === "heic" || brand === "heix" || brand === "mif1") return "image/heic";
  }
  // TIFF: II*\0 (little) or MM\0* (big)
  if ((buf[0] === 0x49 && buf[1] === 0x49 && buf[2] === 0x2a) ||
      (buf[0] === 0x4d && buf[1] === 0x4d && buf[2] === 0x00 && buf[3] === 0x2a)) return "image/tiff";
  return null;
}

// Re-encode to a format in ALLOWED. PNG keeps transparency, JPEG keeps photos small.
async function reencode(buf) {
  const { default: sharp } = await import("sharp");
  const img = sharp(buf, { failOn: "none" });
  const meta = await img.metadata();
  if (!meta || !meta.width) return null;
  if (meta.hasAlpha) {
    return { mime: "image/png", data: await sharp(buf, { failOn: "none" }).png().toBuffer() };
  }
  return { mime: "image/jpeg", data: await sharp(buf, { failOn: "none" }).jpeg({ quality: 88 }).toBuffer() };
}

/**
 * Normalize one image reference ({ get, set }) in place.
 * @returns {Promise<boolean>} true when the payload was rewritten
 */
async function normalizeRef(ref) {
  const url = ref.get();
  if (typeof url !== "string" || !url) return false;

  let buf = null;
  let declared = null;
  const parsed = parseDataUri(url);
  if (parsed) {
    declared = String(parsed.mimeType || "").toLowerCase();
    try { buf = Buffer.from(parsed.base64, "base64"); } catch { return false; }
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) return false;
  } else if (url.startsWith("http://") || url.startsWith("https://")) {
    // Pull it in (SSRF-guarded, size-capped) so the MIME can be verified instead
    // of trusting the upstream's own fetch/redirect.
    const fetched = await fetchImageAsBase64(url);
    if (!fetched) return false;
    const p = parseDataUri(fetched.url);
    if (!p) return false;
    declared = String(p.mimeType || "").toLowerCase();
    buf = Buffer.from(p.base64, "base64");
  } else {
    return false;
  }

  const real = sniffMime(buf) || declared;
  // Bytes already in an accepted format: only fix a lying/absent MIME header.
  if (real && ALLOWED.has(real)) {
    if (declared === real) return false;
    ref.set(`data:${real};base64,${buf.toString("base64")}`);
    return true;
  }

  let out = null;
  try { out = await reencode(buf); } catch { return false; }
  if (!out) return false;
  ref.set(`data:${out.mime};base64,${out.data.toString("base64")}`);
  return true;
}

// Collect {get,set} accessors for every image in a source body.
function collectRefs(body, sourceFormat) {
  const refs = [];

  const pushOpenAI = (messages) => {
    for (const msg of messages || []) {
      if (!Array.isArray(msg?.content)) continue;
      for (const part of msg.content) {
        if (part?.type === "image_url") {
          const u = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
          refs.push({
            get: () => u,
            set: (v) => {
              if (typeof part.image_url === "string") part.image_url = v;
              else part.image_url = { ...(part.image_url || {}), url: v };
            },
          });
        } else if (part?.type === "image" && part?.image_url) {
          // legacy {type:"image", image_url:"..."} shape
          refs.push({ get: () => part.image_url, set: (v) => { part.image_url = v; } });
        }
      }
    }
  };

  const pushResponses = (input) => {
    for (const item of input || []) {
      if (!Array.isArray(item?.content)) continue;
      for (const part of item.content) {
        if (part?.type !== "input_image") continue;
        const u = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
        refs.push({
          get: () => u,
          set: (v) => { part.image_url = typeof part.image_url === "string" || !part.image_url ? v : { ...part.image_url, url: v }; },
        });
      }
    }
  };

  const pushClaude = (messages) => {
    for (const msg of messages || []) {
      if (!Array.isArray(msg?.content)) continue;
      for (const block of msg.content) {
        if (block?.type !== "image" || !block.source) continue;
        const src = block.source;
        if (src.type === "base64" && src.data) {
          refs.push({
            get: () => `data:${src.media_type || "application/octet-stream"};base64,${src.data}`,
            set: (v) => {
              const p = parseDataUri(v);
              if (!p) return;
              block.source = { type: "base64", media_type: p.mimeType, data: p.base64 };
            },
          });
        } else if (src.type === "url" && src.url) {
          refs.push({
            get: () => src.url,
            set: (v) => {
              const p = parseDataUri(v);
              block.source = p ? { type: "base64", media_type: p.mimeType, data: p.base64 } : { type: "url", url: v };
            },
          });
        }
      }
    }
  };

  switch (sourceFormat) {
    case FORMATS.OPENAI_RESPONSES:
      pushResponses(body.input);
      break;
    case FORMATS.CLAUDE:
      pushClaude(body.messages);
      break;
    case FORMATS.GEMINI:
    case FORMATS.GEMINI_CLI:
    case FORMATS.VERTEX:
      for (const c of body.contents || []) {
        for (const p of c.parts || []) {
          const inline = p?.inlineData || p?.inline_data;
          if (!inline?.data) continue;
          refs.push({
            get: () => `data:${inline.mimeType || inline.mime_type || "application/octet-stream"};base64,${inline.data}`,
            set: (v) => {
              const d = parseDataUri(v);
              if (!d) return;
              const mimeKey = p.inlineData ? "mimeType" : "mime_type";
              inline[mimeKey] = d.mimeType;
              inline.data = d.base64;
            },
          });
        }
      }
      break;
    default:
      pushOpenAI(body.messages);
      pushResponses(body.input);
  }
  return refs;
}

/**
 * Rewrite unsupported image payloads into a format the provider accepts.
 * Fail-open: any per-image error leaves that image untouched.
 *
 * @param {object} body - request body in source format (mutated in place)
 * @param {string} sourceFormat
 * @param {string} targetFormat
 * @param {string} provider
 * @returns {Promise<number>} number of images rewritten
 */
export async function normalizeImageFormats(body, sourceFormat, targetFormat, provider) {
  if (!body || !STRICT_IMAGE_PROVIDERS.has(provider)) return 0;
  let changed = 0;
  for (const ref of collectRefs(body, sourceFormat)) {
    try {
      if (await normalizeRef(ref)) changed++;
    } catch { /* fail-open per image */ }
  }
  return changed;
}
