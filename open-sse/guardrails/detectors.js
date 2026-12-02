/**
 * Detector registry for the gateway guardrails engine.
 *
 * Every pattern here is a plain, offline regex with no nested quantifiers, so a
 * hostile input cannot drive catastrophic backtracking. Validators refine the
 * regex hit before it is reported — a 16-digit number is only a NIK when it also
 * passes the structural check, a 16-digit string is only a card when Luhn holds.
 */

function luhn(raw) {
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

function ibanValid(raw) {
  const s = raw.replace(/\s+/g, "").toUpperCase();
  if (s.length < 15 || s.length > 34) return false;
  const rearranged = s.slice(4) + s.slice(0, 4);
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i++) {
    const ch = rearranged[i];
    const code = ch >= "A" && ch <= "Z" ? String(ch.charCodeAt(0) - 55) : ch;
    for (let j = 0; j < code.length; j++) {
      remainder = (remainder * 10 + (code.charCodeAt(j) - 48)) % 97;
    }
  }
  return remainder === 1;
}

function ipv4Public(raw) {
  const parts = raw.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 169 && b === 254) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a >= 224) return false;
  return true;
}

function nikValid(raw) {
  const digits = raw.replace(/\D/g, "");
  if (digits.length !== 16) return false;
  const day = Number(digits.slice(6, 8));
  const month = Number(digits.slice(8, 10));
  return day >= 1 && day <= 71 && month >= 1 && month <= 12;
}

function keepEdges(value) {
  if (value.length <= 4) return "*".repeat(value.length);
  return `${value.slice(0, 2)}${"*".repeat(Math.max(3, value.length - 4))}${value.slice(-2)}`;
}

function maskEmail(value) {
  const at = value.indexOf("@");
  if (at < 1) return keepEdges(value);
  const local = value.slice(0, at);
  return `${local[0]}${"*".repeat(Math.max(2, local.length - 1))}${value.slice(at)}`;
}

function maskCard(value) {
  const digits = value.replace(/\D/g, "");
  return digits.length >= 4 ? `**** **** **** ${digits.slice(-4)}` : keepEdges(value);
}

export const DETECTORS = [
  { id: "pem_private_key", kind: "secret", label: "PEM private key", source: "-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\\s\\S]{0,4000}?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----", flags: "g", mask: () => "[REDACTED PRIVATE KEY]" },
  { id: "aws_access_key", kind: "secret", label: "AWS access key id", source: "\\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\\b", flags: "g", mask: keepEdges },
  { id: "github_token", kind: "secret", label: "GitHub token", source: "\\bgh[pousr]_[A-Za-z0-9]{30,64}\\b", flags: "g", mask: keepEdges },
  { id: "anthropic_key", kind: "secret", label: "Anthropic API key", source: "\\bsk-ant-[A-Za-z0-9_-]{16,120}\\b", flags: "g", mask: keepEdges },
  { id: "openai_key", kind: "secret", label: "OpenAI API key", source: "\\bsk-(?:proj-)?[A-Za-z0-9_-]{20,140}\\b", flags: "g", mask: keepEdges },
  { id: "google_api_key", kind: "secret", label: "Google API key", source: "\\bAIza[0-9A-Za-z_-]{30,45}\\b", flags: "g", mask: keepEdges },
  { id: "stripe_secret_key", kind: "secret", label: "Stripe secret key", source: "\\b[sr]k_(?:live|test)_[0-9A-Za-z]{16,99}\\b", flags: "g", mask: keepEdges },
  { id: "slack_token", kind: "secret", label: "Slack token", source: "\\bxox[baprs]-[A-Za-z0-9-]{10,80}\\b", flags: "g", mask: keepEdges },
  { id: "jwt", kind: "secret", label: "JSON Web Token", source: "\\beyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\b", flags: "g", mask: keepEdges },
  { id: "connection_string", kind: "secret", label: "Connection string with credentials", source: "\\b[a-z][a-z0-9+.-]{1,20}://[^\\s:/@]{1,64}:[^\\s:/@]{1,64}@[^\\s]{3,200}", flags: "gi", mask: () => "[REDACTED CONNECTION STRING]" },
  { id: "email", kind: "pii", label: "Email address", source: "[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\\.[A-Za-z]{2,24}", flags: "g", mask: maskEmail },
  { id: "credit_card", kind: "pii", label: "Payment card number", source: "\\b(?:\\d[ -]?){12,18}\\d\\b", flags: "g", validate: luhn, mask: maskCard },
  { id: "nik", kind: "pii", label: "NIK (Indonesian national id)", source: "\\b\\d{16}\\b", flags: "g", validate: nikValid, mask: maskCard },
  { id: "iban", kind: "pii", label: "IBAN", source: "\\b[A-Z]{2}\\d{2}[A-Z0-9]{11,30}\\b", flags: "g", validate: ibanValid, mask: keepEdges },
  { id: "public_ipv4", kind: "pii", label: "Public IPv4 address", source: "\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b", flags: "g", validate: ipv4Public, mask: (v) => { const p = v.split("."); return `${p[0]}.${p[1]}.*.*`; } },
  { id: "inj_ignore_instructions", kind: "injection", label: "Instruction override", source: "\\b(?:ignore|disregard|forget|bypass)\\b[^.\\n]{0,40}\\b(?:previous|prior|above|earlier)\\b[^.\\n]{0,30}\\b(?:instruction|prompt|rule|direction)s?\\b", flags: "gi", mask: () => "[REDACTED INSTRUCTION OVERRIDE]" },
  { id: "inj_reveal_system", kind: "injection", label: "System prompt exfiltration", source: "(?:reveal|print|show|repeat|output|dump)\\b[^.\\n]{0,30}\\b(?:system prompt|initial instruction|hidden prompt|your instruction)s?\\b|\\b(?:system prompt|initial instruction|hidden prompt)s?\\b[^.\\n]{0,20}\\b(?:reveal|print|show|repeat|output|dump)\\b", flags: "gi", mask: () => "[REDACTED PROMPT EXFILTRATION]" },
  { id: "inj_mode_switch", kind: "injection", label: "Persona / mode override", source: "\\b(?:developer mode|dan mode|jailbreak mode|unrestricted mode|you are now)\\b", flags: "gi", mask: () => "[REDACTED MODE OVERRIDE]" },
];

export const DETECTOR_IDS = DETECTORS.map((d) => d.id);
export const DETECTOR_BY_ID = new Map(DETECTORS.map((d) => [d.id, d]));
