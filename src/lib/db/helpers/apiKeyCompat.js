import { parseAllowedModels } from "../repos/allowedModels.js";

const NINE_ROUTER_MAX_ACCESS_ENTRIES = 200;
const NINE_ROUTER_MAX_ACCESS_ENTRY_LENGTH = 256;
const NINE_ROUTER_MAX_TOKEN_LIMIT = 1_000_000_000_000;

const NINE_ROUTER_RESET_TO_XROUTER = {
  never: "never",
  daily: "24h",
  weekly: "7d",
  monthly: "30d",
  "5h": "5h",
  "10h": "10h",
  "24h": "24h",
  "1d": "1d",
  "7d": "7d",
  "14d": "14d",
  "30d": "30d",
};

const XROUTER_RESET_TO_NINE_ROUTER = {
  never: "never",
  "5h": "daily",
  "10h": "daily",
  "24h": "daily",
  "1d": "daily",
  daily: "daily",
  "7d": "weekly",
  weekly: "weekly",
  "14d": "monthly",
  "30d": "monthly",
  monthly: "monthly",
};

function dedupeAllowListCaseInsensitive(entries) {
  const seen = new Set();
  const out = [];
  for (const entry of entries) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function extractRawAllowTokens(allowedModels) {
  if (Array.isArray(allowedModels)) {
    return dedupeAllowListCaseInsensitive(allowedModels.map((v) => String(v ?? "")));
  }
  const raw = String(allowedModels ?? "").trim();
  if (!raw) return [];
  if (raw.startsWith("[") && raw.endsWith("]")) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return dedupeAllowListCaseInsensitive(parsed.map((v) => String(v ?? "")));
      }
    } catch {
      // Fall back to comma-separated parsing.
    }
  }
  return dedupeAllowListCaseInsensitive(raw.split(","));
}

/**
 * Derive 9router-compatible `access` and `limit` fields for exported apiKeys rows
 * without altering XRouter's own flat schema fields.
 */
export function buildNineRouterKeyCompatFields(row) {
  const rawAllowed = String(row?.allowedModels ?? "").trim();
  let access;

  if (rawAllowed === "__none__") {
    access = { restricted: true, allow: [] };
  } else {
    const parsed = parseAllowedModels(row?.allowedModels);
    if (!parsed) {
      access = { restricted: false, allow: [] };
    } else {
      const allow = extractRawAllowList(row?.allowedModels, parsed);
      // Omit `access` if it exceeds 9router validation bounds so 9router falls
      // back to unrestricted instead of aborting the whole DB import.
      if (
        allow.length <= NINE_ROUTER_MAX_ACCESS_ENTRIES &&
        allow.every((entry) => entry.length <= NINE_ROUTER_MAX_ACCESS_ENTRY_LENGTH)
      ) {
        access = { restricted: true, allow };
      }
    }
  }

  let limit = null;
  const rawLimit = Number(row?.tokenLimit);
  if (Number.isFinite(rawLimit) && rawLimit > 0) {
    const value = Math.min(Math.floor(rawLimit), NINE_ROUTER_MAX_TOKEN_LIMIT);
    if (value > 0) {
      const resetKey = String(row?.resetInterval || "never").trim().toLowerCase();
      limit = {
        type: "tokens",
        value,
        reset: XROUTER_RESET_TO_NINE_ROUTER[resetKey] || "never",
      };
    }
  }

  return {
    ...(access !== undefined ? { access } : {}),
    limit,
  };
}

function extractRawAllowList(rawAllowedModels, parsedFallback) {
  const rawTokens = extractRawAllowTokens(rawAllowedModels);
  return rawTokens.length > 0 ? rawTokens : parsedFallback;
}

/**
 * Normalize an imported apiKey record from either an XRouter backup or a
 * 9router backup (`access: { restricted, allow }`, `limit: { type, value, reset }`).
 * XRouter's flat fields always take precedence when present.
 */
export function normalizeImportedApiKey(k, prev = {}) {
  const safePrev = prev && typeof prev === "object" ? prev : {};
  let skippedUsdLimit = false;

  let allowedModels;
  if (k.allowedModels !== undefined) {
    allowedModels = k.allowedModels;
  } else if (k.access && typeof k.access === "object" && !Array.isArray(k.access)) {
    if (k.access.restricted === true) {
      const allow = Array.isArray(k.access.allow)
        ? dedupeAllowListCaseInsensitive(k.access.allow)
        : [];
      allowedModels = allow.length > 0 ? allow.join(",") : "__none__";
    } else if (k.access.restricted === false) {
      allowedModels = "*";
    } else {
      allowedModels = safePrev.allowedModels || "*";
    }
  } else {
    allowedModels = safePrev.allowedModels || "*";
  }

  let tokenLimit;
  if (k.tokenLimit !== undefined) {
    tokenLimit = Number(k.tokenLimit);
  } else if (k.limit && typeof k.limit === "object" && !Array.isArray(k.limit)) {
    if (k.limit.type === "tokens") {
      const val = Number(k.limit.value);
      tokenLimit = Number.isFinite(val) && val > 0
        ? Math.floor(val)
        : (safePrev.tokenLimit !== undefined ? Number(safePrev.tokenLimit) : 0);
    } else {
      if (k.limit.type === "usd") skippedUsdLimit = true;
      tokenLimit = safePrev.tokenLimit !== undefined ? Number(safePrev.tokenLimit) : 0;
    }
  } else {
    tokenLimit = safePrev.tokenLimit !== undefined ? Number(safePrev.tokenLimit) : 0;
  }

  let resetInterval;
  if (k.resetInterval !== undefined) {
    resetInterval = k.resetInterval;
  } else if (
    k.limit &&
    typeof k.limit === "object" &&
    !Array.isArray(k.limit) &&
    k.limit.type === "tokens" &&
    typeof k.limit.reset === "string"
  ) {
    const mapped = NINE_ROUTER_RESET_TO_XROUTER[k.limit.reset.trim().toLowerCase()];
    resetInterval = mapped || safePrev.resetInterval || "never";
  } else {
    resetInterval = safePrev.resetInterval || "never";
  }

  const usedTokens = k.usedTokens !== undefined ? Number(k.usedTokens) : (safePrev.usedTokens !== undefined ? Number(safePrev.usedTokens) : 0);
  const lastResetAt = k.lastResetAt !== undefined ? k.lastResetAt : (safePrev.lastResetAt || null);
  const rpmLimit = k.rpmLimit !== undefined ? Number(k.rpmLimit) : (safePrev.rpmLimit !== undefined ? Number(safePrev.rpmLimit) : 0);
  const tpmLimit = k.tpmLimit !== undefined ? Number(k.tpmLimit) : (safePrev.tpmLimit !== undefined ? Number(safePrev.tpmLimit) : 0);
  const ipWhitelist = k.ipWhitelist !== undefined ? k.ipWhitelist : (safePrev.ipWhitelist || "");
  const expiresAt = k.expiresAt !== undefined ? k.expiresAt : (safePrev.expiresAt || null);
  const systemPrompt = k.systemPrompt !== undefined ? k.systemPrompt : (safePrev.systemPrompt || "");
  const permissions = k.permissions !== undefined ? k.permissions : (safePrev.permissions || "");
  const createdBy = k.createdBy !== undefined ? k.createdBy : (safePrev.createdBy || "");
  const note = k.note !== undefined ? (k.note || null) : (safePrev.note || null);

  return {
    row: [
      k.id,
      k.key,
      k.name || null,
      note,
      k.machineId || null,
      k.isActive === false ? 0 : 1,
      k.createdAt || new Date().toISOString(),
      Number.isFinite(tokenLimit) ? tokenLimit : 0,
      Number.isFinite(usedTokens) ? usedTokens : 0,
      resetInterval,
      lastResetAt,
      allowedModels,
      Number.isFinite(rpmLimit) ? rpmLimit : 0,
      Number.isFinite(tpmLimit) ? tpmLimit : 0,
      ipWhitelist,
      expiresAt,
      systemPrompt,
      permissions,
      createdBy,
    ],
    skippedUsdLimit,
  };
}
