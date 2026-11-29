import { createHash } from "node:crypto";

// FreePI pins a conversation to one account. We pin per conversation too, but a thread
// that is rewritten (Codex compaction replaces the history with a summary, and re-renders
// its environment block) produces a brand-new conversation key, so the pin misses and
// least-loaded moves the thread — upstream then answers 200 with
// "This conversation belongs to another free-pi account".
//
// This module remembers which account served which thread per caller so a continuation
// with no pin can stay where it was:
//   * a thread is identified by the hash of its last message at the time it was served,
//     which becomes one of the earlier messages on the next turn;
//   * when the history was rewritten there is nothing to match, so a caller with exactly
//     one remembered thread is assumed to be continuing it;
//   * a caller with several threads must match on content, otherwise we stay out of the
//     way rather than mixing two conversations onto one account.
const TTL_MS = 2 * 60 * 60 * 1000;
const MAX_CALLERS = 500;
const MAX_THREADS_PER_CALLER = 4;

const byCaller = new Map();

/** A stable, non-reversible fingerprint of the client key (never the key itself). */
export function callerFingerprint(apiKey) {
  if (!apiKey) return null;
  return createHash("sha256").update(String(apiKey)).digest("hex").slice(0, 32);
}

function sha(text) {
  return createHash("sha256").update(String(text)).digest("hex").slice(0, 16);
}

function messageText(m) {
  if (typeof m === "string") return m;
  const content = m?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === "string" ? p : p?.text || p?.input_text || "")).join(" ");
  }
  if (typeof m?.text === "string") return m.text;
  return "";
}

/** Every message text in a chat-completions or responses body, hashed. */
export function messageHashes(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : Array.isArray(body?.input) ? body.input : [];
  const out = [];
  for (const m of msgs) {
    const text = messageText(m);
    if (text) out.push(sha(text.slice(0, 4000)));
  }
  return out;
}

function lastMessageHash(body) {
  const hashes = messageHashes(body);
  return hashes.length ? hashes[hashes.length - 1] : null;
}

function prune(now) {
  for (const [caller, threads] of byCaller) {
    const alive = threads.filter((t) => now - t.at <= TTL_MS);
    if (alive.length === 0) byCaller.delete(caller);
    else if (alive.length !== threads.length) byCaller.set(caller, alive);
  }
}

/** Record that this caller's thread was served by this connection. */
export function rememberServed(caller, connectionId, body) {
  if (!caller || !connectionId) return;
  const now = Date.now();
  const hash = lastMessageHash(body);
  const threads = (byCaller.get(caller) || []).filter((t) => t.connectionId !== connectionId);
  threads.unshift({ connectionId, lastHash: hash, at: now });
  byCaller.set(caller, threads.slice(0, MAX_THREADS_PER_CALLER));
  if (byCaller.size > MAX_CALLERS) {
    prune(now);
    if (byCaller.size > MAX_CALLERS) {
      const oldest = [...byCaller.entries()].sort((a, b) => (a[1][0]?.at || 0) - (b[1][0]?.at || 0))[0];
      if (oldest) byCaller.delete(oldest[0]);
    }
  }
}

/**
 * The account that was serving this caller's thread, or null when we cannot tell.
 * `hashes` is optional so callers that already computed it do not hash twice.
 */
export function servedForThread(caller, body, hashes = null) {
  const threads = caller && byCaller.get(caller);
  if (!threads || threads.length === 0) return null;
  const now = Date.now();
  const alive = threads.filter((t) => now - t.at <= TTL_MS);
  if (alive.length === 0) {
    byCaller.delete(caller);
    return null;
  }
  if (alive.length !== threads.length) byCaller.set(caller, alive);

  const present = new Set(hashes || messageHashes(body));
  // Nothing to match on: an empty body is not a continuation we can recognise.
  if (present.size === 0) return null;
  for (const t of alive) {
    if (present.has(t.lastHash)) return t.connectionId;
  }
  // History rewritten (compaction): a single live thread for this caller is the one.
  return alive.length === 1 ? alive[0].connectionId : null;
}

/** Only for tests. */
export function _resetCallerSticky() {
  byCaller.clear();
}

/** Only for tests. */
export function _threadsFor(caller) {
  return byCaller.get(caller) || [];
}
