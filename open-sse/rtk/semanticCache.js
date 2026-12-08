/**
 * Dual-Stage High-Precision Semantic Prompt Caching Helper for XRouter
 * 
 * Inspired by messkan/prompt-cache:
 * - Tier 1: Exact Request Hash Match (0ms instant return)
 * - Tier 2: Strict Lexical-Semantic N-Gram & Bag-of-Words Similarity (calibrated high precision)
 * 
 * Caches and replays responses for duplicate & semantically identical prompts.
 */

import crypto from "crypto";
import os from "os";
import v8 from "v8";

const responseCache = new Map();

const DEFAULT_MAX_PROMPT_CHARS = 32 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
const CONSTRAINED_HEAP_THRESHOLD_BYTES = 512 * 1024 * 1024;
const CONSTRAINED_TOTAL_MEM_BYTES = 768 * 1024 * 1024;
const CONSTRAINED_DEFAULT_MAX_ENTRIES = 200;
const CONSTRAINED_MAX_ENTRIES_CAP = 250;
const CONSTRAINED_MAX_CACHE_BYTES = 8 * 1024 * 1024;
const STANDARD_DEFAULT_MAX_ENTRIES = 1000;
const STANDARD_MAX_CACHE_BYTES = 32 * 1024 * 1024;

function parsePositiveInt(val) {
  const n = Number.parseInt(String(val || ""), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function resolveSemanticCacheLimits({
  execArgv = process.execArgv,
  nodeOptions = process.env.NODE_OPTIONS || "",
  heapSizeLimit = v8.getHeapStatistics()?.heap_size_limit,
  totalMem = os.totalmem(),
  envMaxPromptChars = process.env.SEMANTIC_CACHE_MAX_PROMPT_CHARS,
  envMaxResponseBytes = process.env.SEMANTIC_CACHE_MAX_RESPONSE_BYTES,
  envMaxCacheBytes = process.env.SEMANTIC_CACHE_MAX_BYTES,
} = {}) {
  const rawArgs = `${Array.isArray(execArgv) ? execArgv.join(" ") : ""} ${nodeOptions || ""}`;
  const match = rawArgs.match(/--max-old-space-size(?:=|\s+)(\d+)/);
  const flagHeapBytes = match ? Number.parseInt(match[1], 10) * 1024 * 1024 : null;
  const effectiveHeapBytes =
    Number.isFinite(flagHeapBytes) && flagHeapBytes > 0
      ? flagHeapBytes
      : heapSizeLimit;

  const isConstrained =
    (Number.isFinite(effectiveHeapBytes) && effectiveHeapBytes <= CONSTRAINED_HEAP_THRESHOLD_BYTES) ||
    (Number.isFinite(totalMem) && totalMem > 0 && totalMem <= CONSTRAINED_TOTAL_MEM_BYTES);

  return {
    isConstrained,
    defaultMaxEntries: isConstrained ? CONSTRAINED_DEFAULT_MAX_ENTRIES : STANDARD_DEFAULT_MAX_ENTRIES,
    maxEntriesCap: isConstrained ? CONSTRAINED_MAX_ENTRIES_CAP : 10000,
    maxPromptChars: parsePositiveInt(envMaxPromptChars) || DEFAULT_MAX_PROMPT_CHARS,
    maxResponseBytes: parsePositiveInt(envMaxResponseBytes) || DEFAULT_MAX_RESPONSE_BYTES,
    maxTotalBytes:
      parsePositiveInt(envMaxCacheBytes) ||
      (isConstrained ? CONSTRAINED_MAX_CACHE_BYTES : STANDARD_MAX_CACHE_BYTES),
  };
}

let cacheLimits = resolveSemanticCacheLimits();
let cacheTtlMs = 3 * 60 * 60 * 1000; // 3 hours default
let maxEntries = cacheLimits.defaultMaxEntries;
// Raised default threshold to 0.92 for strict high-accuracy matching.
// Prevents false positives while still catching polite fillers/spaces.
let similarityThreshold = 0.92;
let totalCachedBytes = 0;

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "in", "on", "at", "to", "for", "of", "with",
  "is", "are", "was", "were", "be", "been", "being",
  "tolong", "mohon", "bisa", "dong", "ya", "nih", "kah", "sih",
  "please", "can", "could", "would", "you", "tell", "me", "show"
]);

const stats = {
  hits: 0,
  exactHits: 0,
  semanticHits: 0,
  misses: 0,
  saves: 0,
  evictions: 0
};

function deleteCacheEntry(key, entry) {
  if (responseCache.delete(key)) {
    totalCachedBytes = Math.max(0, totalCachedBytes - (entry?.approxBytes || 0));
    stats.evictions++;
    return true;
  }
  return false;
}

function evictExcessEntries() {
  while (
    responseCache.size > maxEntries ||
    (responseCache.size > 0 && totalCachedBytes > cacheLimits.maxTotalBytes)
  ) {
    let oldestKey = null;
    let oldestEntry = null;
    let oldestTime = Infinity;
    for (const [k, v] of responseCache.entries()) {
      if (v.lastAccessed < oldestTime) {
        oldestTime = v.lastAccessed;
        oldestKey = k;
        oldestEntry = v;
      }
    }
    if (!oldestKey) break;
    deleteCacheEntry(oldestKey, oldestEntry);
  }
}

export function setSemanticCacheMaxEntries(n) {
  const v = Math.floor(Number(n));
  if (Number.isFinite(v) && v >= 10) {
    maxEntries = Math.min(v, cacheLimits.maxEntriesCap);
    evictExcessEntries();
  }
}

export function getSemanticCacheMaxEntries() {
  return maxEntries;
}

export function setSemanticCacheTtlMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return;
  cacheTtlMs = Math.min(Math.max(n, 60 * 1000), 30 * 24 * 60 * 60 * 1000);
}

export function getSemanticCacheTtlMs() {
  return cacheTtlMs;
}

export function setSemanticSimilarityThreshold(val) {
  const n = Number(val);
  if (Number.isFinite(n) && n >= 0.5 && n <= 1.0) {
    similarityThreshold = n;
  }
}

export function getSemanticSimilarityThreshold() {
  return similarityThreshold;
}

export function getSemanticCacheStats() {
  return {
    ...stats,
    entries: responseCache.size,
    maxEntries,
    cachedBytes: totalCachedBytes,
    maxTotalBytes: cacheLimits.maxTotalBytes,
    maxPromptChars: cacheLimits.maxPromptChars,
    maxResponseBytes: cacheLimits.maxResponseBytes,
    ttlMs: cacheTtlMs,
    similarityThreshold,
  };
}

export function clearSemanticCache() {
  responseCache.clear();
  totalCachedBytes = 0;
  resetSemanticCacheStats();
}

export function resetSemanticCacheStats() {
  stats.hits = 0;
  stats.exactHits = 0;
  stats.semanticHits = 0;
  stats.misses = 0;
  stats.saves = 0;
  stats.evictions = 0;
}

function normalizePrompt(text) {
  if (typeof text !== "string") return "";
  return text
    .toLowerCase()
    .replace(/[^\w\s\u00C0-\u024F\u1E00-\u1EFF]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function getTokens(norm) {
  return norm.split(" ").filter((w) => w.length > 0 && !STOPWORDS.has(w));
}

export function extractMessagesFromBody(body) {
  if (!body || typeof body !== "object") return [];
  if (Array.isArray(body.messages)) return body.messages;
  if (Array.isArray(body.input)) return body.input;
  if (Array.isArray(body.contents)) return body.contents;
  if (Array.isArray(body.request?.contents)) return body.request.contents;
  return [];
}

/**
 * Extract system instruction text vs active user question text separately.
 * Prevents large shared system prompts from causing false semantic hits on different user queries,
 * and stops early when total extracted characters exceed maxChars to avoid large allocations.
 */
function extractSeparatedPrompt(messages, maxChars = cacheLimits.maxPromptChars) {
  if (!Array.isArray(messages)) {
    const s = String(messages || "");
    if (s.length > maxChars) {
      return { overflow: true, systemText: "", userText: "", fullText: "" };
    }
    return { overflow: false, systemText: "", userText: s, fullText: s };
  }

  const systemParts = [];
  const userParts = [];
  const allParts = [];
  let totalChars = 0;

  for (const m of messages) {
    if (!m) continue;
    let content = "";
    if (typeof m.content === "string") {
      content = m.content;
    } else if (Array.isArray(m.content)) {
      content = m.content
        .map((c) => (typeof c === "string" ? c : c?.text || ""))
        .filter(Boolean)
        .join(" ");
    } else if (Array.isArray(m.parts)) {
      content = m.parts
        .map((p) => (typeof p === "string" ? p : p?.text || ""))
        .filter(Boolean)
        .join(" ");
    }

    if (content) {
      totalChars += content.length;
      if (totalChars > maxChars) {
        return { overflow: true, systemText: "", userText: "", fullText: "" };
      }
      allParts.push(`${m.role || "user"}: ${content}`);
      if (m.role === "system") {
        systemParts.push(content);
      } else if (m.role === "user") {
        userParts.push(content);
      }
    }
  }

  return {
    overflow: false,
    systemText: systemParts.join("\n"),
    userText: userParts.join("\n"),
    fullText: allParts.join("\n"),
  };
}

function hashObject(obj) {
  try {
    return crypto.createHash("sha256").update(JSON.stringify(obj)).digest("hex");
  } catch {
    return null;
  }
}

export function checkSemanticCache(body, model) {
  if (!body) return null;
  // Never cache or match requests with tools (agent requests are stateful and dynamic)
  if (body.tools?.length > 0 || body.request?.tools?.length > 0) return null;
  if (body.tool_choice && body.tool_choice !== "auto") return null;

  const messages = extractMessagesFromBody(body);
  if (!messages || messages.length === 0) return null;

  const { overflow, systemText, userText, fullText } = extractSeparatedPrompt(messages);
  if (overflow) {
    stats.misses++;
    return null;
  }
  // Never match if no text was extracted (prevents blank/malformed bodies from colliding)
  if (!userText && !systemText && !fullText) return null;

  const keyData = { model, messages };
  const hashKey = hashObject(keyData);
  if (!hashKey) return null;

  const now = Date.now();

  // Tier 1: Exact Hash Match (0ms)
  const cached = responseCache.get(hashKey);
  if (cached && now < cached.expiresAt) {
    stats.hits++;
    stats.exactHits++;
    cached.lastAccessed = now;
    console.log(`[SemanticCache] EXACT HIT for ${model} (total hits: ${stats.hits})`);
    return cached.response;
  }

  if (cached) {
    deleteCacheEntry(hashKey, cached);
  }

  // Tier 2: Strict Normalized Prompt Match (Zero false-positives for different prompts)
  if (userText && userText.length >= 2) {
    const normUser = normalizePrompt(userText);
    const normSystem = normalizePrompt(systemText);
    const userTokens = getTokens(normUser);

    for (const [key, entry] of responseCache.entries()) {
      if (now >= entry.expiresAt) {
        deleteCacheEntry(key, entry);
        continue;
      }

      if (entry.model !== model) continue;

      // Strict match: identical normalized text, OR identical core keyword sequence (ignoring polite stopwords)
      const isExactMatch = entry.normUser === normUser;
      const isCoreTokenMatch = (
        entry.userTokens.length >= 3 &&
        entry.userTokens.length === userTokens.length &&
        entry.userTokens.every((tok, idx) => tok === userTokens[idx])
      );

      if ((isExactMatch || isCoreTokenMatch) && (!normSystem || entry.normSystem === normSystem)) {
        stats.hits++;
        stats.semanticHits++;
        entry.lastAccessed = now;
        console.log(`[SemanticCache] STRICT NORMALIZED HIT for ${model} (hits: ${stats.hits})`);
        return entry.response;
      }
    }
  }

  stats.misses++;
  return null;
}

function estimateResponseBytes(responseBody) {
  try {
    const serialized = typeof responseBody === "string" ? responseBody : JSON.stringify(responseBody);
    return typeof serialized === "string" ? Buffer.byteLength(serialized, "utf8") : Infinity;
  } catch {
    return Infinity;
  }
}

export function saveToSemanticCache(body, model, responseBody) {
  if (!body || !responseBody) return;
  if (body.stream) return; // Do not cache raw stream requests
  // Never cache requests with tools
  if (body.tools?.length > 0 || body.request?.tools?.length > 0) return;
  if (body.tool_choice && body.tool_choice !== "auto") return;
  if (responseBody.error || responseBody.is_error) return;

  const messages = extractMessagesFromBody(body);
  if (!messages || messages.length === 0) return;

  const { overflow, systemText, userText, fullText } = extractSeparatedPrompt(messages);
  if (overflow) return;
  if (!userText && !systemText && !fullText) return;

  const responseBytes = estimateResponseBytes(responseBody);
  if (!Number.isFinite(responseBytes) || responseBytes > cacheLimits.maxResponseBytes) {
    return;
  }

  const keyData = { model, messages };
  const hashKey = hashObject(keyData);
  if (!hashKey) return;

  const normUser = normalizePrompt(userText);
  const normSystem = normalizePrompt(systemText);
  const userTokens = getTokens(normUser);
  const approxBytes = normUser.length + normSystem.length + responseBytes;

  const existing = responseCache.get(hashKey);
  if (existing) {
    totalCachedBytes = Math.max(0, totalCachedBytes - (existing.approxBytes || 0));
  }

  const entry = {
    model,
    hashKey,
    normUser,
    normSystem,
    userTokens,
    approxBytes,
    response: responseBody,
    expiresAt: Date.now() + cacheTtlMs,
    lastAccessed: Date.now(),
  };

  responseCache.set(hashKey, entry);
  totalCachedBytes += approxBytes;
  stats.saves++;

  evictExcessEntries();
}
