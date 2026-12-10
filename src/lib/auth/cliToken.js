import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { getDashboardAuthSession, verifyDashboardPassword } from "@/lib/auth/dashboardSession";
import { checkLock, recordFail, recordSuccess, getClientIp } from "@/lib/auth/loginLimiter";

export const CLI_TOKEN_HEADER = "x-9r-cli-token";
export const CLI_TOKEN_SALT = "9r-cli-auth";

export const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, private",
  Pragma: "no-cache",
};

/**
 * Verify a CLI auth token in constant time against the locally derived secret.
 */
export async function isValidCliToken(token) {
  if (typeof token !== "string" || !token) return false;
  const expected = await getConsistentMachineId(CLI_TOKEN_SALT);
  if (typeof expected !== "string" || !expected) return false;
  const tokenBuf = Buffer.from(token, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (tokenBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(tokenBuf, expectedBuf);
}

/**
 * Return true when an incoming Request presents a valid CLI auth token header.
 */
export async function isCliRequest(request) {
  return isValidCliToken(request?.headers?.get?.(CLI_TOKEN_HEADER));
}

function readCookieValue(request, name) {
  const fromNext = request?.cookies?.get?.(name)?.value;
  if (fromNext) return fromNext;
  const raw = request?.headers?.get?.("cookie");
  if (typeof raw !== "string" || !raw) return "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      const val = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(val);
      } catch {
        return val;
      }
    }
  }
  return "";
}

/**
 * Return true when an incoming Request holds a valid non-apikey dashboard JWT cookie.
 */
export async function hasValidAdminSession(request) {
  const token = readCookieValue(request, "auth_token");
  if (!token) return false;
  const session = await getDashboardAuthSession(token);
  return Boolean(session && session.authenticated === true && session.role !== "apikey");
}

/**
 * Verify a dashboard password with per-IP progressive lockout tracking.
 */
export async function verifyPasswordWithRateLimit(request, password, verifyFn = verifyDashboardPassword) {
  const ip = getClientIp(request);
  const lock = checkLock(ip);
  if (lock.locked) {
    return { ok: false, status: 429, retryAfter: lock.retryAfter };
  }
  const valid = await verifyFn(password);
  if (valid) {
    recordSuccess(ip);
    return { ok: true, status: 200 };
  }
  const { remainingBeforeLock } = recordFail(ip);
  const postLock = checkLock(ip);
  if (postLock.locked) {
    return { ok: false, status: 429, retryAfter: postLock.retryAfter };
  }
  return { ok: false, status: 401, remainingBeforeLock };
}

/**
 * Build an uncached 401/429 error response from verifyPasswordWithRateLimit().
 */
export function passwordAuthErrorResponse(authResult) {
  if (authResult?.status === 429) {
    return NextResponse.json(
      {
        error: `Too many failed password attempts. Try again in ${authResult.retryAfter}s.`,
        retryAfter: authResult.retryAfter,
      },
      {
        status: 429,
        headers: {
          ...NO_STORE_HEADERS,
          "Retry-After": String(authResult.retryAfter),
        },
      }
    );
  }
  return NextResponse.json({ error: "Invalid password" }, { status: 401, headers: NO_STORE_HEADERS });
}
