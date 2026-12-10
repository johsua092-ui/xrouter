import Database from "better-sqlite3";
import { PRAGMA_SQL } from "../schema.js";
import { hardenDbFilePermissions, withPrivateUmask } from "../paths.js";

// Periodic non-blocking PASSIVE checkpoint to keep WAL bounded without write locks
const CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000;

function cleanParams(params) {
  if (!params || !Array.isArray(params)) return params;
  return params.map((p) => {
    if (typeof p === "string" && p.includes("\0")) {
      return p.replace(/\0/g, "");
    }
    return p;
  });
}

export function createBetterSqliteAdapter(filePath) {
  const db = withPrivateUmask(() => {
    const instance = new Database(filePath);
    instance.exec(PRAGMA_SQL);
    return instance;
  });
  hardenDbFilePermissions(filePath);
  // Schema is created/synced by migrate.js after adapter init

  const stmtCache = new Map();

  function prepare(sql) {
    let stmt = stmtCache.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  // Run PASSIVE checkpoint periodically; TRUNCATE stays on shutdown/manual checkpoint
  const checkpointTimer = setInterval(() => {
    try { db.pragma("wal_checkpoint(PASSIVE)"); } catch {}
  }, CHECKPOINT_INTERVAL_MS);
  if (typeof checkpointTimer.unref === "function") checkpointTimer.unref();

  function gracefulClose() {
    withPrivateUmask(() => {
      try { db.pragma("wal_checkpoint(TRUNCATE)"); } catch {}
    });
    try { stmtCache.clear(); } catch {}
    try { db.close(); } catch {}
    hardenDbFilePermissions(filePath);
  }

  // Ensure WAL is flushed and -wal/-shm files removed on shutdown
  const onShutdown = () => gracefulClose();
  process.once("beforeExit", onShutdown);
  process.once("SIGINT", () => { onShutdown(); process.exit(0); });
  process.once("SIGTERM", () => { onShutdown(); process.exit(0); });

  return {
    driver: "better-sqlite3",
    run(sql, params = []) { return prepare(sql).run(...cleanParams(params)); },
    get(sql, params = []) { return prepare(sql).get(...cleanParams(params)); },
    all(sql, params = []) { return prepare(sql).all(...cleanParams(params)); },
    exec(sql) { return db.exec(sql); },
    transaction(fn) { return db.transaction(fn)(); },
    checkpoint() {
      withPrivateUmask(() => {
        try { db.pragma("wal_checkpoint(TRUNCATE)"); } catch {}
      });
      hardenDbFilePermissions(filePath);
    },
    close() {
      clearInterval(checkpointTimer);
      gracefulClose();
    },
    raw: db,
  };
}
