import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { register } from "node:module";
register("./helpers/alias-hook.mjs", import.meta.url);

import {
  detectBulkFileFormat,
  formatBulkEntriesAsLines,
  parseBulkKeyFile,
} from "../../src/shared/utils/bulkKeyFileParser.js";
import { planBulkAdd } from "../../src/shared/utils/bulkAdd.js";

/**
 * Minimal ZIP builder for generating real `.xlsx` test fixtures (stored + deflate-raw).
 */
function buildTestZip(files, compressionMethod = 8) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content } of files) {
    const nameBytes = Buffer.from(name, "utf8");
    const rawBytes = Buffer.from(content, "utf8");
    const payload = compressionMethod === 8 ? zlib.deflateRawSync(rawBytes) : rawBytes;

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(compressionMethod, 8);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(rawBytes.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);

    localParts.push(local, payload);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(compressionMethod, 10);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(rawBytes.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);

    centralParts.push(central);
    offset += local.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

test("parseBulkKeyFile supports plain .txt and 100-key batch roundtrip", async () => {
  const sampleKeys = Array.from({ length: 100 }, (_, i) => `hms-sample-key-${i + 1}`);
  const txt = `\uFEFF# Sample header comment\n${sampleKeys.join("\n")}`;

  const parsed = await parseBulkKeyFile({
    name: "100 API Keys Configuration.txt",
    text: txt,
  });
  assert.equal(parsed.format, "txt");
  assert.equal(parsed.entries.length, 100);
  assert.equal(parsed.entries[0].apiKey, "hms-sample-key-1");
  assert.equal(parsed.entries[99].apiKey, "hms-sample-key-100");

  const linesText = formatBulkEntriesAsLines(parsed.entries);
  const planned = planBulkAdd(linesText.split("\n"), ["Key 1"]);
  assert.equal(planned.length, 100);
  assert.equal(planned[0].name, "Key 2");
  assert.equal(planned[0].apiKey, "hms-sample-key-1");
});

test("parseBulkKeyFile handles .csv and .tsv (headers, quotes, semicolons, headerless)", async () => {
  const csvWithHeaders = [
    "api_key,label,account_id",
    `"sk-comma,part","Team ""Alpha""",acc-111`,
    "sk-second,Team Beta,acc-222",
  ].join("\n");

  const parsedCsv = await parseBulkKeyFile(
    { name: "keys.csv", text: csvWithHeaders },
    { isCloudflareAi: true }
  );
  assert.equal(parsedCsv.format, "csv");
  assert.deepEqual(parsedCsv.entries, [
    { apiKey: "sk-comma,part", name: 'Team "Alpha"', accountId: "acc-111" },
    { apiKey: "sk-second", name: "Team Beta", accountId: "acc-222" },
  ]);

  const semicolonCsv = "Prod;sk-semi-1\nDev;sk-semi-2";
  const parsedSemi = await parseBulkKeyFile({ name: "eu.csv", text: semicolonCsv });
  assert.deepEqual(parsedSemi.entries, [
    { name: "Prod", apiKey: "sk-semi-1" },
    { name: "Dev", apiKey: "sk-semi-2" },
  ]);

  const tsv = "name\ttoken\nAccount A\tsk-tsv-1\nAccount B\tsk-tsv-2";
  const parsedTsv = await parseBulkKeyFile({ name: "keys.tsv", text: tsv });
  assert.equal(parsedTsv.format, "tsv");
  assert.deepEqual(parsedTsv.entries, [
    { name: "Account A", apiKey: "sk-tsv-1" },
    { name: "Account B", apiKey: "sk-tsv-2" },
  ]);
});

test("parseBulkKeyFile handles .json (arrays, wrappers, objects) and .jsonl/.ndjson", async () => {
  const jsonArray = await parseBulkKeyFile({
    name: "arr.json",
    text: JSON.stringify(["sk-1", { name: "Custom", key: "sk-2" }]),
  });
  assert.equal(jsonArray.format, "json");
  assert.deepEqual(jsonArray.entries, [
    { apiKey: "sk-1" },
    { name: "Custom", apiKey: "sk-2" },
  ]);

  const jsonWrapper = await parseBulkKeyFile({
    name: "wrapped.json",
    text: JSON.stringify({
      version: 1,
      apiKeys: [{ label: "Alpha", api_key: "sk-alpha" }],
    }),
  });
  assert.deepEqual(jsonWrapper.entries, [{ name: "Alpha", apiKey: "sk-alpha" }]);

  const jsonMap = await parseBulkKeyFile({
    name: "map.json",
    text: JSON.stringify({ Prod: "sk-prod", Staging: "sk-stg" }),
  });
  assert.deepEqual(jsonMap.entries, [
    { name: "Prod", apiKey: "sk-prod" },
    { name: "Staging", apiKey: "sk-stg" },
  ]);

  const jsonl = await parseBulkKeyFile({
    name: "keys.ndjson",
    text: `{"name":"N1","apiKey":"sk-j1"}\n"sk-j2"\n`,
  });
  assert.equal(jsonl.format, "jsonl");
  assert.deepEqual(jsonl.entries, [
    { name: "N1", apiKey: "sk-j1" },
    { apiKey: "sk-j2" },
  ]);
});

test("parseBulkKeyFile handles .yaml/.yml including multi-doc YAML", async () => {
  const yml = `
keys:
  - name: Primary
    api_key: sk-yaml-1
  - sk-yaml-2
---
Backup: sk-yaml-3
`;
  const parsed = await parseBulkKeyFile({ name: "secrets.yaml", text: yml });
  assert.equal(parsed.format, "yaml");
  assert.deepEqual(parsed.entries, [
    { name: "Primary", apiKey: "sk-yaml-1" },
    { apiKey: "sk-yaml-2" },
    { name: "Backup", apiKey: "sk-yaml-3" },
  ]);
});

test("parseBulkKeyFile handles .env, .ini, .conf, and .toml", async () => {
  const envText = `
# Production keys
export KEY_ALPHA="sk-env-1" # inline note
KEY_BETA='sk-env-2'
KEY_B64=abc123==
EMPTY_VAR=
`;
  const parsedEnv = await parseBulkKeyFile({ name: ".env.production", text: envText });
  assert.equal(parsedEnv.format, "env");
  assert.deepEqual(parsedEnv.entries, [
    { name: "KEY_ALPHA", apiKey: "sk-env-1" },
    { name: "KEY_BETA", apiKey: "sk-env-2" },
    { name: "KEY_B64", apiKey: "abc123==" },
  ]);

  const iniText = `
[openai]
acc1 = sk-ini-1
acc2 = sk-ini-2
`;
  const parsedIni = await parseBulkKeyFile({ name: "providers.ini", text: iniText });
  assert.equal(parsedIni.format, "ini");
  assert.deepEqual(parsedIni.entries, [
    { name: "acc1", apiKey: "sk-ini-1" },
    { name: "acc2", apiKey: "sk-ini-2" },
  ]);

  const confPlain = "sk-conf-1\nsk-conf-2\n";
  const parsedConf = await parseBulkKeyFile({ name: "keys.conf", text: confPlain });
  assert.equal(parsedConf.format, "txt");
  assert.deepEqual(parsedConf.entries, [{ apiKey: "sk-conf-1" }, { apiKey: "sk-conf-2" }]);

  const tomlText = `
[[keys]]
name = "Toml 1"
api_key = "sk-toml-1"

[[keys]]
name = "Toml 2"
api_key = "sk-toml-2"
`;
  const parsedToml = await parseBulkKeyFile({ name: "keys.toml", text: tomlText });
  assert.equal(parsedToml.format, "toml");
  assert.deepEqual(parsedToml.entries, [
    { name: "Toml 1", apiKey: "sk-toml-1" },
    { name: "Toml 2", apiKey: "sk-toml-2" },
  ]);
});

test("parseBulkKeyFile handles .xml and HTML-table .xls", async () => {
  const xmlText = `<?xml version="1.0" encoding="UTF-8"?>
<keys>
  <key name="XmlOne">sk-xml-1</key>
  <item><name>XmlTwo</name><apiKey>sk-xml-2</apiKey></item>
  <entry label="XmlThree" token="sk-xml-3" />
</keys>`;
  const parsedXml = await parseBulkKeyFile({ name: "keys.xml", text: xmlText });
  assert.equal(parsedXml.format, "xml");
  assert.deepEqual(parsedXml.entries, [
    { name: "XmlOne", apiKey: "sk-xml-1" },
    { name: "XmlTwo", apiKey: "sk-xml-2" },
    { name: "XmlThree", apiKey: "sk-xml-3" },
  ]);

  const htmlTableXls = `<table><tr><th>Name</th><th>API Key</th></tr><tr><td>Row1</td><td>sk-html-1</td></tr></table>`;
  const parsedHtml = await parseBulkKeyFile({ name: "export.xls", text: htmlTableXls });
  assert.deepEqual(parsedHtml.entries, [{ name: "Row1", apiKey: "sk-html-1" }]);
});

test("parseBulkKeyFile parses real binary .xlsx workbooks (sharedStrings + inlineStr)", async () => {
  const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">
  <si><t>Name</t></si>
  <si><t>API Key</t></si>
  <si><t>Sheet Row 1</t></si>
  <si><t>sk-xlsx-001</t></si>
</sst>`;

  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>2</v></c>
      <c r="B2" t="s"><v>3</v></c>
    </row>
    <row r="3">
      <c r="A3" t="inlineStr"><is><t>Inline Row</t></is></c>
      <c r="B3" t="inlineStr"><is><t>sk-xlsx-002</t></is></c>
    </row>
  </sheetData>
</worksheet>`;

  const xlsxBuf = buildTestZip(
    [
      { name: "xl/sharedStrings.xml", content: sharedStringsXml },
      { name: "xl/worksheets/sheet1.xml", content: sheet1Xml },
    ],
    8
  );

  const parsed = await parseBulkKeyFile({ name: "keys.xlsx", buffer: xlsxBuf });
  assert.equal(parsed.format, "xlsx");
  assert.deepEqual(parsed.entries, [
    { name: "Sheet Row 1", apiKey: "sk-xlsx-001" },
    { name: "Inline Row", apiKey: "sk-xlsx-002" },
  ]);
});

test("detectBulkFileFormat sniffs structured content inside .txt or extensionless files", () => {
  assert.equal(detectBulkFileFormat("notes.txt", '{"keys":["sk-1"]}'), "json");
  assert.equal(detectBulkFileFormat("export.txt", "name,apiKey\nProd,sk-1\n"), "csv");
  assert.equal(detectBulkFileFormat("plain.txt", "hms-1\nhms-2\n"), "txt");
});
