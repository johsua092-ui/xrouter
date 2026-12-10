import path from "node:path";
import fs from "node:fs";
import { DATA_DIR } from "../dataDir.js";

export const DB_DIR = path.join(DATA_DIR, "db");
export const DATA_FILE = path.join(DB_DIR, "data.sqlite");
export const BACKUPS_DIR = path.join(DB_DIR, "backups");
export const LEGACY_FILES = {
  main: path.join(DATA_DIR, "db.json"),
  usage: path.join(DATA_DIR, "usage.json"),
  disabled: path.join(DATA_DIR, "disabledModels.json"),
  details: path.join(DATA_DIR, "request-details.json"),
};
export function hardenDirPermissions(dirPath) {
  try {
    if (fs.existsSync(/*turbopackIgnore: true*/ dirPath)) {
      fs.chmodSync(/*turbopackIgnore: true*/ dirPath, 0o700);
    }
  } catch {}
}

export function hardenFilePermissions(filePath) {
  try {
    if (fs.existsSync(/*turbopackIgnore: true*/ filePath)) {
      fs.chmodSync(/*turbopackIgnore: true*/ filePath, 0o600);
    }
  } catch {}
}

export function hardenDbFilePermissions(filePath) {
  hardenFilePermissions(filePath);
  hardenFilePermissions(`${filePath}-wal`);
  hardenFilePermissions(`${filePath}-shm`);
}

function hardenTree(rootDir) {
  try {
    if (!fs.existsSync(/*turbopackIgnore: true*/ rootDir)) return;
    hardenDirPermissions(rootDir);
    for (const entry of fs.readdirSync(/*turbopackIgnore: true*/ rootDir, { withFileTypes: true })) {
      const full = path.join(/*turbopackIgnore: true*/ rootDir, entry.name);
      if (entry.isDirectory()) hardenTree(full);
      else if (entry.isFile()) hardenFilePermissions(full);
    }
  } catch {}
}

export function hardenDbStoragePermissions() {
  hardenTree(DB_DIR);
  for (const legacyFile of Object.values(LEGACY_FILES)) {
    hardenFilePermissions(legacyFile);
  }
}

export function withPrivateUmask(fn) {
  if (typeof fn !== "function") {
    throw new TypeError("withPrivateUmask expects a synchronous callback function");
  }
  const invokeSync = () => {
    const result = fn();
    if (result && (typeof result === "object" || typeof result === "function") && typeof result.then === "function") {
      result.catch?.(() => {});
      throw new TypeError("withPrivateUmask only supports synchronous callbacks");
    }
    return result;
  };
  if (
    process.platform === "win32" ||
    process.env.NEXT_PHASE === "phase-production-build"
  ) {
    return invokeSync();
  }
  let prev = null;
  try {
    prev = process.umask();
    if ((prev & 0o077) !== 0o077) process.umask(prev | 0o077);
  } catch {
    return invokeSync();
  }
  try {
    return invokeSync();
  } finally {
    if (prev !== null) {
      try { process.umask(prev); } catch {}
    }
  }
}

export function ensureDirs() {
  withPrivateUmask(() => {
    for (const dir of [DATA_DIR, DB_DIR, BACKUPS_DIR]) {
      if (!fs.existsSync(/*turbopackIgnore: true*/ dir)) {
        fs.mkdirSync(/*turbopackIgnore: true*/ dir, { recursive: true, mode: 0o700 });
      }
      hardenDirPermissions(dir);
    }
  });
}
