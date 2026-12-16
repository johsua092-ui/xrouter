/**
 * Resolves the API key to write into a CLI tool config.
 *
 * CLI tool cards send an empty string (or legacy placeholder) when no key is
 * explicitly selected (e.g. the existing config already has a provider block
 * but the frontend can't read the stored Authorization header back). The routes
 * previously fell back to literal "sk_xrouter" / "sk_9router", which causes 401
 * "Invalid API key" for any deployment with requireApiKey=true.
 *
 * Resolution order:
 *   1. The key supplied by the caller (non-empty, non-placeholder string).
 *   2. The first active key in the dashboard's apiKeys table.
 *   3. Empty string — the route writes no Authorization header value,
 *      which is fine for requireApiKey=false deployments.
 *
 * The placeholder is NEVER written; it was never a real key.
 */

import { getApiKeys } from "@/lib/db";

/**
 * @param {string|null|undefined} callerKey Key sent by the frontend.
 * @returns {Promise<string>}
 */
export async function resolveCliApiKey(callerKey) {
  const trimmed = typeof callerKey === "string" ? callerKey.trim() : "";
  if (trimmed && trimmed !== "sk_xrouter" && trimmed !== "sk_9router") {
    return trimmed;
  }
  try {
    const keys = await getApiKeys();
    const active = keys.find((k) => k.isActive);
    return active?.key || "";
  } catch {
    return "";
  }
}
