import { tryUnsealCredential, decryptLegacyMachineSecret, UNSEAL_ERROR_MSG } from "../../vault/credentialVault.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { setMetaSync } from "../helpers/metaStore.js";

const CREDENTIAL_FIELDS = ["apiKey", "accessToken", "refreshToken"];

export function decryptVaultSecretsToPlaintext(db) {
  let decryptedConnections = 0;
  let failedConnections = 0;
  let decryptedKvConfigs = 0;
  let failedKvConfigs = 0;
  const now = new Date().toISOString();

  // Unexpected SQL/DB failures propagate to the caller's transaction for atomic
  // rollback; expected per-row foreign-key mismatches are quarantined in place.
  const connRows = db.all(`SELECT id, isActive, data FROM providerConnections`);
  for (const row of connRows) {
    const extra = parseJson(row.data, null);
    if (!extra || typeof extra !== "object") continue;

    let changed = false;
    let anyFailed = false;
    for (const field of CREDENTIAL_FIELDS) {
      const val = extra[field];
      if (typeof val === "string" && val.startsWith("enc:v1:")) {
        const res = tryUnsealCredential(val, { silent: true });
        if (res.ok) {
          extra[field] = res.value;
          changed = true;
        } else {
          anyFailed = true;
        }
      }
    }

    const hasCredential = CREDENTIAL_FIELDS.some(
      (f) => typeof extra[f] === "string" && extra[f].trim().length > 0 && !extra[f].startsWith("enc:v1:")
    );

    let nextIsActive = row.isActive;
    if (anyFailed) {
      failedConnections++;
      if (extra.needsReauth !== true || extra.testStatus !== "needs_reauth" || row.isActive !== 0) {
        extra.needsReauth = true;
        extra.testStatus = "needs_reauth";
        extra.lastError = UNSEAL_ERROR_MSG;
        nextIsActive = 0;
        changed = true;
      }
    } else if (changed && extra.lastError === UNSEAL_ERROR_MSG) {
      delete extra.needsReauth;
      extra.lastError = null;
      if (extra.testStatus === "needs_reauth") extra.testStatus = "unknown";
      if (hasCredential) nextIsActive = 1;
    }

    if (changed) {
      db.run(`UPDATE providerConnections SET isActive = ?, data = ?, updatedAt = ? WHERE id = ?`, [
        nextIsActive,
        stringifyJson(extra),
        now,
        row.id,
      ]);
      if (!anyFailed) decryptedConnections++;
    }
  }

  const abRow = db.get(`SELECT value FROM kv WHERE scope = 'autoBackup' AND key = 'config'`);
  const abCfg = parseJson(abRow?.value, null);
  if (abCfg && typeof abCfg === "object") {
    let changed = false;
    for (const field of ["tgBotToken", "ghToken"]) {
      if (typeof abCfg[field] === "string" && abCfg[field]) {
        const res = decryptLegacyMachineSecret(abCfg[field], "xrouter-backup-token-salt");
        if (res.encrypted) {
          if (res.ok) {
            abCfg[field] = res.value;
            changed = true;
          } else {
            failedKvConfigs++;
            console.warn(`[DB][migrate] failed to decrypt autoBackup.${field} (machine key mismatch)`);
          }
        }
      }
    }
    if (changed) {
      db.run(`UPDATE kv SET value = ? WHERE scope = 'autoBackup' AND key = 'config'`, [
        stringifyJson(abCfg),
      ]);
      decryptedKvConfigs++;
    }
  }

  const connRow = db.get(`SELECT value FROM kv WHERE scope = 'connection' AND key = 'config'`);
  const tgCfg = parseJson(connRow?.value, null);
  if (tgCfg?.telegram && typeof tgCfg.telegram.botToken === "string" && tgCfg.telegram.botToken) {
    const res = decryptLegacyMachineSecret(tgCfg.telegram.botToken, "xrouter-connection-token-salt");
    if (res.encrypted) {
      if (res.ok) {
        tgCfg.telegram.botToken = res.value;
        db.run(`UPDATE kv SET value = ? WHERE scope = 'connection' AND key = 'config'`, [
          stringifyJson(tgCfg),
        ]);
        decryptedKvConfigs++;
      } else {
        failedKvConfigs++;
        console.warn(`[DB][migrate] failed to decrypt connection.telegram.botToken (machine key mismatch)`);
      }
    }
  }

  if (decryptedConnections || failedConnections || decryptedKvConfigs || failedKvConfigs) {
    console.log(
      `[DB][migrate] plaintext pass: connections=${decryptedConnections}, failedConnections=${failedConnections}, kvConfigs=${decryptedKvConfigs}, failedKv=${failedKvConfigs}`
    );
  }

  return { decryptedConnections, failedConnections, decryptedKvConfigs, failedKvConfigs };
}

export default {
  version: 4,
  name: "decrypt vault secrets to plaintext",
  up(db) {
    const res = decryptVaultSecretsToPlaintext(db);
    const status = res.failedConnections > 0 || res.failedKvConfigs > 0 ? "partial" : "1";
    setMetaSync(db, "vaultPlaintextMigrated", status);
  },
};
