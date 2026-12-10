import { NextResponse } from "next/server";
import { verifyDashboardPassword } from "@/lib/auth/dashboardSession";
import {
  isCliRequest,
  verifyPasswordWithRateLimit,
  passwordAuthErrorResponse,
  NO_STORE_HEADERS,
} from "@/lib/auth/cliToken";
import { verifyPollToken, PASSWORD_HEADER } from "@/lib/db/importJobAuth.js";
import { getImportJob } from "@/lib/db/importJobs";

export async function GET(request, context) {
  try {
    // Next.js 16 hands route handlers `params` as a Promise. Reading it
    // synchronously yielded undefined, so every job poll answered 400 "Missing
    // job id" and the dashboard never saw a backup/restore job again.
    const { jobId } = await context.params;
    if (!jobId) {
      return NextResponse.json({ error: "Missing job id" }, { status: 400, headers: NO_STORE_HEADERS });
    }

    const job = getImportJob(jobId);
    if (!job) {
      return NextResponse.json({ error: "Job not found" }, { status: 404, headers: NO_STORE_HEADERS });
    }

    // The poll credential issued when this job was created is checked first.
    // Password auth stays as a fallback for CLI callers and for jobs created
    // before the token existed, but it must not be the primary path: the
    // import replaces the very settings row that stores the password hash, so
    // comparing against it mid-import 401s an already-authenticated poll.
    const pollToken = request.headers.get("x-9r-poll-token") || "";
    if (!verifyPollToken(job, pollToken) && !(await isCliRequest(request))) {
      const pwAuth = await verifyPasswordWithRateLimit(
        request,
        request.headers.get(PASSWORD_HEADER),
        (pw) => verifyDashboardPassword(pw)
      );
      if (!pwAuth.ok) {
        return passwordAuthErrorResponse(pwAuth);
      }
    }

    const response = {
      status: job.status,
      progress: job.progress?.percent ?? 0,
      section: job.progress?.currentSection || null,
      message: job.message || null,
      unrecoverableConnections: job.unrecoverableConnections || 0,
      warning: job.warning || null,
    };
    if (job.status === "error") {
      response.error = job.error || "Failed to import database";
    }
    return NextResponse.json(response, { headers: NO_STORE_HEADERS });
  } catch (error) {
    console.log("Error reading database import job:", error);
    return NextResponse.json({ error: "Failed to read import job" }, { status: 500, headers: NO_STORE_HEADERS });
  }
}
