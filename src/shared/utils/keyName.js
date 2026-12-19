import { API_KEY_NOTE_MAX_LENGTH } from "@/shared/constants/apiKeys.js";

// Shared validation for an API key's display name (create + rename).
export const KEY_NAME_MAX_LENGTH = 100;

/**
 * @param {unknown} input
 * @returns {{ ok: true, value: string } | { ok: false, error: string }}
 */
export function validateKeyName(input) {
  if (typeof input !== "string") return { ok: false, error: "Name is required" };
  const value = input.trim();
  if (!value) return { ok: false, error: "Name is required" };
  if (value.length > KEY_NAME_MAX_LENGTH) {
    return { ok: false, error: `Name must be ${KEY_NAME_MAX_LENGTH} characters or fewer` };
  }
  return { ok: true, value };
}

/**
 * Validate and normalize an optional API key note across create and update endpoints.
 * @param {unknown} input
 * @returns {{ ok: true, value: string | null } | { ok: false, error: string }}
 */
export function validateKeyNote(input) {
  if (input !== null && input !== undefined && typeof input !== "string") {
    return { ok: false, error: "Note must be a string" };
  }
  const trimmed = (input || "").trim();
  if (trimmed.length > API_KEY_NOTE_MAX_LENGTH) {
    return { ok: false, error: `Note must be ${API_KEY_NOTE_MAX_LENGTH} characters or fewer` };
  }
  return { ok: true, value: trimmed || null };
}
