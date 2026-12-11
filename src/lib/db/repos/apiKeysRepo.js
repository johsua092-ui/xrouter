import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { DEFAULT_PERMISSIONS } from "../../auth/permissionPaths.js";
// The allowed-model pattern language lives in a dependency-free module of its own:
// the request gate, the /v1/models listing and the usage dashboards all read it, and
// the self-check loads it without dragging in the database driver and uuid. Re-exported
// here so the existing `from "./apiKeysRepo.js"` importers are unaffected.
import { parseAllowedModels, matchesAllowedModels, buildAllowedModelsSql, applyModelChangesToAllowList } from "./allowedModels.js";
// Abuse guard reads: an IP ban and a key's deny-list / provider allowlist. Both live in
// their own tables, so apiKeys itself never changes shape and old exports still restore.
import { isIpBanned, aclVerdict } from "./abuseRepo.js";

export { parseAllowedModels, matchesAllowedModels, buildAllowedModelsSql };

export function parsePermissions(permStr) {
  if (!permStr) return { ...DEFAULT_PERMISSIONS };
  if (typeof permStr === "object") return permStr;
  try {
    return JSON.parse(permStr);
  } catch {
    return { ...DEFAULT_PERMISSIONS };
  }
}

function rowToKey(row) {
  if (!row) return null;
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    note: row.note || null,
    machineId: row.machineId,
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    tokenLimit: row.tokenLimit || 0,
    usedTokens: row.usedTokens || 0,
    resetInterval: row.resetInterval || "never",
    lastResetAt: row.lastResetAt || null,
    allowedModels: row.allowedModels || "*",
    rpmLimit: row.rpmLimit || 0,
    tpmLimit: row.tpmLimit || 0,
    ipWhitelist: row.ipWhitelist || "",
    expiresAt: row.expiresAt || null,
    systemPrompt: row.systemPrompt || "",
    permissions: parsePermissions(row.permissions),
    createdBy: row.createdBy || "",
  };
}

export async function getApiKeys(autoPruneExpired = true) {
  const db = await getAdapter();
  if (autoPruneExpired) {
    try {
      const nowIso = new Date().toISOString();
      db.run(`DELETE FROM apiKeys WHERE expiresAt IS NOT NULL AND expiresAt != '' AND expiresAt < ?`, [nowIso]);
    } catch {}
  }
  const rows = db.all(`SELECT * FROM apiKeys ORDER BY createdAt ASC`);
  return rows.map(rowToKey);
}

export async function getApiKeyById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
  return rowToKey(row);
}

export async function getApiKeyByKey(key) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM apiKeys WHERE key = ?`, [key]);
  if (row) return rowToKey(row);

  // Fallback: check if this key belongs to a team from teams table (supports custom keys/prefixes)
  if (key) {
    try {
      const teamRow = db.get(`SELECT * FROM teams WHERE apiKey = ? AND enabled = 1`, [key]);
      if (teamRow) {
        return {
          id: teamRow.id,
          key: teamRow.apiKey,
          name: `[Team] ${teamRow.name}`,
          machineId: "team-virtual",
          isActive: true,
          createdAt: teamRow.createdAt,
          tokenLimit: 0,
          usedTokens: 0,
          resetInterval: "never",
          lastResetAt: null,
          allowedModels: teamRow.allowedModels || "*",
          rpmLimit: teamRow.rpmLimit || 0,
          tpmLimit: 0,
          ipWhitelist: "",
          expiresAt: null,
          systemPrompt: "",
          permissions: { ...DEFAULT_PERMISSIONS },
          createdBy: "team",
          isTeamKey: true,
          teamId: teamRow.id,
        };
      }
    } catch {}
  }
  return null;
}

export async function createApiKey(name, machineId, options = {}) {
  if (!machineId) throw new Error("machineId is required");
  const db = await getAdapter();
  
  let keyString = "";
  if (options.customKey && typeof options.customKey === "string" && options.customKey.trim()) {
    const { sanitizeCustomKeySlug, generateSecretForSlug, MAX_KEY_SLUG_LENGTH, STANDARD_API_KEY_LENGTH } = await import("@/shared/utils/apiKey");
    const appendSecret = options.appendSecret !== false;

    // If appendSecret is true (standard security / with protection):
    // Max slug is 19 chars so that {slug:19}-{keyId:6}-{crc:8} reaches exactly 35 chars.
    // If appendSecret is false (non-security / clean / direct key):
    // Slug can be any length between 1 and 35 chars directly!
    const allowedMaxSlug = appendSecret ? MAX_KEY_SLUG_LENGTH : STANDARD_API_KEY_LENGTH;
    const slug = sanitizeCustomKeySlug(options.customKey, allowedMaxSlug);
    if (!slug) {
      throw new Error("Custom key must contain at least 1 alphanumeric character.");
    }

    let finalKey = slug;
    if (appendSecret) {
      // Pad secret so total API key length reaches standard compact 35 characters
      const secret = generateSecretForSlug(slug, STANDARD_API_KEY_LENGTH);
      finalKey = `${slug}-${secret}`;
    }

    // Check if key already exists
    const existing = db.get(`SELECT id FROM apiKeys WHERE key = ?`, [finalKey]);
    if (existing) {
      throw new Error(`API key "${finalKey}" already exists. Choose a different custom key.`);
    }
    keyString = finalKey;
  } else {
    const { generateApiKeyWithMachine } = await import("@/shared/utils/apiKey");
    const result = generateApiKeyWithMachine(machineId);
    keyString = result.key;
  }

  const now = new Date().toISOString();
  const apiKey = {
    id: uuidv4(),
    name,
    note: typeof options.note === "string" && options.note.trim() ? options.note.trim() : null,
    key: keyString,
    machineId,
    isActive: true,
    createdAt: now,
    tokenLimit: Number(options.tokenLimit) || 0,
    usedTokens: Number(options.usedTokens) || 0,
    resetInterval: options.resetInterval || "never",
    lastResetAt: options.lastResetAt || now,
    allowedModels: options.allowedModels || "*",
    rpmLimit: Number(options.rpmLimit) || 0,
    tpmLimit: Number(options.tpmLimit) || 0,
    ipWhitelist: options.ipWhitelist || "",
    expiresAt: options.expiresAt || null,
    systemPrompt: options.systemPrompt || "",
    permissions: typeof options.permissions === "object" ? options.permissions : parsePermissions(options.permissions),
    // The caller resolves who is creating the key. It is never inferred here:
    // this module has no session, and reaching for one turned every create into
    // a ReferenceError, which the route reported as a bare 500.
    createdBy: options.createdBy || "",
  };
  const permStr = typeof options.permissions === "string" ? options.permissions : JSON.stringify(apiKey.permissions);
  db.run(
    `INSERT INTO apiKeys(id, key, name, note, machineId, isActive, createdAt, tokenLimit, usedTokens, resetInterval, lastResetAt, allowedModels, rpmLimit, tpmLimit, ipWhitelist, expiresAt, systemPrompt, permissions, createdBy) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      apiKey.id,
      apiKey.key,
      apiKey.name,
      apiKey.note,
      apiKey.machineId,
      1,
      apiKey.createdAt,
      apiKey.tokenLimit,
      apiKey.usedTokens,
      apiKey.resetInterval,
      apiKey.lastResetAt,
      apiKey.allowedModels,
      apiKey.rpmLimit,
      apiKey.tpmLimit,
      apiKey.ipWhitelist,
      apiKey.expiresAt,
      apiKey.systemPrompt,
      permStr,
      apiKey.createdBy,
    ]
  );
  invalidateApiKeyValidationCache();
  return apiKey;
}

export async function updateApiKey(id, data) {
  const db = await getAdapter();
  let result = null;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]);
    if (!row) return;
    const merged = { ...rowToKey(row), ...data };
    const permStr = typeof merged.permissions === "string" ? merged.permissions : JSON.stringify(merged.permissions || {});
    db.run(
      `UPDATE apiKeys SET key = ?, name = ?, note = ?, machineId = ?, isActive = ?, tokenLimit = ?, usedTokens = ?, resetInterval = ?, lastResetAt = ?, allowedModels = ?, rpmLimit = ?, tpmLimit = ?, ipWhitelist = ?, expiresAt = ?, systemPrompt = ?, permissions = ?, createdBy = ? WHERE id = ?`,
      [
        merged.key,
        merged.name,
        merged.note || null,
        merged.machineId,
        merged.isActive ? 1 : 0,
        Number(merged.tokenLimit) || 0,
        Number(merged.usedTokens) || 0,
        merged.resetInterval || "never",
        merged.lastResetAt || null,
        merged.allowedModels || "*",
        Number(merged.rpmLimit) || 0,
        Number(merged.tpmLimit) || 0,
        merged.ipWhitelist || "",
        merged.expiresAt || null,
        merged.systemPrompt || "",
        permStr,
        merged.createdBy || "",
        id,
      ]
    );
    result = merged;
  });
  invalidateApiKeyValidationCache();
  return result;
}

// Replace a key's secret with a freshly generated one. id, name, isActive and
// access are kept, so clients only need to swap the credential. machineId is the
// server's current one (same source as createApiKey), so legacy sk-{random8}
// keys upgrade to the sk-{machineId}-{keyId}-{crc8} format on rotation.
export async function rotateApiKey(id, machineId) {
  if (!machineId) throw new Error("machineId is required");
  const db = await getAdapter();
  const { generateApiKeyWithMachine } = await import("@/shared/utils/apiKey");
  let result = null;
  db.transaction(() => {
    const row = db.get(`SELECT id FROM apiKeys WHERE id = ?`, [id]);
    if (!row) return;
    const { key } = generateApiKeyWithMachine(machineId);
    db.run(`UPDATE apiKeys SET key = ?, machineId = ? WHERE id = ?`, [key, machineId, id]);
    result = rowToKey(db.get(`SELECT * FROM apiKeys WHERE id = ?`, [id]));
  });
  invalidateApiKeyValidationCache();
  return result;
}

export async function deleteApiKey(id) {
  const db = await getAdapter();
  const res = db.run(`DELETE FROM apiKeys WHERE id = ?`, [id]);
  const deleted = (res?.changes ?? 0) > 0;
  if (deleted) invalidateApiKeyValidationCache();
  return deleted;
}

// In-memory sliding window rate limiter state for RPM/TPM per API key
if (!global._apiKeyRateLimits) global._apiKeyRateLimits = {};
const rateLimits = global._apiKeyRateLimits;

function checkRateLimits(key, rpmLimit, tpmLimit) {
  if (rpmLimit <= 0 && tpmLimit <= 0) return true;
  const now = Date.now();
  if (!rateLimits[key]) {
    rateLimits[key] = [];
  }

  // Filter out events older than 60 seconds (1 minute window)
  rateLimits[key] = rateLimits[key].filter((req) => now - req.ts < 60000);
  const recent = rateLimits[key];

  if (rpmLimit > 0 && recent.length >= rpmLimit) {
    return "RPM_EXCEEDED";
  }

  if (tpmLimit > 0) {
    const totalTokensInWindow = recent.reduce((sum, r) => sum + (r.tokens || 0), 0);
    if (totalTokensInWindow >= tpmLimit) {
      return "TPM_EXCEEDED";
    }
  }

  return true;
}

export function recordApiKeyUsageInWindow(key, tokens = 0) {
  if (!key) return;
  const now = Date.now();
  if (!rateLimits[key]) rateLimits[key] = [];
  rateLimits[key].push({ ts: now, tokens: tokens || 0 });
}

/** Patterns of the key used by a request; null when there is no key or it allows all. */
export async function getAllowedModelsOfKey(key) {
 const raw = typeof key === "string" ? key.trim() : "";
 if (!raw) return null;
 try {
 const db = await getAdapter();
 const row = db.get(`SELECT allowedModels FROM apiKeys WHERE key = ?`, [raw]);
 if (row) return parseAllowedModels(row.allowedModels);
 // Fallback: check teams table for team API key permitted models
 const teamRow = db.get(`SELECT allowedModels FROM teams WHERE apiKey = ? AND enabled = 1`, [raw]);
 if (teamRow) return parseAllowedModels(teamRow.allowedModels);
 return null;
 } catch {
 return null;
 }
}

// Helper to sum team spending in given time window
export async function getTeamSpendUsd(apiKey, sinceIso) {
  if (!apiKey) return 0;
  const db = await getAdapter();
  const row = db.get(
    `SELECT SUM(cost) as totalCost FROM usageHistory WHERE apiKey = ? AND timestamp >= ?`,
    [apiKey, sinceIso]
  );
  return Number(row?.totalCost) || 0;
}

const API_KEY_GUARD_CACHE_TTL_MS = 3000;
const API_KEY_GUARD_CACHE_MAX_SIZE = 500;
const apiKeyGuardCache =
  globalThis.__xrouterApiKeyGuardCache instanceof Map
    ? globalThis.__xrouterApiKeyGuardCache
    : (globalThis.__xrouterApiKeyGuardCache = new Map());

/** Clear shared short-TTL API key guard validation cache after key or DB mutations. */
export function invalidateApiKeyValidationCache() {
  apiKeyGuardCache.clear();
}

export async function validateApiKey(key, requestedModel = null, clientIp = null) {
  // A banned address is refused before any key is looked at, so a blocked client
  // cannot even probe which keys exist. Checked outside the transaction below.
  if (clientIp && (await isIpBanned(clientIp))) return "IP_BANNED";

  const db = await getAdapter();
  const isUnconstrainedGuardCheck = requestedModel === null && clientIp === null && Boolean(key);
  if (isUnconstrainedGuardCheck) {
    const cached = apiKeyGuardCache.get(key);
    if (cached && cached.adapter === db && Date.now() < cached.expiresAt) {
      return true;
    }
  }

  let result = false;
  let cacheEligible = false;

  db.transaction(() => {
    let row = db.get(`SELECT * FROM apiKeys WHERE key = ?`, [key]);
    let teamRecord = null;
    if (!row && key) {
      const teamRow = db.get(`SELECT * FROM teams WHERE apiKey = ?`, [key]);
      if (teamRow) {
        if (teamRow.enabled !== 1 && teamRow.enabled !== true) {
          result = "KEY_DISABLED";
          return;
        }
        teamRecord = teamRow;
        row = {
          id: teamRow.id,
          key: teamRow.apiKey,
          isActive: 1,
          tokenLimit: 0,
          usedTokens: 0,
          resetInterval: "never",
          allowedModels: teamRow.allowedModels || "*",
          rpmLimit: teamRow.rpmLimit || 0,
          tpmLimit: 0,
          ipWhitelist: "",
          expiresAt: null,
          createdAt: teamRow.createdAt,
          lastResetAt: null,
        };
      }
    }
    if (!row) {
      result = false;
      return;
    }
    if (row.isActive !== 1 && row.isActive !== true) {
      // Its own reason code: a switched-off key must not be confused with an unknown one.
      result = "KEY_DISABLED";
      return;
    }

    // Check expiry (#3)
    if (row.expiresAt) {
      const expMs = new Date(row.expiresAt).getTime();
      if (!isNaN(expMs) && Date.now() > expMs) {
        result = "KEY_EXPIRED";
        return;
      }
    }

    // Check IP whitelist (empty = disabled/allow all)
    const ipWhitelist = (row.ipWhitelist || "").trim();
    if (ipWhitelist && clientIp) {
      const allowedIps = ipWhitelist.split(",").map((ip) => ip.trim()).filter(Boolean);
      if (allowedIps.length > 0 && !allowedIps.includes(clientIp)) {
        result = "IP_NOT_ALLOWED";
        return;
      }
    }

    // Check Team-level Spend Limit Constraints ($ USD)
    if (teamRecord) {
      const dailySpendCap = Number(teamRecord.dailySpendLimitUsd) || 0;
      const monthlySpendCap = Number(teamRecord.monthlySpendLimitUsd) || 0;

      if (dailySpendCap > 0) {
        const startOfDay = new Date();
        startOfDay.setUTCHours(0, 0, 0, 0);
        const dayRow = db.get(
          `SELECT SUM(cost) as totalCost FROM usageHistory WHERE apiKey = ? AND timestamp >= ?`,
          [key, startOfDay.toISOString()]
        );
        const daySpent = Number(dayRow?.totalCost) || 0;
        if (daySpent >= dailySpendCap) {
          result = "QUOTA_EXCEEDED";
          return;
        }
      }

      if (monthlySpendCap > 0) {
        const startOfMonth = new Date();
        startOfMonth.setUTCDate(1);
        startOfMonth.setUTCHours(0, 0, 0, 0);
        const monthRow = db.get(
          `SELECT SUM(cost) as totalCost FROM usageHistory WHERE apiKey = ? AND timestamp >= ?`,
          [key, startOfMonth.toISOString()]
        );
        const monthSpent = Number(monthRow?.totalCost) || 0;
        if (monthSpent >= monthlySpendCap) {
          result = "QUOTA_EXCEEDED";
          return;
        }
      }

      // Check Team-level Request Volume Limits (Daily & Monthly Request Caps)
      const dailyReqCap = Number(teamRecord.dailyLimit) || 0;
      const monthlyReqCap = Number(teamRecord.monthlyLimit) || 0;

      if (dailyReqCap > 0) {
        const startOfDay = new Date();
        startOfDay.setUTCHours(0, 0, 0, 0);
        const dayReqRow = db.get(
          `SELECT COUNT(*) as reqCount FROM usageHistory WHERE apiKey = ? AND timestamp >= ?`,
          [key, startOfDay.toISOString()]
        );
        if ((Number(dayReqRow?.reqCount) || 0) >= dailyReqCap) {
          result = "RATE_LIMIT_EXCEEDED";
          return;
        }
      }

      if (monthlyReqCap > 0) {
        const startOfMonth = new Date();
        startOfMonth.setUTCDate(1);
        startOfMonth.setUTCHours(0, 0, 0, 0);
        const monthReqRow = db.get(
          `SELECT COUNT(*) as reqCount FROM usageHistory WHERE apiKey = ? AND timestamp >= ?`,
          [key, startOfMonth.toISOString()]
        );
        if ((Number(monthReqRow?.reqCount) || 0) >= monthlyReqCap) {
          result = "RATE_LIMIT_EXCEEDED";
          return;
        }
      }
    }

    const tokenLimit = Number(row.tokenLimit) || 0;
    let usedTokens = Number(row.usedTokens) || 0;
    const resetInterval = row.resetInterval || "never";
    const allowedModels = row.allowedModels || "*";
    const nowMs = Date.now();
    let lastResetMs = row.lastResetAt
      ? new Date(row.lastResetAt).getTime()
      : new Date(row.createdAt).getTime();

    if (isNaN(lastResetMs)) lastResetMs = nowMs;

    let shouldReset = false;
    if (tokenLimit > 0 && resetInterval && resetInterval !== "never") {
      let intervalMs = 0;
      const num = parseInt(resetInterval, 10);
      if (resetInterval.endsWith("m")) {
        intervalMs = num * 60 * 1000;
      } else if (resetInterval.endsWith("h")) {
        intervalMs = num * 60 * 60 * 1000;
      } else if (resetInterval.endsWith("d")) {
        intervalMs = num * 24 * 60 * 60 * 1000;
      }

      if (intervalMs > 0 && nowMs - lastResetMs >= intervalMs) {
        shouldReset = true;
        const periodsPassed = Math.floor((nowMs - lastResetMs) / intervalMs);
        lastResetMs = lastResetMs + periodsPassed * intervalMs;
      }
    }

    if (shouldReset) {
      usedTokens = 0;
      const newResetIso = new Date(lastResetMs).toISOString();
      db.run(`UPDATE apiKeys SET usedTokens = 0, lastResetAt = ? WHERE id = ?`, [
        newResetIso,
        row.id,
      ]);
    }

    if (tokenLimit > 0 && usedTokens >= tokenLimit) {
      result = "QUOTA_EXCEEDED";
      return;
    }

    // Check allowed models
    const allowedPatterns = parseAllowedModels(allowedModels);
 if (requestedModel && allowedPatterns) {
      const isAllowed = matchesAllowedModels(allowedPatterns, requestedModel);

      if (!isAllowed) {
        result = "MODEL_NOT_ALLOWED";
        return;
      }
    }

    // Deny-list + provider allowlist. One lookup on row.id, which is the key id for a
    // key and the team id for a team-wide key — so a team's restriction reaches its keys.
    const acl = db.get(`SELECT deniedModels, allowedProviders FROM apiKeyAcls WHERE apiKeyId = ?`, [row.id]);
    if (acl) {
      const slash = typeof requestedModel === "string" ? requestedModel.indexOf("/") : -1;
      const requestedProvider = slash > 0 ? requestedModel.slice(0, slash).trim().toLowerCase() : null;
      const verdict = aclVerdict(acl, requestedModel, requestedProvider);
      if (verdict) {
        result = verdict;
        return;
      }
    }

    // Check RPM & TPM rate limits
    const rpmLimit = Number(row.rpmLimit) || 0;
    const tpmLimit = Number(row.tpmLimit) || 0;
    const rateCheck = checkRateLimits(key, rpmLimit, tpmLimit);
    if (rateCheck !== true) {
      result = rateCheck;
      return;
    }

    result = true;
    cacheEligible =
      isUnconstrainedGuardCheck &&
      !ipWhitelist &&
      !teamRecord &&
      !row.expiresAt &&
      tokenLimit <= 0 &&
      rpmLimit <= 0 &&
      tpmLimit <= 0 &&
      !acl;
  });

  if (cacheEligible) {
    if (apiKeyGuardCache.size >= API_KEY_GUARD_CACHE_MAX_SIZE) {
      apiKeyGuardCache.delete(apiKeyGuardCache.keys().next().value);
    }
    apiKeyGuardCache.set(key, {
      adapter: db,
      expiresAt: Date.now() + API_KEY_GUARD_CACHE_TTL_MS,
    });
  }

  return result;
}

/**
 * Follow a model deletion or rename through every API key's allowlist.
 *
 * Callers name exactly what disappeared; nothing here scans the model catalog, so
 * an unreachable provider cannot shrink anyone's list. Fail-open by construction:
 * a throw anywhere below leaves every key as it was, and the mutation that
 * triggered this has already been committed.
 */
export async function reconcileAllowedModels({ removed = [], renamed = {} } = {}) {
  if (!removed.length && !Object.keys(renamed).length) {
    return { updated: 0, emptied: [] };
  }
  try {
    const keys = await getApiKeys();
    let updated = 0;
    const emptied = [];

    for (const key of keys) {
      const result = applyModelChangesToAllowList(key.allowedModels, { removed, renamed });
      if (result.emptied) { emptied.push(key.name || key.id); continue; }
      if (!result.changed) continue;
      await updateApiKey(key.id, { allowedModels: result.value });
      updated++;
    }
    return { updated, emptied };
  } catch (err) {
    console.error("[reconcileAllowedModels] failed to follow model change:", err);
    return { updated: 0, emptied: [] };
  }
}
