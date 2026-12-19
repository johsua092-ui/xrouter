import { NextResponse } from "next/server";
import {
  startAdcodePkceSession,
  startAdcodeGithubSession,
  pollAdcodeGithubSession,
  getAdcodePkceStatus,
  cancelAdcodePkceSession,
} from "@/lib/oauth/services/adcode.js";

export const dynamic = "force-dynamic";

/**
 * ADCode OAuth Authentication API
 * - POST   /api/oauth/adcode              -> start ("start" Google PKCE | "start_github" | "poll_github")
 * - GET    /api/oauth/adcode?state=...    -> poll Google PKCE loopback session status
 * - DELETE /api/oauth/adcode?state=...    -> cancel active session & clean up timers/listeners
 */
export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const action = body?.action || "start";

    if (action === "start" || action === "start_google") {
      const session = await startAdcodePkceSession();
      return NextResponse.json({
        success: true,
        method: "google",
        ...session,
      });
    }

    if (action === "start_github") {
      const session = await startAdcodeGithubSession();
      return NextResponse.json({
        success: true,
        ...session,
      });
    }

    if (action === "poll_github") {
      const result = await pollAdcodeGithubSession(body?.state || "");
      return NextResponse.json(result, {
        headers: { "Cache-Control": "no-store" },
      });
    }

    return NextResponse.json(
      { error: "ADCode authentication supports PKCE OAuth only (Google PKCE or GitHub Device Flow)." },
      { status: 400 },
    );
  } catch (error) {
    console.error("[ADCode OAuth] Error:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to start ADCode OAuth flow" },
      { status: 500 },
    );
  }
}

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const state = searchParams.get("state") || "";
    const status = getAdcodePkceStatus(state, { consumeFinished: true });
    return NextResponse.json(status, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    return NextResponse.json(
      { status: "error", error: error?.message || "Failed to check PKCE status" },
      { status: 500 },
    );
  }
}

export async function DELETE(request) {
  try {
    const { searchParams } = new URL(request.url);
    const state = searchParams.get("state") || "";
    const cancelled = cancelAdcodePkceSession(state);
    return NextResponse.json({ success: true, cancelled });
  } catch (error) {
    return NextResponse.json(
      { error: error?.message || "Failed to cancel PKCE session" },
      { status: 500 },
    );
  }
}
