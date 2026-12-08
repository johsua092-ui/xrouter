import { NextResponse } from "next/server";
import { getSettings, validateApiKey } from "@/lib/localDb";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { verifyDashboardAuthToken, getDashboardAuthSession } from "@/lib/auth/dashboardSession";
import { normalizePermissions, requiredPermissionsForApiPath, canOpenPage, firstAllowedPage } from "@/lib/auth/permissionPaths";
import { hasTrustedPeerHeaders } from "@/lib/auth/trustedPeer";

const CLI_TOKEN_HEADER = "x-9r-cli-token";
const CLI_TOKEN_SALT = "9r-cli-auth";

let cachedCliToken = null;
async function getCliToken() {
  if (!cachedCliToken) cachedCliToken = await getConsistentMachineId(CLI_TOKEN_SALT);
  return cachedCliToken;
}

async function hasValidCliToken(request) {
  const token = request.headers.get(CLI_TOKEN_HEADER);
  if (!token) return false;
  return token === await getCliToken();
}

// Public API paths — no auth required (LLM API has its own key auth inside handler).
const PUBLIC_API_PATHS = [
  "/api/health",
  "/api/init",
  "/api/locale",
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/status",
  "/api/auth/oidc",
  "/api/auth/saml",
  "/api/version",
  "/api/changelog",
  "/api/theme",
  "/api/settings/require-login",
  "/api/vouchers/claim",
  "/api/connection/telegram/webhook",
  "/api/connection/telegram/command",
  // Exact match only. The entry below is compared with a trailing-slash prefix
  // rule, so listing "/api/models" here would publish every /api/models/* child
  // (catalog, custom, disabled, alias, availability, catalog-sync) to anonymous
  // callers. Those child routes answer with the full installed-model catalogue,
  // per-provider custom models and disabled lists, so a bare prefix here hands
  // the whole inventory to anyone who can reach the host.
  "/api/models",
  "/api/models/test",
  "/api/model",
  "/api/usage",
];

// Discovery paths that answer "what can I call" with no credential at all. They
// stay public because the voucher claim / market portals and external clients
// read them without a session. Scoped to exactly these literals so a sibling
// under the same parent (e.g. /api/models/catalog, which dumps installed
// providers plus their configured keys) does not inherit the public flag.
const PUBLIC_MODELS_DISCOVERY_PATHS = new Set([
  "/api/models",
  "/api/model",
  "/api/v1/models",
  "/api/v1/model",
  "/api/v1beta/models",
]);

// Same exact-match rule for the usage surface. Every /api/usage/* child is a
// dashboard read backed by getSessionContext(), and that helper hands an
// unauthenticated caller the unrestricted view — so listing "/api/usage" as a
// public path let any anonymous request fetch /api/usage/api-keys (masked key
// values, per-key quotas, creators) and the rest of the usage tree. The
// public /share/<token> monitor renders from the database inside its own page
// and calls none of these routes, so nothing user-facing depends on the prefix
// staying open.
const PUBLIC_USAGE_DISCOVERY_PATHS = new Set([
  // Public usage-share monitor and its supporting reads. Everything else under
  // /api/usage stays behind dashboard auth.
  "/api/usage",
]);

// Public top-level prefixes (LLM API endpoints with their own API key auth).
// Keep root-level rewrites here too: middleware runs before Next.js rewrites.
const PUBLIC_PREFIXES = ["/v1", "/v1beta", "/api/v1", "/api/v1beta", "/codex", "/responses", "/models", "/model"];

// Public static web pages that require no authentication
// `/share/<token>` is a read-only usage monitor: the token is the whole authorisation.
const PUBLIC_WEB_PAGES = ["/claim", "/market", "/share"];

// Always require JWT token regardless of requireLogin setting
const ALWAYS_PROTECTED = [
  "/api/shutdown",
  "/api/settings/database",
  "/api/version/shutdown",
  "/api/version/update",
  "/api/oauth/cursor/auto-import",
  "/api/oauth/kiro/auto-import",
  "/api/oauth/zed/auto-import",
];

function redirectWithProto(targetPath, request) {
  const url = new URL(targetPath, request.url);
  let isHttps = request.url.startsWith("https://");
  const proto = request.headers.get("x-9r-forwarded-proto") || request.headers.get("x-forwarded-proto") || request.headers.get("x-forwarded-protocol");
  if (proto && proto.toLowerCase().includes("https")) isHttps = true;
  const cfVisitor = request.headers.get("cf-visitor");
  if (cfVisitor && cfVisitor.includes("https")) isHttps = true;

  let host = request.headers.get("x-9r-forwarded-host") || request.headers.get("x-forwarded-host") || request.headers.get("host");
  const isLoopbackHost = !host || host.startsWith("127.0.0.1") || host.startsWith("localhost") || host.startsWith("[::1]");
  if (isLoopbackHost) {
    const envBase = process.env.PUBLIC_BASE_URL || process.env.BASE_URL || process.env.NEXT_PUBLIC_BASE_URL;
    if (envBase) {
      try {
        const parsed = new URL(envBase);
        host = parsed.host;
        if (parsed.protocol === "https:") isHttps = true;
      } catch {}
    }
  }

  url.protocol = isHttps ? "https:" : "http:";

  if (host) {
    // Bracket-aware host/port split: `host.split(":")` mis-parses an IPv6
    // literal like `[::1]:20128` (it splits on the colons inside the braces).
    const bracketEnd = host.startsWith("[") ? host.indexOf("]") : -1;
    const h = bracketEnd > 0 ? host.slice(0, bracketEnd + 1) : host.split(":")[0];
    const p = bracketEnd > 0 ? host.slice(bracketEnd + 1).replace(/^:/, "") : host.slice(h.length + 1);
    url.hostname = h;

    // Keep the port on loopback: that is where this process actually listens, so
    // stripping it sent the browser to port 80 and produced ERR_CONNECTION_REFUSED
    // on http://localhost:20128. The test runs on the final hostname, so the
    // PUBLIC_BASE_URL override above still takes the public branch below and no
    // internal node port leaks onto a public domain.
    const hostIsLoopback =
      !h ||
      h === "localhost" ||
      h === "[::1]" ||
      h === "::1" ||
      h === "0.0.0.0" ||
      /^127\./.test(h) ||
      h.endsWith(".localhost");

    if (hostIsLoopback) {
      url.port = p || "";
    } else if (p && !["8080", "20128", "80", "443"].includes(p)) {
      url.port = p;
    } else {
      url.port = "";
    }
  }
  return NextResponse.redirect(url);
}

// Require auth, but allow through if requireLogin is disabled
const PROTECTED_API_PATHS = [
  "/api/settings",
  "/api/teams",
  "/api/keys",
  "/api/providers",
  "/api/provider-nodes",
  "/api/proxy-pools",
  "/api/combos",
  "/api/models",
 "/api/model-editor",
  "/api/usage",
  "/api/oauth",
  "/api/cloud",
  "/api/media-providers",
  "/api/pricing",
  "/api/tags",
  "/api/cli-tools",
  "/api/mcp",
  "/api/translator",
  "/api/tunnel",
  "/api/vouchers",
  "/api/notifications",
  "/api/dashboard-jobs",
  "/api/connection",
];

// Routes that spawn child processes or read host secrets — restrict to localhost.
const LOCAL_ONLY_PATHS = [
  "/api/cli-tools/cowork-settings",
  "/api/cli-tools/antigravity-mitm",
  "/api/mcp/",
  "/api/tunnel/tailscale-install",
  "/api/tunnel/tailscale-enable",
  "/api/tunnel/tailscale-disable",
  "/api/tunnel/tailscale-check",
  "/api/tunnel/enable",
  "/api/tunnel/disable",
  "/api/oauth/cursor/auto-import",
  "/api/oauth/kiro/auto-import",
  "/api/oauth/zed/auto-import",
  "/api/auth/reset-password",
  "/api/headroom/start",
  "/api/headroom/stop",
  "/api/headroom/proxy",
];

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

// Accepts a Host header, a URL hostname or a raw socket address. Splitting on the first
// colon only works for IPv4 and would reduce every IPv6 form to "", so a dual-stack
// listener handing back ::ffff:127.0.0.1 would not read as loopback.
function isLoopbackHostname(h) {
  if (!h) return false;
  let name = String(h).trim().toLowerCase();
  if (name.startsWith("[")) {
    const end = name.indexOf("]");
    if (end === -1) return false;
    name = name.slice(1, end);
  } else if (name.indexOf(":") !== -1 && name.indexOf(":") === name.lastIndexOf(":")) {
    name = name.slice(0, name.indexOf(":"));
  }
  if (name.startsWith("::ffff:")) name = name.slice(7);
  return LOOPBACK_HOSTS.has(name);
}

function isLoopbackPeer(request) {
  if (hasTrustedPeerHeaders(request)) {
    return isLoopbackHostname(request.headers.get("x-9r-real-ip"));
  }
  // Bare `next dev` forks its server, so the wrapper never loads and no peer address
  // reaches us. Host is spoofable, so this stays confined to development.
  if (process.env.NODE_ENV === "development") {
    return isLoopbackHostname(request.headers.get("host"));
  }
  return false;
}

export function isLocalRequest(request) {
  // Stamped by custom-server.js when forwarding headers exist: request came through
  // a reverse proxy, so the loopback socket is the proxy hop, not the end-user.
  if (request.headers.get("x-9r-via-proxy")) return false;
  if (!isLoopbackPeer(request)) return false;
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      if (!isLoopbackHostname(new URL(origin).hostname)) return false;
    } catch { return false; }
  }
  return true;
}

function isModelsDiscoveryPath(pathname) {
  return (
    PUBLIC_MODELS_DISCOVERY_PATHS.has(pathname) ||
    pathname.startsWith("/models/") ||
    pathname.startsWith("/model/") ||
    pathname.startsWith("/v1/models/") ||
    pathname.startsWith("/v1/model/") ||
    pathname.startsWith("/v1beta/models/") ||
    pathname.startsWith("/api/v1/models/") ||
    pathname.startsWith("/api/v1/model/") ||
    pathname.startsWith("/api/v1beta/models/")
  );
}

function isPublicLlmApi(pathname) {
  return PUBLIC_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

function extractApiKey(request) {
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) return authHeader.slice(7);
  const apiKeyHeader = request.headers.get("x-api-key");
  if (apiKeyHeader) return apiKeyHeader;
  const googleApiKeyHeader = request.headers.get("x-goog-api-key");
  if (googleApiKeyHeader) return googleApiKeyHeader;
  return request.nextUrl.searchParams?.get("key") || null;
}

async function hasValidApiKey(request) {
  const apiKey = extractApiKey(request);
  if (!apiKey) return false;
  const valid = await validateApiKey(apiKey);
  // A validator reason string still lets the request reach its handler, which answers
  // with the precise status, except for a key the owner switched off.
  return valid === true || (typeof valid === "string" && valid !== "KEY_DISABLED");
}

async function canAccessPublicLlmApi(request) {
  const settings = await loadSettings();
  const requireApiKey = settings ? settings.requireApiKey === true : false;

  // When 'Require API Key' is enabled, every client MUST provide a valid API key.
  // Neither local network nor web session cookies can bypass the API key requirement.
  if (requireApiKey) {
    if (await hasValidCliToken(request)) return true;
    return await hasValidApiKey(request);
  }

  // Open mode: allow local loopback, active dashboard session, or valid API key
  if (isLocalRequest(request)) return true;
  if (await hasValidCliToken(request)) return true;
  if (await hasValidToken(request)) return true;
  return await hasValidApiKey(request);
}

async function canAccessLocalOnlyRoute(request) {
  if (await hasValidCliToken(request)) return true;
  // Remote admin access on management/tunnel routes requires an actual JWT session
  // (never requireLogin=false alone) and must not accept a cross-site Origin.
  if (await hasValidToken(request)) {
    const origin = request.headers.get("origin");
    if (!origin || isLocalRequest(request)) return true;
    try {
      const hostRaw =
        request.headers.get("x-9r-forwarded-host") ||
        request.headers.get("x-forwarded-host") ||
        request.headers.get("host") ||
        "";
      const reqHost = hostRaw.split(":")[0].trim().toLowerCase();
      if (reqHost && new URL(origin).hostname.toLowerCase() === reqHost) return true;
    } catch {
      return false;
    }
    return false;
  }
  // Browser on host: loopback Host + Origin (blocks tunnel/CSRF) + auth (JWT or requireLogin=false)
  if (isLocalRequest(request) && await isAuthenticated(request)) return true;
  return false;
}

async function hasValidToken(request) {
  const token = request.cookies.get("auth_token")?.value;
  if (!token) return false;
  return await verifyDashboardAuthToken(token);
}

// Claims of a session that signed in with an API key. Password sessions get null
// here and are treated as full administrators everywhere else in this file.
async function getApiKeySession(request) {
  const token = request.cookies.get("auth_token")?.value;
  if (!token) return null;
  const session = await getDashboardAuthSession(token);
  if (!session || session.role !== "apikey") return null;
  return { session, permissions: normalizePermissions(session.permissions) };
}

// Read settings directly from DB to avoid self-fetch deadlock in proxy
async function loadSettings() {
  try {
    return await getSettings();
  } catch {
    return null;
  }
}

async function isAuthenticated(request) {
  if (await hasValidToken(request)) return true;
  const settings = await loadSettings();
  if (settings && settings.requireLogin === false) return true;
  return false;
}

function isPublicApi(pathname) {
  // isPublicLlmApi already scopes /v1*, /v1beta* and the bare discovery roots
  // exactly, so /api/models/catalog never reaches the flat list below.
  if (isPublicLlmApi(pathname)) return true;
  if (PUBLIC_MODELS_DISCOVERY_PATHS.has(pathname)) return true;
  if (PUBLIC_USAGE_DISCOVERY_PATHS.has(pathname)) return true;
  return PUBLIC_API_PATHS.some(
    (p) =>
      pathname === p ||
      ((p !== "/api/models" && p !== "/api/usage") && pathname.startsWith(`${p}/`)),
  );
}

// Shared with src/proxy.js — the mimo login branch must respect dashboard auth.
export { isAuthenticated };

export const __test__ = {
  isLocalRequest,
  isPublicApi,
  isPublicLlmApi,
  isModelsDiscoveryPath,
  extractApiKey,
  canAccessPublicLlmApi,
  canAccessLocalOnlyRoute,
};

export async function proxy(request) {
  const { pathname } = request.nextUrl;

  // Auto-correct common typos like /dash, /dashb, /dashbc directly to /dashboard
  if (pathname.startsWith("/dash") && !pathname.startsWith("/dashboard")) {
    return redirectWithProto("/dashboard", request);
  }

  // Block malicious probes, path traversal, and hidden/credential file leakage
  if (
    /\.\./.test(pathname) ||
    /\/\.(env|git|sqlite|bak|key|conf|sh|sql|jsonl)/i.test(pathname) ||
    /wp-admin|phpmyadmin/i.test(pathname)
  ) {
    return NextResponse.json({ error: "Access denied" }, { status: 403 });
  }

  // Sessions signed in with an API key carry their own permission set. Read once
  // here so every gate below sees the same claims.
  const apiKeySession = await getApiKeySession(request);

  // Local-only gate for spawn-capable / host-secret routes.
  if (LOCAL_ONLY_PATHS.some((p) => pathname.startsWith(p))) {
    if (apiKeySession) {
      return NextResponse.json({ error: "This route is not available to API key sessions" }, { status: 403 });
    }
    if (!(await canAccessLocalOnlyRoute(request))) {
      return NextResponse.json({ error: "Local only: CLI token required" }, { status: 403 });
    }
  }

  // Always protected - require valid JWT or local CLI token (machineId-based)
  if (ALWAYS_PROTECTED.some((p) => pathname.startsWith(p))) {
    if (apiKeySession) {
      return NextResponse.json({ error: "This route is not available to API key sessions" }, { status: 403 });
    }
    if (await hasValidCliToken(request) || await hasValidToken(request))
      return NextResponse.next();
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Public web pages (like voucher claim / market portal)
  if (PUBLIC_WEB_PAGES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
    return NextResponse.next();
  }

  if (isPublicLlmApi(pathname)) {
    if (await canAccessPublicLlmApi(request)) {
      return NextResponse.next();
    }
    return NextResponse.json({ error: "API key required for remote API access" }, { status: 401 });
  }

  // Deny-by-default for /api/* — public allow-list bypasses, everything else requires auth.
  if (pathname.startsWith("/api/")) {
    if (isPublicApi(pathname)) return NextResponse.next();
    // Naub: daftar voucher (semua kode + issued key) khusus admin — API key session
    // selalu ditolak, dan requireLogin=false tidak boleh membuka endpoint ini.
    if (pathname === "/api/vouchers" || pathname.startsWith("/api/vouchers/")) {
      if (apiKeySession) {
        return NextResponse.json(
          { error: "API key sessions cannot access voucher management" },
          { status: 403 },
        );
      }
      if ((await hasValidCliToken(request)) || (await hasValidToken(request))) return NextResponse.next();
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (await hasValidCliToken(request) || await isAuthenticated(request)) {
      if (apiKeySession) {
        const needed = requiredPermissionsForApiPath(pathname, request.method);
        if (!needed || !needed.some((key) => apiKeySession.permissions[key])) {
          return NextResponse.json(
            { error: "This API key does not have permission for this endpoint" },
            { status: 403 }
          );
        }
      }
      return NextResponse.next();
    }
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Protect all dashboard routes
  if (pathname.startsWith("/dashboard")) {
    // A key-signed session never reaches a page its permissions do not cover, even
    // when login is turned off, and lands on the first page it is allowed to open.
    if (apiKeySession && !canOpenPage(pathname, apiKeySession.permissions)) {
      const landing = firstAllowedPage(apiKeySession.permissions);
      return redirectWithProto(landing || "/login", request);
    }

    let requireLogin = true;
    let tunnelDashboardAccess = true;

    try {
      const settings = await loadSettings();
      if (settings) {
        requireLogin = settings.requireLogin !== false;
        tunnelDashboardAccess = settings.tunnelDashboardAccess === true;

        // Block tunnel/tailscale access if disabled (redirect to login)
        if (!tunnelDashboardAccess) {
          const host = (request.headers.get("host") || "").split(":")[0].toLowerCase();
          const tunnelHost = settings.tunnelUrl ? new URL(settings.tunnelUrl).hostname.toLowerCase() : "";
          const tailscaleHost = settings.tailscaleUrl ? new URL(settings.tailscaleUrl).hostname.toLowerCase() : "";
          if ((tunnelHost && host === tunnelHost) || (tailscaleHost && host === tailscaleHost)) {
            return redirectWithProto("/login", request);
          }
        }
      }
    } catch {
      // On error, keep defaults (require login, block tunnel)
    }

    // If login not required, allow through
    if (!requireLogin) return NextResponse.next();

    // Verify JWT token
    const token = request.cookies.get("auth_token")?.value;
    if (token) {
      if (await verifyDashboardAuthToken(token)) {
        return NextResponse.next();
      } else {
        return redirectWithProto("/login", request);
      }
    }

    return redirectWithProto("/login", request);
  }

  // Redirect common typos like /dash, /dashb, /dashbc directly to /dashboard
  if (pathname.startsWith("/dash") && !pathname.startsWith("/dashboard")) {
    return redirectWithProto("/dashboard", request);
  }

  // Redirect / to /dashboard if logged in, or /dashboard if it's the root
  if (pathname === "/") {
    return redirectWithProto("/dashboard", request);
  }

  return NextResponse.next();
}
