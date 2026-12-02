/**
 * Most-specific-wins policy resolution.
 *
 * A request can be covered by several scopes at once. The gateway applies the
 * single most specific one — apikey over combo over model over provider over
 * global — instead of merging them, so behaviour stays predictable and a narrow
 * exception can never be widened by a broad default.
 */
import { listGuardrailPolicies } from "./store.js";

export const RESOLUTION_ORDER = ["apikey", "combo", "model", "provider", "global"];

export async function resolveGuardrailPolicy(ctx = {}) {
  let policies;
  try {
    policies = await listGuardrailPolicies();
  } catch {
    return null;
  }
  if (!policies.length) return null;

  const index = new Map();
  for (const p of policies) {
    if (!p.enabled) continue;
    index.set(p.scope === "global" ? "global" : `${p.scope}:${p.scopeValue}`, p);
  }

  const candidates = [
    ["apikey", ctx.apiKeyId],
    ["apikey", ctx.apiKey],
    ["combo", ctx.combo],
    ["model", ctx.model],
    ["provider", ctx.provider],
  ];

  for (const [scope, value] of candidates) {
    if (!value) continue;
    const hit = index.get(`${scope}:${value}`);
    if (hit) return hit;
  }

  return index.get("global") || null;
}
