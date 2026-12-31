import { v4 as uuidv4 } from "uuid";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { tryUnsealCredential, UNSEAL_ERROR_MSG } from "../../vault/credentialVault.js";

const OPTIONAL_FIELDS = [
  "displayName", "email", "globalPriority", "defaultModel",
  "accessToken", "refreshToken", "expiresAt", "tokenType",
  "scope", "projectId", "apiKey", "testStatus",
  "lastTested", "lastError", "lastErrorAt", "rateLimitedUntil", "expiresIn", "errorCode",
  "consecutiveUseCount", "idToken", "lastRefreshAt",
];

const MODEL_LOCK_PREFIX = "modelLock_";

function resetHealthStateOnActivation(existing, patch) {
  if (patch?.testStatus !== "active") return patch;

  const normalized = {
    ...patch,
    testStatus: "active",
    lastError: Object.hasOwn(patch, "lastError") ? patch.lastError : null,
    lastErrorAt: Object.hasOwn(patch, "lastErrorAt") ? patch.lastErrorAt : null,
    errorCode: null,
    rateLimitedUntil: null,
    backoffLevel: 0,
  };

  for (const key of Object.keys(existing || {})) {
    if (key.startsWith(MODEL_LOCK_PREFIX)) normalized[key] = null;
  }

  // Both OAuth reconnection and a duplicate sign-in activate the row inside this transaction.
  if (existing.provider === "antigravity" && patch.authType === "oauth" && patch.providerSpecificData?.antigravityAccountBinding) {
    const binding = existing.providerSpecificData?.antigravityAccountBinding;
    const sameAccount = binding
      ? binding === patch.providerSpecificData.antigravityAccountBinding
      : existing.email && existing.email.trim().toLowerCase() === patch.email?.trim().toLowerCase();
    if (!sameAccount) throw new Error("Sign in with the original Google account or add a separate Antigravity connection.");
    normalized.providerSpecificData = { ...existing.providerSpecificData, ...patch.providerSpecificData };
  }
  return normalized;
}

const CREDENTIAL_FIELDS = ["apiKey", "accessToken", "refreshToken"];
const SEALED_RAW_KEY = Symbol("sealedCredentials");

function attachSealedRaw(target, sealedRaw) {
  if (!sealedRaw || Object.keys(sealedRaw).length === 0) return target;
  Object.defineProperty(target, SEALED_RAW_KEY, {
    value: sealedRaw,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return target;
}

function carrySealedRaw(target, source, patch = null) {
  const srcRaw = source?.[SEALED_RAW_KEY];
  if (!srcRaw || typeof srcRaw !== "object") return target;
  const nextRaw = {};
  for (const field of CREDENTIAL_FIELDS) {
    if (patch && Object.hasOwn(patch, field) && patch[field] !== undefined) continue;
    if (srcRaw[field]) nextRaw[field] = srcRaw[field];
  }
  return attachSealedRaw(target, nextRaw);
}

const quarantinedIds = new Set();
const pendingSummaryIds = new Set();
let summaryTimer = null;

function scheduleQuarantineSummaryLog(id) {
  pendingSummaryIds.add(id);
  if (summaryTimer) return;
  summaryTimer = setTimeout(() => {
    const count = pendingSummaryIds.size;
    pendingSummaryIds.clear();
    summaryTimer = null;
    if (count > 0) {
      console.warn(
        `[CredentialVault] ${count} connection(s) could not be decrypted (machine ID mismatch) and were marked needs_reauth.`
      );
    }
  }, 50);
  if (typeof summaryTimer.unref === "function") summaryTimer.unref();
}

function quarantineConnectionInDb(id, extra) {
  if (!id || quarantinedIds.has(id)) return;
  quarantinedIds.add(id);
  scheduleQuarantineSummaryLog(id);

  const nextData = {
    ...extra,
    needsReauth: true,
    testStatus: "needs_reauth",
    lastError: UNSEAL_ERROR_MSG,
  };
  Promise.resolve()
    .then(async () => {
      const db = await getAdapter();
      db.run(
        `UPDATE providerConnections SET isActive = 0, data = ?, updatedAt = ? WHERE id = ?`,
        [stringifyJson(nextData), new Date().toISOString(), id]
      );
      invalidateConnectionSnapshot();
    })
    .catch(() => {});
}

function toPlaintextCredential(value) {
  if (typeof value !== "string" || !value.startsWith("enc:v1:")) return value;
  const res = tryUnsealCredential(value, { silent: true });
  return res.ok ? res.value : value;
}

// Lazy unseal is only used for legacy enc:v1:... rows that could not be migrated
// (e.g. foreign ciphertext); plaintext values live directly on conn.
function defineLazyCredentialField(conn, extra, sealedRaw, field) {
  if (!extra[field] || typeof extra[field] !== "string" || !extra[field].startsWith("enc:v1:")) {
    return;
  }
  sealedRaw[field] = extra[field];
  let unsealedValue;
  Object.defineProperty(conn, field, {
    get() {
      if (unsealedValue === undefined) {
        if (conn.needsReauth === true || conn.testStatus === "needs_reauth") {
          unsealedValue = null;
          return unsealedValue;
        }
        const result = tryUnsealCredential(extra[field], { silent: true });
        if (result.needsReauth) {
          conn.needsReauth = true;
          conn.testStatus = "needs_reauth";
          conn.isActive = false;
          conn.lastError = UNSEAL_ERROR_MSG;
          quarantineConnectionInDb(conn.id, extra);
          unsealedValue = null;
        } else {
          unsealedValue = result.value;
        }
      }
      return unsealedValue;
    },
    set(v) {
      unsealedValue = v;
      extra[field] = v;
      delete sealedRaw[field];
    },
    enumerable: true,
    configurable: true,
  });
}

function rowToConn(row) {
  if (!row) return null;
  const extra = parseJson(row.data, {});

  const conn = {
    ...extra,
    id: row.id,
    provider: row.provider,
    authType: row.authType,
    name: row.name,
    email: row.email,
    priority: row.priority,
    isActive: row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };

  // Lazy unseal credentials on demand to prevent CPU stalls when loading thousands of rows
  const sealedRaw = {};
  for (const field of CREDENTIAL_FIELDS) {
    defineLazyCredentialField(conn, extra, sealedRaw, field);
  }
  attachSealedRaw(conn, sealedRaw);

  return conn;
}

function connToRow(c) {
  const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = c;
  const sealedRaw = c?.[SEALED_RAW_KEY];

  // Store credential fields in plaintext (matching 9router decolua).
  // Unseal any legacy enc:v1: token if it can be decoded locally, and preserve
  // unreadable raw ciphertext when a quarantined row's metadata is updated.
  const toStore = { ...rest };
  for (const field of CREDENTIAL_FIELDS) {
    if (toStore[field] != null) {
      toStore[field] = toPlaintextCredential(toStore[field]);
    } else if (sealedRaw?.[field]) {
      toStore[field] = toPlaintextCredential(sealedRaw[field]);
    }
  }

  return {
    id,
    provider,
    authType,
    name: name ?? null,
    email: email ?? null,
    priority: priority ?? null,
    isActive: isActive === false ? 0 : 1,
    data: stringifyJson(toStore),
    createdAt,
    updatedAt,
  };
}

function upsert(db, c) {
  const r = connToRow(c);
  db.run(
    `INSERT INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       provider=excluded.provider, authType=excluded.authType, name=excluded.name,
       email=excluded.email, priority=excluded.priority, isActive=excluded.isActive,
       data=excluded.data, updatedAt=excluded.updatedAt`,
    [r.id, r.provider, r.authType, r.name, r.email, r.priority, r.isActive, r.data, r.createdAt, r.updatedAt]
  );
}

function deriveConnectionName(data, fallbackName) {
  if (data.provider === "github") {
    return data.providerSpecificData?.githubLogin
      || data.providerSpecificData?.githubEmail
      || data.email
      || data.providerSpecificData?.githubName
      || fallbackName;
  }
  return fallbackName;
}

// Shared cross-realm memory snapshot cache for active connections to eliminate N+1 SQL queries
const SNAPSHOT_STATE_KEY = "__xrouterConnectionSnapshotState";
const snapshotState =
  globalThis[SNAPSHOT_STATE_KEY] && typeof globalThis[SNAPSHOT_STATE_KEY] === "object"
    ? globalThis[SNAPSHOT_STATE_KEY]
    : (globalThis[SNAPSHOT_STATE_KEY] = {
        cache: null,
        byProviderActive: new Map(),
        summary: null,
        summaryTime: 0,
        statsByScope: new Map(),
        adapter: null,
        time: 0,
      });
if (!snapshotState.byProviderActive) snapshotState.byProviderActive = new Map();
if (!snapshotState.statsByScope) snapshotState.statsByScope = new Map();
const SNAPSHOT_TTL_MS = 15000; // 15-second memory snapshot (invalidated immediately on mutations; short TTL frees large pools when idle)

function resetAdapterCachesIfNeeded(db) {
  if (snapshotState.adapter !== db) {
    snapshotState.cache = null;
    snapshotState.byProviderActive.clear();
    snapshotState.summary = null;
    snapshotState.summaryTime = 0;
    snapshotState.statsByScope.clear();
    snapshotState.adapter = db;
    snapshotState.time = 0;
  }
}

export function invalidateStatsCache() {
  snapshotState.summary = null;
  snapshotState.summaryTime = 0;
  snapshotState.statsByScope.clear();
}

export function invalidateConnectionSnapshot() {
  snapshotState.cache = null;
  snapshotState.byProviderActive.clear();
  snapshotState.adapter = null;
  snapshotState.time = 0;
  invalidateStatsCache();
}

export async function getRouteSnapshot() {
  const db = await getAdapter();
  resetAdapterCachesIfNeeded(db);
  const now = Date.now();
  if (
    snapshotState.cache &&
    snapshotState.adapter === db &&
    now - snapshotState.time < SNAPSHOT_TTL_MS
  ) {
    return snapshotState.cache;
  }
  const rows = db.all(`SELECT * FROM providerConnections WHERE isActive = 1`);
  const list = rows.map(rowToConn);
  list.sort((a, b) => (a.priority || 999) - (b.priority || 999));
  
  // Group by provider for instant O(1) lookups
  const byProvider = new Map();
  for (const conn of list) {
    if (!byProvider.has(conn.provider)) byProvider.set(conn.provider, []);
    byProvider.get(conn.provider).push(conn);
  }

  snapshotState.cache = { list, byProvider };
  // Drop per-provider cache so we never retain duplicate copies of large pools in V8 heap
  snapshotState.byProviderActive.clear();
  snapshotState.adapter = db;
  snapshotState.time = now;
  return snapshotState.cache;
}

export async function getActiveRefreshableConnections() {
  const db = await getAdapter();
  const rows = db.all(
    `SELECT * FROM providerConnections WHERE isActive = 1 AND authType != 'apikey'`
  );
  const list = rows.map(rowToConn);
  list.sort((a, b) => (a.priority || 999) - (b.priority || 999));
  return list;
}

export async function getProviderConnections(filter = {}) {
  // Fast per-provider active cache for hot routing requests (avoids scanning & JSON-parsing thousands of rows per request)
  if (filter.provider && filter.isActive === true) {
    const db = await getAdapter();
    resetAdapterCachesIfNeeded(db);
    const now = Date.now();
    if (snapshotState.cache && now - snapshotState.time < SNAPSHOT_TTL_MS) {
      return [...(snapshotState.cache.byProvider.get(filter.provider) || [])];
    }
    const cached = snapshotState.byProviderActive.get(filter.provider);
    if (cached && now - cached.time < SNAPSHOT_TTL_MS) {
      return [...cached.list];
    }
    // Evict expired provider entries so idle pools don't stay pinned in heap
    for (const [k, entry] of snapshotState.byProviderActive.entries()) {
      if (now - entry.time >= SNAPSHOT_TTL_MS) snapshotState.byProviderActive.delete(k);
    }
    const rows = db.all(
      `SELECT * FROM providerConnections WHERE provider = ? AND isActive = 1`,
      [filter.provider]
    );
    const list = rows.map(rowToConn);
    list.sort((a, b) => (a.priority || 999) - (b.priority || 999));
    snapshotState.byProviderActive.set(filter.provider, { list, time: now });
    return [...list];
  }

  // If provider is specified, use targeted SQL query directly (O(1) index hit instead of scanning thousands)
  if (filter.provider) {
    const db = await getAdapter();
    const where = ["provider = ?"];
    const params = [filter.provider];
    if (filter.isActive !== undefined) {
      where.push("isActive = ?");
      params.push(filter.isActive ? 1 : 0);
    }
    const sql = `SELECT * FROM providerConnections WHERE ${where.join(" AND ")}`;
    const rows = db.all(sql, params);
    const list = rows.map(rowToConn);
    list.sort((a, b) => (a.priority || 999) - (b.priority || 999));
    return list;
  }

  // Fast path for all active connections using route snapshot
  if (filter.isActive === true) {
    const snapshot = await getRouteSnapshot();
    return snapshot.list;
  }

  const db = await getAdapter();
  const where = [];
  const params = [];
  if (filter.isActive !== undefined) { where.push("isActive = ?"); params.push(filter.isActive ? 1 : 0); }
  const sql = `SELECT * FROM providerConnections${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`;
  const rows = db.all(sql, params);
  const list = rows.map(rowToConn);
  list.sort((a, b) => (a.priority || 999) - (b.priority || 999));
  return list;
}

export async function getProviderConnectionById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT * FROM providerConnections WHERE id = ?`, [id]);
  return rowToConn(row);
}

// Internal sync reorder — must be called INSIDE a transaction.
//
// Normalizes priorities to a contiguous 1..N after a DELETE or an explicit
// reorder, so gaps don't accumulate over time.
//
// Deliberately NOT called on insert: a new connection already gets
// MAX(priority)+1, which sorts after every existing row, so the order is
// identical with or without the rewrite. Skipping it there is what makes
// import O(1) per key instead of O(pool) — see createProviderConnection.
function reorderInTx(db, providerId) {
  const list = db.all(
    `SELECT id, priority, updatedAt FROM providerConnections WHERE provider = ?`,
    [providerId]
  );
  list.sort((a, b) => {
    const pDiff = (a.priority || 0) - (b.priority || 0);
    if (pDiff !== 0) return pDiff;
    return new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0);
  });
  list.forEach((c, i) => {
    const want = i + 1;
    if ((c.priority || 0) !== want) {
      db.run(`UPDATE providerConnections SET priority = ? WHERE id = ?`, [want, c.id]);
    }
  });
}

function findDuplicateApiKeyInTx(db, provider, authType, trimmedKey, excludeId = null) {
  if (!trimmedKey) return null;
  const params = excludeId
    ? [provider, authType, trimmedKey, excludeId]
    : [provider, authType, trimmedKey];
  const direct = db.get(
    `SELECT id, name FROM providerConnections WHERE provider = ? AND authType = ? AND json_extract(data, '$.apiKey') = ?${excludeId ? " AND id != ?" : ""} LIMIT 1`,
    params
  );
  if (direct) return direct;

  // Fallback for legacy encrypted rows (`enc:v1:...`) that have not been migrated to plaintext.
  const sealedRows = db.all(
    `SELECT id, name, data FROM providerConnections WHERE provider = ? AND authType = ? AND data LIKE '%"enc:v1:%'`,
    [provider, authType]
  );
  for (const row of sealedRows) {
    if (excludeId && row.id === excludeId) continue;
    const extra = parseJson(row.data, {});
    const plain = typeof extra.apiKey === "string" ? toPlaintextCredential(extra.apiKey) : null;
    if (typeof plain === "string" && plain.trim() === trimmedKey) {
      return { id: row.id, name: row.name };
    }
  }
  return null;
}

export async function createProviderConnection(data) {
  invalidateConnectionSnapshot();
  const db = await getAdapter();
  const now = new Date().toISOString();
  let result;

  db.transaction(() => {
    // apikey connections are deduped by name and need only the current max
    // priority, so query for those directly instead of loading the whole pool
    // (O(pool) per key — the other half of the import cost in #4311). The oauth
    // branch below still scans, because its identity rules compare fields
    // inside providerSpecificData and have no single-column equivalent.
    const isApikey = data.authType === "apikey" && !!data.name;
    const all = isApikey
      ? db.all(
          `SELECT * FROM providerConnections WHERE provider = ? AND authType = ? AND name = ?`,
          [data.provider, "apikey", data.name]
        ).map(rowToConn)
      : db.all(`SELECT * FROM providerConnections WHERE provider = ?`, [data.provider]).map(rowToConn);
    const poolSize = isApikey
      ? db.get(`SELECT COUNT(*) AS n FROM providerConnections WHERE provider = ?`, [data.provider])?.n ?? all.length
      : all.length;

    let existing = null;
    if (data.authType === "oauth" && data.email) {
      const incomingUsername = data.providerSpecificData?.username;
      const incomingWs = data.providerSpecificData?.chatgptAccountId;
      existing = all.find(c => {
        if (c.authType !== "oauth" || c.email !== data.email) return false;

        // Codex/OpenAI can issue multiple OAuth grants for the same email.
        // Refresh tokens are rotated single-use; collapsing a new login onto an
        // existing bare-email row overwrites the first account's token pair and
        // makes it look "invalid" after adding a second account. Only update an
        // existing Codex row when both rows expose the same ChatGPT account ID.
        if (data.provider === "codex") {
          const existingWs = c.providerSpecificData?.chatgptAccountId;
          return !!incomingWs && !!existingWs && incomingWs === existingWs;
        }

        // Workspace providers use workspace ID when both sides have it
        const existingWs = c.providerSpecificData?.chatgptAccountId;
        if (incomingWs && existingWs) return incomingWs === existingWs;
        if (incomingWs && !existingWs) return false;
        if (!incomingWs && existingWs) return false;
        // Non-workspace providers: match on (email + username) so cross-IdP
        // accounts don't overwrite each other. Require username on both sides
        // — if only one side has it, treat as a distinct identity rather than
        // collapsing onto the bare-email fallback (which would re-introduce
        // the cross-IdP overwrite).
        const existingUsername = c.providerSpecificData?.username;
        if (incomingUsername && existingUsername) {
          return incomingUsername === existingUsername;
        }
        if (incomingUsername || existingUsername) return false;
        return true;
      });
    } else if (data.authType === "apikey" && data.name) {
      existing = all.find(c => c.authType === "apikey" && c.name === data.name);
    }
    // access_token: never dedup — user manages duplicates manually

    if (data.rejectDuplicateKey === true && typeof data.apiKey === "string" && data.apiKey.trim()) {
      const targetAuthType = data.authType || "oauth";
      const dup = findDuplicateApiKeyInTx(
        db,
        data.provider,
        targetAuthType,
        data.apiKey.trim(),
        existing?.id || data.id || null
      );
      if (dup) {
        const err = new Error(
          `This API key is already saved as "${dup.name || dup.id}" for provider "${data.provider}".`
        );
        err.code = "PROVIDER_KEY_DUPLICATE";
        err.existingId = dup.id;
        err.existingName = dup.name;
        throw err;
      }
    }

    if (existing) {
      // Name collision on an apikey connection used to silently replace the
      // stored apiKey, so a script that reused names ("Key 1", "Key 2", …)
      // destroyed existing pool entries with no 409 and no warning. Callers that
      // genuinely mean "update this one" pass allowOverwrite; everyone else gets
      // a typed error naming the row that would have been replaced. #4311
      if (data.allowOverwrite === false) {
        const err = new Error(
          `A connection named "${existing.name}" already exists for provider "${data.provider}". ` +
          `Pass allowOverwrite: true to replace it.`
        );
        err.code = "PROVIDER_NAME_CONFLICT";
        err.existingId = existing.id;
        err.existingName = existing.name;
        throw err;
      }
      const normalized = resetHealthStateOnActivation(existing, data);
      const merged = carrySealedRaw({ ...existing, ...normalized, updatedAt: now }, existing, data);
      upsert(db, merged);
      result = merged;
      return;
    }

    let connectionName = data.name || null;
    if (!connectionName && (data.authType === "oauth" || data.authType === "access_token")) {
      connectionName = deriveConnectionName(data, data.email || `Account ${poolSize + 1}`);
    }
    let connectionPriority = data.priority;
    if (!connectionPriority) {
      // MAX(priority)+1 in SQL rather than a reduce over the loaded pool: the
      // apikey path no longer has the whole pool in memory, and the aggregate
      // is served by the index instead of a row scan. #4311
      const maxRow = db.get(`SELECT MAX(priority) AS m FROM providerConnections WHERE provider = ?`, [data.provider]);
      connectionPriority = (maxRow?.m || 0) + 1;
    }

    const conn = {
      id: uuidv4(),
      provider: data.provider,
      authType: data.authType || "oauth",
      name: connectionName,
      priority: connectionPriority,
      isActive: data.isActive !== undefined ? data.isActive : true,
      createdAt: now,
      updatedAt: now,
    };
    for (const f of OPTIONAL_FIELDS) {
      if (data[f] !== undefined && data[f] !== null) conn[f] = data[f];
    }
    if (data.providerSpecificData && Object.keys(data.providerSpecificData).length > 0) {
      conn.providerSpecificData = data.providerSpecificData;
    }
    if (data.email !== undefined) conn.email = data.email;

    upsert(db, conn);
    // No reorderInTx here. `conn.priority` is already MAX(priority)+1, so the
    // row sorts last and the resulting order is what reorderInTx would have
    // produced anyway. The rewrite cost ~2N statements per insert — O(pool) —
    // which made a 5k-key import O(n*m): ~25M statements at a 5k pool, and it
    // serialized every parallel writer on the same transaction. #4311
    result = conn;
  });

  return result;
}

// Dynamic compatible providers keep the endpoint on their providerNodes row
// (baseUrl/suffix/apiType) while each key lives in providerConnections. Node id
// and connection provider id are the same string, so a node-lookup by id is the
// membership test. Returns undefined for static providers (no node row).
export function resolveNodeBaseUrl(db, provider) {
  try {
    const row = db.get(`SELECT data FROM providerNodes WHERE id = ?`, [provider]);
    if (!row?.data) return undefined;
    const data = parseJson(row.data, {});
    const baseUrl = typeof data.baseUrl === "string" ? data.baseUrl.trim() : "";
    return baseUrl || undefined;
  } catch {
    return undefined;
  }
}

export async function bulkCreateProviderConnections(provider, keys = []) {
  invalidateConnectionSnapshot();
  const db = await getAdapter();
  const now = new Date().toISOString();
  const created = [];
  const failed = [];
  const duplicates = [];

  // Dynamic openai-compatible/anthropic-compatible nodes keep their endpoint on
  // the parent providerNodes row, not on each connection.
  const nodeBaseUrl = resolveNodeBaseUrl(db, provider);
  const withBaseUrl = (psd) => {
    const merged = { ...(psd || {}) };
    if (!merged.baseUrl && nodeBaseUrl) merged.baseUrl = nodeBaseUrl;
    return merged;
  };
  const emptyPsdStr = stringifyJson(withBaseUrl(undefined));

  const nextAutoName = (base, existingNamesLower, cursorMap) => {
    const cleanBase = (base || "Key").trim() || "Key";
    const key = cleanBase.toLowerCase();
    let idx = cursorMap.get(key) || 1;
    for (;;) {
      const candidate = `${cleanBase} ${idx}`;
      idx += 1;
      if (!existingNamesLower.has(candidate.toLowerCase())) {
        cursorMap.set(key, idx);
        return candidate;
      }
    }
  };

  db.transaction(() => {
    const existingByName = new Map();
    const existingNamesLower = new Set();
    const existingApiKeys = new Set();
    {
      // Lightweight column projection inside block scope so raw rows can be GC'd before pendingInserts builds
      const existingRows = db.all(
        `SELECT id, name, json_extract(data, '$.apiKey') AS apiKey FROM providerConnections WHERE provider = ? AND authType = 'apikey'`,
        [provider]
      );
      for (const r of existingRows) {
        if (r.name) {
          existingByName.set(r.name, { id: r.id, apiKey: r.apiKey });
          existingNamesLower.add(r.name.toLowerCase());
        }
        const k = String(r.apiKey || "").trim();
        if (k) existingApiKeys.add(k);
      }
    }

    const maxRow = db.get(`SELECT MAX(priority) AS m FROM providerConnections WHERE provider = ?`, [provider]);
    let nextPriority = (maxRow?.m || 0) + 1;
    const autoNameCursor = new Map();
    const pendingInserts = [];

    for (let i = 0; i < keys.length; i++) {
      const entry = keys[i];
      const apiKey = String(entry?.apiKey || "").trim();
      if (!apiKey) {
        failed.push({ index: i, error: "Empty API key" });
        continue;
      }

      const rawName = entry?.name != null ? String(entry.name).trim() : "";

      if (existingApiKeys.has(apiKey)) {
        duplicates.push({ index: i, name: rawName || `Key ${i + 1}`, error: "Duplicate API key" });
        continue;
      }

      const name = rawName || nextAutoName(entry?.baseName || "Key", existingNamesLower, autoNameCursor);

      try {
        const existingMeta = existingByName.get(name);
        if (existingMeta) {
          const fullRow = db.get(`SELECT * FROM providerConnections WHERE id = ?`, [existingMeta.id]);
          const existing = fullRow ? rowToConn(fullRow) : null;
          if (existing) {
            const prevKey = String(existing.apiKey || "").trim();
            const normalized = resetHealthStateOnActivation(existing, {
              apiKey,
              providerSpecificData: withBaseUrl(entry.providerSpecificData || existing.providerSpecificData),
            });
            const merged = carrySealedRaw(
              { ...existing, ...normalized, updatedAt: now },
              existing,
              { apiKey }
            );
            upsert(db, merged);
            existingByName.set(name, { id: merged.id, apiKey });
            existingNamesLower.add(name.toLowerCase());
            if (prevKey) existingApiKeys.delete(prevKey);
            existingApiKeys.add(apiKey);
            created.push(merged.id);
            continue;
          }
        }

        const id = uuidv4();
        const dataStr = entry?.providerSpecificData
          ? stringifyJson({ apiKey, testStatus: "unknown", providerSpecificData: withBaseUrl(entry.providerSpecificData) })
          : `{"apiKey":${JSON.stringify(apiKey)},"testStatus":"unknown","providerSpecificData":${emptyPsdStr}}`;
        pendingInserts.push([id, provider, "apikey", name, null, nextPriority++, 1, dataStr, now, now]);
        existingByName.set(name, { id, apiKey });
        existingNamesLower.add(name.toLowerCase());
        existingApiKeys.add(apiKey);
        created.push(id);
      } catch (err) {
        failed.push({ index: i, error: err?.message || "Failed to create" });
      }
    }

    // Batch multi-row INSERTs (80 rows * 10 params = 800 binds, safely within SQLite parameter limit)
    const CHUNK = 80;
    const cols = "(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt)";
    const rowPlaceholders = "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
    for (let i = 0; i < pendingInserts.length; i += CHUNK) {
      const slice = pendingInserts.slice(i, i + CHUNK);
      const valuesSql = slice.map(() => rowPlaceholders).join(", ");
      const params = [];
      for (const row of slice) params.push(...row);
      db.run(`INSERT INTO providerConnections${cols} VALUES ${valuesSql}`, params);
    }
  });

  return { created, failed, duplicates };
}

function buildConnectionFilterWhere({ providers = [], authTypes = null, search = "", status = "all" } = {}) {
  const where = [];
  const params = [];
  const cleanProviders = Array.isArray(providers) ? providers.filter(Boolean) : [];
  if (cleanProviders.length === 1) {
    where.push("provider = ?");
    params.push(cleanProviders[0]);
  } else if (cleanProviders.length > 1) {
    where.push(`provider IN (${cleanProviders.map(() => "?").join(", ")})`);
    params.push(...cleanProviders);
  }
  const cleanAuth = Array.isArray(authTypes) ? authTypes.filter(Boolean) : [];
  if (cleanAuth.length === 1) {
    where.push("authType = ?");
    params.push(cleanAuth[0]);
  } else if (cleanAuth.length > 1) {
    where.push(`authType IN (${cleanAuth.map(() => "?").join(", ")})`);
    params.push(...cleanAuth);
  }
  const trimmedSearch = String(search || "").trim().toLowerCase();
  if (trimmedSearch) {
    const like = `%${trimmedSearch}%`;
    where.push("(LOWER(COALESCE(name, '')) LIKE ? OR LOWER(COALESCE(email, '')) LIKE ? OR LOWER(COALESCE(json_extract(data, '$.displayName'), '')) LIKE ?)");
    params.push(like, like, like);
  }
  if (status === "disabled") {
    where.push("isActive = 0");
  } else if (status === "active") {
    where.push("isActive = 1 AND json_extract(data, '$.testStatus') IN ('active', 'success')");
  } else if (status === "error") {
    where.push("json_extract(data, '$.testStatus') IN ('error', 'expired', 'unavailable', 'needs_reauth')");
  } else if (status === "unknown") {
    where.push("(json_extract(data, '$.testStatus') IS NULL OR json_extract(data, '$.testStatus') = 'unknown')");
  }
  return { whereSql: where.length ? ` WHERE ${where.join(" AND ")}` : "", params };
}

export async function getProviderConnectionsPage({
  providers = [],
  authTypes = null,
  search = "",
  status = "all",
  page = 1,
  limit = 50,
  skipStats = false,
  cursor = null,
} = {}) {
  const db = await getAdapter();
  resetAdapterCachesIfNeeded(db);
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 50));
  const safePage = Math.max(1, Number(page) || 1);
  const now = Date.now();

  let stats = null;
  if (!skipStats) {
    const cleanProviders = Array.isArray(providers) ? providers.filter(Boolean) : [];
    const cleanAuth = Array.isArray(authTypes) ? authTypes.filter(Boolean) : [];
    const statsKey = `${cleanProviders.join(",")}\0${cleanAuth.join(",")}`;
    const cachedStats = snapshotState.statsByScope.get(statsKey);
    if (cachedStats && now - cachedStats.time < SNAPSHOT_TTL_MS) {
      stats = cachedStats.stats;
    } else {
      const baseFilter = buildConnectionFilterWhere({ providers, authTypes });
      const statsRow = db.get(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN isActive = 0 THEN 1 ELSE 0 END) AS disabledCount,
           SUM(CASE WHEN isActive = 1 AND json_extract(data, '$.testStatus') IN ('active', 'success') THEN 1 ELSE 0 END) AS activeCount,
           SUM(CASE WHEN json_extract(data, '$.testStatus') IN ('error', 'expired', 'unavailable', 'needs_reauth') THEN 1 ELSE 0 END) AS errorCount
         FROM providerConnections${baseFilter.whereSql}`,
        baseFilter.params
      );
      stats = {
        total: Number(statsRow?.total || 0),
        active: Number(statsRow?.activeCount || 0),
        error: Number(statsRow?.errorCount || 0),
        disabled: Number(statsRow?.disabledCount || 0),
      };
      snapshotState.statsByScope.set(statsKey, { stats, time: now });
    }
  }

  const filtered = buildConnectionFilterWhere({ providers, authTypes, search, status });
  const hasCursor = Boolean(cursor && cursor.id && cursor.createdAt != null);

  if (hasCursor) {
    const cursorCond = `(COALESCE(priority, 999999), createdAt, id) > (?, ?, ?)`;
    const whereSql = filtered.whereSql
      ? `${filtered.whereSql} AND ${cursorCond}`
      : ` WHERE ${cursorCond}`;
    const cursorParams = [
      Number(cursor.priority ?? 999999),
      String(cursor.createdAt),
      String(cursor.id),
    ];
    const rawRows = db.all(
      `SELECT * FROM providerConnections${whereSql} ORDER BY COALESCE(priority, 999999) ASC, createdAt ASC, id ASC LIMIT ?`,
      [...filtered.params, ...cursorParams, safeLimit + 1]
    );
    const hasMore = rawRows.length > safeLimit;
    const sliced = hasMore ? rawRows.slice(0, safeLimit) : rawRows;
    const connections = sliced.map(rowToConn);
    const last = connections[connections.length - 1];
    const nextCursor = hasMore && last
      ? { priority: last.priority ?? 999999, createdAt: last.createdAt, id: last.id }
      : null;

    return {
      connections,
      hasMore,
      nextCursor,
      limit: safeLimit,
      ...(stats ? { total: stats.total, stats } : {}),
    };
  }

  if (skipStats) {
    const offset = (safePage - 1) * safeLimit;
    const rawRows = db.all(
      `SELECT * FROM providerConnections${filtered.whereSql} ORDER BY COALESCE(priority, 999999) ASC, createdAt ASC, id ASC LIMIT ? OFFSET ?`,
      [...filtered.params, safeLimit + 1, offset]
    );
    const hasMore = rawRows.length > safeLimit;
    const sliced = hasMore ? rawRows.slice(0, safeLimit) : rawRows;
    const connections = sliced.map(rowToConn);
    const last = connections[connections.length - 1];
    const nextCursor = hasMore && last
      ? { priority: last.priority ?? 999999, createdAt: last.createdAt, id: last.id }
      : null;

    return {
      connections,
      hasMore,
      nextCursor,
      page: safePage,
      limit: safeLimit,
    };
  }

  const matchingRow = db.get(
    `SELECT COUNT(*) AS n FROM providerConnections${filtered.whereSql}`,
    filtered.params
  );
  const matchingTotal = Number(matchingRow?.n || 0);
  const totalPages = Math.max(1, Math.ceil(matchingTotal / safeLimit));
  const clampedPage = Math.min(safePage, totalPages);
  const offset = (clampedPage - 1) * safeLimit;

  const rows = db.all(
    `SELECT * FROM providerConnections${filtered.whereSql} ORDER BY COALESCE(priority, 999999) ASC, createdAt ASC, id ASC LIMIT ? OFFSET ?`,
    [...filtered.params, safeLimit, offset]
  );
  const connections = rows.map(rowToConn);
  const hasMore = clampedPage < totalPages;
  const last = connections[connections.length - 1];
  const nextCursor = hasMore && last
    ? { priority: last.priority ?? 999999, createdAt: last.createdAt, id: last.id }
    : null;

  return {
    connections,
    total: stats.total,
    matchingTotal,
    page: clampedPage,
    limit: safeLimit,
    totalPages,
    hasMore,
    nextCursor,
    stats,
  };
}

export async function getProviderConnectionSummary() {
  const db = await getAdapter();
  resetAdapterCachesIfNeeded(db);
  const now = Date.now();
  if (snapshotState.summary && now - snapshotState.summaryTime < SNAPSHOT_TTL_MS) {
    return snapshotState.summary;
  }
  const rows = db.all(
    `SELECT
       provider,
       authType,
       COUNT(*) AS total,
       SUM(CASE WHEN isActive = 0 THEN 1 ELSE 0 END) AS disabledCount,
       SUM(CASE WHEN json_extract(data, '$.testStatus') IN ('active', 'success') THEN 1 ELSE 0 END) AS connected,
       SUM(CASE WHEN json_extract(data, '$.testStatus') IN ('active', 'success') AND isActive = 1 THEN 1 ELSE 0 END) AS activeConnected,
       SUM(CASE WHEN json_extract(data, '$.testStatus') IN ('error', 'expired', 'unavailable', 'needs_reauth') THEN 1 ELSE 0 END) AS errorCount
     FROM providerConnections
     GROUP BY provider, authType`
  );
  const errorRows = db.all(
    `SELECT
       provider,
       authType,
       json_extract(data, '$.errorCode') AS errorCode,
       json_extract(data, '$.lastError') AS lastError,
       json_extract(data, '$.lastErrorAt') AS lastErrorAt,
       json_extract(data, '$.lastErrorType') AS lastErrorType
     FROM providerConnections
     WHERE json_extract(data, '$.testStatus') IN ('error', 'expired', 'unavailable', 'needs_reauth')
     ORDER BY COALESCE(json_extract(data, '$.lastErrorAt'), '') DESC`
  );
  const latestErrorMap = new Map();
  for (const r of errorRows) {
    const k = `${r.provider}\0${r.authType}`;
    if (!latestErrorMap.has(k)) {
      latestErrorMap.set(k, {
        errorCode: r.errorCode ?? null,
        lastError: r.lastError ?? null,
        lastErrorAt: r.lastErrorAt ?? null,
        lastErrorType: r.lastErrorType ?? null,
      });
    }
  }
  const summary = rows.map((r) => {
    const errInfo = latestErrorMap.get(`${r.provider}\0${r.authType}`) || null;
    const total = Number(r.total || 0);
    const disabledCount = Number(r.disabledCount || 0);
    return {
      provider: r.provider,
      authType: r.authType,
      total,
      connected: Number(r.connected || 0),
      activeConnected: Number(r.activeConnected || 0),
      errorCount: Number(r.errorCount || 0),
      disabledCount,
      allDisabled: total > 0 && disabledCount === total,
      ...(errInfo ? { latestError: errInfo } : {}),
    };
  });
  snapshotState.summary = summary;
  snapshotState.summaryTime = now;
  return summary;
}

export async function getExistingConnectionNames(providers = []) {
  const db = await getAdapter();
  const clean = Array.isArray(providers) ? providers.filter(Boolean) : [providers].filter(Boolean);
  if (clean.length === 0) return [];
  const placeholders = clean.map(() => "?").join(", ");
  const rows = db.all(
    `SELECT DISTINCT name FROM providerConnections WHERE provider IN (${placeholders}) AND name IS NOT NULL`,
    clean
  );
  return rows.map((r) => r.name);
}

export async function bulkUpdateProviderConnections({
  ids = null,
  providers = [],
  authTypes = null,
  search = "",
  status = "all",
  action,
  isActive = true,
  proxyPoolId = null,
  proxyPoolIds = [],
} = {}) {
  invalidateConnectionSnapshot();
  const db = await getAdapter();
  const now = new Date().toISOString();
  const cleanIds = Array.isArray(ids) ? ids.map(String).filter(Boolean) : null;
  let affected = 0;

  const buildScopedWhere = () => {
    if (cleanIds && cleanIds.length > 0) return null;
    return buildConnectionFilterWhere({ providers, authTypes, search, status });
  };

  db.transaction(() => {
    if (action === "setActive") {
      const val = isActive ? 1 : 0;
      if (cleanIds && cleanIds.length > 0) {
        for (let i = 0; i < cleanIds.length; i += 500) {
          const chunk = cleanIds.slice(i, i + 500);
          const ph = chunk.map(() => "?").join(",");
          const res = db.run(
            `UPDATE providerConnections SET isActive = ?, updatedAt = ? WHERE id IN (${ph})`,
            [val, now, ...chunk]
          );
          affected += res?.changes ?? 0;
        }
      } else {
        const scoped = buildScopedWhere();
        if (scoped && scoped.whereSql) {
          const res = db.run(
            `UPDATE providerConnections SET isActive = ?, updatedAt = ?${scoped.whereSql}`,
            [val, now, ...scoped.params]
          );
          affected = res?.changes ?? 0;
        }
      }
      return;
    }

    if (action === "setProxyPool") {
      const cleanPool = proxyPoolId && proxyPoolId !== "__none__" ? String(proxyPoolId) : null;
      const updateSqlBody = cleanPool
        ? `data = json_set(CASE WHEN json_type(data, '$.providerSpecificData') = 'object' THEN data ELSE json_set(data, '$.providerSpecificData', json('{}')) END, '$.providerSpecificData.proxyPoolId', ?), updatedAt = ?`
        : `data = json_remove(data, '$.providerSpecificData.proxyPoolId'), updatedAt = ?`;
      const baseParams = cleanPool ? [cleanPool, now] : [now];

      if (cleanIds && cleanIds.length > 0) {
        for (let i = 0; i < cleanIds.length; i += 500) {
          const chunk = cleanIds.slice(i, i + 500);
          const ph = chunk.map(() => "?").join(",");
          const res = db.run(
            `UPDATE providerConnections SET ${updateSqlBody} WHERE id IN (${ph})`,
            [...baseParams, ...chunk]
          );
          affected += res?.changes ?? 0;
        }
      } else {
        const scoped = buildScopedWhere();
        if (scoped && scoped.whereSql) {
          const res = db.run(
            `UPDATE providerConnections SET ${updateSqlBody}${scoped.whereSql}`,
            [...baseParams, ...scoped.params]
          );
          affected = res?.changes ?? 0;
        }
      }
      return;
    }

    if (action === "applyOneToOnePools") {
      const pools = Array.isArray(proxyPoolIds) ? proxyPoolIds.filter(Boolean) : [];
      if (pools.length === 0) return;
      let targetIds = cleanIds;
      if (!targetIds || targetIds.length === 0) {
        const scoped = buildScopedWhere();
        if (!scoped || !scoped.whereSql) return;
        targetIds = db
          .all(`SELECT id FROM providerConnections${scoped.whereSql} ORDER BY COALESCE(priority, 999999) ASC, createdAt ASC`, scoped.params)
          .map((r) => r.id);
      }
      const updateSql = `UPDATE providerConnections SET data = json_set(CASE WHEN json_type(data, '$.providerSpecificData') = 'object' THEN data ELSE json_set(data, '$.providerSpecificData', json('{}')) END, '$.providerSpecificData.proxyPoolId', ?), updatedAt = ? WHERE id = ?`;
      for (let i = 0; i < targetIds.length; i++) {
        const pool = pools[i % pools.length];
        const res = db.run(updateSql, [pool, now, targetIds[i]]);
        affected += res?.changes ?? 0;
      }
      return;
    }

    if (action === "delete") {
      if (cleanIds && cleanIds.length > 0) {
        for (let i = 0; i < cleanIds.length; i += 500) {
          const chunk = cleanIds.slice(i, i + 500);
          const ph = chunk.map(() => "?").join(",");
          const res = db.run(`DELETE FROM providerConnections WHERE id IN (${ph})`, chunk);
          affected += res?.changes ?? 0;
        }
      } else {
        const scoped = buildScopedWhere();
        if (scoped && scoped.whereSql) {
          const res = db.run(`DELETE FROM providerConnections${scoped.whereSql}`, scoped.params);
          affected = res?.changes ?? 0;
        }
      }
    }
  });

  return { affected };
}

// Critical: OAuth refresh token race — atomic merge inside transaction
export async function updateProviderConnection(id, data) {
  // Only invalidate route snapshot when structural routing or lock/health fields change, preventing thrashing on volatile stats/pings
  const hasHealthOrLockChange =
    data.testStatus !== undefined ||
    data.errorCode !== undefined ||
    data.rateLimitedUntil !== undefined ||
    data.backoffLevel !== undefined ||
    Object.keys(data).some((k) => k.startsWith(MODEL_LOCK_PREFIX));
  const isStructural =
    data.isActive !== undefined ||
    data.priority !== undefined ||
    data.provider !== undefined ||
    data.apiKey !== undefined ||
    data.accessToken !== undefined ||
    data.refreshToken !== undefined ||
    data.providerSpecificData !== undefined ||
    hasHealthOrLockChange;
  if (isStructural) invalidateConnectionSnapshot();
  else invalidateStatsCache();
  const db = await getAdapter();
  let result;
  db.transaction(() => {
    const row = db.get(`SELECT * FROM providerConnections WHERE id = ?`, [id]);
    if (!row) { result = null; return; }
    const existing = rowToConn(row);
    const normalized = resetHealthStateOnActivation(existing, data);
    const merged = carrySealedRaw({ ...existing, ...normalized, updatedAt: new Date().toISOString() }, existing, data);
    upsert(db, merged);
    if (data.priority !== undefined) reorderInTx(db, existing.provider);
    result = merged;
  });
  return result;
}

export async function deleteProviderConnection(id) {
  invalidateConnectionSnapshot();
  const db = await getAdapter();
  let ok = false;
  db.transaction(() => {
    const row = db.get(`SELECT provider FROM providerConnections WHERE id = ?`, [id]);
    if (!row) return;
    db.run(`DELETE FROM providerConnections WHERE id = ?`, [id]);
    reorderInTx(db, row.provider);
    ok = true;
  });
  return ok;
}

export async function deleteProviderConnectionsByProvider(providerId) {
  invalidateConnectionSnapshot();
  const db = await getAdapter();
  const before = db.get(`SELECT COUNT(*) AS n FROM providerConnections WHERE provider = ?`, [providerId]);
  db.run(`DELETE FROM providerConnections WHERE provider = ?`, [providerId]);
  return before?.n || 0;
}

export async function reorderProviderConnections(providerId) {
  invalidateConnectionSnapshot();
  const db = await getAdapter();
  db.transaction(() => reorderInTx(db, providerId));
}

// Bulk prune dead, invalid, and quota-exhausted connections
export async function pruneDeadProviderConnections(options = {}) {
  const db = await getAdapter();
  const all = db.all(`SELECT * FROM providerConnections`).map(rowToConn);
  const deadIds = [];

  for (const c of all) {
    const isUnavailable = c.testStatus === "unavailable" || c.testStatus === "error" || c.testStatus === "expired";
    const status = c.errorCode;
    const err = String(c.lastError || "").toLowerCase();
    const isFatalAuth = (status === 401 || status === 403);
    const isExhausted = !(c.provider === "freepi" && !isUnavailable && !isFatalAuth) && (
      status === 402 ||
      err.includes("quota") ||
      err.includes("insufficient") ||
      err.includes("exhausted") ||
      err.includes("out of credits") ||
      err.includes("invalid token") ||
      err.includes("token revoked") ||
      err.includes("account suspended") ||
      err.includes("balance is insufficient")
    );

    if (isUnavailable || isFatalAuth || isExhausted) {
      deadIds.push(c.id);
    }
  }

  if (deadIds.length === 0) return { count: 0, removed: [] };

  const removed = [];
  db.transaction(() => {
    for (const id of deadIds) {
      const row = db.get(`SELECT * FROM providerConnections WHERE id = ?`, [id]);
      if (row) {
        db.run(`DELETE FROM providerConnections WHERE id = ?`, [id]);
        removed.push(rowToConn(row));
      }
    }
  });
  if (removed.length > 0) invalidateConnectionSnapshot();

  return { count: removed.length, removed };
}

export async function cleanupProviderConnections() {
  const db = await getAdapter();
  const fieldsToCheck = [
    "displayName", "email", "globalPriority", "defaultModel",
    "accessToken", "refreshToken", "expiresAt", "tokenType",
    "scope", "projectId", "apiKey", "testStatus",
    "lastTested", "lastError", "lastErrorAt", "rateLimitedUntil", "expiresIn",
    "consecutiveUseCount",
  ];
  let cleaned = 0;
  const rows = db.all(`SELECT * FROM providerConnections`);
  const dirtyConns = [];
  for (const row of rows) {
    const conn = rowToConn(row);
    let dirty = false;
    for (const f of fieldsToCheck) {
      if (conn[SEALED_RAW_KEY]?.[f]) continue;
      if (conn[f] === null || conn[f] === undefined) {
        if (f in conn) { delete conn[f]; cleaned++; dirty = true; }
      }
    }
    if (conn.providerSpecificData && Object.keys(conn.providerSpecificData).length === 0) {
      delete conn.providerSpecificData;
      cleaned++;
      dirty = true;
    }
    if (dirty) dirtyConns.push(conn);
  }
  if (dirtyConns.length > 0) {
    db.transaction(() => {
      for (const conn of dirtyConns) upsert(db, conn);
    });
  }
  return cleaned;
}
