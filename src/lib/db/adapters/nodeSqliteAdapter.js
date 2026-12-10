// Built-in node:sqlite adapter — available in Node >= 22.5.0.
// No native build, no npm install. API mirrors betterSqliteAdapter.
import { PRAGMA_SQL } from "../schema.js";
import { hardenDbFilePermissions, withPrivateUmask } from "../paths.js";

const CHECKPOINT_INTERVAL_MS = 5 * 60 * 1000;

function cleanParams(params) {
  if (!params || !Array.isArray(params)) return params;
  return params.map((p) => {
    // node:sqlite throws ERR_INVALID_ARG_TYPE ("Provided value cannot be bound
    // to SQLite parameter N") on undefined, where better-sqlite3 coerces it to
    // null silently. Normalising here keeps the two adapters interchangeable:
    // a bind of undefined means "no value", which is null in SQL.
    // Note `WHERE col = NULL` is never true, so this turns a loud crash into a
    // zero-row lookup. The caller-side fix (awaiting dynamic route params) is
    // the real repair; this is the belt to that suspenders.
    if (p === undefined) return null;
    if (typeof p === "string" && p.includes("\0")) {
      return p.replace(/\0/g, "");
    }
    return p;
  });
}

export async function createNodeSqliteAdapter(filePath) {
  // Suppress "ExperimentalWarning: SQLite is an experimental feature" from node:sqlite.
  // Stable enough for production use as of Node 22.x (RC quality).
  const origEmit = process.emit;
  process.emit = function (name, data, ...rest) {
    if (name === "warning" && data?.name === "ExperimentalWarning" && /SQLite/i.test(data.message || "")) {
      return false;
    }
    return origEmit.call(process, name, data, ...rest);
  };

  // Dynamic import — fails on Node < 22.5 → driver.js falls back to sql.js
  const sqlite = await import("node:sqlite");
  const Database = sqlite.DatabaseSync;
  const db = withPrivateUmask(() => {
    const instance = new Database(filePath);
    instance.exec(PRAGMA_SQL);
    return instance;
  });
  hardenDbFilePermissions(filePath);

  const stmtCache = new Map();
  function prepare(sql) {
    let stmt = stmtCache.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  // Periodic PASSIVE WAL checkpoint avoids write locks; TRUNCATE runs on close/checkpoint()
  const checkpointTimer = setInterval(() => {
    try { db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch {}
  }, CHECKPOINT_INTERVAL_MS);
  if (typeof checkpointTimer.unref === "function") checkpointTimer.unref();

  function gracefulClose() {
    withPrivateUmask(() => {
      try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {}
    });
    try { stmtCache.clear(); } catch {}
    try { db.close(); } catch {}
    hardenDbFilePermissions(filePath);
  }
  const onShutdown = () => gracefulClose();
  process.once("beforeExit", onShutdown);
  process.once("SIGINT", () => { onShutdown(); process.exit(0); });
  process.once("SIGTERM", () => { onShutdown(); process.exit(0); });

  return {
    driver: "node:sqlite",
    run(sql, params = []) {
      const r = prepare(sql).run(...cleanParams(params));
      return { changes: Number(r.changes ?? 0), lastInsertRowid: Number(r.lastInsertRowid ?? 0) };
    },
    get(sql, params = []) {
      return prepare(sql).get(...cleanParams(params));
    },
    all(sql, params = []) {
      return prepare(sql).all(...cleanParams(params));
    },
    exec(sql) { return db.exec(sql); },
    transaction(fn) {
      // node:sqlite has no transaction wrapper. Use SAVEPOINT for nested support.
      const sp = `sp_${Math.random().toString(36).slice(2)}`;
      db.exec(`SAVEPOINT ${sp}`);
      try {
        const r = fn();
        db.exec(`RELEASE ${sp}`);
        return r;
      } catch (e) {
        try { db.exec(`ROLLBACK TO ${sp}`); db.exec(`RELEASE ${sp}`); } catch {}
        throw e;
      }
    },
    checkpoint() {
      withPrivateUmask(() => {
        try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch {}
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
