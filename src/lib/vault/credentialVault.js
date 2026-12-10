import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import midPkg from "node-machine-id";
import { DATA_DIR } from "../dataDir.js";

// node-machine-id ships CommonJS: the named export only exists after webpack's
// interop, so a plain `node` run of scripts/vault-*.mjs would crash on a named
// import. Read it off the default export instead.
const machineIdSync = midPkg?.machineIdSync ?? midPkg;

export const ENCRYPT_ALGO = "aes-256-gcm";
export const UNSEAL_ERROR_MSG =
  "Credential cannot be decrypted on this machine; please re-authenticate or re-enter your API key.";
const VAULT_SALT = "xrouter-credential-vault-salt-2026";

// Same persisted identity the server, the CLI and middleware read. Deriving
// from this file instead of calling node-machine-id directly keeps every
// runtime — and every row sealed by another build or on a box that shares this
// DATA_DIR — on one key.
const MACHINE_ID_FILE = path.join(DATA_DIR, "machine-id");
// Pinned key file. A deployment whose DATA_DIR moved between hosts, or that was
// sealed before the identity file existed, keeps a stable key here instead of
// inheriting host identity.
const VAULT_KEY_FILE = path.join(DATA_DIR, "vault.key");

let customMasterKey = null;
let cachedKeyRing = null;
const failedUnsealLogCache = new Set();

export function setVaultMasterKey(key) {
  if (typeof key === "string" && key.trim()) {
    customMasterKey = crypto.createHash("sha256").update(key.trim()).digest();
    cachedKeyRing = null;
    failedUnsealLogCache.clear();
  }
}

function sha256(...parts) {
  const h = crypto.createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
}

function readTrimmed(file) {
  try {
    const v = fs.readFileSync(file, "utf8").trim();
    return v || null;
  } catch {
    return null;
  }
}

// A deployment can pin the key explicitly instead of inheriting host identity.
function envMasterKey() {
  const raw = process.env.VAULT_MASTER_KEY || process.env.CREDENTIAL_VAULT_KEY;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return null;
  // A 64-char hex string is a raw 32-byte key; anything else is a passphrase.
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, "hex");
  return sha256(trimmed);
}

function loadMachineIdentity() {
  const persisted = readTrimmed(MACHINE_ID_FILE);
  if (persisted) return persisted;
  try {
    return machineIdSync();
  } catch {
    return null;
  }
}

/**
 * Ordered list of keys the vault may have been sealed with, primary first.
 *
 * Order matters: index 0 is what NEW values are sealed with, the rest are only
 * tried when unsealing. Keeping every historical derivation in the ring is what
 * makes a key change recoverable instead of fatal — a single-key vault silently
 * orphans every stored credential the moment the derivation changes.
 */
function keyRing() {
  if (cachedKeyRing) return cachedKeyRing;

  const ring = [];
  const seen = new Set();
  const push = (key, label) => {
    if (!key || key.length !== 32) return;
    const id = key.toString("hex");
    if (seen.has(id)) return;
    seen.add(id);
    ring.push({ key, label });
  };

  // Pinned file is the deployment's explicit choice: seal new values with it and
  // try it before anything host-derived.
  const keyFile = readTrimmed(VAULT_KEY_FILE);
  if (keyFile) {
    if (/^[0-9a-fA-F]{64}$/.test(keyFile)) push(Buffer.from(keyFile, "hex"), "vault.key");
    else push(sha256(keyFile), "sha256(vault.key)");
  }

  if (customMasterKey) push(customMasterKey, "setVaultMasterKey");

  const pinned = envMasterKey();
  if (pinned) push(pinned, "VAULT_MASTER_KEY");

  const mid = loadMachineIdentity();
  if (mid) push(sha256(mid + VAULT_SALT), "machine-id+salt");

  try {
    push(sha256(machineIdSync() + VAULT_SALT), "node-machine-id+salt");
  } catch {
    // node-machine-id is unavailable on some container/CI runtimes.
  }

  // Last resort, and the only key available when no identity can be read at all.
  push(sha256(VAULT_SALT), "salt-only");

  cachedKeyRing = ring;
  return ring;
}

function primaryKey() {
  return keyRing()[0]?.key ?? sha256(VAULT_SALT);
}

/**
 * Encrypt plaintext credential string using AES-256-GCM.
 * Output format: "enc:v1:<iv_hex>:<tag_hex>:<ciphertext_hex>"
 */
export function sealCredential(plaintext) {
  if (typeof plaintext !== "string" || !plaintext) return plaintext;
  if (plaintext.startsWith("enc:v1:")) return plaintext; // Already sealed

  const key = primaryKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ENCRYPT_ALGO, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `enc:v1:${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

function openWith(key, ivHex, tagHex, dataHex) {
  const decipher = crypto.createDecipheriv(ENCRYPT_ALGO, key, Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return decipher.update(Buffer.from(dataHex, "hex")) + decipher.final("utf8");
}

/**
 * Attempt to decrypt a credential sealed with sealCredential.
 * Walks the whole key ring so a row sealed under any historical derivation still
 * opens. Returns { value, ok, needsReauth } and deduplicates the error log for
 * the same unrecoverable ciphertext.
 */
export function tryUnsealCredential(stored, options = {}) {
  if (typeof stored !== "string" || !stored) {
    return { value: stored, ok: true, needsReauth: false };
  }
  if (!stored.startsWith("enc:v1:")) {
    return { value: stored, ok: true, needsReauth: false }; // Plaintext legacy
  }

  const parts = stored.split(":");
  if (parts.length !== 5) {
    return { value: stored, ok: false, needsReauth: true };
  }
  const [, , ivHex, tagHex, dataHex] = parts;

  let lastErr = null;
  for (const { key } of keyRing()) {
    try {
      const plaintext = openWith(key, ivHex, tagHex, dataHex);
      return { value: plaintext, ok: true, needsReauth: false };
    } catch (err) {
      lastErr = err;
    }
  }

  if (!options.silent && !failedUnsealLogCache.has(stored)) {
    if (failedUnsealLogCache.size >= 1000) failedUnsealLogCache.clear();
    failedUnsealLogCache.add(stored);
    console.error(
      "[CredentialVault] Failed to unseal credential (no key in ring matches or corrupted data):",
      lastErr?.message
    );
  }
  return { value: stored, ok: false, needsReauth: true };
}

/**
 * Decrypt credential sealed with sealCredential.
 * Backward compatible with plaintext legacy values.
 */
export function unsealCredential(stored) {
  return tryUnsealCredential(stored).value;
}

/**
 * Check if a credential value is currently sealed with AES-256-GCM.
 */
export function isSealed(value) {
  return typeof value === "string" && value.startsWith("enc:v1:");
}

/** Labels of the key ring, primary first — used by scripts/vault-rekey.mjs. */
export function vaultKeyRingLabels() {
  return keyRing().map((entry) => entry.label);
}

/** Which key in the ring opens this ciphertext, or null. */
export function describeSealingKey(stored) {
  if (!isSealed(stored)) return null;
  const parts = stored.split(":");
  if (parts.length !== 5) return null;
  const [, , ivHex, tagHex, dataHex] = parts;
  for (const { key, label } of keyRing()) {
    try {
      openWith(key, ivHex, tagHex, dataHex);
      return label;
    } catch {
      // next key
    }
  }
  return null;
}

const LEGACY_AES_GCM_RE = /^[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/i;

/**
 * Decrypt legacy 3-part "<iv_hex>:<tag_hex>:<ciphertext_hex>" secrets stored
 * before plaintext vault migration (used by autoBackupRepo / connectionRepo).
 * Returns { value, encrypted, ok }. Plaintext inputs pass through untouched.
 */
export function decryptLegacyMachineSecret(stored, salt) {
  if (typeof stored !== "string" || !stored) {
    return { value: "", encrypted: false, ok: true };
  }
  if (!LEGACY_AES_GCM_RE.test(stored)) {
    return { value: stored, encrypted: false, ok: true };
  }
  const [ivHex, tagHex, dataHex] = stored.split(":");
  const candidates = [];
  try {
    candidates.push(sha256(machineIdSync() + salt));
  } catch {
    // node-machine-id unavailable
  }
  const persistedMid = readTrimmed(MACHINE_ID_FILE);
  if (persistedMid) candidates.push(sha256(persistedMid + salt));
  candidates.push(sha256(salt));

  for (const key of candidates) {
    try {
      return { value: openWith(key, ivHex, tagHex, dataHex), encrypted: true, ok: true };
    } catch {
      // next candidate key
    }
  }
  return { value: stored, encrypted: true, ok: false };
}
