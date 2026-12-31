import yaml from "js-yaml";

export const MAX_BULK_KEY_FILE_BYTES = 25 * 1024 * 1024; // 25 MB per file

export const BULK_KEY_FILE_ACCEPT = [
  ".txt",
  ".key",
  ".keys",
  ".list",
  ".log",
  ".md",
  ".conf",
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".ndjson",
  ".yaml",
  ".yml",
  ".env",
  ".ini",
  ".cfg",
  ".properties",
  ".toml",
  ".xml",
  ".xlsx",
  "text/plain",
  "text/csv",
  "text/tab-separated-values",
  "application/json",
  "application/x-ndjson",
  "text/yaml",
  "application/x-yaml",
  "application/xml",
  "text/xml",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
].join(",");

export const SUPPORTED_BULK_FORMATS_LABEL =
  ".txt, .csv, .tsv, .json, .jsonl, .yaml, .env, .toml, .ini, .conf, .xml, .xlsx";

const KEY_FIELD_ALIASES = new Set([
  "apikey",
  "key",
  "secret",
  "secretkey",
  "token",
  "accesstoken",
  "pat",
  "cookie",
  "credential",
  "credentials",
  "value",
  "authtoken",
  "bearer",
]);

const NAME_FIELD_ALIASES = new Set([
  "name",
  "label",
  "alias",
  "accountname",
  "keyname",
  "title",
  "description",
  "note",
  "notes",
  "id",
  "providername",
]);

const ACCOUNT_ID_ALIASES = new Set([
  "accountid",
  "cfaccountid",
  "account",
]);

const WRAPPER_ARRAY_KEYS = new Set([
  "keys",
  "apikeys",
  "tokens",
  "secrets",
  "accounts",
  "connections",
  "items",
  "data",
  "entries",
  "records",
  "list",
  "credentials",
  "rows",
  "providers",
]);

const PLAIN_TEXT_EXTENSIONS = new Set(["txt", "key", "keys", "list", "log", "md"]);
const COMMENT_LINE_RE = /^(?:#(?:\s|$)|\/\/(?:\s|$)|;(?:\s|$))/;
const ENV_ASSIGN_RE = /^(?:export\s+)?([A-Za-z0-9_.-]+)\s*=\s*(.*)$/;

function stripBom(text) {
  const str = String(text ?? "");
  return str.charCodeAt(0) === 0xfeff ? str.slice(1) : str;
}

function normalizeFieldToken(str) {
  return String(str ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function sanitizeLineName(name) {
  if (typeof name !== "string") return "";
  return name.replace(/[\r\n|]+/g, " ").replace(/\s+/g, " ").trim();
}

function sanitizeApiKey(key) {
  if (typeof key !== "string" && typeof key !== "number") return "";
  return String(key).replace(/[\r\n]+/g, "").trim();
}

function buildEntry(apiKey, name, accountId) {
  const cleanKey = sanitizeApiKey(apiKey);
  if (!cleanKey) return null;
  const entry = { apiKey: cleanKey };
  const cleanName = sanitizeLineName(name);
  if (cleanName) entry.name = cleanName;
  const cleanAcc = sanitizeApiKey(accountId);
  if (cleanAcc) entry.accountId = cleanAcc;
  return entry;
}

/**
 * Parse one plain-text line (`apiKey`, `name|apiKey`, or `name|apiKey|accountId`).
 */
export function parsePlainTextLine(line, { isCloudflareAi = false } = {}) {
  const trimmed = String(line ?? "").trim();
  if (!trimmed || COMMENT_LINE_RE.test(trimmed)) return null;

  if (!isCloudflareAi && /^LLM\|/i.test(trimmed)) {
    return buildEntry(trimmed);
  }

  const parts = trimmed.split("|");
  if (isCloudflareAi && parts.length >= 3) {
    return buildEntry(
      parts.slice(1, -1).join("|"),
      parts[0],
      parts[parts.length - 1]
    );
  }
  if (parts.length >= 2) {
    return buildEntry(parts.slice(1).join("|"), parts[0]);
  }
  return buildEntry(trimmed);
}

function parsePlainTextLines(text, opts = {}) {
  const lines = stripBom(text).split(/\r?\n|\r/);
  const entries = [];
  let skippedCount = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parsed = parsePlainTextLine(trimmed, opts);
    if (parsed) {
      entries.push(parsed);
    } else {
      skippedCount += 1;
    }
  }
  return { entries, skippedCount };
}

function detectDelimiter(text, forcedDelimiter) {
  if (forcedDelimiter) return forcedDelimiter;
  const lines = stripBom(text).split(/\r?\n|\r/);
  const sample = lines.find((l) => l.trim().length > 0) || "";
  if (!sample) return ",";

  const counts = { ",": 0, "\t": 0, ";": 0 };
  let inQuotes = false;
  for (let i = 0; i < sample.length; i += 1) {
    const ch = sample[i];
    if (ch === "\"") {
      if (inQuotes && sample[i + 1] === "\"") {
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (!inQuotes && Object.prototype.hasOwnProperty.call(counts, ch)) {
      counts[ch] += 1;
    }
  }

  if (counts["\t"] > counts[","] && counts["\t"] >= counts[";"]) return "\t";
  if (counts[";"] > counts[","] && counts[";"] > counts["\t"]) return ";";
  return ",";
}

/**
 * Parse RFC-4180 CSV/TSV text into a 2D array of strings.
 */
export function parseDelimitedRows(text, forcedDelimiter = null) {
  const clean = stripBom(text);
  const delimiter = detectDelimiter(clean, forcedDelimiter);
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === "\"") {
        if (clean[i + 1] === "\"") {
          cell += "\"";
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === "\"" && cell.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && clean[i + 1] === "\n") i += 1;
      row.push(cell.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  row.push(cell.trim());
  if (row.some((c) => c.length > 0)) rows.push(row);
  return rows;
}

function resolveTableHeaderColumns(headerRow, { isCloudflareAi = false } = {}) {
  let keyIdx = -1;
  let nameIdx = -1;
  let accountIdx = -1;

  const normalized = headerRow.map(normalizeFieldToken);
  for (let i = 0; i < normalized.length; i += 1) {
    const tok = normalized[i];
    if (!tok) continue;
    if (keyIdx === -1 && KEY_FIELD_ALIASES.has(tok)) {
      keyIdx = i;
    } else if (nameIdx === -1 && NAME_FIELD_ALIASES.has(tok)) {
      nameIdx = i;
    } else if (accountIdx === -1 && ACCOUNT_ID_ALIASES.has(tok)) {
      accountIdx = i;
    }
  }

  // Require an unambiguous key column, OR explicit name + accountId header
  if (keyIdx !== -1 || (nameIdx !== -1 && accountIdx !== -1 && isCloudflareAi)) {
    return { isHeader: true, keyIdx, nameIdx, accountIdx };
  }
  return { isHeader: false, keyIdx: -1, nameIdx: -1, accountIdx: -1 };
}

/**
 * Convert tabular rows (CSV, TSV, XLSX, HTML tables) to key entries.
 */
export function extractEntriesFromTableRows(rows, { isCloudflareAi = false } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { entries: [], skippedCount: 0 };
  }

  const nonEmptyRows = rows.filter((r) => Array.isArray(r) && r.some((c) => String(c ?? "").trim()));
  if (nonEmptyRows.length === 0) {
    return { entries: [], skippedCount: 0 };
  }

  const headerInfo = resolveTableHeaderColumns(nonEmptyRows[0], { isCloudflareAi });
  const startRow = headerInfo.isHeader ? 1 : 0;
  const entries = [];
  let skippedCount = 0;

  for (let i = startRow; i < nonEmptyRows.length; i += 1) {
    const row = nonEmptyRows[i].map((c) => String(c ?? "").trim());
    if (headerInfo.isHeader) {
      const apiKey = headerInfo.keyIdx !== -1 ? row[headerInfo.keyIdx] : "";
      const name = headerInfo.nameIdx !== -1 ? row[headerInfo.nameIdx] : "";
      const accountId = isCloudflareAi && headerInfo.accountIdx !== -1 ? row[headerInfo.accountIdx] : "";
      const entry = buildEntry(apiKey, name, accountId);
      if (entry) entries.push(entry);
      else skippedCount += 1;
      continue;
    }

    if (row.length === 1 || (row.length > 1 && row.slice(1).every((c) => !c))) {
      const parsed = parsePlainTextLine(row[0], { isCloudflareAi });
      if (parsed) entries.push(parsed);
      else skippedCount += 1;
    } else if (isCloudflareAi && row.length >= 3) {
      const entry = buildEntry(row[1] || row[0], row[1] ? row[0] : "", row[2]);
      if (entry) entries.push(entry);
      else skippedCount += 1;
    } else {
      const hasSecond = Boolean(row[1]);
      const entry = buildEntry(hasSecond ? row[1] : row[0], hasSecond ? row[0] : "");
      if (entry) entries.push(entry);
      else skippedCount += 1;
    }
  }

  return { entries, skippedCount };
}

function findObjectFieldByAliases(obj, aliases) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) continue;
    const norm = normalizeFieldToken(k);
    if (aliases.has(norm) && (typeof v === "string" || typeof v === "number")) {
      const str = String(v).trim();
      if (str) return str;
    }
  }
  return "";
}

function findWrapperArrayKey(obj) {
  for (const k of Object.keys(obj)) {
    if (WRAPPER_ARRAY_KEYS.has(normalizeFieldToken(k)) && Array.isArray(obj[k])) {
      return obj[k];
    }
  }
  for (const k of Object.keys(obj)) {
    if (WRAPPER_ARRAY_KEYS.has(normalizeFieldToken(k)) && obj[k] && typeof obj[k] === "object") {
      return obj[k];
    }
  }
  return null;
}

/**
 * Extract key entries from parsed JS structures (JSON, JSONL, YAML, TOML).
 */
export function extractEntriesFromValue(value, opts = {}, inheritedName = "", depth = 0) {
  const { isCloudflareAi = false } = opts;
  const entries = [];
  let skippedCount = 0;

  if (depth > 8 || value === null || value === undefined) {
    return { entries, skippedCount };
  }

  if (typeof value === "string") {
    const parsed = parsePlainTextLine(value, { isCloudflareAi });
    if (parsed) {
      if (!parsed.name && inheritedName) parsed.name = sanitizeLineName(inheritedName);
      entries.push(parsed);
    } else if (value.trim()) {
      skippedCount += 1;
    }
    return { entries, skippedCount };
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const res = extractEntriesFromValue(item, opts, inheritedName, depth + 1);
      entries.push(...res.entries);
      skippedCount += res.skippedCount;
    }
    return { entries, skippedCount };
  }

  if (typeof value === "object") {
    const wrapper = findWrapperArrayKey(value);
    if (wrapper !== null) {
      return extractEntriesFromValue(wrapper, opts, inheritedName, depth + 1);
    }

    const directKey = findObjectFieldByAliases(value, KEY_FIELD_ALIASES);
    if (directKey) {
      const directName = findObjectFieldByAliases(value, NAME_FIELD_ALIASES) || inheritedName;
      const directAccount = isCloudflareAi ? findObjectFieldByAliases(value, ACCOUNT_ID_ALIASES) : "";
      const entry = buildEntry(directKey, directName, directAccount);
      if (entry) entries.push(entry);
      else skippedCount += 1;
      return { entries, skippedCount };
    }

    // Fallback: treat object as a dictionary `{ accountName: "sk-..." | { ... } | [...] }`
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === "string") {
        const entry = buildEntry(v, k);
        if (entry) entries.push(entry);
        else skippedCount += 1;
      } else if (v && typeof v === "object") {
        const res = extractEntriesFromValue(v, opts, k, depth + 1);
        entries.push(...res.entries);
        skippedCount += res.skippedCount;
      }
    }
  }

  return { entries, skippedCount };
}

function unquoteEnvValue(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";

  const quote = trimmed[0];
  if (quote === "\"" || quote === "'") {
    let out = "";
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (quote === "\"" && ch === "\\" && i + 1 < trimmed.length) {
        const next = trimmed[i + 1];
        if (next === "n") out += "\n";
        else if (next === "r") out += "\r";
        else if (next === "t") out += "\t";
        else out += next;
        i += 1;
        continue;
      }
      if (ch === quote) {
        return out.trim();
      }
      out += ch;
    }
    return out.trim();
  }

  // Strip unquoted inline comment preceded by whitespace (`sk-123 # note`)
  return trimmed.replace(/\s+#.*$/, "").trim();
}

function parseEnvOrIniText(text, { isCloudflareAi = false, allowLineFallback = true } = {}) {
  const lines = stripBom(text).split(/\r?\n|\r/);
  const entries = [];
  let skippedCount = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || COMMENT_LINE_RE.test(trimmed)) continue;
    if (/^\[[^\]]+\]$/.test(trimmed)) continue; // [section]

    const match = trimmed.match(ENV_ASSIGN_RE);
    if (match) {
      const keyName = match[1];
      const val = unquoteEnvValue(match[2]);
      const entry = buildEntry(val, keyName);
      if (entry) entries.push(entry);
      else skippedCount += 1;
      continue;
    }

    if (allowLineFallback) {
      const fallback = parsePlainTextLine(trimmed, { isCloudflareAi });
      if (fallback) entries.push(fallback);
      else skippedCount += 1;
    } else {
      skippedCount += 1;
    }
  }

  return { entries, skippedCount };
}

function stripTomlInlineComment(line) {
  let quote = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (quote === "\"" && ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = "";
      }
    } else if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlScalar(raw) {
  const val = raw.trim();
  if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
    return val.slice(1, -1);
  }
  if (val.startsWith("[") && val.endsWith("]")) {
    const inner = val.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    let current = "";
    let quote = "";
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (quote) {
        if (quote === "\"" && ch === "\\" && i + 1 < inner.length) {
          current += inner[i + 1];
          i += 1;
          continue;
        }
        if (ch === quote) quote = "";
        else current += ch;
      } else if (ch === "\"" || ch === "'") {
        quote = ch;
      } else if (ch === ",") {
        if (current.trim()) items.push(current.trim());
        current = "";
      } else {
        current += ch;
      }
    }
    if (current.trim()) items.push(current.trim());
    return items;
  }
  return val;
}

function parseTomlText(text, opts = {}) {
  const clean = stripBom(text);
  const lines = clean.split(/\r?\n|\r/);
  const root = {};
  const arrayTables = [];
  let activeObj = root;

  for (let i = 0; i < lines.length; i += 1) {
    let line = stripTomlInlineComment(lines[i]).trim();
    if (!line) continue;

    if (line.startsWith("[[") && line.endsWith("]]")) {
      const tableName = line.slice(2, -2).trim();
      const obj = {};
      arrayTables.push({ tableName, obj });
      activeObj = obj;
      continue;
    }

    if (line.startsWith("[") && line.endsWith("]")) {
      const section = line.slice(1, -1).trim();
      if (!root[section] || typeof root[section] !== "object") {
        root[section] = {};
      }
      activeObj = root[section];
      continue;
    }

    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim().replace(/^["']|["']$/g, "");
    let rhs = line.slice(eqIdx + 1).trim();

    // Handle multi-line arrays `keys = [ ... ]`
    if (rhs.startsWith("[") && !rhs.endsWith("]")) {
      while (i + 1 < lines.length && !rhs.endsWith("]")) {
        i += 1;
        const nextLine = stripTomlInlineComment(lines[i]).trim();
        if (nextLine) rhs += ` ${nextLine}`;
      }
    }

    if (key) {
      activeObj[key] = parseTomlScalar(rhs);
    }
  }

  if (arrayTables.length > 0) {
    const items = arrayTables.map((t) => t.obj);
    return extractEntriesFromValue(items, opts);
  }
  return extractEntriesFromValue(root, opts);
}

function parseXmlAttributes(attrStr) {
  const attrs = {};
  const attrRe = /([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = attrRe.exec(attrStr)) !== null) {
    attrs[match[1]] = match[2] ?? match[3] ?? "";
  }
  return attrs;
}

function decodeXmlEntities(str) {
  return String(str ?? "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;|&#39;/g, "'");
}

function parseXmlWithRegexFallback(text, opts = {}) {
  const { isCloudflareAi = false } = opts;
  const clean = stripBom(text);

  // Check HTML table exports (`<table><tr><th>...</th></tr>...`)
  if (/<table[\s>]/i.test(clean) && /<tr[\s>]/i.test(clean)) {
    const rows = [];
    const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let trMatch;
    while ((trMatch = trRe.exec(clean)) !== null) {
      const cells = [];
      const tdRe = /<(?:td|th)\b[^>]*>([\s\S]*?)<\/(?:td|th)>/gi;
      let tdMatch;
      while ((tdMatch = tdRe.exec(trMatch[1])) !== null) {
        cells.push(decodeXmlEntities(tdMatch[1].replace(/<[^>]+>/g, "")).trim());
      }
      if (cells.some(Boolean)) rows.push(cells);
    }
    if (rows.length > 0) return extractEntriesFromTableRows(rows, opts);
  }

  const entries = [];
  let skippedCount = 0;

  // Match item/record blocks (`<item>...</item>`, `<key ...>...</key>`, self-closing `<key .../>`)
  const recordTags = "item|entry|account|connection|record|row|key|apikey|api_key|token|secret|credential";
  const blockRe = new RegExp(
    `<(${recordTags})\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/\\1>)`,
    "gi"
  );
  let match;
  while ((match = blockRe.exec(clean)) !== null) {
    const attrs = parseXmlAttributes(match[2] || "");
    const inner = match[3] || "";
    const obj = { ...attrs };

    if (inner && /<[A-Za-z]/.test(inner)) {
      const childRe = /<([A-Za-z0-9_:-]+)\b[^>]*>([^<]*)<\/\1>/g;
      let childMatch;
      while ((childMatch = childRe.exec(inner)) !== null) {
        obj[childMatch[1]] = decodeXmlEntities(childMatch[2]).trim();
      }
    } else if (inner) {
      const leaf = decodeXmlEntities(inner).trim();
      if (leaf && !findObjectFieldByAliases(obj, KEY_FIELD_ALIASES)) {
        obj.apiKey = leaf;
      }
    }

    const keyVal = findObjectFieldByAliases(obj, KEY_FIELD_ALIASES);
    if (keyVal) {
      const nameVal = findObjectFieldByAliases(obj, NAME_FIELD_ALIASES);
      const accountVal = isCloudflareAi ? findObjectFieldByAliases(obj, ACCOUNT_ID_ALIASES) : "";
      const entry = buildEntry(keyVal, nameVal, accountVal);
      if (entry) entries.push(entry);
      else skippedCount += 1;
    }
  }

  return { entries, skippedCount };
}

function parseXmlText(text, opts = {}) {
  const { isCloudflareAi = false } = opts;
  const clean = stripBom(text);

  if (typeof DOMParser === "undefined") {
    return parseXmlWithRegexFallback(clean, opts);
  }

  // Handle HTML-table .xls or .html exports too
  const isHtml = /<html[\s>]|<table[\s>]/i.test(clean);
  const parser = new DOMParser();
  const doc = parser.parseFromString(clean, isHtml ? "text/html" : "application/xml");

  if (!isHtml && doc.querySelector("parsererror")) {
    throw new Error("Invalid XML syntax");
  }

  const tables = doc.querySelectorAll("table");
  if (tables.length > 0) {
    const rows = [];
    tables[0].querySelectorAll("tr").forEach((tr) => {
      const cells = [];
      tr.querySelectorAll("th, td").forEach((cell) => {
        cells.push((cell.textContent || "").trim());
      });
      if (cells.some(Boolean)) rows.push(cells);
    });
    if (rows.length > 0) return extractEntriesFromTableRows(rows, opts);
  }

  const entries = [];
  let skippedCount = 0;
  const selector = "item, entry, account, connection, record, row, key, apiKey, api_key, token, secret, credential";
  const nodes = Array.from(doc.querySelectorAll(selector)).filter((el) => {
    // Avoid picking leaf `<key>` inside `<item><name/><key/></item>` twice
    const parent = el.parentElement;
    return !(parent && parent.matches("item, entry, account, connection, record, row"));
  });

  for (const el of nodes) {
    const obj = {};
    for (const attr of el.attributes) {
      obj[attr.name] = attr.value;
    }
    if (el.children.length > 0) {
      for (const child of el.children) {
        obj[child.tagName] = (child.textContent || "").trim();
      }
    } else {
      const textVal = (el.textContent || "").trim();
      if (textVal && !findObjectFieldByAliases(obj, KEY_FIELD_ALIASES)) {
        obj.apiKey = textVal;
      }
    }

    const keyVal = findObjectFieldByAliases(obj, KEY_FIELD_ALIASES);
    if (keyVal) {
      const nameVal = findObjectFieldByAliases(obj, NAME_FIELD_ALIASES);
      const accountVal = isCloudflareAi ? findObjectFieldByAliases(obj, ACCOUNT_ID_ALIASES) : "";
      const entry = buildEntry(keyVal, nameVal, accountVal);
      if (entry) entries.push(entry);
      else skippedCount += 1;
    }
  }

  return { entries, skippedCount };
}

function columnLettersToIndex(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

async function readZipEntries(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate End-of-Central-Directory signature (0x06054b50)
  const minOffset = Math.max(0, bytes.length - 65557);
  let eocdOffset = -1;
  for (let i = bytes.length - 22; i >= minOffset; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid .xlsx archive (ZIP directory not found)");
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);
  const map = new Map();

  for (let n = 0; n < totalEntries; n += 1) {
    if (cdOffset + 46 > bytes.length || view.getUint32(cdOffset, true) !== 0x02014b50) {
      break;
    }
    const compressionMethod = view.getUint16(cdOffset + 10, true);
    const compressedSize = view.getUint32(cdOffset + 20, true);
    const nameLen = view.getUint16(cdOffset + 28, true);
    const extraLen = view.getUint16(cdOffset + 30, true);
    const commentLen = view.getUint16(cdOffset + 32, true);
    const localHeaderOffset = view.getUint32(cdOffset + 42, true);

    const name = new TextDecoder().decode(bytes.subarray(cdOffset + 46, cdOffset + 46 + nameLen));
    map.set(name, { compressionMethod, compressedSize, localHeaderOffset });
    cdOffset += 46 + nameLen + extraLen + commentLen;
  }

  const readTextEntry = async (entryName) => {
    const meta = map.get(entryName);
    if (!meta) return null;
    const off = meta.localHeaderOffset;
    if (off + 30 > bytes.length || view.getUint32(off, true) !== 0x04034b50) {
      throw new Error(`Corrupt ZIP entry: ${entryName}`);
    }
    const fnLen = view.getUint16(off + 26, true);
    const extraLen = view.getUint16(off + 28, true);
    const start = off + 30 + fnLen + extraLen;
    const slice = bytes.subarray(start, start + meta.compressedSize);

    if (meta.compressionMethod === 0) {
      return new TextDecoder().decode(slice);
    }
    if (meta.compressionMethod === 8) {
      if (typeof DecompressionStream === "undefined") {
        throw new Error("Deflate decompression is not supported in this runtime");
      }
      const stream = new Blob([slice]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      return await new Response(stream).text();
    }
    throw new Error(`Unsupported ZIP compression method (${meta.compressionMethod}) in .xlsx`);
  };

  return { names: [...map.keys()], readTextEntry };
}

function parseXlsxSharedStrings(xmlText) {
  if (!xmlText) return [];
  const strings = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/gi;
  let siMatch;
  while ((siMatch = siRe.exec(xmlText)) !== null) {
    let combined = "";
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
    let tMatch;
    while ((tMatch = tRe.exec(siMatch[1])) !== null) {
      combined += decodeXmlEntities(tMatch[1]);
    }
    strings.push(combined);
  }
  return strings;
}

function parseXlsxWorksheetRows(sheetXml, sharedStrings) {
  const rows = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/gi;
  let rowMatch;

  while ((rowMatch = rowRe.exec(sheetXml)) !== null) {
    const rowCells = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi;
    let cellMatch;
    let fallbackColIdx = 0;

    while ((cellMatch = cellRe.exec(rowMatch[1])) !== null) {
      const attrs = parseXmlAttributes(cellMatch[1] || "");
      const body = cellMatch[2] || "";
      const refMatch = String(attrs.r || "").match(/^([A-Z]+)\d+$/i);
      const colIdx = refMatch ? columnLettersToIndex(refMatch[1].toUpperCase()) : fallbackColIdx;
      fallbackColIdx = colIdx + 1;

      let value = "";
      if (attrs.t === "inlineStr") {
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/gi;
        let tMatch;
        while ((tMatch = tRe.exec(body)) !== null) {
          value += decodeXmlEntities(tMatch[1]);
        }
      } else {
        const vMatch = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i);
        const rawV = vMatch ? decodeXmlEntities(vMatch[1]) : "";
        if (attrs.t === "s") {
          const idx = Number.parseInt(rawV, 10);
          value = Number.isInteger(idx) && sharedStrings[idx] !== undefined ? sharedStrings[idx] : "";
        } else {
          value = rawV;
        }
      }

      while (rowCells.length <= colIdx) rowCells.push("");
      rowCells[colIdx] = value.trim();
    }

    if (rowCells.some(Boolean)) {
      rows.push(rowCells);
    }
  }

  return rows;
}

/**
 * Parse `.xlsx` binary workbook into key entries (reads sheet1 / all worksheets).
 */
export async function parseXlsxBuffer(buffer, opts = {}) {
  const zip = await readZipEntries(buffer);
  const sharedStringsXml = await zip.readTextEntry("xl/sharedStrings.xml");
  const sharedStrings = parseXlsxSharedStrings(sharedStringsXml);

  const sheetNames = zip.names
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  if (sheetNames.length === 0) {
    throw new Error("No worksheet found inside .xlsx file");
  }

  const allEntries = [];
  let totalSkipped = 0;
  for (const sheetName of sheetNames) {
    const xml = await zip.readTextEntry(sheetName);
    if (!xml) continue;
    const rows = parseXlsxWorksheetRows(xml, sharedStrings);
    const { entries, skippedCount } = extractEntriesFromTableRows(rows, opts);
    allEntries.push(...entries);
    totalSkipped += skippedCount;
  }

  return { format: "xlsx", entries: allEntries, skippedCount: totalSkipped };
}

function sniffStructuredFormat(text) {
  const clean = stripBom(text).trim();
  if (!clean) return "txt";

  if ((clean.startsWith("{") || clean.startsWith("[")) && clean.length >= 2) {
    try {
      JSON.parse(clean);
      return "json";
    } catch {
      // Fall through to JSONL check
    }
  }

  const nonEmpty = clean.split(/\r?\n|\r/).map((l) => l.trim()).filter(Boolean);
  if (nonEmpty.length > 0 && nonEmpty.slice(0, 3).every((l) => l.startsWith("{") && l.endsWith("}"))) {
    try {
      for (const sample of nonEmpty.slice(0, 3)) JSON.parse(sample);
      return "jsonl";
    } catch {}
  }

  if (clean.startsWith("<") && /<(?:key|apiKey|api_key|item|entry|table|row|accounts|keys|xml)\b/i.test(clean)) {
    return "xml";
  }

  if (nonEmpty.length > 0) {
    const first = nonEmpty[0];
    if (first.includes(",") || first.includes("\t") || first.includes(";")) {
      const delim = detectDelimiter(first, null);
      const headerCells = parseDelimitedRows(first, delim)[0] || [];
      if (resolveTableHeaderColumns(headerCells).isHeader) {
        return delim === "\t" ? "tsv" : "csv";
      }
    }
  }

  return "txt";
}

/**
 * Determine canonical parser format from file name + optional text sample.
 */
export function detectBulkFileFormat(fileName = "", textSample = "") {
  const base = String(fileName || "").split(/[\\/]/).pop().toLowerCase();
  if (base === ".env" || base.startsWith(".env.")) return "env";

  const dotIdx = base.lastIndexOf(".");
  const ext = dotIdx !== -1 ? base.slice(dotIdx + 1) : "";

  if (ext === "csv") return "csv";
  if (ext === "tsv") return "tsv";
  if (ext === "json") return "json";
  if (ext === "jsonl" || ext === "ndjson") return "jsonl";
  if (ext === "yaml" || ext === "yml") return "yaml";
  if (ext === "env" || ext === "properties") return "env";
  if (ext === "ini" || ext === "cfg") return "ini";
  if (ext === "conf") return "conf";
  if (ext === "toml") return "toml";
  if (ext === "xml" || ext === "html" || ext === "htm" || ext === "xls") return "xml";
  if (ext === "xlsx") return "xlsx";
  if (!ext || PLAIN_TEXT_EXTENSIONS.has(ext)) {
    return sniffStructuredFormat(textSample);
  }
  return sniffStructuredFormat(textSample);
}

/**
 * Parse one file (`{ name, text?, buffer? }`) into normalized bulk API key entries.
 */
export async function parseBulkKeyFile(fileInput, opts = {}) {
  const fileName = fileInput?.name || "";
  const extLower = fileName.toLowerCase();

  if (extLower.endsWith(".xlsx")) {
    if (!fileInput?.buffer) {
      throw new Error("Binary buffer is required to read .xlsx files");
    }
    return await parseXlsxBuffer(fileInput.buffer, opts);
  }

  // Guard binary legacy .xls vs HTML-exported .xls
  if (extLower.endsWith(".xls") && fileInput?.buffer) {
    const bytes = new Uint8Array(fileInput.buffer);
    if (bytes.length >= 4 && bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
      throw new Error("Legacy binary .xls is not supported. Please save as .xlsx or .csv.");
    }
  }

  let text = fileInput?.text;
  if (typeof text !== "string" && fileInput?.buffer) {
    text = new TextDecoder().decode(fileInput.buffer);
  }
  const cleanText = stripBom(text ?? "");
  const format = detectBulkFileFormat(fileName, cleanText.slice(0, 4096));

  if (format === "csv" || format === "tsv") {
    const rows = parseDelimitedRows(cleanText, format === "tsv" ? "\t" : null);
    return { format, ...extractEntriesFromTableRows(rows, opts) };
  }

  if (format === "json") {
    const parsed = JSON.parse(cleanText);
    return { format, ...extractEntriesFromValue(parsed, opts) };
  }

  if (format === "jsonl") {
    const lines = cleanText.split(/\r?\n|\r/);
    const entries = [];
    let skippedCount = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || COMMENT_LINE_RE.test(trimmed)) continue;
      const parsed = JSON.parse(trimmed);
      const res = extractEntriesFromValue(parsed, opts);
      entries.push(...res.entries);
      skippedCount += res.skippedCount;
    }
    return { format, entries, skippedCount };
  }

  if (format === "yaml") {
    const docs = [];
    yaml.loadAll(cleanText, (doc) => {
      if (doc !== undefined && doc !== null) docs.push(doc);
    });
    const value = docs.length === 1 ? docs[0] : docs;
    return { format, ...extractEntriesFromValue(value, opts) };
  }

  if (format === "env" || format === "ini") {
    return { format, ...parseEnvOrIniText(cleanText, { ...opts, allowLineFallback: format === "env" }) };
  }

  if (format === "conf") {
    const nonEmpty = cleanText
      .split(/\r?\n|\r/)
      .map((l) => l.trim())
      .filter((l) => l && !COMMENT_LINE_RE.test(l) && !/^\[[^\]]+\]$/.test(l));
    const kvCount = nonEmpty.filter((l) => ENV_ASSIGN_RE.test(l)).length;
    if (nonEmpty.length > 0 && kvCount / nonEmpty.length >= 0.5) {
      return { format: "conf", ...parseEnvOrIniText(cleanText, { ...opts, allowLineFallback: true }) };
    }
    return { format: "txt", ...parsePlainTextLines(cleanText, opts) };
  }

  if (format === "toml") {
    return { format, ...parseTomlText(cleanText, opts) };
  }

  if (format === "xml") {
    return { format, ...parseXmlText(cleanText, opts) };
  }

  return { format: "txt", ...parsePlainTextLines(cleanText, opts) };
}

/**
 * Format parsed entries into bulk textarea lines compatible with `planBulkAdd`.
 */
export function formatBulkEntriesAsLines(entries, { isCloudflareAi = false } = {}) {
  const lines = [];
  for (const entry of entries || []) {
    const apiKey = sanitizeApiKey(entry?.apiKey);
    if (!apiKey) continue;
    const name = sanitizeLineName(entry?.name);
    const accountId = isCloudflareAi ? sanitizeApiKey(entry?.accountId) : "";

    if (accountId) {
      lines.push(`${name || "Key"}|${apiKey}|${accountId}`);
    } else if (name) {
      lines.push(`${name}|${apiKey}`);
    } else {
      lines.push(apiKey);
    }
  }
  return lines.join("\n");
}
