import opencodeRegistry from "open-sse/providers/registry/opencode.js";
import { normalizeNousFreeModels } from "open-sse/services/nous.js";

// Free OpenCode models that don't use the "-free" id suffix. big-pickle answers
// 200 on the free tier (verified 2026-10-15); union-alpha is a curated free id
// in the provider registry ("Union Alpha Free").
const KNOWN_FREE_OPENCODE_MODELS = ["big-pickle", "union-alpha"];

// Upstream returns "Model is unavailable" for this id (2026-09-02) - re-enable when fixed
const DEAD_FREE_OPENCODE_MODELS = new Set([
  "deepseek-v4-flash-free",
  "step-5-preview-free",
  "muse-spark-1.3-contributor-free",
  "muse-spark-1.2-contributor-free",
  "ll-alpha-free",
]);

// tolerant id reader: falls back to `name` when upstream changes its schema
function opencodeModelId(m) {
  const raw = typeof m?.id === "string" && m.id ? m.id : (typeof m?.name === "string" ? m.name : "");
  return raw.trim();
}

// A free OpenCode model carries a free suffix (any reasonable separator) or is
// explicitly known; dead ids are always dropped.
// Exported: the panel groups its chips with the same rule the filter used, so
// a model cannot be shown under one heading and counted under the other.
export function isFreeOpencodeModel(m) {
  const id = opencodeModelId(m);
  if (!id || DEAD_FREE_OPENCODE_MODELS.has(id)) return false;
  const lower = id.toLowerCase();
  return (
    lower.endsWith("-free") ||
    lower.endsWith(":free") ||
    lower.endsWith(" free") ||
    KNOWN_FREE_OPENCODE_MODELS.includes(id) ||
    KNOWN_FREE_OPENCODE_MODELS.some((known) => known.toLowerCase() === lower)
  );
}

// Built-in fallback suggestions per filter type, used when the live upstream
// catalogue is unreachable. Single-sourced from the provider registry.
export const FALLBACK_SUGGESTIONS = {
  "freepi": [
    { id: "particle", name: "Particle-1", isFree: true },
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", isFree: false },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash", isFree: false },
    { id: "gpt-oss-20b", name: "GPT-OSS 20B", isFree: false },
    { id: "hy4-flash", name: "Hy4 Flash", isFree: false },
    { id: "ling-3.1-flash", name: "Ling 3.1 Flash", isFree: false },
    { id: "qwen3.7-flash", name: "Qwen 3.7 Flash", isFree: false },
    { id: "solar-mini-4", name: "Solar Mini 4", isFree: false },
  ],
  "opencode-free": (opencodeRegistry.models || [])
    .filter((m) => typeof m?.id === "string" && m.id)
    .map((m) => ({ id: m.id, name: m.name || m.id, isFree: isFreeOpencodeModel(m) }))
    .sort((a, b) => Number(b.isFree) - Number(a.isFree) || a.id.localeCompare(b.id)),
};

/**
 * The free subset of a catalogue produced by FILTERS. Payers of a free-tier
 * provider that list the whole catalogue need this: the paid ids are real
 * upstream but they answer 401 without a key, so advertising them as free-tier
 * options only produces failures.
 * @param {Array<{ isFree?: boolean }>} list
 * @returns {Array<{ isFree?: boolean }>}
 */
export const onlyFree = (list) => (Array.isArray(list) ? list.filter((m) => m?.isFree === true) : []);

export const FILTERS = {
  "openrouter-free": (models) =>
    (Array.isArray(models) ? models : [])
      .map((m) => {
        const isFree =
          (m.pricing?.prompt === "0" && m.pricing?.completion === "0") ||
          String(m.id || "").toLowerCase().endsWith(":free") ||
          String(m.id || "").toLowerCase().includes("/free");
        return {
          id: m.id,
          name: m.name || m.id,
          contextLength: m.context_length,
          isFree: Boolean(isFree),
        };
      })
      .sort((a, b) => Number(b.isFree) - Number(a.isFree) || (b.contextLength || 0) - (a.contextLength || 0)),

  // Whole catalogue, not just the free tier: the provider panel shows every id
  // and separates the groups itself. `isFree` rides along so that grouping is
  // decided by the same rule the free-only consumers below rely on.
  "opencode-free": (models) =>
    (Array.isArray(models) ? models : [])
      .map((m) => ({ id: opencodeModelId(m), name: opencodeModelId(m) }))
      .filter((m) => m.id)
      .map((m) => ({ ...m, isFree: isFreeOpencodeModel(m) }))
      .sort((a, b) => Number(b.isFree) - Number(a.isFree) || a.id.localeCompare(b.id)),

  // Generic OpenAI-compatible catalogue ({ data: [{ id, ... }] }) - accept any
  // string id so unknown-type fetchers fail open instead of 400ing.
  "openai": (models) =>
    (Array.isArray(models) ? models : [])
      .filter((m) => typeof m?.id === "string" && m.id.trim() !== "")
      .map((m) => {
        const idLower = String(m.id).toLowerCase();
        const isFree =
          m.isFree === true ||
          idLower.includes("-free") ||
          idLower.includes(":free") ||
          idLower.includes("/free") ||
          (m.pricing?.prompt === "0" && m.pricing?.completion === "0");
        return {
          id: m.id,
          name: m.name || m.id,
          contextLength: m.context_length || m.contextLength,
          isFree: Boolean(isFree),
        };
      })
      .sort((a, b) => Number(b.isFree) - Number(a.isFree) || a.id.localeCompare(b.id)),

  // Go subscription catalogue - every /models id is selectable; the endpoint lane
  // per model is resolved by the family regex (see open-sse/providers/models/helpers.js)
  "opencode-go": (models) =>
    (Array.isArray(models) ? models : [])
      .filter((m) => typeof m?.id === "string")
      .map((m) => ({ id: m.id, name: m.id })),

  // MiniMax Code (mcode) live catalog: {providers:[{providerId:"minimax",
  // config:{models:{<id>:{name, limit, modalities, thinking_config}}}}]} —
  // arrives wrapped in a single-element array (see route normalization).
  "minimax-code": (raw) => {
    const env = Array.isArray(raw) ? raw[0] : raw;
    const p = (Array.isArray(env?.providers) ? env.providers : []).find((x) => x?.providerId === "minimax");
    const ms = p?.config?.models;
    if (!ms || typeof ms !== "object") return [];
    return Object.entries(ms)
      .filter(([id, m]) => typeof id === "string" && id.trim() !== "" && m && typeof m === "object")
      .map(([id, m]) => ({
        id,
        name: m?.name || id,
        contextLength: Number(m?.limit?.context) || undefined,
        isFree: true,
      }))
      .sort((a, b) => (b.contextLength || 0) - (a.contextLength || 0));
  },

  "airforce-free": (models) =>
    (Array.isArray(models) ? models : [])
      .filter((m) => m && m.supports_chat === true && (!m.media_type || m.media_type === "chat" || m.media_type === "text"))
      .map((m) => {
        const isFree = m.tier === "free" || String(m.id || "").endsWith(":free") || String(m.id || "").includes("free");
        return {
          id: m.id,
          name: m.name || m.id,
          contextLength: m.context_length,
          isFree: Boolean(isFree),
        };
      })
      .sort((a, b) => Number(b.isFree) - Number(a.isFree) || String(a.id).localeCompare(String(b.id))),

  "nous-free": (models) => {
    const list = normalizeNousFreeModels(models);
    return (Array.isArray(list) ? list : []).map((m) => ({
      ...m,
      isFree: m.isFree !== undefined ? m.isFree : true,
    }));
  },

  "freepi": (models) =>
    (Array.isArray(models) ? models : [])
      .filter((m) => typeof m?.id === "string" && m.id.trim() !== "" && m.unavailable !== true)
      .map((m) => ({
        id: m.id,
        name: m.display_name || m.name || m.id,
        ...(Number.isFinite(Number(m.context_window)) && Number(m.context_window) > 0
          ? { contextLength: Number(m.context_window) }
          : {}),
        isFree: Boolean(m.free),
      }))
      .sort((a, b) => Number(b.isFree) - Number(a.isFree) || String(a.id).localeCompare(String(b.id))),
};

// ---------------------------------------------------------------------------
// Server-side live catalog
// ---------------------------------------------------------------------------
// The registry keeps a curated fallback, but a free tier's catalogue changes
// weekly. Clients that read /v1/models or the model picker only see the static
// registry table, so they would stay frozen on whatever the build captured.
// Reusing the same filters keeps one source of truth for "what counts as a
// free model". Results are cached per fetcher for 10 minutes so a hot endpoint
// is not re-hit on every request.

import { fetch as undiciFetch } from "undici";

const LIVE_CACHE_TTL_MS = 10 * 60 * 1000;
const LIVE_TIMEOUT_MS = 1500;
const liveCache = new Map(); // `${url}\0${type}` -> { data, expiresAt }
const liveInflight = new Map(); // `${url}\0${type}` -> Promise<Array>

/**
 * Fetch and filter a provider's live model list.
 * Returns the curated fallback when upstream fails or returns nothing usable,
 * so the catalogue never shrinks below what the registry promises.
 * @param {{ url?: string, type?: string }} fetcher
 * @returns {Promise<Array<{ id: string, name: string }>>}
 */
// Hard ceiling for the whole lookup: the fetch above carries its own abort
// signal, but anything else in the chain (a stalled event loop, a promise
// that never settles) must not hold the route open forever. Late results are
// discarded instead of cached, so the next request retries clean.
const SERVER_CEILING_MS = 1800;

export async function fetchSuggestedModelsServer(fetcher) {
  if (!fetcher?.url || !fetcher?.type) return [];
  const filter = FILTERS[fetcher.type];
  if (!filter) return [];

  const key = `${fetcher.url}\0${fetcher.type}`;
  const hit = liveCache.get(key);
  if (hit && Date.now() < hit.expiresAt) return hit.data;

  const existing = liveInflight.get(key);
  if (existing) return existing;

  const fallback = FALLBACK_SUGGESTIONS[fetcher.type] ?? [];
  const lookup = (async () => {
    let data = [];
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 600);
      const res = await undiciFetch(fetcher.url, { signal: controller.signal });
      clearTimeout(timeoutId);
      if (res.ok) {
        const json = await res.json();
        const raw = json?.data ?? json?.models ?? json;
        data = filter(Array.isArray(raw) ? raw : []);
      }
    } catch {
      // Offline, timed out, or malformed - the fallback below keeps the list useful.
    }
    if (data.length === 0) data = fallback;
    liveCache.set(key, { data, expiresAt: Date.now() + LIVE_CACHE_TTL_MS });
    return data;
  })();

  let timer;
  const ceiling = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), SERVER_CEILING_MS);
    if (typeof timer.unref === "function") timer.unref();
  });
  const tracked = Promise.race([lookup, ceiling]).finally(() => {
    clearTimeout(timer);
    if (liveInflight.get(key) === tracked) liveInflight.delete(key);
  });
  liveInflight.set(key, tracked);
  return tracked;
}

/**
 * Stale-while-revalidate reader for interactive UI routes (/api/models).
 * Returns cached or fallback models immediately without blocking on live HTTP,
 * and triggers a single deduplicated background refresh when stale or cold.
 */
export function getSuggestedModelsNonBlocking(fetcher) {
  if (!fetcher?.url || !fetcher?.type) return [];
  if (!FILTERS[fetcher.type]) return [];

  const key = `${fetcher.url}\0${fetcher.type}`;
  const hit = liveCache.get(key);
  if (hit && Date.now() < hit.expiresAt) return hit.data;

  // Trigger background refresh once without blocking the caller or booting eagerly.
  fetchSuggestedModelsServer(fetcher).catch(() => {});
  return hit?.data ?? FALLBACK_SUGGESTIONS[fetcher.type] ?? [];
}
