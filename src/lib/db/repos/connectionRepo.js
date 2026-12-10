import { makeKv } from "../helpers/kvStore.js";
import { decryptLegacyMachineSecret } from "../../vault/credentialVault.js";

const kv = makeKv("connection");

const ENCRYPT_SALT = "xrouter-connection-token-salt";

export function decryptSecret(stored) {
  const res = decryptLegacyMachineSecret(stored, ENCRYPT_SALT);
  if (!res.encrypted) return res.value;
  return res.ok ? res.value : "";
}

const DEFAULT_CONNECTION_CONFIG = {
  telegram: {
    enabled: false,
    botToken: "",
    userId: "",
    webhookUrl: "",
    autoWebhook: true,
    botInfo: null, // { id, username, first_name }
    status: "idle", // idle | connected | error
    lastError: null,
    lastTestedAt: null,
  },
};

export async function getConnectionConfig() {
  const stored = await kv.get("config", {});
  const tgStored = stored.telegram || {};
  return {
    telegram: {
      ...DEFAULT_CONNECTION_CONFIG.telegram,
      ...tgStored,
      botToken: decryptSecret(tgStored.botToken || ""),
    },
  };
}

export async function setConnectionConfig(patch = {}) {
  const current = await getConnectionConfig();
  const next = {
    telegram: {
      ...current.telegram,
      ...(patch.telegram || {}),
    },
  };

  const toStore = {
    telegram: {
      ...next.telegram,
    },
  };

  if (typeof patch.telegram?.botToken === "string") {
    toStore.telegram.botToken = patch.telegram.botToken.trim();
  } else {
    toStore.telegram.botToken = next.telegram.botToken || "";
  }

  await kv.set("config", toStore);
  return getConnectionConfig();
}
