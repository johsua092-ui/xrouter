import { NextResponse } from "next/server";
import {
  isCliRequest,
  verifyPasswordWithRateLimit,
  passwordAuthErrorResponse,
  NO_STORE_HEADERS,
} from "@/lib/auth/cliToken";
import { createImportJob } from "@/lib/db/importJobs";

const MAX_IMPORT_BYTES = 50 * 1024 * 1024;

export async function POST(request) {
  try {
    const contentLength = Number(request.headers.get("content-length") || 0);
    if (contentLength > MAX_IMPORT_BYTES) {
      return NextResponse.json({ error: "Payload too large" }, { status: 413, headers: NO_STORE_HEADERS });
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400, headers: NO_STORE_HEADERS });
    }

    const { password, ...payload } = body || {};
    if (!(await isCliRequest(request))) {
      const pwAuth = await verifyPasswordWithRateLimit(request, password);
      if (!pwAuth.ok) {
        return passwordAuthErrorResponse(pwAuth);
      }
    }

    let job;
    try {
      job = createImportJob(payload);
    } catch (err) {
      return NextResponse.json(
        { error: err?.message || "Failed to import database" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      { jobId: job.jobId, status: job.status, pollToken: job.pollToken },
      { status: 202, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    console.log("Error starting database import job:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to import database" },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }
}
