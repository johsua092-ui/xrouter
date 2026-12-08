import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";

const BIN_CACHE_TTL_MS = 30_000;
const STATUSES_CACHE_TTL_MS = 20_000;
const BIN_CACHE_GLOBAL_KEY = "__xrouterCliBinCache";
const DIR_CACHE_GLOBAL_KEY = "__xrouterCliPathDirCache";
const STATUSES_CACHE_GLOBAL_KEY = "__xrouterCliStatusesCache";

function getMapStore(key) {
  if (!(globalThis[key] instanceof Map)) {
    globalThis[key] = new Map();
  }
  return globalThis[key];
}

function getStatusesCacheState() {
  if (!globalThis[STATUSES_CACHE_GLOBAL_KEY] || typeof globalThis[STATUSES_CACHE_GLOBAL_KEY] !== "object") {
    globalThis[STATUSES_CACHE_GLOBAL_KEY] = { value: null, expiresAt: 0, inflight: null };
  }
  return globalThis[STATUSES_CACHE_GLOBAL_KEY];
}

async function canAccess(targetPath, mode) {
  try {
    await fs.access(targetPath, mode);
    return true;
  } catch {
    return false;
  }
}

async function getDirEntrySet(dir, isWin) {
  const dirCache = getMapStore(DIR_CACHE_GLOBAL_KEY);
  const key = isWin ? dir.toLowerCase() : dir;
  const now = Date.now();
  const cached = dirCache.get(key);
  if (cached && now < cached.expiresAt) {
    return cached.entries;
  }
  if (cached?.inflight) {
    return cached.inflight;
  }

  const inflight = fs
    .readdir(dir)
    .then((names) => new Set(isWin ? names.map((n) => n.toLowerCase()) : names))
    .catch(() => new Set())
    .then((entries) => {
      if (dirCache.size >= 300) {
        dirCache.delete(dirCache.keys().next().value);
      }
      dirCache.set(key, { entries, expiresAt: Date.now() + BIN_CACHE_TTL_MS });
      return entries;
    });

  dirCache.set(key, { entries: null, expiresAt: 0, inflight });
  return inflight;
}

function uniqueDirs(dirs, isWin) {
  const seen = new Set();
  const out = [];
  for (const raw of dirs) {
    if (!raw) continue;
    const cleaned = raw.trim().replace(/^"(.*)"$/, "$1");
    if (!cleaned) continue;
    const key = isWin ? cleaned.toLowerCase() : cleaned;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

/**
 * Pure Node.js PATH + filesystem binary lookup. Shares directory listings across
 * concurrent callers and avoids spawning `cmd.exe` / `where` / `which` processes.
 */
export async function isCommandAvailable(binName, { includeNpmGlobal = false, extraDirs = [], candidates = [] } = {}) {
  const isWin = process.platform === "win32";
  const pathEnv = process.env.PATH || process.env.Path || "";
  const cacheKey = `${binName}|${includeNpmGlobal ? 1 : 0}|${extraDirs.join(";")}|${candidates.join(";")}|${pathEnv}`;
  const binCache = getMapStore(BIN_CACHE_GLOBAL_KEY);
  const cached = binCache.get(cacheKey);
  const now = Date.now();
  if (cached && now < cached.expiresAt) {
    return cached.found;
  }

  const npmDir = isWin && includeNpmGlobal && process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : null;
  const searchDirs = uniqueDirs(
    [npmDir, ...extraDirs, ...pathEnv.split(path.delimiter)],
    isWin
  );

  const dirSets = await Promise.all(searchDirs.map((dir) => getDirEntrySet(dir, isWin)));
  let found = false;

  if (isWin) {
    const pathext = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
      .split(";")
      .map((ext) => ext.trim().toLowerCase())
      .filter(Boolean);
    const lowerBin = binName.toLowerCase();
    const hasExt = path.extname(lowerBin) !== "";
    const fileNames = hasExt ? [lowerBin] : [lowerBin, ...pathext.map((ext) => `${lowerBin}${ext}`)];

    for (const entries of dirSets) {
      if (fileNames.some((name) => entries.has(name))) {
        found = true;
        break;
      }
    }
  } else {
    for (let i = 0; i < searchDirs.length; i += 1) {
      if (dirSets[i].has(binName)) {
        if (await canAccess(path.join(searchDirs[i], binName), fsConstants.X_OK)) {
          found = true;
          break;
        }
      }
    }
  }

  if (!found && candidates.length > 0) {
    const candidateHits = await Promise.all(candidates.map((p) => canAccess(p, fsConstants.F_OK)));
    found = candidateHits.some(Boolean);
  }

  if (binCache.size >= 200) {
    binCache.delete(binCache.keys().next().value);
  }
  binCache.set(cacheKey, { found, expiresAt: Date.now() + BIN_CACHE_TTL_MS });
  return found;
}

export function isSummaryRequest(request) {
  if (!request) return false;
  try {
    const sp = request.nextUrl?.searchParams || new URL(request.url, "http://localhost").searchParams;
    return sp.get("summary") === "1";
  } catch {
    return false;
  }
}

export function isRefreshRequest(request) {
  if (!request) return false;
  try {
    const sp = request.nextUrl?.searchParams || new URL(request.url, "http://localhost").searchParams;
    return sp.get("refresh") === "1";
  } catch {
    return false;
  }
}

export function withTimeout(promise, timeoutMs = 2500, fallback = null) {
  let timer;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    timeoutPromise,
  ]);
}

export async function getCachedCliStatuses(fetcher, { forceRefresh = false, ttlMs = STATUSES_CACHE_TTL_MS } = {}) {
  const state = getStatusesCacheState();
  const now = Date.now();
  if (!forceRefresh && state.value && now < state.expiresAt) {
    return state.value;
  }
  if (!forceRefresh && state.inflight) {
    return state.inflight;
  }
  const run = Promise.resolve()
    .then(fetcher)
    .then((data) => {
      state.value = data;
      state.expiresAt = Date.now() + ttlMs;
      return data;
    })
    .finally(() => {
      if (state.inflight === run) state.inflight = null;
    });
  state.inflight = run;
  return run;
}

export function invalidateCliStatusesCache() {
  const state = getStatusesCacheState();
  state.value = null;
  state.expiresAt = 0;
}
