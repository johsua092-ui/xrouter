// Automatic-backup config + status (channel: telegram | github).
// Stored in plaintext in its own KV scope (matching 9router decolua); legacy
// encrypted tokens are still decrypted on read for backward compatibility.
import { makeKv } from "../helpers/kvStore.js";
import { decryptLegacyMachineSecret } from "../../vault/credentialVault.js";

const kv = makeKv("autoBackup");

const ENCRYPT_SALT = "xrouter-backup-token-salt";

export function decryptSecret(stored) {
  const res = decryptLegacyMachineSecret(stored, ENCRYPT_SALT);
  if (!res.encrypted) return res.value;
  return res.ok ? res.value : "";
}

/**
 * Decode legacy AES-GCM hex secrets inside autoBackup.config when recoverable.
 */
export function normalizeAutoBackupConfig(cfg) {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    return { config: cfg, changed: false, failedFields: [] };
  }
  const next = { ...cfg };
  let changed = false;
  const failedFields = [];
  for (const field of ["tgBotToken", "ghToken"]) {
    const val = next[field];
    if (typeof val !== "string" || !val) continue;
    const res = decryptLegacyMachineSecret(val, ENCRYPT_SALT);
    if (!res.encrypted) continue;
    if (res.ok) {
      next[field] = res.value;
      changed = true;
    } else {
      failedFields.push(field);
    }
  }
  return { config: next, changed, failedFields };
}

const DEFAULT_CONFIG = {
  enabled: false,
  channel: "telegram", // telegram | github
  intervalHours: 24,
  tgBotToken: "",
  tgChatId: "",
  ghToken: "",
  ghRepo: "", // owner/repo
  includeUsage: false, // Default false to prevent exceeding Telegram 45MB/50MB limit
  sections: ["settings", "providers", "apiKeys", "combos", "customModels"],
};

export async function getAutoBackupConfig() {
  const stored = { ...DEFAULT_CONFIG, ...(await kv.get("config", {})) };
  return {
    ...stored,
    tgBotToken: decryptSecret(stored.tgBotToken),
    ghToken: decryptSecret(stored.ghToken),
  };
}

// Patches carry plaintext secrets; stored as plaintext without encryption.
// An empty-string secret means "keep the stored one" and must be omitted.
export async function setAutoBackupConfig(patch) {
  const current = { ...(await kv.get("config", {})) };
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (key === "tgBotToken" || key === "ghToken") {
      if (typeof value === "string" && value) next[key] = value.trim();
      else if (typeof next[key] === "string" && next[key]) next[key] = decryptSecret(next[key]);
      continue;
    }
    next[key] = value;
  }
  await kv.set("config", next);
  return getAutoBackupConfig();
}

export async function getAutoBackupStatus() {
  return kv.get("status", null);
}

export async function setAutoBackupStatus(status) {
  await kv.set("status", status);
}
