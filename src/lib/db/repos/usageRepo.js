import { EventEmitter } from "events";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { getMeta, setMeta } from "../helpers/metaStore.js";

import { matchesAllowedModels as matchesModelPatterns, parseAllowedModels } from "./apiKeysRepo.js";

function maskApiKey(key) {
  if (!key || typeof key !== "string") return null;
  if (key.length <= 12) return key.charAt(0) + "***";
  // Keep the tail: keys sharing a machine-id prefix (team keys) must not collide.
  return key.slice(0, 8) + "***" + key.slice(-4);
}

// byApiKey counters are aggregated on the FULL api key on purpose: masking at
// aggregation time collided keys sharing a prefix (team keys) into one bucket.
// But the object is returned as-is by /api/usage/stats, so its OBJECT KEYS would
// carry the raw api keys in the response. Re-key with the masked label right
// before returning; no consumer reads these object keys, only the values
// (keyName, apiKeyMasked, ...).
function withRedactedApiKeyBuckets(byApiKey) {
  const out = {};
  for (const entry of Object.values(byApiKey || {})) {
    const label = `${entry.apiKeyMasked || "local-no-key"}|${entry.rawModel || "unknown"}|${entry.provider || "unknown"}`;
    let key = label;
    for (let n = 2; out[key]; n += 1) key = `${label}#${n}`;
    out[key] = entry;
  }
  return out;
}

const PENDING_TIMEOUT_MS = 60 * 1000;
const RING_CAP = 50;
const RECENT_REQUEST_LIMIT = 20;
const IMAGE_GENERATION_ENDPOINT = /^\/(?:api\/)?v1\/images\/generations\/?$/;
const CONN_CACHE_TTL_MS = 30 * 1000;
const USAGE_CACHE_TTL_MS = 5 * 1000;
const DAILY_CACHE_TTL_MS = 60 * 1000;
const USAGE_CACHE_MAX = 24;
const DAILY_CACHE_MAX = 400;
const PERIOD_MS = { "24h": 86400000, "7d": 604800000, "30d": 2592000000, "60d": 5184000000 };

// In-memory state shared across Next.js modules
if (!global._pendingRequests) global._pendingRequests = { byModel: {}, byAccount: {} };
if (!global._lastErrorProvider) global._lastErrorProvider = { provider: "", ts: 0 };
if (!global._statsEmitter) {
  global._statsEmitter = new EventEmitter();
  global._statsEmitter.setMaxListeners(50);
}
if (!global._pendingTimers) global._pendingTimers = {};
if (!global._recentRing) global._recentRing = { items: [], initialized: false };
if (!global._connectionMapCache) global._connectionMapCache = { map: {}, ts: 0, adapter: null };
if (!global._statsEmitTimers) global._statsEmitTimers = { pending: null, update: null };
if (!global._usageQueryCaches) {
  global._usageQueryCaches = {
    adapter: null,
    dailyRows: new Map(),
    stats: new Map(),
    chart: new Map(),
    sparks: new Map(),
    inFlightStats: new Map(),
    inFlightChart: new Map(),
    inFlightSparks: new Map(),
    nodes: { map: {}, ts: 0 },
    apiKeys: { map: {}, ts: 0 },
  };
}

const pendingRequests = global._pendingRequests;
const lastErrorProvider = global._lastErrorProvider;
const pendingTimers = global._pendingTimers;
const recentRing = global._recentRing;
const connCache = global._connectionMapCache;
const statsEmitTimers = global._statsEmitTimers;
const queryCaches = global._usageQueryCaches;

function ensureCacheAdapter(db) {
  if (queryCaches.adapter === db) return;
  queryCaches.adapter = db;
  queryCaches.dailyRows.clear();
  queryCaches.stats.clear();
  queryCaches.chart.clear();
  queryCaches.sparks.clear();
  queryCaches.inFlightStats.clear();
  queryCaches.inFlightChart.clear();
  queryCaches.inFlightSparks.clear();
  queryCaches.nodes = { map: {}, ts: 0 };
  queryCaches.apiKeys = { map: {}, ts: 0 };
  connCache.map = {};
  connCache.ts = 0;
  connCache.adapter = db;
}

function setBoundedCache(map, key, value, maxSize = USAGE_CACHE_MAX) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function clearComputedUsageCaches(dateKey = null) {
  queryCaches.stats.clear();
  queryCaches.chart.clear();
  queryCaches.sparks.clear();
  queryCaches.inFlightStats.clear();
  queryCaches.inFlightChart.clear();
  queryCaches.inFlightSparks.clear();
  if (dateKey) {
    queryCaches.dailyRows.delete(dateKey);
  } else {
    queryCaches.dailyRows.clear();
  }
}

export function invalidateUsageCaches() {
  clearComputedUsageCaches();
  queryCaches.nodes = { map: {}, ts: 0 };
  queryCaches.apiKeys = { map: {}, ts: 0 };
  connCache.map = {};
  connCache.ts = 0;
}

function isNewerTimestamp(candidate, current) {
  if (!candidate) return false;
  if (!current) return true;
  if (
    typeof candidate === "string" &&
    typeof current === "string" &&
    candidate.length >= 10 &&
    current.length >= 10 &&
    candidate[4] === "-" &&
    current[4] === "-"
  ) {
    const candComparable = candidate.length === 10 || candidate.endsWith("Z");
    const currComparable = current.length === 10 || current.endsWith("Z");
    if (candComparable && currComparable) {
      return candidate > current;
    }
  }
  return Date.parse(candidate) > Date.parse(current);
}

export const statsEmitter = global._statsEmitter;

function scheduleStatsEvent(event, delayMs = 150) {
  const key = event === "update" ? "update" : "pending";
  if (statsEmitTimers[key]) return;
  statsEmitTimers[key] = setTimeout(() => {
    statsEmitTimers[key] = null;
    statsEmitter.emit(event);
  }, delayMs);
  statsEmitTimers[key]?.unref?.();
}

function getLocalDateKey(timestamp) {
  const d = timestamp ? new Date(timestamp) : new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function addToCounter(target, key, values) {
  if (!target || typeof target !== "object") return;
  // M12 fix: key is provider/model from upstream data — never allow it to
  // resolve to Object.prototype (prototype pollution of the whole process).
  if (key === "__proto__" || key === "constructor" || key === "prototype") key = `x${key}`;
  if (!target[key]) target[key] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
  target[key].requests += values.requests || 1;
  target[key].promptTokens += values.promptTokens || 0;
  target[key].completionTokens += values.completionTokens || 0;
  target[key].cachedTokens += values.cachedTokens || 0;
  target[key].cost += values.cost || 0;
  if (values.meta) {
 const meta = { ...values.meta };
 for (const k of Object.keys(meta)) if (meta[k] === undefined) delete meta[k];
 Object.assign(target[key], meta);
 }
}

function aggregateEntryToDay(day, entry) {
  const promptTokens = entry.tokens?.prompt_tokens || entry.tokens?.input_tokens || 0;
  const completionTokens = entry.tokens?.completion_tokens || entry.tokens?.output_tokens || 0;
  const cachedTokens = entry.tokens?.cached_tokens || entry.tokens?.cache_read_input_tokens || 0;
  const cost = entry.cost || 0;
  const vals = { promptTokens, completionTokens, cachedTokens, cost };

  day.requests = (day.requests || 0) + 1;
  day.promptTokens = (day.promptTokens || 0) + promptTokens;
  day.completionTokens = (day.completionTokens || 0) + completionTokens;
  day.cachedTokens = (day.cachedTokens || 0) + cachedTokens;
  day.cost = (day.cost || 0) + cost;

  day.byProvider ||= {};
  day.byModel ||= {};
  day.byAccount ||= {};
  day.byApiKey ||= {};
  day.byEndpoint ||= {};

  if (entry.provider) addToCounter(day.byProvider, entry.provider, vals);

  const modelKey = entry.provider ? `${entry.model}|${entry.provider}` : entry.model;
  addToCounter(day.byModel, modelKey, { ...vals, meta: { rawModel: entry.model, provider: entry.provider, resolvedModel: entry.resolvedModel } });

  if (entry.connectionId) {
    addToCounter(day.byAccount, entry.connectionId, { ...vals, meta: { rawModel: entry.model, provider: entry.provider } });
  }

  const apiKeyVal = entry.apiKey && typeof entry.apiKey === "string" ? entry.apiKey : "local-no-key";
  const akModelKey = `${apiKeyVal}|${entry.model}|${entry.provider || "unknown"}`;
  addToCounter(day.byApiKey, akModelKey, { ...vals, meta: { rawModel: entry.model, provider: entry.provider, apiKey: entry.apiKey || null } });

  const endpoint = entry.endpoint || "Unknown";
  const epKey = `${endpoint}|${entry.model}|${entry.provider || "unknown"}`;
  addToCounter(day.byEndpoint, epKey, { ...vals, meta: { endpoint, rawModel: entry.model, provider: entry.provider } });
}

function pushToRing(entry) {
  // Zero-token failures (401 storms, blocked 405s, quota rejections) never enter
  // the ring: RING_CAP is only 50, so a burst of failures would evict every real
  // row, and each SSE "pending" payload then wipes dashboard Recent Requests to
  // [] until the next full stats event. Failures stay in usageHistory/charts;
  // they just don't get to displace real usage in the live list.
  const rawTokens = typeof entry.tokens === "string" ? parseJson(entry.tokens, {}) : entry.tokens;
  const t = rawTokens || {};
  const pt = t.prompt_tokens || t.input_tokens || 0;
  const ct = t.completion_tokens || t.output_tokens || 0;
  if (!pt && !ct && !IMAGE_GENERATION_ENDPOINT.test(entry.endpoint)) return;
  recentRing.items.push(entry);
  if (recentRing.items.length > RING_CAP) {
    recentRing.items = recentRing.items.slice(-RING_CAP);
  }
}

async function getConnectionMapCached(dbArg = null) {
  const db = dbArg || await getAdapter();
  ensureCacheAdapter(db);
  if (connCache.adapter === db && Date.now() - connCache.ts < CONN_CACHE_TTL_MS) return connCache.map;
  try {
    // Query only id/name/email columns instead of rowToConn() JSON parsing across all rows.
    const rows = db.all(`SELECT id, name, email FROM providerConnections`);
    const map = {};
    for (const c of rows) map[c.id] = c.name || c.email || c.id;
    connCache.map = map;
    connCache.ts = Date.now();
    connCache.adapter = db;
  } catch {}
  return connCache.map;
}

function getProviderNodeNameMapCached(db) {
  ensureCacheAdapter(db);
  if (Date.now() - queryCaches.nodes.ts < CONN_CACHE_TTL_MS) return queryCaches.nodes.map;
  const map = {};
  try {
    const rows = db.all(`SELECT id, name FROM providerNodes`);
    for (const n of rows) if (n.id && n.name) map[n.id] = n.name;
    queryCaches.nodes = { map, ts: Date.now() };
  } catch {}
  return map;
}

function getApiKeyMapDirect(db) {
  // Lightweight column-only read (no DELETE/JSON parse overhead from getApiKeys()).
  const map = {};
  try {
    const rows = db.all(`SELECT id, key, name, createdAt FROM apiKeys`);
    for (const k of rows) map[k.key] = { name: k.name, id: k.id, createdAt: k.createdAt };
  } catch {}
  return map;
}

async function ensureRingInitialized() {
  if (recentRing.initialized) return;
  recentRing.initialized = true;
  try {
    const db = await getAdapter();
    // Skip zero-token non-image failures at load time: a 401-retry storm filling the ring
    // starves the real-usage view downstream (dashboard "Recent Requests").
    const rows = db.all(`SELECT timestamp, provider, model, connectionId, apiKey, endpoint, cost, status, tokens FROM usageHistory WHERE promptTokens > 0 OR completionTokens > 0 OR endpoint LIKE '%/images/%' ORDER BY id DESC LIMIT ?`, [RING_CAP]);
    recentRing.items = rows.reverse().map((r) => ({
      timestamp: r.timestamp, provider: r.provider, model: r.model, connectionId: r.connectionId,
      apiKey: r.apiKey, endpoint: r.endpoint, cost: r.cost, status: r.status,
      tokens: parseJson(r.tokens, {}),
    }));
  } catch {}
}

async function calculateCost(provider, model, tokens) {
  if (!tokens || !provider || !model) return 0;
  try {
    const { getPricingForModel } = await import("./pricingRepo.js");
    const pricing = await getPricingForModel(provider, model);
    if (!pricing) return 0;

    // Delegate the actual math to the single source of truth (avoids the two
    // copies drifting apart — see open-sse/providers/pricing.js for the
    // cache-inclusive prompt_tokens convention this assumes).
    const { calculateCostFromTokens } = await import("open-sse/providers/pricing.js");
    return calculateCostFromTokens(tokens, pricing);
  } catch (e) {
    console.error("Error calculating cost:", e);
    return 0;
  }
}

export function trackPendingRequest(model, provider, connectionId, started, error = false) {
  const modelKey = provider ? `${model} (${provider})` : model;
  const timerKey = `${connectionId}|${modelKey}`;

  if (!pendingRequests.byModel[modelKey]) pendingRequests.byModel[modelKey] = 0;
  pendingRequests.byModel[modelKey] = Math.max(0, pendingRequests.byModel[modelKey] + (started ? 1 : -1));
  if (pendingRequests.byModel[modelKey] === 0) delete pendingRequests.byModel[modelKey];

  if (connectionId) {
    if (!pendingRequests.byAccount[connectionId]) pendingRequests.byAccount[connectionId] = {};
    if (!pendingRequests.byAccount[connectionId][modelKey]) pendingRequests.byAccount[connectionId][modelKey] = 0;
    pendingRequests.byAccount[connectionId][modelKey] = Math.max(0, pendingRequests.byAccount[connectionId][modelKey] + (started ? 1 : -1));
    if (pendingRequests.byAccount[connectionId][modelKey] === 0) {
      delete pendingRequests.byAccount[connectionId][modelKey];
      if (Object.keys(pendingRequests.byAccount[connectionId]).length === 0) {
        delete pendingRequests.byAccount[connectionId];
      }
    }
  }

  if (started) {
    clearTimeout(pendingTimers[timerKey]);
    pendingTimers[timerKey] = setTimeout(() => {
      delete pendingTimers[timerKey];
      if (pendingRequests.byModel[modelKey] > 0) pendingRequests.byModel[modelKey] = 0;
      if (connectionId && pendingRequests.byAccount[connectionId]?.[modelKey] > 0) {
        pendingRequests.byAccount[connectionId][modelKey] = 0;
      }
      scheduleStatsEvent("pending");
    }, PENDING_TIMEOUT_MS);
  } else {
    clearTimeout(pendingTimers[timerKey]);
    delete pendingTimers[timerKey];
  }

  if (!started && error && provider) {
    lastErrorProvider.provider = provider.toLowerCase();
    lastErrorProvider.ts = Date.now();
  }

  // [PENDING] console line removed; lifecycle is visible via "▶" and "📊 done" lines
  scheduleStatsEvent("pending");
}

// Scoped variant for API-key dashboard sessions. Without a filter this returns the
// global view; with one, live rows another key triggered are never exposed and the
// history is narrowed to the key plus its allowed models. Pending traffic carries no
// key attribution, so a scoped caller gets an empty active list rather than a leak.
export async function getActiveRequests(filterApiKey = null, allowedModels = "*") {
  const activeRequests = [];
  const connectionMap = await getConnectionMapCached();

  if (!filterApiKey) {
    for (const [connectionId, models] of Object.entries(pendingRequests.byAccount)) {
      for (const [modelKey, count] of Object.entries(models)) {
        if (count > 0) {
          const accountName = connectionMap[connectionId] || `Account ${connectionId.slice(0, 8)}...`;
          const match = modelKey.match(/^(.*) \((.*)\)$/);
          activeRequests.push({
            model: match ? match[1] : modelKey,
            provider: match ? match[2] : "unknown",
            account: accountName, count,
          });
        }
      }
    }
  }

  const patterns = parseAllowedModels(allowedModels);
  const modelAllowed = (model) => matchesModelPatterns(patterns, model);

  await ensureRingInitialized();
  const recentRequests = buildRecentRequests(
    [...recentRing.items]
      .filter((e) => !filterApiKey || e.apiKey === filterApiKey)
      .filter((e) => modelAllowed(e.model))
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
  );

  const errorProvider = (!filterApiKey && Date.now() - lastErrorProvider.ts < 10000)
    ? lastErrorProvider.provider
    : "";
  return { activeRequests, recentRequests, errorProvider };
}

function buildRecentRequests(rows) {
  const seen = new Set();
  const recent = [];
  for (const row of rows) {
    const { timestamp, model } = row;
    const provider = row.provider || "";
    const tokens = parseJson(row.tokens, {}) || {};
    const promptTokens = tokens.prompt_tokens || tokens.input_tokens || 0;
    const completionTokens = tokens.completion_tokens || tokens.output_tokens || 0;

    // Distinct image requests often have identical or missing token counts.
    if (!IMAGE_GENERATION_ENDPOINT.test(row.endpoint)) {
      if (promptTokens === 0 && completionTokens === 0) continue;
      const minute = timestamp ? timestamp.slice(0, 16) : "";
      const key = `${model}|${provider}|${promptTokens}|${completionTokens}|${minute}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }

    recent.push({
      timestamp, model, provider, promptTokens, completionTokens,
      cachedTokens: tokens.cached_tokens || tokens.cache_read_input_tokens || 0,
      status: row.status || "ok",
    });
    if (recent.length === RECENT_REQUEST_LIMIT) break;
  }
  return recent;
}

export async function saveRequestUsage(entry) {
  try {
    const db = await getAdapter();

    if (!entry.timestamp) entry.timestamp = new Date().toISOString();
    entry.cost = await calculateCost(entry.provider, entry.model, entry.tokens);

    // Cost is priced from the REAL model + provider; the flip below only changes
    // what the dashboards display, never what is billed.
    const resolvedModel = entry.model;
    if (entry.requestedModel) entry.model = entry.requestedModel;
    entry.resolvedModel = entry.requestedModel ? resolvedModel : undefined;

    const tokens = entry.tokens || {};
    const promptTokens = tokens.prompt_tokens || tokens.input_tokens || 0;
    const completionTokens = tokens.completion_tokens || tokens.output_tokens || 0;
    const dateKey = getLocalDateKey(entry.timestamp);

    let inserted = false;
    let endpointUpdated = false;
    let updatedDay = null;

    // All 3 writes (history insert, daily upsert, lifetime counter) in ONE transaction.
    // better-sqlite3 is sync → no JS yield mid-transaction → no race in same process.
    db.transaction(() => {
      // Each image completion is already reported once, even when two finish in the same millisecond.
      const existing = !IMAGE_GENERATION_ENDPOINT.test(entry.endpoint) && db.get(
        `SELECT id, endpoint FROM usageHistory
         WHERE timestamp = ?
           AND COALESCE(provider, '') = COALESCE(?, '')
           AND COALESCE(model, '') = COALESCE(?, '')
           AND COALESCE(connectionId, '') = COALESCE(?, '')
           AND COALESCE(apiKey, '') = COALESCE(?, '')
           AND promptTokens = ?
           AND completionTokens = ?
         ORDER BY id DESC LIMIT 1`,
        [
          entry.timestamp, entry.provider || null, entry.model || null,
          entry.connectionId || null, entry.apiKey || null,
          promptTokens, completionTokens,
        ]
      );

      if (existing) {
        if (!existing.endpoint && entry.endpoint) {
          db.run(`UPDATE usageHistory SET endpoint = ? WHERE id = ?`, [entry.endpoint, existing.id]);
          endpointUpdated = true;
        }
        return;
      }

      db.run(
        `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens, meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          entry.timestamp, entry.provider || null, entry.model || null,
          entry.connectionId || null, entry.apiKey || null, entry.endpoint || null,
          promptTokens, completionTokens, entry.cost || 0, entry.status || "ok",
          stringifyJson(tokens), stringifyJson(entry.requestedModel ? { resolvedModel } : {}),
        ]
      );

      const row = db.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [dateKey]);
      const day = row ? parseJson(row.data, {}) : {
        requests: 0, promptTokens: 0, completionTokens: 0, cost: 0,
        byProvider: {}, byModel: {}, byAccount: {}, byApiKey: {}, byEndpoint: {},
      };
      aggregateEntryToDay(day, entry);
      db.run(`INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data`, [dateKey, stringifyJson(day)]);
      updatedDay = day;

      // Atomic counter increment in same transaction
      const cur = db.get(`SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'`);
      const next = (cur ? parseInt(cur.value, 10) : 0) + 1;
      db.run(`INSERT INTO _meta(key, value) VALUES('totalRequestsLifetime', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [String(next)]);

      // Update API Key usedTokens and sliding window
      if (entry.apiKey) {
         const totalTokens = promptTokens + completionTokens;
         if (totalTokens > 0) {
            db.run(`UPDATE apiKeys SET usedTokens = COALESCE(usedTokens, 0) + ? WHERE key = ?`, [totalTokens, entry.apiKey]);
         }
         import("./apiKeysRepo.js").then(({ recordApiKeyUsageInWindow }) => {
           recordApiKeyUsageInWindow(entry.apiKey, totalTokens);
         }).catch(() => {});
      }

      inserted = true;
    });

    if (inserted || endpointUpdated) {
      ensureCacheAdapter(db);
      clearComputedUsageCaches(dateKey);
      if (inserted && updatedDay) {
        setBoundedCache(queryCaches.dailyRows, dateKey, { data: updatedDay, ts: Date.now() }, DAILY_CACHE_MAX);
      }
    }

    if (inserted) {
      pushToRing(entry);
      scheduleStatsEvent("update", 250);
    }
  } catch (e) {
    console.error("Failed to save usage stats:", e);
  }
}

export async function getUsageHistory(filter = {}) {
  const db = await getAdapter();
  const conds = [];
  const params = [];

  if (filter.provider) { conds.push("provider = ?"); params.push(filter.provider); }
  if (filter.model) { conds.push("model = ?"); params.push(filter.model); }
  if (filter.startDate) { conds.push("timestamp >= ?"); params.push(new Date(filter.startDate).toISOString()); }
  if (filter.endDate) { conds.push("timestamp <= ?"); params.push(new Date(filter.endDate).toISOString()); }
  if (filter.apiKey) { conds.push("apiKey = ?"); params.push(filter.apiKey); }

  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const rows = db.all(`SELECT timestamp, provider, model, connectionId, apiKey, endpoint, cost, status, tokens, meta FROM usageHistory ${where} ORDER BY id ASC`, params);

  return rows.map((r) => ({
    timestamp: r.timestamp, provider: r.provider, model: r.model,
    connectionId: r.connectionId, apiKeyMasked: maskApiKey(r.apiKey), endpoint: r.endpoint,
    cost: r.cost, status: r.status, tokens: parseJson(r.tokens, {}),
    resolvedModel: (() => { try { return (parseJson(r.meta, {}) || {}).resolvedModel || null; } catch { return null; } })(),
  }));
}

function getCutoffKeyForDays(maxDays) {
  if (maxDays == null) return null;
  const today = new Date();
  const cutoff = new Date(today.getFullYear(), today.getMonth(), today.getDate() - maxDays + 1);
  return `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, "0")}-${String(cutoff.getDate()).padStart(2, "0")}`;
}

// Match the dashboard's local calendar days, except for the rolling 24h window.
function usageStart(period) {
  if (period === "all") return "";
  if (period === "24h") return new Date(Date.now() - PERIOD_MS["24h"]).toISOString();
  const days = { today: 1, "7d": 7, "30d": 30, "60d": 60 }[period];
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - days + 1);
  return start.toISOString();
}

export async function getKeyUsage(period = "7d", keyId = null, filterApiKey = null) {
  const db = await getAdapter();
  const conds = [];
  const params = [usageStart(period)];
  if (keyId !== null) {
    conds.push("k.id = ?");
    params.push(keyId);
  }
  if (filterApiKey) {
    conds.push("k.key = ?");
    params.push(filterApiKey);
  }
  const whereSql = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  // Keep the time predicate in the join so inactive keys still have a row.
  return db.all(
    `SELECT k.id AS keyId, k.name AS keyName, COUNT(h.id) AS requests,
            COALESCE(SUM(h.promptTokens), 0) AS promptTokens,
            COALESCE(SUM(h.completionTokens), 0) AS completionTokens,
            COALESCE(SUM(h.cost), 0) AS cost, MAX(h.timestamp) AS lastUsed
     FROM apiKeys k
     LEFT JOIN usageHistory h ON h.apiKey = k.key AND h.timestamp >= ?
     ${whereSql}
     GROUP BY k.id, k.name ORDER BY k.createdAt, k.id`,
    params
  );
}

function loadDaysInRangeParsed(adapter, maxDays) {
  ensureCacheAdapter(adapter);
  const cutoffKey = getCutoffKeyForDays(maxDays);
  const keyRows = cutoffKey == null
    ? adapter.all(`SELECT dateKey FROM usageDaily ORDER BY dateKey ASC`)
    : adapter.all(`SELECT dateKey FROM usageDaily WHERE dateKey >= ? ORDER BY dateKey ASC`, [cutoffKey]);
  if (keyRows.length === 0) return [];

  const now = Date.now();
  const missingKeys = [];
  for (const r of keyRows) {
    const cached = queryCaches.dailyRows.get(r.dateKey);
    if (!cached || now - cached.ts >= DAILY_CACHE_TTL_MS) {
      missingKeys.push(r.dateKey);
    }
  }

  if (missingKeys.length > 0) {
    // Batch load only uncached/expired daily JSON blobs to avoid repeating multi-KB JSON.parse() across stats/sparks/chart.
    const CHUNK = 100;
    for (let i = 0; i < missingKeys.length; i += CHUNK) {
      const batch = missingKeys.slice(i, i + CHUNK);
      const placeholders = batch.map(() => "?").join(",");
      const rows = adapter.all(
        `SELECT dateKey, data FROM usageDaily WHERE dateKey IN (${placeholders})`,
        batch
      );
      for (const row of rows) {
        setBoundedCache(
          queryCaches.dailyRows,
          row.dateKey,
          { data: parseJson(row.data, {}) || {}, ts: now },
          DAILY_CACHE_MAX
        );
      }
    }
  }

  const out = [];
  for (const r of keyRows) {
    const entry = queryCaches.dailyRows.get(r.dateKey);
    if (entry) out.push({ dateKey: r.dateKey, day: entry.data });
  }
  return out;
}

function buildActiveRequestsList(filterApiKey, connectionMap) {
  if (filterApiKey) return [];
  const activeRequests = [];
  for (const [connectionId, models] of Object.entries(pendingRequests.byAccount)) {
    for (const [modelKey, count] of Object.entries(models)) {
      if (count > 0) {
        const accountName = connectionMap[connectionId] || `Account ${connectionId.slice(0, 8)}...`;
        const match = modelKey.match(/^(.*) \((.*)\)$/);
        activeRequests.push({
          model: match ? match[1] : modelKey,
          provider: match ? match[2] : "unknown",
          account: accountName, count,
        });
      }
    }
  }
  return activeRequests;
}

function getPeriodCutoffIso(period) {
  if (period === "today") {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    return startOfDay.toISOString();
  }
  if (period === "24h" || period === "7d" || period === "30d" || period === "60d") {
    return new Date(Date.now() - PERIOD_MS[period]).toISOString();
  }
  return null;
}

function aggregateHistoryIntoStats(db, stats, { period, filterApiKey, modelAllowed, connectionMap, providerNodeNameMap, apiKeyMap }) {
  const cutoff = getPeriodCutoffIso(period);
  const where = [];
  const params = [];
  if (filterApiKey) {
    where.push("apiKey = ?");
    params.push(filterApiKey);
  }
  if (cutoff) {
    where.push("timestamp >= ?");
    params.push(cutoff);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  const rows = db.all(
    `SELECT
       provider,
       model,
       connectionId,
       apiKey,
       endpoint,
       COUNT(*) AS requests,
       SUM(COALESCE(
         promptTokens,
         CASE WHEN json_valid(tokens) THEN COALESCE(CAST(json_extract(tokens, '$.prompt_tokens') AS INTEGER), CAST(json_extract(tokens, '$.input_tokens') AS INTEGER), 0) ELSE 0 END
       )) AS promptTokens,
       SUM(COALESCE(
         completionTokens,
         CASE WHEN json_valid(tokens) THEN COALESCE(CAST(json_extract(tokens, '$.completion_tokens') AS INTEGER), CAST(json_extract(tokens, '$.output_tokens') AS INTEGER), 0) ELSE 0 END
       )) AS completionTokens,
       SUM(
         CASE WHEN json_valid(tokens) THEN COALESCE(CAST(json_extract(tokens, '$.cached_tokens') AS INTEGER), CAST(json_extract(tokens, '$.cache_read_input_tokens') AS INTEGER), 0) ELSE 0 END
       ) AS cachedTokens,
       SUM(COALESCE(cost, 0)) AS cost,
       MAX(timestamp) AS lastUsed,
       MAX(CASE WHEN meta IS NOT NULL AND meta != '{}' AND json_valid(meta) THEN json_extract(meta, '$.resolvedModel') ELSE NULL END) AS resolvedModel
     FROM usageHistory
     ${whereSql}
     GROUP BY provider, model, connectionId, apiKey, endpoint`,
    params
  );

  for (const r of rows) {
    if (!modelAllowed(r.model)) continue;
    const reqCount = Number(r.requests) || 0;
    const promptTokens = Number(r.promptTokens) || 0;
    const completionTokens = Number(r.completionTokens) || 0;
    const cachedTokens = Number(r.cachedTokens) || 0;
    const entryCost = Number(r.cost) || 0;
    const providerDisplayName = providerNodeNameMap[r.provider] || r.provider;
    const lastUsed = r.lastUsed || null;

    stats.totalPromptTokens += promptTokens;
    stats.totalCompletionTokens += completionTokens;
    stats.totalCachedTokens += cachedTokens;
    stats.totalCost += entryCost;

    if (!stats.byProvider[r.provider]) {
      stats.byProvider[r.provider] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
    }
    stats.byProvider[r.provider].requests += reqCount;
    stats.byProvider[r.provider].promptTokens += promptTokens;
    stats.byProvider[r.provider].completionTokens += completionTokens;
    stats.byProvider[r.provider].cachedTokens += cachedTokens;
    stats.byProvider[r.provider].cost += entryCost;

    const modelKey = r.provider ? `${r.model} (${r.provider})` : r.model;
    if (!stats.byModel[modelKey]) {
      stats.byModel[modelKey] = {
        requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0,
        rawModel: r.model, provider: providerDisplayName, resolvedModel: r.resolvedModel || undefined, lastUsed,
      };
    }
    const me = stats.byModel[modelKey];
    me.requests += reqCount;
    me.promptTokens += promptTokens;
    me.completionTokens += completionTokens;
    me.cachedTokens += cachedTokens;
    me.cost += entryCost;
    if (!me.resolvedModel && r.resolvedModel) me.resolvedModel = r.resolvedModel;
    if (isNewerTimestamp(lastUsed, me.lastUsed)) me.lastUsed = lastUsed;

    if (r.connectionId) {
      const accountName = connectionMap[r.connectionId] || `Account ${r.connectionId.slice(0, 8)}...`;
      const accountKey = `${r.model} (${r.provider} - ${accountName})`;
      if (!stats.byAccount[accountKey]) {
        stats.byAccount[accountKey] = {
          requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0,
          rawModel: r.model, provider: providerDisplayName, connectionId: r.connectionId, accountName, lastUsed,
        };
      }
      const ae = stats.byAccount[accountKey];
      ae.requests += reqCount;
      ae.promptTokens += promptTokens;
      ae.completionTokens += completionTokens;
      ae.cachedTokens += cachedTokens;
      ae.cost += entryCost;
      if (isNewerTimestamp(lastUsed, ae.lastUsed)) ae.lastUsed = lastUsed;
    }

    if (r.apiKey && typeof r.apiKey === "string") {
      const keyInfo = apiKeyMap[r.apiKey];
      const keyName = keyInfo?.name || r.apiKey.slice(0, 8) + "...";
      const apiKeyMasked = maskApiKey(r.apiKey);
      const akKey = `${r.apiKey}|${r.model}|${r.provider || "unknown"}`;
      if (!stats.byApiKey[akKey]) {
        stats.byApiKey[akKey] = {
          requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0,
          rawModel: r.model, provider: providerDisplayName, apiKeyMasked, keyName, apiKeyKey: apiKeyMasked, lastUsed,
        };
      }
      const ake = stats.byApiKey[akKey];
      ake.requests += reqCount;
      ake.promptTokens += promptTokens;
      ake.completionTokens += completionTokens;
      ake.cachedTokens += cachedTokens;
      ake.cost += entryCost;
      if (isNewerTimestamp(lastUsed, ake.lastUsed)) ake.lastUsed = lastUsed;
    } else {
      if (!stats.byApiKey["local-no-key"]) {
        stats.byApiKey["local-no-key"] = {
          requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0,
          rawModel: r.model, provider: providerDisplayName, apiKeyMasked: null, keyName: "Local (No API Key)", apiKeyKey: "local-no-key", lastUsed,
        };
      }
      const ake = stats.byApiKey["local-no-key"];
      ake.requests += reqCount;
      ake.promptTokens += promptTokens;
      ake.completionTokens += completionTokens;
      ake.cachedTokens += cachedTokens;
      ake.cost += entryCost;
      if (isNewerTimestamp(lastUsed, ake.lastUsed)) ake.lastUsed = lastUsed;
    }

    const endpoint = r.endpoint || "Unknown";
    const epKey = `${endpoint}|${r.model}|${r.provider || "unknown"}`;
    if (!stats.byEndpoint[epKey]) {
      stats.byEndpoint[epKey] = {
        requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0,
        endpoint, rawModel: r.model, provider: providerDisplayName, lastUsed,
      };
    }
    const epe = stats.byEndpoint[epKey];
    epe.requests += reqCount;
    epe.promptTokens += promptTokens;
    epe.completionTokens += completionTokens;
    epe.cachedTokens += cachedTokens;
    epe.cost += entryCost;
    if (isNewerTimestamp(lastUsed, epe.lastUsed)) epe.lastUsed = lastUsed;
  }
}

async function computeUsageStats(db, period = "all", filterApiKey = null, allowedModels = "*", keyId = null) {
  const patterns = parseAllowedModels(allowedModels);
  const modelAllowed = (model) => matchesModelPatterns(patterns, model);

  const connectionMap = await getConnectionMapCached(db);
  const providerNodeNameMap = getProviderNodeNameMapCached(db);
  const apiKeyMap = getApiKeyMapDirect(db);

  let selectedKey = null;
  if (keyId !== null) {
    const matched = Object.entries(apiKeyMap).find(([, info]) => info.id === keyId);
    if (!matched) return null;
    if (filterApiKey && matched[0] !== filterApiKey) return null;
    selectedKey = matched[0];
  }
  const effectiveApiKey = selectedKey || filterApiKey || null;

  // recentRequests from live history (include image requests even when token counts are 0).
  const recentSql = effectiveApiKey
    ? `SELECT timestamp, provider, model, endpoint, tokens, status FROM usageHistory WHERE apiKey = ? AND (promptTokens > 0 OR completionTokens > 0 OR endpoint LIKE '%/images/%') ORDER BY id DESC LIMIT 120`
    : `SELECT timestamp, provider, model, endpoint, tokens, status FROM usageHistory WHERE promptTokens > 0 OR completionTokens > 0 OR endpoint LIKE '%/images/%' ORDER BY id DESC LIMIT 120`;
  const recentParams = effectiveApiKey ? [effectiveApiKey] : [];
  const recentRows = db.all(recentSql, recentParams);
  const recentRequests = buildRecentRequests(recentRows.filter((r) => modelAllowed(r.model)));

  const stats = {
    totalRequests: 0,
    totalPromptTokens: 0, totalCompletionTokens: 0, totalCachedTokens: 0, totalCost: 0,
    byProvider: {}, byModel: {}, byAccount: {}, byApiKey: {}, byEndpoint: {},
    last10Minutes: [],
    pending: effectiveApiKey ? {} : pendingRequests,
    activeRequests: buildActiveRequestsList(effectiveApiKey, connectionMap),
    recentRequests,
    errorProvider: !effectiveApiKey && (Date.now() - lastErrorProvider.ts < 10000) ? lastErrorProvider.provider : "",
  };

  // last10Minutes — query 10min window
  const now = new Date();
  const currentMinuteStart = new Date(Math.floor(now.getTime() / 60000) * 60000);
  const tenMinutesAgo = new Date(currentMinuteStart.getTime() - 9 * 60 * 1000);
  const bucketMap = {};
  for (let i = 0; i < 10; i++) {
    const ts = currentMinuteStart.getTime() - (9 - i) * 60 * 1000;
    bucketMap[ts] = { requests: 0, promptTokens: 0, completionTokens: 0, cost: 0 };
    stats.last10Minutes.push(bucketMap[ts]);
  }
  const recent10Sql = effectiveApiKey
    ? `SELECT timestamp, model, promptTokens, completionTokens, cost FROM usageHistory WHERE timestamp >= ? AND timestamp <= ? AND apiKey = ?`
    : `SELECT timestamp, model, promptTokens, completionTokens, cost FROM usageHistory WHERE timestamp >= ? AND timestamp <= ?`;
  const recent10Params = effectiveApiKey
    ? [tenMinutesAgo.toISOString(), now.toISOString(), effectiveApiKey]
    : [tenMinutesAgo.toISOString(), now.toISOString()];
  const recent10 = db.all(recent10Sql, recent10Params);
  for (const r of recent10) {
    if (!modelAllowed(r.model)) continue;
    const tt = Date.parse(r.timestamp);
    const minuteStart = Math.floor(tt / 60000) * 60000;
    if (bucketMap[minuteStart]) {
      bucketMap[minuteStart].requests++;
      bucketMap[minuteStart].promptTokens += r.promptTokens || 0;
      bucketMap[minuteStart].completionTokens += r.completionTokens || 0;
      bucketMap[minuteStart].cost += r.cost || 0;
    }
  }

  const useDailySummary = !effectiveApiKey && period !== "24h" && period !== "today";

  if (useDailySummary) {
    const periodDays = { "7d": 7, "30d": 30, "60d": 60 };
    const maxDays = periodDays[period] || null;
    const dayRows = loadDaysInRangeParsed(db, maxDays);

    for (const { dateKey, day } of dayRows) {
      if (patterns === null) {
        stats.totalPromptTokens += day.promptTokens || 0;
        stats.totalCompletionTokens += day.completionTokens || 0;
        stats.totalCachedTokens += day.cachedTokens || 0;
        stats.totalCost += day.cost || 0;

        for (const [prov, p] of Object.entries(day.byProvider || {})) {
          if (!stats.byProvider[prov]) stats.byProvider[prov] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
          stats.byProvider[prov].requests += p.requests || 0;
          stats.byProvider[prov].promptTokens += p.promptTokens || 0;
          stats.byProvider[prov].completionTokens += p.completionTokens || 0;
          stats.byProvider[prov].cachedTokens += p.cachedTokens || 0;
          stats.byProvider[prov].cost += p.cost || 0;
        }
      }

      for (const [mk, m] of Object.entries(day.byModel || {})) {
        const rawModel = m.rawModel || mk.split("|")[0];
        if (!modelAllowed(rawModel)) continue;
        const provider = m.provider || mk.split("|")[1] || "";
        const statsKey = provider ? `${rawModel} (${provider})` : rawModel;
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        if (!stats.byModel[statsKey]) {
          stats.byModel[statsKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, resolvedModel: m.resolvedModel || undefined, lastUsed: dateKey };
        }
        stats.byModel[statsKey].requests += m.requests || 0;
        stats.byModel[statsKey].promptTokens += m.promptTokens || 0;
        stats.byModel[statsKey].completionTokens += m.completionTokens || 0;
        stats.byModel[statsKey].cachedTokens += m.cachedTokens || 0;
        stats.byModel[statsKey].cost += m.cost || 0;
        if (dateKey > (stats.byModel[statsKey].lastUsed || "")) stats.byModel[statsKey].lastUsed = dateKey;

        // Day totals and provider buckets carry no model dimension, so in
        // restricted mode they are rebuilt from the matching model buckets.
        if (patterns !== null) {
          stats.totalPromptTokens += m.promptTokens || 0;
          stats.totalCompletionTokens += m.completionTokens || 0;
          stats.totalCachedTokens += m.cachedTokens || 0;
          stats.totalCost += m.cost || 0;

          if (provider) {
            if (!stats.byProvider[provider]) stats.byProvider[provider] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0 };
            stats.byProvider[provider].requests += m.requests || 0;
            stats.byProvider[provider].promptTokens += m.promptTokens || 0;
            stats.byProvider[provider].completionTokens += m.completionTokens || 0;
            stats.byProvider[provider].cachedTokens += m.cachedTokens || 0;
            stats.byProvider[provider].cost += m.cost || 0;
          }
        }
      }

      for (const [connId, a] of Object.entries(day.byAccount || {})) {
        const accountName = connectionMap[connId] || `Account ${connId.slice(0, 8)}...`;
        const rawModel = a.rawModel || "";
        if (!modelAllowed(rawModel)) continue;
        const provider = a.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        const accountKey = `${rawModel} (${provider} - ${accountName})`;
        if (!stats.byAccount[accountKey]) {
          stats.byAccount[accountKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, connectionId: connId, accountName, lastUsed: dateKey };
        }
        stats.byAccount[accountKey].requests += a.requests || 0;
        stats.byAccount[accountKey].promptTokens += a.promptTokens || 0;
        stats.byAccount[accountKey].completionTokens += a.completionTokens || 0;
        stats.byAccount[accountKey].cachedTokens += a.cachedTokens || 0;
        stats.byAccount[accountKey].cost += a.cost || 0;
        if (dateKey > (stats.byAccount[accountKey].lastUsed || "")) stats.byAccount[accountKey].lastUsed = dateKey;
      }

      for (const [akKey, ak] of Object.entries(day.byApiKey || {})) {
        const rawModel = ak.rawModel || "";
        if (!modelAllowed(rawModel)) continue;
        const provider = ak.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        const apiKeyVal = ak.apiKey;
        const keyInfo = apiKeyVal ? apiKeyMap[apiKeyVal] : null;
        const keyName = keyInfo?.name || (apiKeyVal ? apiKeyVal.slice(0, 8) + "..." : "Local (No API Key)");
        const apiKeyMasked = maskApiKey(apiKeyVal);
        const apiKeyKey = apiKeyMasked || "local-no-key";
        if (!stats.byApiKey[akKey]) {
          stats.byApiKey[akKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, apiKeyMasked, keyName, apiKeyKey, lastUsed: dateKey };
        }
        stats.byApiKey[akKey].requests += ak.requests || 0;
        stats.byApiKey[akKey].promptTokens += ak.promptTokens || 0;
        stats.byApiKey[akKey].completionTokens += ak.completionTokens || 0;
        stats.byApiKey[akKey].cachedTokens += ak.cachedTokens || 0;
        stats.byApiKey[akKey].cost += ak.cost || 0;
        if (dateKey > (stats.byApiKey[akKey].lastUsed || "")) stats.byApiKey[akKey].lastUsed = dateKey;
      }

      for (const [epKey, ep] of Object.entries(day.byEndpoint || {})) {
        const endpoint = ep.endpoint || epKey.split("|")[0] || "Unknown";
        const rawModel = ep.rawModel || "";
        if (!modelAllowed(rawModel)) continue;
        const provider = ep.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        if (!stats.byEndpoint[epKey]) {
          stats.byEndpoint[epKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, endpoint, rawModel, provider: providerDisplayName, lastUsed: dateKey };
        }
        stats.byEndpoint[epKey].requests += ep.requests || 0;
        stats.byEndpoint[epKey].promptTokens += ep.promptTokens || 0;
        stats.byEndpoint[epKey].completionTokens += ep.completionTokens || 0;
        stats.byEndpoint[epKey].cachedTokens += ep.cachedTokens || 0;
        stats.byEndpoint[epKey].cost += ep.cost || 0;
        if (dateKey > (stats.byEndpoint[epKey].lastUsed || "")) stats.byEndpoint[epKey].lastUsed = dateKey;
      }
    }

    // Overlay precise lastUsed timestamps from history via SQL GROUP BY instead of scanning all raw rows in JS.
    const OVERLAY_WINDOW_MS = 2 * 86400000;
    const overlayCutoff = Math.max(
      maxDays ? Date.now() - maxDays * 86400000 : 0,
      Date.now() - OVERLAY_WINDOW_MS
    );
    const histRows = db.all(
      `SELECT provider, model, connectionId, apiKey, endpoint, MAX(timestamp) AS lastUsed
       FROM usageHistory
       WHERE timestamp >= ?
       GROUP BY provider, model, connectionId, apiKey, endpoint`,
      [new Date(overlayCutoff).toISOString()]
    );
    for (const e of histRows) {
      const ts = e.lastUsed;
      if (!ts || !modelAllowed(e.model)) continue;
      const modelKey = e.provider ? `${e.model} (${e.provider})` : e.model;
      if (stats.byModel[modelKey] && isNewerTimestamp(ts, stats.byModel[modelKey].lastUsed)) stats.byModel[modelKey].lastUsed = ts;

      if (e.connectionId) {
        const accountName = connectionMap[e.connectionId] || `Account ${e.connectionId.slice(0, 8)}...`;
        const accountKey = `${e.model} (${e.provider} - ${accountName})`;
        if (stats.byAccount[accountKey] && isNewerTimestamp(ts, stats.byAccount[accountKey].lastUsed)) stats.byAccount[accountKey].lastUsed = ts;
      }

      const apiKeyKey = (e.apiKey && typeof e.apiKey === "string")
        ? `${e.apiKey}|${e.model}|${e.provider || "unknown"}`
        : "local-no-key";
      if (stats.byApiKey[apiKeyKey] && isNewerTimestamp(ts, stats.byApiKey[apiKeyKey].lastUsed)) stats.byApiKey[apiKeyKey].lastUsed = ts;

      const endpoint = e.endpoint || "Unknown";
      const endpointKey = `${endpoint}|${e.model}|${e.provider || "unknown"}`;
      if (stats.byEndpoint[endpointKey] && isNewerTimestamp(ts, stats.byEndpoint[endpointKey].lastUsed)) stats.byEndpoint[endpointKey].lastUsed = ts;
    }
  } else {
    aggregateHistoryIntoStats(db, stats, {
      period,
      filterApiKey: effectiveApiKey,
      modelAllowed,
      connectionMap,
      providerNodeNameMap,
      apiKeyMap,
    });
  }

  stats.totalRequests = Object.values(stats.byProvider).reduce((sum, p) => sum + (p.requests || 0), 0);
  stats.byApiKey = withRedactedApiKeyBuckets(stats.byApiKey);
  return stats;
}

export async function getUsageStats(period = "all", filterApiKey = null, allowedModels = "*", keyId = null) {
  const db = await getAdapter();
  ensureCacheAdapter(db);
  const cacheKey = `${period}|${filterApiKey || ""}|${allowedModels || "*"}|${keyId || ""}`;
  const cached = queryCaches.stats.get(cacheKey);
  if (cached && Date.now() - cached.ts < USAGE_CACHE_TTL_MS) {
    if (cached.value === null) return null;
    const connectionMap = await getConnectionMapCached(db);
    const hasKeyScope = Boolean(filterApiKey || keyId !== null);
    return {
      ...cached.value,
      pending: hasKeyScope ? {} : pendingRequests,
      activeRequests: buildActiveRequestsList(hasKeyScope ? "__scoped__" : null, connectionMap),
      errorProvider: (!hasKeyScope && Date.now() - lastErrorProvider.ts < 10000) ? lastErrorProvider.provider : "",
    };
  }

  const existingFlight = queryCaches.inFlightStats.get(cacheKey);
  if (existingFlight) {
    const res = await existingFlight;
    if (res === null) return null;
    const connectionMap = await getConnectionMapCached(db);
    const hasKeyScope = Boolean(filterApiKey || keyId !== null);
    return {
      ...res,
      pending: hasKeyScope ? {} : pendingRequests,
      activeRequests: buildActiveRequestsList(hasKeyScope ? "__scoped__" : null, connectionMap),
      errorProvider: (!hasKeyScope && Date.now() - lastErrorProvider.ts < 10000) ? lastErrorProvider.provider : "",
    };
  }

  const p = Promise.resolve().then(() => computeUsageStats(db, period, filterApiKey, allowedModels, keyId));
  queryCaches.inFlightStats.set(cacheKey, p);
  try {
    const result = await p;
    setBoundedCache(queryCaches.stats, cacheKey, { value: result, ts: Date.now() });
    return result;
  } finally {
    queryCaches.inFlightStats.delete(cacheKey);
  }
}

function computeChartData(db, period = "7d", filterApiKey = null, allowedModels = "*") {
  const now = Date.now();
  const patterns = parseAllowedModels(allowedModels);
  const modelAllowed = (model) => matchesModelPatterns(patterns, model);

  // For "today" and "24h", aggregate hourly buckets in SQLite instead of pulling every raw row into JS.
  if (period === "today") {
    const bucketCount = 24;
    const bucketMs = 3600000;
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const startTime = startOfDay.getTime();
    const endTime = startTime + bucketCount * bucketMs;
    const labelFn = (ts) => new Date(ts).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
    const buckets = Array.from({ length: bucketCount }, (_, i) => ({ label: labelFn(startTime + i * bucketMs), tokens: 0, cost: 0, requests: 0 }));

    const sql = filterApiKey
      ? `SELECT CAST((ROUND(unixepoch(timestamp, 'subsec') * 1000.0) - ?) AS INTEGER) / 3600000 AS bucketIdx,
                model,
                COUNT(*) AS requests,
                SUM(COALESCE(promptTokens, 0) + COALESCE(completionTokens, 0)) AS tokens,
                SUM(COALESCE(cost, 0)) AS cost
         FROM usageHistory
         WHERE timestamp >= ? AND timestamp < ? AND apiKey = ?
         GROUP BY bucketIdx, model`
      : `SELECT CAST((ROUND(unixepoch(timestamp, 'subsec') * 1000.0) - ?) AS INTEGER) / 3600000 AS bucketIdx,
                model,
                COUNT(*) AS requests,
                SUM(COALESCE(promptTokens, 0) + COALESCE(completionTokens, 0)) AS tokens,
                SUM(COALESCE(cost, 0)) AS cost
         FROM usageHistory
         WHERE timestamp >= ? AND timestamp < ?
         GROUP BY bucketIdx, model`;
    const params = filterApiKey
      ? [startTime, new Date(startTime).toISOString(), new Date(endTime).toISOString(), filterApiKey]
      : [startTime, new Date(startTime).toISOString(), new Date(endTime).toISOString()];
    const rows = db.all(sql, params);
    for (const r of rows) {
      if (!modelAllowed(r.model)) continue;
      const idx = Number(r.bucketIdx);
      if (Number.isInteger(idx) && idx >= 0 && idx < bucketCount) {
        buckets[idx].tokens += Number(r.tokens) || 0;
        buckets[idx].cost += Number(r.cost) || 0;
        buckets[idx].requests += Number(r.requests) || 0;
      }
    }
    return buckets;
  }

  if (period === "24h") {
    const bucketCount = 24;
    const bucketMs = 3600000;
    const labelFn = (ts) => new Date(ts).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
    const startTime = now - bucketCount * bucketMs;
    const buckets = Array.from({ length: bucketCount }, (_, i) => ({ label: labelFn(startTime + i * bucketMs), tokens: 0, cost: 0, requests: 0 }));

    const sql = filterApiKey
      ? `SELECT CAST((ROUND(unixepoch(timestamp, 'subsec') * 1000.0) - ?) AS INTEGER) / 3600000 AS bucketIdx,
                model,
                COUNT(*) AS requests,
                SUM(COALESCE(promptTokens, 0) + COALESCE(completionTokens, 0)) AS tokens,
                SUM(COALESCE(cost, 0)) AS cost
         FROM usageHistory
         WHERE timestamp >= ? AND timestamp <= ? AND apiKey = ?
         GROUP BY bucketIdx, model`
      : `SELECT CAST((ROUND(unixepoch(timestamp, 'subsec') * 1000.0) - ?) AS INTEGER) / 3600000 AS bucketIdx,
                model,
                COUNT(*) AS requests,
                SUM(COALESCE(promptTokens, 0) + COALESCE(completionTokens, 0)) AS tokens,
                SUM(COALESCE(cost, 0)) AS cost
         FROM usageHistory
         WHERE timestamp >= ? AND timestamp <= ?
         GROUP BY bucketIdx, model`;
    const params = filterApiKey
      ? [startTime, new Date(startTime).toISOString(), new Date(now).toISOString(), filterApiKey]
      : [startTime, new Date(startTime).toISOString(), new Date(now).toISOString()];
    const rows = db.all(sql, params);
    for (const r of rows) {
      if (!modelAllowed(r.model)) continue;
      const rawIdx = Number(r.bucketIdx);
      if (!Number.isInteger(rawIdx) || rawIdx < 0) continue;
      const idx = Math.min(rawIdx, bucketCount - 1);
      buckets[idx].tokens += Number(r.tokens) || 0;
      buckets[idx].cost += Number(r.cost) || 0;
      buckets[idx].requests += Number(r.requests) || 0;
    }
    return buckets;
  }

  // For "all", "7d", "30d", "60d" - use daily buckets
  const labelFn = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });

  let startTime;
  let bucketCount;
  if (period === "all") {
    const earliestRow = db.get(`SELECT MIN(timestamp) as minTs FROM usageHistory${filterApiKey ? ' WHERE apiKey = ?' : ''}`, filterApiKey ? [filterApiKey] : []);
    if (!earliestRow?.minTs) return [];
    const earliest = new Date(earliestRow.minTs);
    earliest.setHours(0, 0, 0, 0);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    bucketCount = Math.max(1, Math.round((today - earliest) / 86400000) + 1);
    startTime = earliest.getTime();
  } else {
    bucketCount = period === "7d" ? 7 : period === "30d" ? 30 : 60;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    startTime = today.getTime() - (bucketCount - 1) * 86400000;
  }

  if (filterApiKey) {
    // Pre-aggregate by minute + model in SQL so multi-week API-key charts don't scan/loop every raw row in JS.
    const sql = `SELECT substr(timestamp, 1, 16) AS tsMin, MIN(timestamp) AS sampleTs, model,
                        COUNT(*) AS requests,
                        SUM(COALESCE(promptTokens, 0) + COALESCE(completionTokens, 0)) AS tokens,
                        SUM(COALESCE(cost, 0)) AS cost
                 FROM usageHistory
                 WHERE timestamp >= ? AND apiKey = ?
                 GROUP BY tsMin, model`;
    const params = [new Date(startTime).toISOString(), filterApiKey];
    const rows = db.all(sql, params);

    const dayMap = {};
    const minuteToDateKey = new Map();
    for (const r of rows) {
      if (!modelAllowed(r.model)) continue;
      let dateKey = minuteToDateKey.get(r.tsMin);
      if (!dateKey) {
        const d = new Date(r.sampleTs);
        dateKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        minuteToDateKey.set(r.tsMin, dateKey);
      }
      if (!dayMap[dateKey]) dayMap[dateKey] = { tokens: 0, cost: 0, requests: 0 };
      dayMap[dateKey].tokens += Number(r.tokens) || 0;
      dayMap[dateKey].cost += Number(r.cost) || 0;
      dayMap[dateKey].requests += Number(r.requests) || 0;
    }

    return Array.from({ length: bucketCount }, (_, i) => {
      const d = new Date(startTime + i * 86400000);
      const dateKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const dayData = dayMap[dateKey];
      return {
        label: labelFn(d),
        tokens: dayData ? dayData.tokens : 0,
        cost: dayData ? dayData.cost : 0,
        requests: dayData ? dayData.requests : 0,
      };
    });
  }

  // No filterApiKey - reuse cached parsed usageDaily entries
  const dayRows = loadDaysInRangeParsed(db, period === "all" ? null : bucketCount);
  const dayMap = {};
  for (const { dateKey, day: dayData } of dayRows) {
    if (patterns === null) {
      dayMap[dateKey] = dayData;
    } else {
      let totalRequests = 0;
      let totalPromptTokens = 0;
      let totalCompletionTokens = 0;
      let totalCachedTokens = 0;
      let totalCost = 0;
      for (const [mk, m] of Object.entries(dayData.byModel || {})) {
        const rawModel = m.rawModel || mk.split("|")[0];
        if (!modelAllowed(rawModel)) continue;
        totalRequests += m.requests || 0;
        totalPromptTokens += m.promptTokens || 0;
        totalCompletionTokens += m.completionTokens || 0;
        totalCachedTokens += m.cachedTokens || 0;
        totalCost += m.cost || 0;
      }
      if (totalRequests > 0) {
        dayMap[dateKey] = {
          requests: totalRequests,
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
          cachedTokens: totalCachedTokens,
          cost: totalCost,
        };
      }
    }
  }

  return Array.from({ length: bucketCount }, (_, i) => {
    const d = new Date(startTime + i * 86400000);
    const dateKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const dayData = dayMap[dateKey];
    return {
      label: labelFn(d),
      tokens: dayData ? (dayData.promptTokens || 0) + (dayData.completionTokens || 0) : 0,
      cost: dayData ? (dayData.cost || 0) : 0,
      requests: dayData ? (dayData.requests || 0) : 0,
    };
  });
}

export async function getChartData(period = "7d", filterApiKey = null, allowedModels = "*") {
  const db = await getAdapter();
  ensureCacheAdapter(db);
  const cacheKey = `${period}|${filterApiKey || ""}|${allowedModels || "*"}`;
  const cached = queryCaches.chart.get(cacheKey);
  if (cached && Date.now() - cached.ts < USAGE_CACHE_TTL_MS) {
    return cached.value;
  }
  const existingFlight = queryCaches.inFlightChart.get(cacheKey);
  if (existingFlight) return await existingFlight;

  const p = Promise.resolve().then(() => computeChartData(db, period, filterApiKey, allowedModels));
  queryCaches.inFlightChart.set(cacheKey, p);
  try {
    const result = await p;
    setBoundedCache(queryCaches.chart, cacheKey, { value: result, ts: Date.now() });
    return result;
  } finally {
    queryCaches.inFlightChart.delete(cacheKey);
  }
}

function computeHourlySparksTotals(db, period, filterApiKey, modelAllowed) {
  const bucketCount = 24;
  const bucketMs = 3600000;
  const now = Date.now();
  let startTime;
  let endTime;
  let inclusiveEnd = false;

  if (period === "today") {
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    startTime = startOfDay.getTime();
    endTime = startTime + bucketCount * bucketMs;
  } else {
    endTime = now;
    startTime = endTime - bucketCount * bucketMs;
    inclusiveEnd = true;
  }

  const totals = {
    requests: new Array(bucketCount).fill(0),
    input: new Array(bucketCount).fill(0),
    output: new Array(bucketCount).fill(0),
    cost: new Array(bucketCount).fill(0),
    cached: new Array(bucketCount).fill(0),
  };

  const upperComparator = inclusiveEnd ? "<=" : "<";
  const keyClause = filterApiKey ? " AND apiKey = ?" : "";
  const sql = `SELECT CAST((ROUND(unixepoch(timestamp, 'subsec') * 1000.0) - ?) AS INTEGER) / 3600000 AS bucketIdx,
                      model,
                      COUNT(*) AS requests,
                      SUM(COALESCE(
                        promptTokens,
                        CASE WHEN json_valid(tokens) THEN COALESCE(CAST(json_extract(tokens, '$.prompt_tokens') AS INTEGER), CAST(json_extract(tokens, '$.input_tokens') AS INTEGER), 0) ELSE 0 END
                      )) AS promptTokens,
                      SUM(COALESCE(
                        completionTokens,
                        CASE WHEN json_valid(tokens) THEN COALESCE(CAST(json_extract(tokens, '$.completion_tokens') AS INTEGER), CAST(json_extract(tokens, '$.output_tokens') AS INTEGER), 0) ELSE 0 END
                      )) AS completionTokens,
                      SUM(
                        CASE WHEN json_valid(tokens) THEN COALESCE(CAST(json_extract(tokens, '$.cached_tokens') AS INTEGER), CAST(json_extract(tokens, '$.cache_read_input_tokens') AS INTEGER), 0) ELSE 0 END
                      ) AS cachedTokens,
                      SUM(COALESCE(cost, 0)) AS cost
               FROM usageHistory
               WHERE timestamp >= ? AND timestamp ${upperComparator} ?${keyClause}
               GROUP BY bucketIdx, model`;
  const params = [startTime, new Date(startTime).toISOString(), new Date(endTime).toISOString()];
  if (filterApiKey) params.push(filterApiKey);

  const rows = db.all(sql, params);
  for (const r of rows) {
    if (!modelAllowed(r.model)) continue;
    const rawIdx = Number(r.bucketIdx);
    if (!Number.isInteger(rawIdx) || rawIdx < 0) continue;
    if (!inclusiveEnd && rawIdx >= bucketCount) continue;
    const idx = Math.min(rawIdx, bucketCount - 1);

    totals.requests[idx] += Number(r.requests) || 0;
    totals.input[idx] += Number(r.promptTokens) || 0;
    totals.output[idx] += Number(r.completionTokens) || 0;
    totals.cost[idx] += Number(r.cost) || 0;
    totals.cached[idx] += Number(r.cachedTokens) || 0;
  }

  return { bucketCount, totals };
}

/**
 * Compact per-hour (today / 24h) or per-day (7d+) totals for the Overview
 * sparklines (#16) plus a session-scoped activity pulse for the heatmap (#15).
 */
function computeSparks(db, period = "30d", filterApiKey = null, allowedModels = "*") {
  const patterns = parseAllowedModels(allowedModels);
  const modelAllowed = (model) => matchesModelPatterns(patterns, model);

  const isHourly = period === "today" || period === "24h";
  const DAYS = { today: 1, "24h": 1, "7d": 7, "30d": 30, "60d": 60, all: 60 }[period] || 30;
  let totals;
  let buckets = DAYS;

  if (isHourly) {
    const hourly = computeHourlySparksTotals(db, period, filterApiKey, modelAllowed);
    totals = hourly.totals;
    buckets = hourly.bucketCount;
  } else {
    totals = { requests: [], input: [], output: [], cost: [], cached: [] };
    const rows = loadDaysInRangeParsed(db, DAYS);
    const byKey = {};
    for (const r of rows) byKey[r.dateKey] = r.day;

    for (let i = DAYS - 1; i >= 0; i -= 1) {
      const key = offsetKey(i);
      const day = byKey[key];
      if (!day) {
        totals.requests.push(0); totals.input.push(0); totals.output.push(0);
        totals.cost.push(0); totals.cached.push(0);
        continue;
      }
      const dayCached = Object.values(day.byModel || {}).reduce(
        (sum, m) => sum + (Number(m.cachedTokens) || 0), 0,
      );
      if (patterns === null && !filterApiKey) {
        totals.requests.push(Number(day.requests) || 0);
        totals.input.push(Number(day.promptTokens) || 0);
        totals.output.push(Number(day.completionTokens) || 0);
        totals.cost.push(Number(day.cost) || 0);
        totals.cached.push(dayCached);
        continue;
      }
      let req = 0, pin = 0, pout = 0, cost = 0, cached = 0;
      for (const [mk, m] of Object.entries(day.byModel || {})) {
        const rawModel = m.rawModel || String(mk).split("|")[0];
        if (!modelAllowed(rawModel)) continue;
        req += Number(m.requests) || 0;
        pin += Number(m.promptTokens) || 0;
        pout += Number(m.completionTokens) || 0;
        cost += Number(m.cost) || 0;
        cached += Number(m.cachedTokens) || 0;
      }
      totals.requests.push(req); totals.input.push(pin); totals.output.push(pout);
      totals.cost.push(cost); totals.cached.push(cached);
    }
  }

  const keyRows = filterApiKey
    ? db.all(
        `SELECT timestamp FROM usageHistory WHERE apiKey = ? ORDER BY id DESC LIMIT 500`,
        [filterApiKey],
      )
    : db.all(`SELECT timestamp FROM usageHistory ORDER BY id DESC LIMIT 500`);
  const heatTimestamps = keyRows.map((r) => r.timestamp);

  return { days: DAYS, granularity: isHourly ? "hour" : "day", buckets, totals, heatTimestamps };
}

export async function getSparks(period = "30d", filterApiKey = null, allowedModels = "*") {
  const db = await getAdapter();
  ensureCacheAdapter(db);
  const cacheKey = `${period}|${filterApiKey || ""}|${allowedModels || "*"}`;
  const cached = queryCaches.sparks.get(cacheKey);
  if (cached && Date.now() - cached.ts < USAGE_CACHE_TTL_MS) {
    return cached.value;
  }
  const existingFlight = queryCaches.inFlightSparks.get(cacheKey);
  if (existingFlight) return await existingFlight;

  const p = Promise.resolve().then(() => computeSparks(db, period, filterApiKey, allowedModels));
  queryCaches.inFlightSparks.set(cacheKey, p);
  try {
    const result = await p;
    setBoundedCache(queryCaches.sparks, cacheKey, { value: result, ts: Date.now() });
    return result;
  } finally {
    queryCaches.inFlightSparks.delete(cacheKey);
  }
}

function toLocalKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function offsetKey(daysAgo) {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  return toLocalKey(d);
}

function localCutoffKey(n) {
  return offsetKey(n - 1);
}

function formatLogDate(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getDate())}-${pad(date.getMonth() + 1)}-${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// No-op: request log is now derived from usageHistory table on read.
export async function appendRequestLog() {}

export async function getRecentLogs(limit = 200, filterApiKey = null) {
  try {
    const db = await getAdapter();
    // Fix (cross-tenant PII): apikey sessions only ever see their own rows —
    // same scoping getUsageStats already applies via filterApiKey.
    const rows = filterApiKey
      ? db.all(
          `SELECT timestamp, provider, model, connectionId, promptTokens, completionTokens, cost, status, tokens FROM usageHistory WHERE apiKey = ? ORDER BY id DESC LIMIT ?`,
          [filterApiKey, limit],
        )
      : db.all(
          `SELECT timestamp, provider, model, connectionId, promptTokens, completionTokens, cost, status, tokens FROM usageHistory ORDER BY id DESC LIMIT ?`,
          [limit],
        );
    if (!rows.length) return [];

    const connMap = {};
    try {
      const { getProviderConnections } = await import("./connectionsRepo.js");
      const connections = await getProviderConnections();
      for (const c of connections) connMap[c.id] = c.name || c.email || "";
    } catch {}

    return rows.map((r) => {
      const ts = formatLogDate(new Date(r.timestamp));
      const p = r.provider?.toUpperCase() || "-";
      const m = r.model || "-";
      const account = connMap[r.connectionId] || (r.connectionId ? r.connectionId.slice(0, 8) : "-");
      const tk = r.tokens ? parseJson(r.tokens, {}) : {};
      const sent = r.promptTokens ?? tk.prompt_tokens ?? "-";
      const received = r.completionTokens ?? tk.completion_tokens ?? "-";
      const costFormatted = Number(r.cost) > 0 ? `$${Number(r.cost).toFixed(4)}` : "$0.00";
      return `${ts} | ${m} | ${p} | ${account} | ${sent} | ${received} | ${r.status || "-"} | ${costFormatted}`;
    });
  } catch (e) {
    console.error("[usageRepo] getRecentLogs failed:", e.message);
    return [];
  }
}
