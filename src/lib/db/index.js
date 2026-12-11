// Public API barrel — all DB functions
import { getAdapter } from "./driver.js";
import { stringifyJson, parseJson } from "./helpers/jsonCol.js";
import { unsealCredential, tryUnsealCredential, UNSEAL_ERROR_MSG } from "../vault/credentialVault.js";
import { invalidateSettingsCache } from "./repos/settingsRepo.js";
import { invalidateApiKeyValidationCache } from "./repos/apiKeysRepo.js";
import { invalidateConnectionSnapshot } from "./repos/connectionsRepo.js";
import { invalidateUsageCaches } from "./repos/usageRepo.js";
import { normalizeAutoBackupConfig } from "./repos/autoBackupRepo.js";

const CONNECTION_CREDENTIAL_FIELDS = ["apiKey", "accessToken", "refreshToken"];

function mapConnectionCredentials(data, transformFn) {
  if (!data || typeof data !== "object") return data;
  const next = { ...data };
  for (const field of CONNECTION_CREDENTIAL_FIELDS) {
    if (typeof next[field] === "string" && next[field]) {
      next[field] = transformFn(next[field]);
    }
  }
  return next;
}

function prepareImportedConnection(conn) {
  const { id, provider, authType, name, email, priority, isActive, createdAt, updatedAt, ...rest } = conn;
  const nextRest = { ...rest };
  let unrecoverable = false;

  for (const field of CONNECTION_CREDENTIAL_FIELDS) {
    const val = nextRest[field];
    if (typeof val !== "string" || !val) continue;
    if (val.startsWith("enc:v1:")) {
      const res = tryUnsealCredential(val, { silent: true });
      if (res.needsReauth) {
        unrecoverable = true;
      } else {
        nextRest[field] = res.value;
      }
    }
  }

  let effectiveIsActive = isActive === false ? 0 : 1;
  if (unrecoverable) {
    nextRest.needsReauth = true;
    nextRest.testStatus = "needs_reauth";
    nextRest.lastError = UNSEAL_ERROR_MSG;
    effectiveIsActive = 0;
  }

  return {
    row: [
      id,
      provider,
      authType || "oauth",
      name || null,
      email || null,
      priority || null,
      effectiveIsActive,
      stringifyJson(nextRest),
      createdAt || new Date().toISOString(),
      updatedAt || new Date().toISOString(),
    ],
    unrecoverable,
  };
}

// Settings
export {
  getSettings, updateSettings, isCloudEnabled, getCloudUrl, exportSettings, invalidateSettingsCache,
} from "./repos/settingsRepo.js";

// Provider connections
export {
  getProviderConnections, getProviderConnectionById,
  createProviderConnection, updateProviderConnection,
  deleteProviderConnection, deleteProviderConnectionsByProvider,
  reorderProviderConnections, cleanupProviderConnections,
  pruneDeadProviderConnections,
} from "./repos/connectionsRepo.js";

// Provider nodes
export {
  getProviderNodes, getProviderNodeById,
  createProviderNode, updateProviderNode, deleteProviderNode,
} from "./repos/nodesRepo.js";

// Proxy pools
export {
  getProxyPools, getProxyPoolById,
  createProxyPool, updateProxyPool, deleteProxyPool,
  deleteProxyPools, updateProxyPools,
} from "./repos/proxyPoolsRepo.js";

// API keys
export {
  getApiKeys, getApiKeyById, getApiKeyByKey, createApiKey, updateApiKey, rotateApiKey, deleteApiKey, validateApiKey, recordApiKeyUsageInWindow, invalidateApiKeyValidationCache,
} from "./repos/apiKeysRepo.js";

// Combos
export {
  getCombos, getComboById, getComboByName,
  createCombo, updateCombo, deleteCombo,
} from "./repos/combosRepo.js";

// Aliases (model + custom + mitm)
export {
  getModelAliases, setModelAlias, deleteModelAlias,
  getCustomModels, addCustomModel, deleteCustomModel,
  getMitmAlias, setMitmAliasAll,
 } from "./repos/aliasRepo.js";

 // Model overrides + custom model (studio) virtual models
export {
  getStudioModels, getStudioModel, setStudioModel, deleteStudioModel,
  getModelOverrides, setModelOverride, deleteModelOverride,
} from "./repos/modelEditorRepo.js";

// Pricing
export {
  getPricing, getPricingForModel, updatePricing, resetPricing, resetAllPricing,
} from "./repos/pricingRepo.js";

// Disabled models
export {
  getDisabledModels, getDisabledByProvider, disableModels, enableModels,
} from "./repos/disabledModelsRepo.js";

// Usage
export {
  statsEmitter, trackPendingRequest, getActiveRequests,
  saveRequestUsage, getUsageHistory, getUsageStats, getChartData,
  getSparks,
  appendRequestLog, getRecentLogs,
} from "./repos/usageRepo.js";

// Request details
export {
  saveRequestDetail, getRequestDetails, getRequestDetailById, getDistinctProviders,
} from "./repos/requestDetailsRepo.js";

// Security log + access events
export {
  recordSecurityEvent, classify, getSecurityEvents, getSecuritySummary, clearSecurityEvents,
  recordAccessEvent, getAccessEvents,
} from "./repos/securityLogRepo.js";

// Settings history
export {
  sanitizeHistorySnapshot, snapshotSettings, listSettingsHistory,
  getSettingsSnapshot, getSettingsSnapshotCount,
} from "./repos/settingsHistoryRepo.js";

// Notifications
export {
  notify, listNotifications, markRead, clearNotification,
  clearNotificationByKind, getUnreadCount,
} from "./repos/notificationsRepo.js";

// Prompt injection
export {
  getPromptInjections, getPromptInjectionById,
  createPromptInjection, updatePromptInjection,
  deletePromptInjection, reorderPromptInjections,
  applyPromptInjectionsToBody, isRuleMatching,
  interpolateVariables, executeInjection, extractUserText,
} from "./repos/promptInjectionRepo.js";

// Export/import full DB
export async function exportDb(options = null, exportOpts = null) {
  const db = await getAdapter();
  const { exportSettings } = await import("./repos/settingsRepo.js");

  const isIncluded = (key) => {
    if (!options) return true;
    if (Array.isArray(options)) return options.length === 0 || options.includes(key);
    if (typeof options === "object") return options[key] !== false;
    return true;
  };

  const out = {};

  if (isIncluded("settings")) {
    out.settings = await exportSettings();
  }
  if (isIncluded("providers")) {
    out.providerConnections = db.all(`SELECT * FROM providerConnections`).map((r) => ({ ...mapConnectionCredentials(parseJson(r.data, {}), unsealCredential), id: r.id, provider: r.provider, authType: r.authType, name: r.name, email: r.email, priority: r.priority, isActive: r.isActive === 1, createdAt: r.createdAt, updatedAt: r.updatedAt }));
    out.providerNodes = db.all(`SELECT * FROM providerNodes`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, type: r.type, name: r.name, createdAt: r.createdAt, updatedAt: r.updatedAt }));
    out.proxyPools = db.all(`SELECT * FROM proxyPools`).map((r) => ({ ...parseJson(r.data, {}), id: r.id, isActive: r.isActive === 1, testStatus: r.testStatus, createdAt: r.createdAt, updatedAt: r.updatedAt }));
  }
  if (isIncluded("apiKeys")) {
    out.apiKeys = db.all(`SELECT * FROM apiKeys`).map((r) => ({
      id: r.id,
      key: r.key,
      name: r.name,
      note: r.note || null,
      machineId: r.machineId,
      isActive: r.isActive === 1,
      createdAt: r.createdAt,
      tokenLimit: r.tokenLimit,
      usedTokens: r.usedTokens,
      resetInterval: r.resetInterval,
      lastResetAt: r.lastResetAt,
      allowedModels: r.allowedModels,
      rpmLimit: r.rpmLimit,
      tpmLimit: r.tpmLimit,
      ipWhitelist: r.ipWhitelist,
      expiresAt: r.expiresAt || null,
      systemPrompt: r.systemPrompt || "",
      permissions: r.permissions || "",
      createdBy: r.createdBy || "",
    }));
  }
  if (isIncluded("combos")) {
    out.combos = db.all(`SELECT * FROM combos`).map((r) => ({ id: r.id, name: r.name, kind: r.kind, models: parseJson(r.models, []), createdAt: r.createdAt, updatedAt: r.updatedAt }));
  }
  if (isIncluded("usage")) {
    out.usageHistory = db.all(`SELECT * FROM usageHistory ORDER BY id`);
    out.usageDaily = db.all(`SELECT * FROM usageDaily`);
  }
  if (isIncluded("customModels")) {
    out.modelAliases = {};
    out.customModels = [];
    out.mitmAlias = {};
    for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'modelAliases'`)) out.modelAliases[r.key] = parseJson(r.value);
    for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'customModels'`)) out.customModels.push(parseJson(r.value));
    for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'mitmAlias'`)) out.mitmAlias[r.key] = parseJson(r.value);
  }
  if (isIncluded("pricing")) {
    out.modelOverrides = {};
    out.pricing = {};
    out.disabledModels = {};
    for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'pricing'`)) out.pricing[r.key] = parseJson(r.value);
    for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'modelOverrides'`)) out.modelOverrides[r.key] = parseJson(r.value);
    for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'disabledModels'`)) out.disabledModels[r.key] = parseJson(r.value, []);
  }
  if (isIncluded("autoBackup")) {
    out.autoBackup = {};
    const unrecoverableAutoBackupFields = [];
    for (const r of db.all(`SELECT key, value FROM kv WHERE scope = 'autoBackup'`)) {
      const parsed = parseJson(r.value);
      if (r.key === "config") {
        const normalized = normalizeAutoBackupConfig(parsed);
        out.autoBackup[r.key] = normalized.config;
        if (normalized.failedFields.length > 0) {
          unrecoverableAutoBackupFields.push(...normalized.failedFields);
        }
      } else {
        out.autoBackup[r.key] = parsed;
      }
    }
    if (exportOpts?.warnUnrecoverable !== false && unrecoverableAutoBackupFields.length > 0) {
      console.warn(
        `[CredentialVault] exported autoBackup field(s) [${unrecoverableAutoBackupFields.join(", ")}] could not be decrypted (machine ID mismatch) and remain encrypted.`
      );
    }
  }

  return out;
}

export async function getDbSummary() {
  const sectionMeta = {
    settings: { label: "Settings & System Config", keys: ["settings"], default: true, isHeavy: false },
    providers: { label: "Provider Connections & Custom Nodes", keys: ["providerConnections", "providerNodes", "proxyPools"], default: true, isHeavy: false },
    apiKeys: { label: "API Keys & Quota Limits", keys: ["apiKeys"], default: true, isHeavy: false },
    combos: { label: "Combos & Custom Routing", keys: ["combos"], default: true, isHeavy: false },
    customModels: { label: "Custom Models & Aliases", keys: ["customModels", "modelAliases", "mitmAlias"], default: true, isHeavy: false },
    pricing: { label: "Pricing & Model Overrides", keys: ["pricing", "modelOverrides", "disabledModels"], default: true, isHeavy: false },
    usage: { label: "Usage History & Logs", keys: ["usageHistory", "usageDaily"], default: false, isHeavy: true },
  };

  const sections = {};
  let totalBytes = 0;

  for (const [secKey, meta] of Object.entries(sectionMeta)) {
    const data = await exportDb([secKey]);
    const jsonStr = JSON.stringify(data);
    const bytes = Buffer.byteLength(jsonStr, "utf8");

    let count = 0;
    for (const k of meta.keys) {
      const val = data[k];
      if (Array.isArray(val)) count += val.length;
      else if (val && typeof val === "object") count += Object.keys(val).length;
    }

    sections[secKey] = {
      key: secKey,
      label: meta.label,
      bytes,
      count,
      default: meta.default,
      isHeavy: meta.isHeavy,
    };
    totalBytes += bytes;
  }

  return { sections, totalBytes };
}

function importAutoBackupSection(db, autoBackup) {
  const failedFields = [];
  db.run(`DELETE FROM kv WHERE scope = 'autoBackup'`);
  for (const [key, value] of Object.entries(autoBackup || {})) {
    let toStore = value;
    if (key === "config") {
      const normalized = normalizeAutoBackupConfig(value);
      toStore = normalized.config;
      if (normalized.failedFields.length > 0) failedFields.push(...normalized.failedFields);
    }
    db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('autoBackup', ?, ?)`, [key, stringifyJson(toStore)]);
  }
  return failedFields;
}

function logImportWarnings(unrecoverableConnections, unrecoverableAutoBackupFields) {
  if (unrecoverableConnections > 0) {
    console.warn(
      `[CredentialVault] ${unrecoverableConnections} imported connection(s) could not be decrypted (machine ID mismatch) and were marked needs_reauth.`
    );
  }
  if (unrecoverableAutoBackupFields.length > 0) {
    console.warn(
      `[CredentialVault] imported autoBackup field(s) [${unrecoverableAutoBackupFields.join(", ")}] could not be decrypted (machine ID mismatch).`
    );
  }
}

export async function importDb(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Invalid database payload");
  }
  const db = await getAdapter();

  // Snapshot existing apiKeys BEFORE wiping, so we can fill in missing fields from backup
  const existingApiKeys = {};
  for (const r of db.all(`SELECT * FROM apiKeys`)) {
    existingApiKeys[r.id] = r;
  }

  let unrecoverableConnections = 0;
  let unrecoverableAutoBackupFields = [];

  db.transaction(() => {
    // Selectively wipe and restore only sections present in payload (allows partial backups & backward compatibility)
    if (payload.settings !== undefined) {
      db.run(`DELETE FROM settings`);
      db.run(`INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`, [stringifyJson(payload.settings)]);
      invalidateSettingsCache();
    }

    if (payload.providerConnections !== undefined) {
      db.run(`DELETE FROM providerConnections`);
      for (const c of payload.providerConnections || []) {
        const prepared = prepareImportedConnection(c);
        if (prepared.unrecoverable) unrecoverableConnections++;
        db.run(
          `INSERT OR REPLACE INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          prepared.row
        );
      }
    }

    if (payload.providerNodes !== undefined) {
      db.run(`DELETE FROM providerNodes`);
      for (const n of payload.providerNodes || []) {
        const { id, type, name, createdAt, updatedAt, ...rest } = n;
        db.run(
          `INSERT OR REPLACE INTO providerNodes(id, type, name, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
          [id, type || null, name || null, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
        );
      }
    }

    if (payload.proxyPools !== undefined) {
      db.run(`DELETE FROM proxyPools`);
      for (const p of payload.proxyPools || []) {
        const { id, isActive, testStatus, createdAt, updatedAt, ...rest } = p;
        db.run(
          `INSERT OR REPLACE INTO proxyPools(id, isActive, testStatus, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
          [id, isActive === false ? 0 : 1, testStatus || "unknown", stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
        );
      }
    }

    if (payload.apiKeys !== undefined) {
      db.run(`DELETE FROM apiKeys`);
      for (const k of payload.apiKeys || []) {
        const prev = existingApiKeys[k.id] || {};
        const tokenLimit = k.tokenLimit !== undefined ? Number(k.tokenLimit) : (prev.tokenLimit !== undefined ? Number(prev.tokenLimit) : 0);
        const usedTokens = k.usedTokens !== undefined ? Number(k.usedTokens) : (prev.usedTokens !== undefined ? Number(prev.usedTokens) : 0);
        const resetInterval = k.resetInterval !== undefined ? k.resetInterval : (prev.resetInterval || "never");
        const lastResetAt = k.lastResetAt !== undefined ? k.lastResetAt : (prev.lastResetAt || null);
        const allowedModels = k.allowedModels !== undefined ? k.allowedModels : (prev.allowedModels || "*");
        const rpmLimit = k.rpmLimit !== undefined ? Number(k.rpmLimit) : (prev.rpmLimit !== undefined ? Number(prev.rpmLimit) : 0);
        const tpmLimit = k.tpmLimit !== undefined ? Number(k.tpmLimit) : (prev.tpmLimit !== undefined ? Number(prev.tpmLimit) : 0);
        const ipWhitelist = k.ipWhitelist !== undefined ? k.ipWhitelist : (prev.ipWhitelist || "");
        const expiresAt = k.expiresAt !== undefined ? k.expiresAt : (prev.expiresAt || null);
        const systemPrompt = k.systemPrompt !== undefined ? k.systemPrompt : (prev.systemPrompt || "");
        const permissions = k.permissions !== undefined ? k.permissions : (prev.permissions || "");
        const createdBy = k.createdBy !== undefined ? k.createdBy : (prev.createdBy || "");
        const note = k.note !== undefined ? (k.note || null) : (prev.note || null);

        db.run(
          `INSERT OR REPLACE INTO apiKeys(id, key, name, note, machineId, isActive, createdAt, tokenLimit, usedTokens, resetInterval, lastResetAt, allowedModels, rpmLimit, tpmLimit, ipWhitelist, expiresAt, systemPrompt, permissions, createdBy) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            k.id,
            k.key,
            k.name || null,
            note,
            k.machineId || null,
            k.isActive === false ? 0 : 1,
            k.createdAt || new Date().toISOString(),
            tokenLimit,
            usedTokens,
            resetInterval,
            lastResetAt,
            allowedModels,
            rpmLimit,
            tpmLimit,
            ipWhitelist,
            expiresAt,
            systemPrompt,
            permissions,
            createdBy,
          ]
        );
      }
      invalidateApiKeyValidationCache();
    }

    if (payload.combos !== undefined) {
      db.run(`DELETE FROM combos`);
      for (const c of payload.combos || []) {
        db.run(
          `INSERT OR REPLACE INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
          [c.id, c.name, c.kind || null, stringifyJson(c.models || []), c.createdAt || new Date().toISOString(), c.updatedAt || new Date().toISOString()]
        );
      }
    }

    if (payload.usageHistory !== undefined) {
      db.run(`DELETE FROM usageHistory`);
      for (const h of payload.usageHistory || []) {
        db.run(
          `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens, meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            h.timestamp || new Date().toISOString(),
            h.provider || null,
            h.model || null,
            h.connectionId || null,
            h.apiKey || null,
            h.endpoint || null,
            h.promptTokens || 0,
            h.completionTokens || 0,
            h.cost || 0,
            h.status || null,
            h.tokens || null,
            h.meta || null,
          ]
        );
      }
    }

    if (payload.usageDaily !== undefined) {
      db.run(`DELETE FROM usageDaily`);
      for (const d of payload.usageDaily || []) {
        db.run(
          `INSERT OR REPLACE INTO usageDaily(dateKey, data) VALUES(?, ?)`,
          [d.dateKey, typeof d.data === "string" ? d.data : stringifyJson(d.data)]
        );
      }
    }

    if (payload.modelAliases !== undefined) {
      db.run(`DELETE FROM kv WHERE scope = 'modelAliases'`);
      for (const [a, m] of Object.entries(payload.modelAliases || {})) {
        db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelAliases', ?, ?)`, [a, stringifyJson(m)]);
      }
    }

    if (payload.customModels !== undefined) {
      db.run(`DELETE FROM kv WHERE scope = 'customModels'`);
      for (const m of payload.customModels || []) {
        const k = `${m.providerAlias}|${m.id}|${m.type || "llm"}`;
        db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, stringifyJson(m)]);
      }
    }

    if (payload.mitmAlias !== undefined) {
      db.run(`DELETE FROM kv WHERE scope = 'mitmAlias'`);
      for (const [tool, mappings] of Object.entries(payload.mitmAlias || {})) {
        db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('mitmAlias', ?, ?)`, [tool, stringifyJson(mappings || {})]);
      }
    }
    if (payload.pricing !== undefined) {
      db.run(`DELETE FROM kv WHERE scope = 'pricing'`);
      for (const [provider, models] of Object.entries(payload.pricing || {})) {
        db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('pricing', ?, ?)`, [provider, stringifyJson(models || {})]);
      }
    }

    if (payload.modelOverrides !== undefined) {
      db.run(`DELETE FROM kv WHERE scope = 'modelOverrides'`);
      for (const [k, v] of Object.entries(payload.modelOverrides || {})) {
        db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelOverrides', ?, ?)`, [k, stringifyJson(v)]);
      }
    }

    if (payload.disabledModels !== undefined) {
      db.run(`DELETE FROM kv WHERE scope = 'disabledModels'`);
      for (const [provider, ids] of Object.entries(payload.disabledModels || {})) {
        db.run(`INSERT INTO kv(scope, key, value) VALUES('disabledModels', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`, [provider, stringifyJson(ids || [])]);
      }
    }

    // autoBackup rides in its own KV scope. Only touch it when the backup actually
    // carries the section: an old or partial backup must not reset the schedule.
    if (payload.autoBackup !== undefined) {
      unrecoverableAutoBackupFields = importAutoBackupSection(db, payload.autoBackup);
    }
  });

  if (payload.providerConnections !== undefined) {
    invalidateConnectionSnapshot();
  }
  if (payload.usageHistory !== undefined || payload.usageDaily !== undefined || payload.providerConnections !== undefined || payload.apiKeys !== undefined || payload.providerNodes !== undefined) {
    invalidateUsageCaches();
  }

  logImportWarnings(unrecoverableConnections, unrecoverableAutoBackupFields);

  return await exportDb(null, { warnUnrecoverable: false });
}

// Progressive variant of importDb used by background import jobs. Same restore
// logic split into one transaction per section, with a progress callback and a
// macrotask yield between sections so the event loop stays responsive.
// importDb and exportDb above are intentionally left unchanged.
export async function importDbProgressive(payload, onProgress) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Invalid database payload");
  }
  const db = await getAdapter();

  // Snapshot existing apiKeys BEFORE wiping, so we can fill in missing fields from backup
  const existingApiKeys = {};
  for (const r of db.all(`SELECT * FROM apiKeys`)) {
    existingApiKeys[r.id] = r;
  }

  const has = (key) => payload[key] !== undefined;
  const stageNames = [
    ["settings", ["settings"]],
    ["providers", ["providerConnections", "providerNodes", "proxyPools"]],
    ["apiKeys", ["apiKeys"]],
    ["combos", ["combos"]],
    ["usage", ["usageHistory", "usageDaily"]],
    ["customModels", ["modelAliases", "customModels", "mitmAlias"]],
    ["pricing", ["pricing", "modelOverrides", "disabledModels"]],
    ["autoBackup", ["autoBackup"]],
  ];
  const stages = stageNames.filter(([, keys]) => keys.some(has));
  const total = stages.length;
  let done = 0;

  const emit = (currentSection) => {
    if (typeof onProgress === "function") {
      onProgress({
        done,
        total,
        percent: total === 0 ? 100 : Math.round((done / total) * 100),
        currentSection,
      });
    }
  };

  const yieldToEventLoop = () => new Promise((resolve) => {
    if (typeof setImmediate === "function") setImmediate(resolve);
    else setTimeout(resolve, 0);
  });

  const finishStage = async (name, index) => {
    done += 1;
    emit(index + 1 < stages.length ? stages[index + 1][0] : "done");
    await yieldToEventLoop();
  };

  if (total === 0) {
    emit("done");
    return await exportDb(null, { warnUnrecoverable: false });
  }
  emit(stages[0][0]);

  if (has("settings")) {
    db.transaction(() => {
      db.run(`DELETE FROM settings`);
      db.run(`INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`, [stringifyJson(payload.settings)]);
    });
    invalidateSettingsCache();
    await finishStage("settings", stages.findIndex(([name]) => name === "settings"));
  }

  let unrecoverableConnections = 0;
  let unrecoverableAutoBackupFields = [];

  if (has("providerConnections") || has("providerNodes") || has("proxyPools")) {
    db.transaction(() => {
      if (payload.providerConnections !== undefined) {
        db.run(`DELETE FROM providerConnections`);
        for (const c of payload.providerConnections || []) {
          const prepared = prepareImportedConnection(c);
          if (prepared.unrecoverable) unrecoverableConnections++;
          db.run(
            `INSERT OR REPLACE INTO providerConnections(id, provider, authType, name, email, priority, isActive, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            prepared.row
          );
        }
      }

      if (payload.providerNodes !== undefined) {
        db.run(`DELETE FROM providerNodes`);
        for (const n of payload.providerNodes || []) {
          const { id, type, name, createdAt, updatedAt, ...rest } = n;
          db.run(
            `INSERT OR REPLACE INTO providerNodes(id, type, name, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
            [id, type || null, name || null, stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
          );
        }
      }

      if (payload.proxyPools !== undefined) {
        db.run(`DELETE FROM proxyPools`);
        for (const p of payload.proxyPools || []) {
          const { id, isActive, testStatus, createdAt, updatedAt, ...rest } = p;
          db.run(
            `INSERT OR REPLACE INTO proxyPools(id, isActive, testStatus, data, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
            [id, isActive === false ? 0 : 1, testStatus || "unknown", stringifyJson(rest), createdAt || new Date().toISOString(), updatedAt || new Date().toISOString()]
          );
        }
      }
    });
    if (payload.providerConnections !== undefined) {
      invalidateConnectionSnapshot();
    }
    await finishStage("providers", stages.findIndex(([name]) => name === "providers"));
  }

  if (has("apiKeys")) {
    db.transaction(() => {
      db.run(`DELETE FROM apiKeys`);
      for (const k of payload.apiKeys || []) {
        const prev = existingApiKeys[k.id] || {};
        const tokenLimit = k.tokenLimit !== undefined ? Number(k.tokenLimit) : (prev.tokenLimit !== undefined ? Number(prev.tokenLimit) : 0);
        const usedTokens = k.usedTokens !== undefined ? Number(k.usedTokens) : (prev.usedTokens !== undefined ? Number(prev.usedTokens) : 0);
        const resetInterval = k.resetInterval !== undefined ? k.resetInterval : (prev.resetInterval || "never");
        const lastResetAt = k.lastResetAt !== undefined ? k.lastResetAt : (prev.lastResetAt || null);
        const allowedModels = k.allowedModels !== undefined ? k.allowedModels : (prev.allowedModels || "*");
        const rpmLimit = k.rpmLimit !== undefined ? Number(k.rpmLimit) : (prev.rpmLimit !== undefined ? Number(prev.rpmLimit) : 0);
        const tpmLimit = k.tpmLimit !== undefined ? Number(k.tpmLimit) : (prev.tpmLimit !== undefined ? Number(prev.tpmLimit) : 0);
        const ipWhitelist = k.ipWhitelist !== undefined ? k.ipWhitelist : (prev.ipWhitelist || "");
        const expiresAt = k.expiresAt !== undefined ? k.expiresAt : (prev.expiresAt || null);
        const systemPrompt = k.systemPrompt !== undefined ? k.systemPrompt : (prev.systemPrompt || "");
        const permissions = k.permissions !== undefined ? k.permissions : (prev.permissions || "");
        const createdBy = k.createdBy !== undefined ? k.createdBy : (prev.createdBy || "");
        const note = k.note !== undefined ? (k.note || null) : (prev.note || null);

        db.run(
          `INSERT OR REPLACE INTO apiKeys(id, key, name, note, machineId, isActive, createdAt, tokenLimit, usedTokens, resetInterval, lastResetAt, allowedModels, rpmLimit, tpmLimit, ipWhitelist, expiresAt, systemPrompt, permissions, createdBy) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            k.id,
            k.key,
            k.name || null,
            note,
            k.machineId || null,
            k.isActive === false ? 0 : 1,
            k.createdAt || new Date().toISOString(),
            tokenLimit,
            usedTokens,
            resetInterval,
            lastResetAt,
            allowedModels,
            rpmLimit,
            tpmLimit,
            ipWhitelist,
            expiresAt,
            systemPrompt,
            permissions,
            createdBy,
          ]
        );
      }
    });
    await finishStage("apiKeys", stages.findIndex(([name]) => name === "apiKeys"));
  }

  if (has("combos")) {
    db.transaction(() => {
      db.run(`DELETE FROM combos`);
      for (const c of payload.combos || []) {
        db.run(
          `INSERT OR REPLACE INTO combos(id, name, kind, models, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?)`,
          [c.id, c.name, c.kind || null, stringifyJson(c.models || []), c.createdAt || new Date().toISOString(), c.updatedAt || new Date().toISOString()]
        );
      }
    });
    await finishStage("combos", stages.findIndex(([name]) => name === "combos"));
  }

  if (has("usageHistory") || has("usageDaily")) {
    db.transaction(() => {
      if (payload.usageHistory !== undefined) {
        db.run(`DELETE FROM usageHistory`);
        for (const h of payload.usageHistory || []) {
          db.run(
            `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens, meta) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              h.timestamp || new Date().toISOString(),
              h.provider || null,
              h.model || null,
              h.connectionId || null,
              h.apiKey || null,
              h.endpoint || null,
              h.promptTokens || 0,
              h.completionTokens || 0,
              h.cost || 0,
              h.status || null,
              h.tokens || null,
              h.meta || null,
            ]
          );
        }
      }

      if (payload.usageDaily !== undefined) {
        db.run(`DELETE FROM usageDaily`);
        for (const d of payload.usageDaily || []) {
          db.run(
            `INSERT OR REPLACE INTO usageDaily(dateKey, data) VALUES(?, ?)`,
            [d.dateKey, typeof d.data === "string" ? d.data : stringifyJson(d.data)]
          );
        }
      }
    });
    await finishStage("usage", stages.findIndex(([name]) => name === "usage"));
    invalidateUsageCaches();
  }

  if (has("modelAliases") || has("customModels") || has("mitmAlias")) {
    db.transaction(() => {
      if (payload.modelAliases !== undefined) {
        db.run(`DELETE FROM kv WHERE scope = 'modelAliases'`);
        for (const [a, m] of Object.entries(payload.modelAliases || {})) {
          db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelAliases', ?, ?)`, [a, stringifyJson(m)]);
        }
      }

      if (payload.customModels !== undefined) {
        db.run(`DELETE FROM kv WHERE scope = 'customModels'`);
        for (const m of payload.customModels || []) {
          const k = `${m.providerAlias}|${m.id}|${m.type || "llm"}`;
          db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('customModels', ?, ?)`, [k, stringifyJson(m)]);
        }
      }

      if (payload.mitmAlias !== undefined) {
        db.run(`DELETE FROM kv WHERE scope = 'mitmAlias'`);
        for (const [tool, mappings] of Object.entries(payload.mitmAlias || {})) {
          db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('mitmAlias', ?, ?)`, [tool, stringifyJson(mappings || {})]);
        }
      }
    });
    await finishStage("customModels", stages.findIndex(([name]) => name === "customModels"));
  }

  if (has("pricing") || has("modelOverrides") || has("disabledModels")) {
    db.transaction(() => {
      if (payload.pricing !== undefined) {
        db.run(`DELETE FROM kv WHERE scope = 'pricing'`);
        for (const [provider, models] of Object.entries(payload.pricing || {})) {
          db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('pricing', ?, ?)`, [provider, stringifyJson(models || {})]);
        }
      }

      if (payload.modelOverrides !== undefined) {
        db.run(`DELETE FROM kv WHERE scope = 'modelOverrides'`);
        for (const [k, v] of Object.entries(payload.modelOverrides || {})) {
          db.run(`INSERT OR REPLACE INTO kv(scope, key, value) VALUES('modelOverrides', ?, ?)`, [k, stringifyJson(v)]);
        }
      }

      if (payload.disabledModels !== undefined) {
        db.run(`DELETE FROM kv WHERE scope = 'disabledModels'`);
        for (const [provider, ids] of Object.entries(payload.disabledModels || {})) {
          db.run(`INSERT INTO kv(scope, key, value) VALUES('disabledModels', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`, [provider, stringifyJson(ids || [])]);
        }
      }
    });
    await finishStage("pricing", stages.findIndex(([name]) => name === "pricing"));
  }

  if (has("autoBackup")) {
    db.transaction(() => {
      unrecoverableAutoBackupFields = importAutoBackupSection(db, payload.autoBackup);
    });
    await finishStage("autoBackup", stages.findIndex(([name]) => name === "autoBackup"));
  }

  logImportWarnings(unrecoverableConnections, unrecoverableAutoBackupFields);

  return await exportDb(null, { warnUnrecoverable: false });
}

export {
  getVouchers,
  getActiveBansosVoucher,
  getVoucherById,
  getVoucherByCode,
  createVoucher,
  updateVoucher,
  deleteVoucher,
  getVoucherClaims,
  claimVoucher,
} from "./repos/vouchersRepo.js";

// Eager init helper (optional)
export async function initDb() {
  await getAdapter();
}