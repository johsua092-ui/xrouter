import { NextResponse } from "next/server";
import { exportDb, getSettings, importDb, getDbSummary } from "@/lib/localDb";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { normalizeAutoBackupConfig } from "@/lib/db/repos/autoBackupRepo.js";
import {
  isCliRequest,
  hasValidAdminSession,
  verifyPasswordWithRateLimit,
  passwordAuthErrorResponse,
  NO_STORE_HEADERS,
} from "@/lib/auth/cliToken";
import { configureTelegramBackup } from "@/shared/services/telegramBackup";

const PASSWORD_HEADER = "x-9r-password";

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const isSummary = searchParams.get("summary") === "true";

    if (isSummary) {
      const hasSessionOrCli = (await isCliRequest(request)) || (await hasValidAdminSession(request));
      if (!hasSessionOrCli) {
        const pwHeader = request.headers.get(PASSWORD_HEADER);
        if (!pwHeader) {
          return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: NO_STORE_HEADERS });
        }
        const pwAuth = await verifyPasswordWithRateLimit(request, pwHeader);
        if (!pwAuth.ok) {
          return passwordAuthErrorResponse(pwAuth);
        }
      }
      const summary = await getDbSummary();
      return NextResponse.json(summary, { headers: NO_STORE_HEADERS });
    }

    if (!(await isCliRequest(request))) {
      const pwAuth = await verifyPasswordWithRateLimit(request, request.headers.get(PASSWORD_HEADER));
      if (!pwAuth.ok) {
        return passwordAuthErrorResponse(pwAuth);
      }
    }

    const sectionsParam = searchParams.get("sections");
    const options = sectionsParam ? sectionsParam.split(",").map((s) => s.trim()).filter(Boolean) : null;
    const payload = await exportDb(options);
    const headers = { ...NO_STORE_HEADERS };
    if (payload?.autoBackup?.config) {
      const { failedFields } = normalizeAutoBackupConfig(payload.autoBackup.config);
      if (failedFields.length > 0) {
        headers["X-AutoBackup-Unrecoverable"] = failedFields.join(",");
      }
    }
    return NextResponse.json(payload, { headers });
  } catch (error) {
    console.log("Error exporting database:", error);
    return NextResponse.json({ error: "Failed to export database" }, { status: 500, headers: NO_STORE_HEADERS });
  }
}

export async function POST(request) {
  try {
    const { password, ...payload } = await request.json();
    if (!(await isCliRequest(request))) {
      const pwAuth = await verifyPasswordWithRateLimit(request, password);
      if (!pwAuth.ok) {
        return passwordAuthErrorResponse(pwAuth);
      }
    }
    const imported = await importDb(payload);
    const unrecoverableConnections = (imported?.providerConnections || []).filter(
      (c) => c?.needsReauth === true
    ).length;
    const warning =
      unrecoverableConnections > 0
        ? `Database imported, but ${unrecoverableConnections} connection(s) from another machine could not be decrypted and require re-authentication.`
        : null;

    // Ensure proxy settings take effect immediately after a DB import.
    try {
      const settings = await getSettings();
      applyOutboundProxyEnv(settings);
    } catch (err) {
      console.warn("[Settings][DatabaseImport] Failed to re-apply outbound proxy env:", err);
    }

    // The import may have replaced the auto-backup config/status (full backups
    // carry the autoBackup KV scope). Re-arm the scheduler against whatever is
    // now stored so the schedule survives imports; fails open when disabled.
    try {
      await configureTelegramBackup();
    } catch (err) {
      console.warn("[Settings][DatabaseImport] Failed to reschedule auto backup:", err.message);
    }

    return NextResponse.json({ success: true, unrecoverableConnections, warning }, { headers: NO_STORE_HEADERS });
  } catch (error) {
    console.log("Error importing database:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to import database" },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }
}
