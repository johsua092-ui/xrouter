/**
 * Guardrail policy store.
 *
 * One policy per scope — the resolver depends on that invariant, so a second
 * write to the same scope is rejected with 409 instead of silently shadowing the
 * first. Custom detector regexes are compiled at save time: a policy that cannot
 * run is never persisted.
 */
import { randomUUID } from "node:crypto";
import { getAdapter } from "../db/driver.js";
import { parseJson, stringifyJson } from "../db/helpers/jsonCol.js";
import { ACTIONS, detectorsFor } from "open-sse/guardrails/engine.js";
import { DETECTOR_IDS } from "open-sse/guardrails/detectors.js";

export const SCOPE = "guardrails";
export const SCOPES = ["global", "provider", "model", "combo", "apikey"];

export class GuardrailError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function policyKey(scope, scopeValue) {
  return scope === "global" ? "global" : `${scope}:${scopeValue}`;
}

function normalizeAction(value, fallback) {
  return ACTIONS.includes(value) ? value : fallback;
}

function rowToPolicy(row) {
  if (!row) return null;
  const v = parseJson(row.value, {});
  return {
    id: row.key,
    scope: SCOPES.includes(v.scope) ? v.scope : "global",
    scopeValue: typeof v.scopeValue === "string" ? v.scopeValue : "",
    enabled: v.enabled !== false,
    inbound: normalizeAction(v.inbound, "log_only"),
    outbound: normalizeAction(v.outbound, "log_only"),
    detectors: Array.isArray(v.detectors) ? v.detectors.filter((d) => DETECTOR_IDS.includes(d)) : [],
    customDetectors: Array.isArray(v.customDetectors) ? v.customDetectors : [],
    blockSecrets: v.blockSecrets !== false,
    holdChars: Number.isFinite(v.holdChars) ? Math.min(512, Math.max(0, v.holdChars)) : 64,
    note: typeof v.note === "string" ? v.note : "",
    createdAt: v.createdAt || new Date().toISOString(),
    updatedAt: v.updatedAt || new Date().toISOString(),
  };
}

function validateCustom(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    const id = typeof raw?.id === "string" ? raw.id.trim() : "";
    if (!/^[a-z0-9_]{2,40}$/.test(id)) {
      throw new GuardrailError(400, "invalid_detector_id", `custom detector id must match ^[a-z0-9_]{2,40}$ (got "${id}")`);
    }
    if (typeof raw.source !== "string" || raw.source.length < 3 || raw.source.length > 400) {
      throw new GuardrailError(400, "invalid_detector_source", `custom detector "${id}": source must be 3-400 chars`);
    }
    const flags = typeof raw.flags === "string" ? raw.flags.replace(/[^gimsuy]/g, "") : "g";
    try {
      const probe = new RegExp(raw.source, flags.includes("g") ? flags : `${flags}g`);
      const sample = "guardrail probe 0123456789 test@example.com";
      probe.lastIndex = 0;
      probe.exec(sample);
    } catch (err) {
      throw new GuardrailError(400, "invalid_regex", `custom detector "${id}": ${err.message}`);
    }
    out.push({
      id,
      label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim().slice(0, 80) : id,
      kind: ["pii", "secret", "injection"].includes(raw.kind) ? raw.kind : "pii",
      source: raw.source,
      flags,
    });
  }
  return out;
}

export function validatePolicyInput(input) {
  if (!input || typeof input !== "object") {
    throw new GuardrailError(400, "invalid_body", "policy body required");
  }
  const scope = SCOPES.includes(input.scope) ? input.scope : null;
  if (!scope) {
    throw new GuardrailError(400, "invalid_scope", `scope must be one of ${SCOPES.join(", ")}`);
  }
  const scopeValue = scope === "global" ? "" : String(input.scopeValue ?? "").trim();
  if (scope !== "global" && !scopeValue) {
    throw new GuardrailError(400, "missing_scope_value", `scope "${scope}" requires scopeValue`);
  }
  if (scopeValue.length > 200) {
    throw new GuardrailError(400, "scope_value_too_long", "scopeValue max 200 chars");
  }
  const detectors = Array.isArray(input.detectors)
    ? input.detectors.filter((d) => DETECTOR_IDS.includes(d))
    : [];
  const unknown = Array.isArray(input.detectors)
    ? input.detectors.filter((d) => !DETECTOR_IDS.includes(d))
    : [];
  if (unknown.length) {
    throw new GuardrailError(400, "unknown_detector", `unknown detector ids: ${unknown.join(", ")}`);
  }
  const customDetectors = validateCustom(input.customDetectors);
  const policy = {
    scope,
    scopeValue,
    enabled: input.enabled !== false,
    inbound: normalizeAction(input.inbound, "log_only"),
    outbound: normalizeAction(input.outbound, "log_only"),
    detectors,
    customDetectors,
    blockSecrets: input.blockSecrets !== false,
    holdChars: Number.isFinite(input.holdChars) ? Math.min(512, Math.max(0, Number(input.holdChars))) : 64,
    note: typeof input.note === "string" ? input.note.slice(0, 500) : "",
  };
  // Fail fast if the merged detector set cannot be built.
  detectorsFor(policy);
  return policy;
}

export async function listGuardrailPolicies() {
  const db = await getAdapter();
  const rows = db.all(`SELECT key, value FROM kv WHERE scope = ?`, [SCOPE]);
  return rows.map(rowToPolicy).filter(Boolean).sort((a, b) => {
    const sa = SCOPES.indexOf(a.scope);
    const sb = SCOPES.indexOf(b.scope);
    if (sa !== sb) return sa - sb;
    return a.scopeValue.localeCompare(b.scopeValue);
  });
}

export async function getGuardrailPolicy(scope, scopeValue = "") {
  const db = await getAdapter();
  const key = policyKey(scope, scopeValue);
  const row = db.get(`SELECT key, value FROM kv WHERE scope = ? AND key = ?`, [SCOPE, key]);
  return rowToPolicy(row);
}

export async function saveGuardrailPolicy(input, { overwrite = false } = {}) {
  const policy = validatePolicyInput(input);
  const key = policyKey(policy.scope, policy.scopeValue);
  const db = await getAdapter();
  const existing = db.get(`SELECT key, value FROM kv WHERE scope = ? AND key = ?`, [SCOPE, key]);
  if (existing && !overwrite) {
    throw new GuardrailError(409, "policy_exists", `a policy already exists for scope ${key}; send overwrite:true to replace it`);
  }
  const prev = parseJson(existing?.value, {});
  const now = new Date().toISOString();
  const record = {
    ...policy,
    id: key,
    createdAt: prev.createdAt || now,
    updatedAt: now,
  };
  db.run(
    `INSERT INTO kv(scope, key, value) VALUES(?, ?, ?)
     ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
    [SCOPE, key, stringifyJson(record)]
  );
  return rowToPolicy({ key, value: stringifyJson(record) });
}

export async function deleteGuardrailPolicy(scope, scopeValue = "") {
  if (!SCOPES.includes(scope)) {
    throw new GuardrailError(400, "invalid_scope", `scope must be one of ${SCOPES.join(", ")}`);
  }
  const db = await getAdapter();
  const key = policyKey(scope, scopeValue);
  const existing = db.get(`SELECT key FROM kv WHERE scope = ? AND key = ?`, [SCOPE, key]);
  if (!existing) throw new GuardrailError(404, "policy_not_found", `no policy for scope ${key}`);
  db.run(`DELETE FROM kv WHERE scope = ? AND key = ?`, [SCOPE, key]);
  return { deleted: key, id: randomUUID() };
}
