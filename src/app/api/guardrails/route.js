import { NextResponse } from "next/server";
import {
  GuardrailError,
  deleteGuardrailPolicy,
  listGuardrailPolicies,
  saveGuardrailPolicy,
} from "@/lib/guardrails/store.js";
import { DETECTORS } from "open-sse/guardrails/detectors.js";

// GET /api/guardrails — policies + the detector catalogue the UI renders.
export async function GET() {
  try {
    const policies = await listGuardrailPolicies();
    return NextResponse.json({
      policies,
      detectors: DETECTORS.map((d) => ({ id: d.id, kind: d.kind, label: d.label })),
      scopes: ["global", "provider", "model", "combo", "apikey"],
      actions: ["allow", "log_only", "warn", "mask", "block"],
    });
  } catch (error) {
    console.error("Error fetching guardrail policies:", error);
    return NextResponse.json({ error: "Failed to fetch guardrail policies" }, { status: 500 });
  }
}

// POST /api/guardrails — create or replace a policy. One policy per scope.
export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body", code: "invalid_json" }, { status: 400 });
  }
  try {
    const policy = await saveGuardrailPolicy(body, { overwrite: body?.overwrite === true });
    return NextResponse.json({ policy }, { status: 200 });
  } catch (error) {
    if (error instanceof GuardrailError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    console.error("Error saving guardrail policy:", error);
    return NextResponse.json({ error: "Failed to save guardrail policy" }, { status: 500 });
  }
}

// DELETE /api/guardrails?scope=model&value=gpt-4o
export async function DELETE(request) {
  const { searchParams } = new URL(request.url);
  const scope = searchParams.get("scope") || "";
  const value = searchParams.get("value") || "";
  try {
    const result = await deleteGuardrailPolicy(scope, value);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof GuardrailError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    console.error("Error deleting guardrail policy:", error);
    return NextResponse.json({ error: "Failed to delete guardrail policy" }, { status: 500 });
  }
}
