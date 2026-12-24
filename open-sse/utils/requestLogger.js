// Request debug logger with DATA_DIR storage & bounded FIFO retention.
// Designed for zero memory/FD leaks: no interval timers, no retained stream
// buffers, and single-flight async directory pruning.

import { THINKING_LIMITS } from "../config/runtimeConfig.js";
import {
  CHAT_SIGNATURE, CLAUDE_SIGNATURE_FIELDS, DETAIL_SIGNATURE_FIELDS, PRIVATE_REASONING_FIELDS,
} from "../translator/schema/index.js";

export function redactReasoning(key, value) {
  if (PRIVATE_REASONING_FIELDS.has(key)) return "[redacted]";
  if (key && (CLAUDE_SIGNATURE_FIELDS.get(this?.type) === key || DETAIL_SIGNATURE_FIELDS.get(this?.type) === key)) return "[redacted]";
  if (typeof value === "string" && (key === "id" || key === "tool_call_id" || key === "call_id") && value.includes(CHAT_SIGNATURE.idDelimiter)) return "[redacted]";
  return value;
}

// Raw network chunks can split even the field name. Only log complete, parseable SSE lines.
function createReasoningLogFilter() {
  const maxLineChars = THINKING_LIMITS.frameChars;
  let pending = "";
  let skipping = false;
  return chunk => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop();
    let result = "";
    for (const line of lines) {
      if (!skipping && line.length <= maxLineChars) {
        const text = line.trim();
        if (!text || /^event: *[\w.-]+$/.test(text) || text === "data: [DONE]") result += line + "\n";
        else if (text.startsWith("data:")) {
          try {
            result += "data: " + JSON.stringify(JSON.parse(text.slice(5)), redactReasoning) + "\n";
          } catch {
            result += "data: [omitted]\n";
          }
        }
      }
      skipping = false;
    }
    if (pending.length > maxLineChars) skipping = true;
    if (skipping) pending = "";
    return result;
  };
}

const isNode = typeof process !== "undefined" && process.versions?.node && typeof window === "undefined";

const DEFAULT_MAX_AGE_HOURS = 24;
const DEFAULT_MAX_SESSIONS = 500;
const DEFAULT_MAX_SIZE_MB = 256;
const PRUNE_EVERY_SESSIONS = 20;
const PRUNE_COOLDOWN_MS = 5 * 60 * 1000;
const EMERGENCY_PRUNE_COOLDOWN_MS = 10 * 1000;
const ERROR_LOG_COOLDOWN_MS = 30 * 1000;
const PROTECT_RECENT_MS = 5000;
const MAX_WALK_DEPTH = 3;

let nodeModsPromise = null;
let fsMod = null;
let pathMod = null;
let osMod = null;

let cachedEnvKey = null;
let cachedLogsDir = null;

let sessionCounter = 0;
let lastPruneAt = 0;
let lastEmergencyPruneAt = 0;
let lastErrorLogAt = 0;
let activePrunePromise = null;
let activePruneKey = null;

const NO_OP_LOGGER = Object.freeze({
  sessionPath: null,
  logClientRawRequest() {},
  logRawRequest() {},
  logOpenAIRequest() {},
  logTargetRequest() {},
  logProviderResponse() {},
  appendProviderChunk() {},
  appendOpenAIChunk() {},
  logConvertedResponse() {},
  appendConvertedChunk() {},
  logError() {},
});

function isLoggingEnabled() {
  return typeof process !== "undefined" && process.env?.ENABLE_REQUEST_LOGS === "true";
}

function parseNonNegativeNumber(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function isInvalidWindowsUnixPath(dirPath) {
  return typeof process !== "undefined" && process.platform === "win32" && /^\//.test(dirPath);
}

async function ensureNodeModules() {
  if (!isNode) return false;
  if (fsMod && pathMod && osMod) return true;
  if (!nodeModsPromise) {
    nodeModsPromise = Promise.all([
      import("node:fs"),
      import("node:path"),
      import("node:os"),
    ])
      .then(([fs, path, os]) => {
        fsMod = fs.default || fs;
        pathMod = path.default || path;
        osMod = os.default || os;
        return true;
      })
      .catch(() => false)
      .finally(() => {
        nodeModsPromise = null;
      });
  }
  return nodeModsPromise;
}

function getDataDirCandidates() {
  const candidates = [];
  const configuredDataDir = process.env?.DATA_DIR?.trim();
  if (configuredDataDir && !isInvalidWindowsUnixPath(configuredDataDir)) {
    candidates.push(configuredDataDir);
  }
  if (process.platform === "win32") {
    const appData = process.env?.APPDATA || pathMod.join(osMod.homedir(), "AppData", "Roaming");
    candidates.push(pathMod.join(appData, "xrouter"));
  }
  candidates.push(
    pathMod.join(osMod.homedir(), ".xrouter"),
    pathMod.join(osMod.homedir(), ".9router"),
    pathMod.join(osMod.tmpdir(), "xrouter"),
    pathMod.join(osMod.tmpdir(), "9router")
  );
  return candidates;
}

/**
 * Resolve writable logs directory:
 * 1. REQUEST_LOGS_DIR (if set & writable)
 * 2. <DATA_DIR>/logs (matching dataDir.js / writableDataDir.js fallback order)
 * 3. <cwd>/logs as last-resort fallback
 */
export async function resolveLogsDir({ createIfMissing = true } = {}) {
  if (!(await ensureNodeModules())) return null;

  const customLogsDir = process.env?.REQUEST_LOGS_DIR?.trim() || "";
  const dataDirEnv = process.env?.DATA_DIR?.trim() || "";
  const envKey = `${customLogsDir}|${dataDirEnv}`;
  if (cachedLogsDir && cachedEnvKey === envKey) {
    if (!createIfMissing && !fsMod.existsSync(cachedLogsDir)) return null;
    return cachedLogsDir;
  }

  const candidates = [];
  if (customLogsDir && !isInvalidWindowsUnixPath(customLogsDir)) {
    candidates.push(customLogsDir);
  }
  for (const base of getDataDirCandidates()) {
    candidates.push(pathMod.join(base, "logs"));
  }
  candidates.push(pathMod.join(typeof process.cwd === "function" ? process.cwd() : ".", "logs"));

  for (const candidate of candidates) {
    try {
      if (!createIfMissing) {
        if (!fsMod.existsSync(candidate)) continue;
        fsMod.accessSync(candidate, fsMod.constants.W_OK);
        cachedEnvKey = envKey;
        cachedLogsDir = candidate;
        return candidate;
      }
      fsMod.mkdirSync(/*turbopackIgnore: true*/ candidate, { recursive: true });
      fsMod.accessSync(candidate, fsMod.constants.W_OK);
      cachedEnvKey = envKey;
      cachedLogsDir = candidate;
      return candidate;
    } catch {
      // Try next candidate
    }
  }

  return null;
}

function logRateLimitedError(prefix, err) {
  const now = Date.now();
  if (now - lastErrorLogAt < ERROR_LOG_COOLDOWN_MS) return;
  lastErrorLogAt = now;
  console.log(prefix, err?.message || String(err));
}

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const y = date.getFullYear();
  const m = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const h = pad(date.getHours());
  const min = pad(date.getMinutes());
  const s = pad(date.getSeconds());
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${y}${m}${d}_${h}${min}${s}_${ms}`;
}

async function measureEntry(fullPath, depth = 0) {
  try {
    const st = await fsMod.promises.lstat(fullPath);
    if (st.isSymbolicLink()) return { size: 0, mtimeMs: st.mtimeMs };
    if (!st.isDirectory()) return { size: st.size, mtimeMs: st.mtimeMs };
    if (depth >= MAX_WALK_DEPTH) return { size: 0, mtimeMs: st.mtimeMs };

    let totalSize = 0;
    let latestMtimeMs = st.mtimeMs;
    const children = await fsMod.promises.readdir(fullPath, { withFileTypes: true });
    for (const child of children) {
      const childPath = pathMod.join(fullPath, child.name);
      if (child.isSymbolicLink()) continue;
      if (child.isDirectory()) {
        const sub = await measureEntry(childPath, depth + 1);
        totalSize += sub.size;
        if (sub.mtimeMs > latestMtimeMs) latestMtimeMs = sub.mtimeMs;
      } else {
        try {
          const cst = await fsMod.promises.stat(childPath);
          totalSize += cst.size;
          if (cst.mtimeMs > latestMtimeMs) latestMtimeMs = cst.mtimeMs;
        } catch {
          // Ignore file removed concurrently
        }
      }
    }
    return { size: totalSize, mtimeMs: latestMtimeMs };
  } catch {
    return null;
  }
}

async function runPruneInternal(options = {}) {
  if (!(await ensureNodeModules())) {
    return { deletedCount: 0, freedBytes: 0, remainingCount: 0, remainingBytes: 0 };
  }

  const targetDir = options.dir || (await resolveLogsDir({ createIfMissing: false }));
  if (!targetDir) {
    return { deletedCount: 0, freedBytes: 0, remainingCount: 0, remainingBytes: 0 };
  }

  const maxAgeHours = parseNonNegativeNumber(
    options.maxAgeHours ?? process.env?.REQUEST_LOGS_MAX_AGE_HOURS,
    DEFAULT_MAX_AGE_HOURS
  );
  const maxSessions = Math.floor(
    parseNonNegativeNumber(
      options.maxSessions ?? process.env?.REQUEST_LOGS_MAX_SESSIONS,
      DEFAULT_MAX_SESSIONS
    )
  );
  const maxSizeMb = parseNonNegativeNumber(
    options.maxSizeMb ?? process.env?.REQUEST_LOGS_MAX_SIZE_MB,
    DEFAULT_MAX_SIZE_MB
  );

  const maxAgeMs = maxAgeHours > 0 ? maxAgeHours * 60 * 60 * 1000 : 0;
  const maxSizeBytes = maxSizeMb > 0 ? Math.floor(maxSizeMb * 1024 * 1024) : 0;
  const nowMs = typeof options.nowMs === "number" ? options.nowMs : Date.now();
  const force = Boolean(options.force);

  let dirents;
  try {
    dirents = await fsMod.promises.readdir(targetDir, { withFileTypes: true });
  } catch {
    return { deletedCount: 0, freedBytes: 0, remainingCount: 0, remainingBytes: 0 };
  }

  const entries = [];
  for (const dirent of dirents) {
    // Preserve hidden files and the translator playground preset folder if co-located
    if (dirent.name.startsWith(".") || dirent.name === "translator") continue;
    if (!dirent.isDirectory() && !dirent.name.endsWith(".log")) continue;
    const fullPath = pathMod.join(targetDir, dirent.name);
    const info = await measureEntry(fullPath);
    if (!info) continue;
    entries.push({
      name: dirent.name,
      fullPath,
      size: info.size,
      mtimeMs: info.mtimeMs,
    });
  }

  // Sort oldest -> newest (FIFO)
  entries.sort((a, b) => (a.mtimeMs - b.mtimeMs) || a.name.localeCompare(b.name));

  let deletedCount = 0;
  let freedBytes = 0;
  let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
  const remaining = [];

  // Pass 1: age-based retention
  for (const entry of entries) {
    if (maxAgeMs > 0 && nowMs - entry.mtimeMs > maxAgeMs) {
      try {
        await fsMod.promises.rm(entry.fullPath, { recursive: true, force: true });
        deletedCount++;
        freedBytes += entry.size;
        totalBytes = Math.max(0, totalBytes - entry.size);
        continue;
      } catch {
        // Keep in remaining if removal failed
      }
    }
    remaining.push(entry);
  }

  // Pass 2: FIFO count & total size cap
  let idx = 0;
  while (
    idx < remaining.length &&
    ((maxSessions > 0 && remaining.length - idx > maxSessions) ||
      (maxSizeBytes > 0 && totalBytes > maxSizeBytes))
  ) {
    const isLastEntry = remaining.length - idx === 1;
    const candidate = remaining[idx];
    // Protect a brand-new active session from being deleted while still being created
    if (isLastEntry && !force && nowMs - candidate.mtimeMs < PROTECT_RECENT_MS) {
      break;
    }
    try {
      await fsMod.promises.rm(candidate.fullPath, { recursive: true, force: true });
      deletedCount++;
      freedBytes += candidate.size;
      totalBytes = Math.max(0, totalBytes - candidate.size);
    } catch {
      // Skip if locked; continue moving forward so loop always terminates
    }
    idx++;
  }

  lastPruneAt = Date.now();
  return {
    deletedCount,
    freedBytes,
    remainingCount: remaining.length - idx,
    remainingBytes: totalBytes,
  };
}

/**
 * Prune request debug log sessions using FIFO age/count/size limits.
 * Safe under concurrency via single-flight deduplication (no leaked state).
 */
export function pruneRequestLogs(options = {}) {
  const key = options.dir || "__default__";
  if (activePrunePromise && activePruneKey === key) {
    return activePrunePromise;
  }
  const prev = activePrunePromise;
  const run = async () => {
    if (prev) {
      try {
        await prev;
      } catch {
        // Ignore prior failure
      }
    }
    return runPruneInternal(options);
  };
  activePruneKey = key;
  const promise = run().finally(() => {
    if (activePrunePromise === promise) {
      activePrunePromise = null;
      activePruneKey = null;
    }
  });
  activePrunePromise = promise;
  return promise;
}

function schedulePrune(force = false) {
  if (activePrunePromise) return;
  const now = Date.now();
  if (force) {
    if (now - lastEmergencyPruneAt < EMERGENCY_PRUNE_COOLDOWN_MS) return;
    lastEmergencyPruneAt = now;
  } else {
    const dueByCount = sessionCounter === 1 || sessionCounter % PRUNE_EVERY_SESSIONS === 0;
    const dueByTime = now - lastPruneAt >= PRUNE_COOLDOWN_MS;
    if (!dueByCount && !dueByTime) return;
  }
  pruneRequestLogs({ force }).catch(() => {});
}

function maskSensitiveHeaders(headers) {
  if (!headers) return {};
  return { ...headers };
}

async function createLogSession(sourceFormat, targetFormat, model) {
  const logsDir = await resolveLogsDir();
  if (!fsMod || !pathMod || !logsDir) return null;

  sessionCounter++;
  schedulePrune(false);

  try {
    fsMod.mkdirSync(/*turbopackIgnore: true*/ logsDir, { recursive: true });
    const timestamp = formatTimestamp();
    const safeModel = (model || "unknown").replace(/[/:\\]/g, "-");
    const folderName = `${sourceFormat}_${targetFormat}_${safeModel}_${timestamp}`;
    const sessionPath = pathMod.join(logsDir, folderName);
    fsMod.mkdirSync(sessionPath, { recursive: true });
    return sessionPath;
  } catch (err) {
    logRateLimitedError("[LOG] Failed to create log session:", err);
    if (err?.code === "ENOSPC") schedulePrune(true);
    return null;
  }
}

/**
 * Create a new log session and return logger functions.
 * @param {string} sourceFormat - Source format from client (claude, openai, etc.)
 * @param {string} targetFormat - Target format to provider (antigravity, gemini-cli, etc.)
 * @param {string} model - Model name
 * @returns {Promise<object>} Promise that resolves to logger object with methods to log each stage
 */
export async function createRequestLogger(sourceFormat, targetFormat, model) {
  if (!isLoggingEnabled()) {
    return NO_OP_LOGGER;
  }

  const sessionPath = await createLogSession(sourceFormat, targetFormat, model);
  if (!sessionPath) {
    return NO_OP_LOGGER;
  }

  let sessionDisabled = false;
  const providerFilter = createReasoningLogFilter();
  const clientFilter = createReasoningLogFilter();
  const intermediateFilter = createReasoningLogFilter();

  const handleWriteError = (label, err) => {
    logRateLimitedError(`[LOG] Failed to ${label}:`, err);
    if (err?.code === "ENOSPC") {
      sessionDisabled = true;
      schedulePrune(true);
    }
  };

  const writeSessionJson = (filename, data) => {
    if (sessionDisabled || !fsMod || !pathMod) return;
    try {
      const filePath = pathMod.join(sessionPath, filename);
      fsMod.writeFileSync(filePath, JSON.stringify(data, redactReasoning, 2));
    } catch (err) {
      handleWriteError(`write ${filename}`, err);
    }
  };

  const appendSessionChunk = (filename, chunk) => {
    if (sessionDisabled || !fsMod || !pathMod) return;
    try {
      const filePath = pathMod.join(sessionPath, filename);
      fsMod.appendFileSync(filePath, chunk);
    } catch (err) {
      if (err?.code === "ENOSPC") {
        handleWriteError(`append ${filename}`, err);
      }
    }
  };

  return {
    get sessionPath() {
      return sessionPath;
    },

    logClientRawRequest(endpoint, body, headers = {}) {
      writeSessionJson("1_req_client.json", {
        timestamp: new Date().toISOString(),
        endpoint,
        headers: maskSensitiveHeaders(headers),
        body,
      });
    },

    logRawRequest(body, headers = {}) {
      writeSessionJson("2_req_source.json", {
        timestamp: new Date().toISOString(),
        headers: maskSensitiveHeaders(headers),
        body,
      });
    },

    logOpenAIRequest(body) {
      writeSessionJson("3_req_openai.json", {
        timestamp: new Date().toISOString(),
        body,
      });
    },

    logTargetRequest(url, headers, body) {
      writeSessionJson("4_req_target.json", {
        timestamp: new Date().toISOString(),
        url,
        headers: maskSensitiveHeaders(headers),
        body,
      });
    },

    logProviderResponse(status, statusText, headers, body) {
      writeSessionJson("5_res_provider.json", {
        timestamp: new Date().toISOString(),
        status,
        statusText,
        headers: headers
          ? typeof headers.entries === "function"
            ? Object.fromEntries(headers.entries())
            : headers
          : {},
        body,
      });
    },

    appendProviderChunk(chunk) {
      const safeChunk = providerFilter(chunk);
      if (safeChunk) appendSessionChunk("5_res_provider.txt", safeChunk);
    },

    appendOpenAIChunk(chunk) {
      const safeChunk = intermediateFilter(chunk);
      if (safeChunk) appendSessionChunk("6_res_openai.txt", safeChunk);
    },

    logConvertedResponse(body) {
      writeSessionJson("7_res_client.json", {
        timestamp: new Date().toISOString(),
        body,
      });
    },

    appendConvertedChunk(chunk) {
      const safeChunk = clientFilter(chunk);
      if (safeChunk) appendSessionChunk("7_res_client.txt", safeChunk);
    },

    logError(error, requestBody = null) {
      writeSessionJson("6_error.json", {
        timestamp: new Date().toISOString(),
        error: error?.message || String(error),
        stack: error?.stack,
        requestBody,
      });
    },
  };
}

// Legacy functions for backward compatibility
export function logRequest() {}
export function logResponse() {}
export function logError(provider, { error, url, model, requestBody }) {
  if (!isLoggingEnabled() || !fsMod || !pathMod || !cachedLogsDir) return;

  try {
    fsMod.mkdirSync(/*turbopackIgnore: true*/ cachedLogsDir, { recursive: true });
    const date = new Date().toISOString().split("T")[0];
    const logPath = pathMod.join(cachedLogsDir, `${provider}-${date}.log`);

    const logEntry = {
      timestamp: new Date().toISOString(),
      type: "error",
      provider,
      model,
      url,
      error: error?.message || String(error),
      stack: error?.stack,
      requestBody,
    };

    fsMod.appendFileSync(logPath, JSON.stringify(logEntry, redactReasoning) + "\n");
  } catch (err) {
    logRateLimitedError("[LOG] Failed to write error log:", err);
    if (err?.code === "ENOSPC") schedulePrune(true);
  }
}

export const __test__ = {
  async waitForIdle() {
    if (activePrunePromise) {
      try {
        await activePrunePromise;
      } catch {}
    }
  },
  resetState() {
    cachedEnvKey = null;
    cachedLogsDir = null;
    sessionCounter = 0;
    lastPruneAt = 0;
    lastEmergencyPruneAt = 0;
    lastErrorLogAt = 0;
  },
};
