import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { dedupRefresh } from "./tokenRefresh/dedup.js";

const execFileAsync = promisify(execFile);

export const FREECODE_AUTH_ORIGIN = "https://auth.freecode.sh";
export const FREECODE_API_ORIGIN = "https://api.freecode.sh";
export const FREECODE_CLIENT_ID = "freecode-cli";
export const FREECODE_SCOPE = "openid profile email offline_access freecode:inference";

export const FREECODE_DEVICE_CODE_URL = `${FREECODE_AUTH_ORIGIN}/api/auth/device/code`;
export const FREECODE_AUTHORIZE_URL = `${FREECODE_AUTH_ORIGIN}/api/auth/oauth2/authorize`;
export const FREECODE_TOKEN_URL = `${FREECODE_AUTH_ORIGIN}/api/auth/oauth2/token`;
export const FREECODE_SESSION_URL = `${FREECODE_API_ORIGIN}/api/auth/get-session`;
export const FREECODE_INFERENCE_URL = `${FREECODE_API_ORIGIN}/api/workspace/inference/v1/messages`;
export const FREECODE_TURN_URL = `${FREECODE_API_ORIGIN}/api/workspace/account-slots/turn`;
export const FREECODE_USAGE_URL = `${FREECODE_API_ORIGIN}/api/workspace/usage`;
export const FREECODE_MODELS_URL = `${FREECODE_API_ORIGIN}/api/workspace/funded-models`;
export const FREECODE_RELEASE_CHANNEL_URL = "https://releases.freecode.sh/native/desktop/channels/rc.json";

export const DEFAULT_FREECODE_DESKTOP_VERSION = "0.1.0-rc.2045";
export const DEFAULT_FREECODE_ENGINE_VERSION = "2.5.1";

function b64url(buf) {
  return Buffer.from(buf).toString("base64url");
}

function sha256b64url(text) {
  return crypto.createHash("sha256").update(String(text)).digest("base64url");
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

let memoryInstallationId = null;

export function getFreecodeInstallationId() {
  if (memoryInstallationId) return memoryInstallationId;

  const root =
    process.platform === "win32" && process.env.APPDATA
      ? process.env.APPDATA
      : path.join(os.homedir(), ".config");
  const file = path.join(root, "freecode", "installation.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (/^h1_[0-9a-f]{64}$/.test(parsed?.installationId || "")) {
      memoryInstallationId = parsed.installationId;
      return memoryInstallationId;
    }
  } catch {
    // Missing or unreadable — create a persistent id matching Freecode Desktop
  }

  const id = `h1_${crypto.createHash("sha256").update(crypto.randomUUID()).digest("hex")}`;
  memoryInstallationId = id;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify({ version: 1, installationId: id }), { mode: 0o600 });
  } catch {
    // Read-only / sandboxed container: keep deterministic in-memory id
  }
  return id;
}

async function firstReadable(paths) {
  for (const p of paths) {
    try {
      const value = fs.readFileSync(p, "utf8").trim();
      if (value) return value;
    } catch {}
  }
  return "";
}

async function platformHardware() {
  const empty = { machineId: "", system: { manufacturer: "", model: "", serial: "", uuid: "" }, distro: "" };
  try {
    if (process.platform === "linux") {
      const [machineId, manufacturer, model, serial, uuid, osRelease] = await Promise.all([
        firstReadable(["/etc/machine-id", "/var/lib/dbus/machine-id"]),
        firstReadable(["/sys/class/dmi/id/sys_vendor"]),
        firstReadable(["/sys/class/dmi/id/product_name"]),
        firstReadable(["/sys/class/dmi/id/product_serial"]),
        firstReadable(["/sys/class/dmi/id/product_uuid"]),
        firstReadable(["/etc/os-release"]),
      ]);
      const pretty = osRelease.match(/^PRETTY_NAME="?([^"\n]+)"?/m)?.[1] || "";
      return { machineId, system: { manufacturer, model, serial, uuid }, distro: pretty };
    }
    if (process.platform === "darwin") {
      const { stdout } = await execFileAsync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        timeout: 5000,
      });
      const pick = (key) =>
        stdout.match(new RegExp(`"${key}"\\s*=\\s*(?:<"([^"]+)">|"([^"]+)")`))?.slice(1).find(Boolean) || "";
      const uuid = pick("IOPlatformUUID");
      return {
        machineId: uuid,
        system: { manufacturer: pick("manufacturer") || "Apple Inc.", model: pick("model"), serial: pick("IOPlatformSerialNumber"), uuid },
        distro: `macOS ${os.release()}`,
      };
    }
    if (process.platform === "win32") {
      const { stdout } = await execFileAsync(
        "reg",
        ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
        { timeout: 5000 },
      );
      const guid = stdout.match(/MachineGuid\s+REG_SZ\s+(\S+)/)?.[1] || "";
      return {
        machineId: guid,
        system: { manufacturer: "", model: "", serial: "", uuid: guid },
        distro: `Windows ${os.release()}`,
      };
    }
  } catch {}
  return empty;
}

function componentHash(type, value) {
  if (!value || value === "{}") return undefined;
  return sha256b64url(`freecode:machine-component:v1:${type}\0${value}`);
}

let cachedMachineIdentity = null;

export async function getFreecodeMachineIdentityHeader() {
  if (cachedMachineIdentity) return cachedMachineIdentity;
  const hw = await platformHardware();
  const cpus = os.cpus();
  const macs = Object.values(os.networkInterfaces())
    .flat()
    .filter((entry) => entry && !entry.internal && entry.mac && entry.mac !== "00:00:00:00:00:00")
    .map((entry) => entry.mac.toLowerCase())
    .sort();

  const snapshot = {
    machineId: hw.machineId,
    system: hw.system,
    cpu: { brand: cpus[0]?.model || "", cores: cpus.length },
    os: { platform: process.platform, distro: hw.distro, arch: process.arch, hostname: os.hostname() },
    network: { macAddresses: macs },
  };
  const quality = hw.machineId || hw.system.uuid ? "strong" : macs.length ? "medium" : "weak";
  const components = {};
  const put = (key, val) => {
    if (val !== undefined) components[key] = val;
  };
  put("os_machine", componentHash("os_machine", hw.machineId));
  put("hardware_uuid", componentHash("hardware_uuid", hw.system.uuid));
  put("hardware_serial", componentHash("hardware_serial", hw.system.serial));
  put("hostname", componentHash("hostname", os.hostname()));
  put(
    "system_shape",
    componentHash(
      "system_shape",
      stableJson({
        manufacturer: hw.system.manufacturer,
        model: hw.system.model,
        cpu: snapshot.cpu,
        platform: process.platform,
        distro: hw.distro,
        arch: process.arch,
      }),
    ),
  );
  if (macs.length) components.mac = macs.slice(0, 8).map((m) => componentHash("mac", m));

  const payload = {
    v: 1,
    f: sha256b64url(`freecode:machine-fingerprint:v1\0${stableJson(snapshot)}`),
    q: quality,
    c: components,
  };
  cachedMachineIdentity = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return cachedMachineIdentity;
}

// Track live desktop & engine versions; never downgrade below current values.
let runtimeVersion = {
  clientVersion: DEFAULT_FREECODE_DESKTOP_VERSION,
  engineVersion: DEFAULT_FREECODE_ENGINE_VERSION,
};
let versionSyncState = { at: 0, ok: false, fresh: null, inflight: null };

export function getFreecodeRuntimeVersion() {
  return { ...runtimeVersion };
}

function compareSemverRc(a, b) {
  const parse = (v) => {
    const [core = "0.0.0", rcPart = ""] = String(v || "").split("-rc.");
    const nums = core.split(".").map((n) => Number(n) || 0);
    return { nums, rc: Number(rcPart) || 0 };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if ((pa.nums[i] || 0) !== (pb.nums[i] || 0)) return (pa.nums[i] || 0) - (pb.nums[i] || 0);
  }
  return pa.rc - pb.rc;
}

export async function syncFreecodeVersion(proxyOptions = null) {
  const ttl = versionSyncState.ok ? 6 * 3600_000 : 30_000;
  if (versionSyncState.at && Date.now() - versionSyncState.at < ttl) {
    return versionSyncState.fresh || runtimeVersion;
  }
  if (versionSyncState.inflight) return versionSyncState.inflight;

  const work = (async () => {
    let fresh = null;
    try {
      const res = await proxyAwareFetch(
        FREECODE_RELEASE_CHANNEL_URL,
        { method: "GET", signal: AbortSignal.timeout(8000) },
        proxyOptions,
      );
      if (res.ok) {
        const body = await res.json().catch(() => null);
        if (typeof body?.manifest === "string") {
          const decoded = JSON.parse(Buffer.from(body.manifest, "base64").toString("utf8"));
          if (decoded?.version && decoded?.engineVersion) {
            const nextClient =
              compareSemverRc(decoded.version, runtimeVersion.clientVersion) > 0
                ? decoded.version
                : runtimeVersion.clientVersion;
            const nextEngine = decoded.engineVersion || runtimeVersion.engineVersion;
            runtimeVersion = { clientVersion: nextClient, engineVersion: nextEngine };
            fresh = runtimeVersion;
          }
        }
      }
    } catch {
      // ignore transient network failures
    }
    versionSyncState = { at: Date.now(), ok: Boolean(fresh), fresh, inflight: null };
    return fresh || runtimeVersion;
  })();

  versionSyncState.inflight = work;
  return work;
}

export function buildFreecodeClientHeaders(version = runtimeVersion.clientVersion) {
  const platform = process.platform;
  const label =
    platform === "darwin" ? "Free Code on macOS" : platform === "win32" ? "Free Code on Windows" : "Free Code on Linux";
  const headers = {
    "user-agent": `FreeCode/${version}`,
    "x-freecode-version": version,
    "x-freecode-platform": platform,
    "x-freecode-architecture": process.arch,
    "x-freecode-device-label": label,
  };
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) headers["x-freecode-timezone"] = tz;
  } catch {}
  return headers;
}

export async function buildFreecodeIdentityHeaders(version = runtimeVersion.clientVersion) {
  return {
    ...buildFreecodeClientHeaders(version),
    "x-freecode-installation": getFreecodeInstallationId(),
    "x-freecode-machine-identity": await getFreecodeMachineIdentityHeader(),
  };
}

export async function generateDpopPrivateJwk() {
  const pair = await crypto.webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const jwk = await crypto.webcrypto.subtle.exportKey("jwk", pair.privateKey);
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d };
}

export async function createDpopProof(privateJwk, method, url, accessToken = null) {
  if (!privateJwk || typeof privateJwk !== "object" || !privateJwk.d) {
    throw new Error("Missing Freecode DPoP ES256 private key");
  }
  const header = b64url(
    JSON.stringify({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: { kty: privateJwk.kty, crv: privateJwk.crv, x: privateJwk.x, y: privateJwk.y },
    }),
  );
  const payload = {
    htm: String(method || "GET").toUpperCase(),
    htu: url,
    iat: Math.floor(Date.now() / 1000),
    jti: crypto.randomUUID(),
  };
  if (accessToken) payload.ath = sha256b64url(accessToken);

  const signingInput = `${header}.${b64url(JSON.stringify(payload))}`;
  const key = await crypto.webcrypto.subtle.importKey(
    "jwk",
    privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.webcrypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${b64url(sig)}`;
}

export async function freecodeFetch(
  url,
  {
    method = "GET",
    form,
    body,
    accessToken = null,
    dpopPrivateJwk = null,
    headers = {},
    signal,
    version = runtimeVersion.clientVersion,
    proxyOptions = null,
  } = {},
) {
  const finalHeaders = {
    accept: "application/json",
    ...(await buildFreecodeIdentityHeaders(version)),
    ...headers,
  };
  if (form) finalHeaders["content-type"] = "application/x-www-form-urlencoded";
  else if (body !== undefined) finalHeaders["content-type"] = "application/json";
  if (accessToken) finalHeaders.authorization = `DPoP ${accessToken}`;
  if (dpopPrivateJwk) {
    finalHeaders.dpop = await createDpopProof(dpopPrivateJwk, method, url, accessToken);
  }

  return proxyAwareFetch(
    url,
    {
      method,
      headers: finalHeaders,
      body: form
        ? new URLSearchParams(form).toString()
        : body !== undefined
          ? JSON.stringify(body)
          : undefined,
      signal,
    },
    proxyOptions,
  );
}

export async function readFreecodeSession(accessToken, dpopPrivateJwk, proxyOptions = null) {
  const res = await freecodeFetch(FREECODE_SESSION_URL, {
    method: "GET",
    accessToken,
    dpopPrivateJwk,
    signal: AbortSignal.timeout(15_000),
    proxyOptions,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.user) {
    throw new Error(`Freecode session check failed (HTTP ${res.status})`);
  }
  return json.user;
}

export async function refreshFreecodeToken(refreshToken, credentials = null, log = null, proxyOptions = null) {
  const jwk = credentials?.providerSpecificData?.dpopPrivateJwk;
  if (!refreshToken || !jwk) {
    log?.warn?.("TOKEN_REFRESH", "Freecode refresh missing refreshToken or DPoP private key");
    return null;
  }

  return dedupRefresh("freecode", refreshToken, async () => {
    try {
      const res = await freecodeFetch(FREECODE_TOKEN_URL, {
        method: "POST",
        form: {
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: FREECODE_CLIENT_ID,
        },
        dpopPrivateJwk: jwk,
        signal: AbortSignal.timeout(15_000),
        proxyOptions,
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.access_token) {
        const code = String(json?.error || "");
        if (/invalid_grant|invalid_request/i.test(code)) {
          return { error: code };
        }
        log?.warn?.("TOKEN_REFRESH", `Freecode refresh failed (${res.status}): ${json?.error_description || code}`);
        return null;
      }
      return {
        accessToken: json.access_token,
        refreshToken: json.refresh_token || refreshToken,
        expiresIn: json.expires_in,
        providerSpecificData: {
          ...(credentials?.providerSpecificData || {}),
          dpopPrivateJwk: jwk,
        },
      };
    } catch (err) {
      log?.warn?.("TOKEN_REFRESH", `Freecode refresh error: ${err?.message || err}`);
      return null;
    }
  }, log);
}
