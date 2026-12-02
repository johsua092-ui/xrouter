import crypto from "node:crypto";
import { machineIdSync } from "node-machine-id";

const ENCRYPT_ALGO = "aes-256-gcm";
const VAULT_SALT = "xrouter-credential-vault-salt-2026";

let customMasterKey = null;
let cachedDerivedKey = null;
const failedUnsealLogCache = new Set();

export function setVaultMasterKey(key) {
  if (typeof key === "string" && key.trim()) {
    customMasterKey = crypto.createHash("sha256").update(key.trim()).digest();
    cachedDerivedKey = null;
    failedUnsealLogCache.clear();
  }
}

function deriveKey() {
  if (customMasterKey) return customMasterKey;
  if (cachedDerivedKey) return cachedDerivedKey;
  try {
    const mid = machineIdSync();
    cachedDerivedKey = crypto.createHash("sha256").update(mid + VAULT_SALT).digest();
  } catch {
    cachedDerivedKey = crypto.createHash("sha256").update(VAULT_SALT).digest();
  }
  return cachedDerivedKey;
}

/**
 * Encrypt plaintext credential string using AES-256-GCM.
 * Output format: "enc:v1:<iv_hex>:<tag_hex>:<ciphertext_hex>"
 */
export function sealCredential(plaintext) {
  if (typeof plaintext !== "string" || !plaintext) return plaintext;
  if (plaintext.startsWith("enc:v1:")) return plaintext; // Already sealed

  const key = deriveKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ENCRYPT_ALGO, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `enc:v1:${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

/**
 * Attempt to decrypt a credential sealed with sealCredential.
 * Returns { value, ok, needsReauth } and deduplicates repeated error logs
 * for the same unrecoverable ciphertext.
 */
export function tryUnsealCredential(stored, options = {}) {
  if (typeof stored !== "string" || !stored) {
    return { value: stored, ok: true, needsReauth: false };
  }
  if (!stored.startsWith("enc:v1:")) {
    return { value: stored, ok: true, needsReauth: false }; // Plaintext legacy, return as-is
  }

  const parts = stored.split(":");
  if (parts.length !== 5) {
    return { value: stored, ok: false, needsReauth: true };
  }
  const [, , ivHex, tagHex, dataHex] = parts;

  try {
    const key = deriveKey();
    const decipher = crypto.createDecipheriv(ENCRYPT_ALGO, key, Buffer.from(ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    const plaintext = decipher.update(Buffer.from(dataHex, "hex")) + decipher.final("utf8");
    return { value: plaintext, ok: true, needsReauth: false };
  } catch (err) {
    if (!options.silent && !failedUnsealLogCache.has(stored)) {
      if (failedUnsealLogCache.size >= 1000) {
        failedUnsealLogCache.clear();
      }
      failedUnsealLogCache.add(stored);
      console.error(
        "[CredentialVault] Failed to unseal credential (machine ID mismatch or corrupted data):",
        err.message
      );
    }
    return { value: stored, ok: false, needsReauth: true };
  }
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
