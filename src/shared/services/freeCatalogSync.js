/**
 * Background sync for free no-auth provider catalogues.
 *
 * The provider page fetches the public model list live when it opens, so any
 * single failed refresh left the suggested row empty. Syncing the list into
 * sqlite on a timer gives every consumer a durable baseline: the route serves
 * the stored list under a stale flag while a refresh is in flight or failing.
 *
 * Only providers whose catalogue is truly public participate (noAuth +
 * modelsFetcher). Authenticated per-account lists are never synced here.
 */

import { makeKv } from "@/lib/db/helpers/kvStore.js";
import { FILTERS } from "@/app/api/providers/suggested-models/filters.js";
import REGISTRY from "open-sse/providers/registry/index.js";

const kv = makeKv("freeCatalogSync");
const probeKv = makeKv("freeCatalogProbe");

const SYNC_INTERVAL_MS = 30 * 60 * 1000;
const SYNC_TIMEOUT_MS = 15000;
const SYNC_JITTER_MS = 60 * 1000;
const PROBE_TIMEOUT_MS = 8000;
const PROBE_OK_TTL_MS = 12 * 60 * 60 * 1000;
const PROBE_FAIL_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_PROBES_PER_CYCLE = 30;
const PERMANENT_REJECT_STATUSES = new Set([400, 401, 403, 404]);

let timer = null;
let bootTimer = null;
let running = false;
const inFlightProviders = new Set();

/** Providers whose catalogue is public: noAuth, visible, and fetchable. */
export function syncableFreeProviders() {
  return (REGISTRY || []).filter(
    (r) => r?.noAuth && !r?.hidden && r?.modelsFetcher?.url && FILTERS[r.modelsFetcher.type],
  );
}

/** True when a noAuth provider exposes a standard OpenAI-compatible /chat/completions endpoint. */
export function isProbeableChatEntry(entry) {
  const baseUrl = entry?.transport?.baseUrl;
  const format = entry?.transport?.format;
  const executor = entry?.executor;
  return (
    Boolean(entry?.noAuth) &&
    (!executor || executor === "default") &&
    (!format || format === "openai") &&
    typeof baseUrl === "string" &&
    baseUrl.startsWith("http") &&
    baseUrl.endsWith("/chat/completions")
  );
}

function isProbeFresh(cached, now) {
  if (!cached || typeof cached.checkedAt !== "number") return false;
  const ttl = cached.ok ? PROBE_OK_TTL_MS : PROBE_FAIL_TTL_MS;
  return now - cached.checkedAt < ttl;
}

async function probeSingleModel(entry, modelId) {
  const headers = {
    "Content-Type": "application/json",
    ...(entry.transport?.headers || {}),
  };
  delete headers.Authorization;
  delete headers.authorization;

  try {
    const res = await fetch(entry.transport.baseUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 1,
        stream: false,
      }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const status = res.status;
    await res.body?.cancel().catch(() => {});
    if (res.ok) return { ok: true, status };
    if (PERMANENT_REJECT_STATUSES.has(status)) return { ok: false, status };
    return null; // transient (429/5xx): do not overwrite valid cache
  } catch {
    return null; // network/timeout: transient
  }
}

/** Filter models immediately using cached probe verdicts (non-blocking, no network). */
export async function filterByProbeCache(entry, models) {
  if (!isProbeableChatEntry(entry) || !Array.isArray(models) || models.length === 0) {
    return models;
  }
  const now = Date.now();
  const kept = [];
  for (const m of models) {
    const cached = await probeKv.get(`${entry.id}:${m.id}`, null).catch(() => null);
    if (cached && cached.ok === false && isProbeFresh(cached, now)) continue;
    kept.push(m);
  }
  return kept;
}

/** Sequentially probe uncached/stale models and return only verified/non-rejected ones. */
async function probeAndFilterModels(entry, models) {
  if (!isProbeableChatEntry(entry) || !Array.isArray(models) || models.length === 0) {
    return models;
  }
  const now = Date.now();
  const kept = [];
  let probesUsed = 0;

  for (const m of models) {
    const key = `${entry.id}:${m.id}`;
    const cached = await probeKv.get(key, null).catch(() => null);
    if (isProbeFresh(cached, now)) {
      if (cached.ok) kept.push(m);
      continue;
    }

    if (probesUsed >= MAX_PROBES_PER_CYCLE) {
      if (!cached || cached.ok !== false) kept.push(m);
      continue;
    }

    probesUsed++;
    const verdict = await probeSingleModel(entry, m.id);
    if (verdict) {
      await probeKv.set(key, { ...verdict, checkedAt: Date.now() }).catch(() => {});
      if (verdict.ok) kept.push(m);
    } else if (!cached || cached.ok !== false) {
      kept.push(m);
    }
  }
  return kept;
}

export async function syncOneFreeCatalog(entry) {
  if (inFlightProviders.has(entry.id)) return 0;
  inFlightProviders.add(entry.id);
  try {
    const { url, type } = entry.modelsFetcher;
    const res = await fetch(url, {
      signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
      headers: type === "opencode-free" ? { "x-opencode-client": "cli", "User-Agent": "opencode/latest/2.0.29/cli" } : undefined,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`upstream ${res.status}`);
    }
    const json = await res.json();
    const raw = json?.data ?? json?.models ?? json;
    const filtered = FILTERS[type](Array.isArray(raw) ? raw : []);
    if (!filtered.length) throw new Error("upstream returned no usable models");
    const data = await probeAndFilterModels(entry, filtered);
    if (!data.length) throw new Error("no verified no-auth models after probe");
    await kv.set(entry.id, { data, syncedAt: Date.now(), url });
    return data.length;
  } finally {
    inFlightProviders.delete(entry.id);
  }
}

export async function syncAllFreeCatalogs() {
  const out = {};
  for (const entry of syncableFreeProviders()) {
    try {
      out[entry.id] = { ok: true, models: await syncOneFreeCatalog(entry) };
    } catch (e) {
      out[entry.id] = { ok: false, error: String((e && e.message) || e).slice(0, 120) };
    }
  }
  return out;
}

export async function getSyncedFreeCatalog(providerId) {
  if (!providerId) return null;
  const row = await kv.get(providerId, null).catch(() => null);
  if (!row || !Array.isArray(row.data) || row.data.length === 0) return null;
  return row;
}

export function startFreeCatalogSync() {
  if (timer) return;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await syncAllFreeCatalogs();
    } catch {
      // One failed cycle never kills the timer; the next interval retries.
    } finally {
      running = false;
    }
  };
  // First pass shortly after boot (with jitter so restarts do not thunder),
  // then every half hour.
  bootTimer = setTimeout(run, Math.floor(Math.random() * SYNC_JITTER_MS));
  bootTimer.unref?.();
  timer = setInterval(run, SYNC_INTERVAL_MS);
  timer.unref?.();
  const stop = () => {
    if (bootTimer) clearTimeout(bootTimer);
    if (timer) clearInterval(timer);
    bootTimer = null;
    timer = null;
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

export const __test__ = { syncableFreeProviders, isProbeableChatEntry, SYNC_INTERVAL_MS };
