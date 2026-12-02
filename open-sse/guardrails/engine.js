/**
 * Guardrails scan / mask core.
 *
 * Pure functions only — no DB, no network. The stream masker and the request
 * hooks both call into this, which keeps the inbound verdict and the outbound
 * rewrite byte-for-byte consistent.
 */
import { DETECTORS, DETECTOR_BY_ID } from "./detectors.js";

export const ACTIONS = ["allow", "log_only", "warn", "mask", "block"];

const RANK = { allow: 0, log_only: 1, warn: 2, mask: 3, block: 4 };

export function strictestAction(a, b) {
  const ra = RANK[a] ?? 0;
  const rb = RANK[b] ?? 0;
  return ra >= rb ? (ACTIONS.includes(a) ? a : "allow") : (ACTIONS.includes(b) ? b : "allow");
}

export function actionRank(action) {
  return RANK[action] ?? 0;
}

/** Build the detector list for a policy: registry entries plus compiled custom ones. */
export function detectorsFor(policy) {
  if (!policy) return [];
  const only = Array.isArray(policy.detectors) && policy.detectors.length ? new Set(policy.detectors) : null;
  const list = DETECTORS.filter((d) => !only || only.has(d.id));
  const custom = Array.isArray(policy.customDetectors) ? policy.customDetectors : [];
  for (const c of custom) {
    if (!c || typeof c.source !== "string") continue;
    try {
      list.push({
        id: c.id,
        kind: c.kind || "pii",
        label: c.label || c.id,
        source: c.source,
        flags: c.flags || "g",
        mask: () => `[REDACTED ${String(c.label || c.id).toUpperCase()}]`,
      });
    } catch { /* validated at save time; skip anything that slips through */ }
  }
  return list;
}

function dedupe(findings) {
  const sorted = findings.slice().sort((x, y) => (x.start - y.start) || (y.end - x.end));
  const out = [];
  let lastEnd = -1;
  for (const f of sorted) {
    if (f.start < lastEnd) continue;
    out.push(f);
    lastEnd = f.end;
  }
  return out;
}

/**
 * Scan one string. Returns findings with absolute offsets so a caller can mask
 * exactly what it reported, and report what it masked.
 */
export function scanText(text, detectors) {
  if (typeof text !== "string" || !text) return [];
  const findings = [];
  for (const d of detectors) {
    let re;
    try {
      re = new RegExp(d.source, d.flags.includes("g") ? d.flags : `${d.flags}g`);
    } catch {
      continue;
    }
    let m;
    let guard = 0;
    while ((m = re.exec(text)) !== null) {
      if (++guard > 5000) break;
      const value = m[0];
      if (!value) {
        re.lastIndex += 1;
        continue;
      }
      if (d.validate && !d.validate(value)) continue;
      findings.push({
        id: d.id,
        kind: d.kind,
        label: d.label,
        start: m.index,
        end: m.index + value.length,
        value,
      });
    }
  }
  return dedupe(findings);
}

/** Replace every finding with its detector-specific mask. */
export function maskWithFindings(text, findings) {
  if (!findings.length) return text;
  let out = "";
  let cursor = 0;
  for (const f of findings) {
    if (f.start < cursor) continue;
    const detector = DETECTOR_BY_ID.get(f.id);
    const replacement = detector?.mask ? detector.mask(f.value) : `[REDACTED ${f.id.toUpperCase()}]`;
    out += text.slice(cursor, f.start) + replacement;
    cursor = f.end;
  }
  return out + text.slice(cursor);
}

export function scanAndMask(text, detectors) {
  const findings = scanText(text, detectors);
  return { text: maskWithFindings(text, findings), findings };
}

/** True when the findings include anything the policy treats as a hard secret. */
export function hasSecret(findings) {
  return findings.some((f) => f.kind === "secret");
}

/** Compact summary for audit rows — never the matched values themselves. */
export function summarize(findings) {
  const counts = {};
  for (const f of findings) counts[f.id] = (counts[f.id] || 0) + 1;
  return counts;
}
