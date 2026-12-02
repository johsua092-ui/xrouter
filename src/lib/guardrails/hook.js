/**
 * Request-side guardrail hooks.
 *
 * Inbound: scan the caller's prompt before it leaves the gateway. A secret hit is
 * a gate — it blocks by default, because masking a live credential still ships it
 * upstream in the clear on the very next request. Everything else follows the
 * policy action (log / warn / mask / block).
 *
 * Outbound: the policy is condensed into a small plan stashed on the body so the
 * streaming masker and the non-streaming path agree on what to do without hitting
 * the DB again mid-response.
 */
import { getAdapter } from "../db/driver.js";
import { resolveGuardrailPolicy } from "./resolver.js";
import {
  actionRank,
  detectorsFor,
  hasSecret,
  maskWithFindings,
  scanText,
  strictestAction,
  summarize,
} from "open-sse/guardrails/engine.js";

/** Collect every string slot on the request that the model will actually read. */
export function collectPromptTexts(body) {
  const slots = [];
  const push = (holder, key) => {
    if (holder && typeof holder[key] === "string" && holder[key]) slots.push({ holder, key });
  };
  if (Array.isArray(body?.messages)) {
    for (const msg of body.messages) {
      if (typeof msg?.content === "string") slots.push({ holder: msg, key: "content" });
      else if (Array.isArray(msg?.content)) {
        for (const part of msg.content) push(part, "text");
      }
    }
  }
  push(body, "system");
  push(body, "prompt");
  push(body, "input");
  return slots;
}

async function audit(entry) {
  try {
    const db = await getAdapter();
    db.run(
      `INSERT INTO securityEvents(at, type, severity, ip, actor, method, path, status, detail, userAgent)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        new Date().toISOString(),
        entry.type || "guardrail",
        entry.severity || "info",
        entry.ip || "",
        entry.actor || null,
        entry.method || "POST",
        entry.path || "/v1/chat/completions",
        entry.status || 0,
        entry.detail || "",
        entry.userAgent || null,
      ]
    );
  } catch { /* audit is best-effort, never break the request over it */ }
}

function severityFor(action) {
  if (action === "block") return "high";
  if (action === "mask") return "medium";
  if (action === "warn") return "low";
  return "info";
}

export function buildOutboundPlan(policy) {
  if (!policy) return null;
  const action = policy.outbound;
  if (actionRank(action) < actionRank("mask")) return null;
  return {
    action,
    detectors: policy.detectors,
    customDetectors: policy.customDetectors,
    holdChars: policy.holdChars,
    blockSecrets: policy.blockSecrets,
    scope: policy.id,
  };
}

/**
 * @returns {{applied:boolean, blocked?:boolean, status?:number, reason?:string, policy?:object, masked?:number, findings?:object}}
 */
export async function applyInboundGuardrails(body, ctx = {}) {
  if (ctx.guardrailsEnabled === false) return { applied: false };
  const policy = await resolveGuardrailPolicy(ctx);
  if (!policy) return { applied: false };

  const detectors = detectorsFor(policy);
  if (!detectors.length) return { applied: false, policy };
  // An outbound-only policy still has to reach the caller so the response stages
  // can arm themselves — inbound scanning is just skipped.
  if (actionRank(policy.inbound) < actionRank("log_only")) return { applied: false, policy };

  const slots = collectPromptTexts(body);
  let action = policy.inbound;
  let masked = 0;
  const allFindings = {};

  for (const { holder, key } of slots) {
    const findings = scanText(holder[key], detectors);
    if (!findings.length) continue;
    for (const [id, count] of Object.entries(summarize(findings))) {
      allFindings[id] = (allFindings[id] || 0) + count;
    }
    // A live credential escalates to the policy's secret gate, never below it.
    const secretBlocked = policy.blockSecrets && hasSecret(findings);
    const slotAction = secretBlocked ? "block" : strictestAction(action, policy.inbound);
    if (actionRank(slotAction) >= actionRank("mask")) {
      holder[key] = maskWithFindings(holder[key], findings);
      masked += findings.length;
    }
    action = strictestAction(action, slotAction);
  }

  if (!Object.keys(allFindings).length) return { applied: false, policy };

  if (action === "block") {
    await audit({
      type: "guardrail_inbound",
      severity: severityFor(action),
      status: 451,
      detail: JSON.stringify({ scope: policy.id, action, findings: allFindings }),
      ip: ctx.ip,
      actor: ctx.actor,
      userAgent: ctx.userAgent,
      path: ctx.path,
    });
    return {
      applied: true,
      blocked: true,
      status: 451,
      reason: "Request blocked by gateway guardrail policy",
      policy,
      findings: allFindings,
    };
  }

  await audit({
    type: "guardrail_inbound",
    severity: severityFor(action),
    status: 200,
    detail: JSON.stringify({ scope: policy.id, action, findings: allFindings, masked }),
    ip: ctx.ip,
    actor: ctx.actor,
    userAgent: ctx.userAgent,
    path: ctx.path,
  });

  return { applied: true, policy, masked, action, findings: allFindings };
}
