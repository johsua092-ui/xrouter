import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");

describe("MITM bypass request defaults to GET for standard fetch()", () => {
  it("createBypassRequest defaults HTTP method to GET instead of POST", () => {
    const src = readFileSync(resolve(root, "open-sse/utils/proxyFetch.js"), "utf8");
    expect(src).toMatch(/method:\s*options\.method\s*\|\|\s*"GET"/);
    expect(src).not.toMatch(/method:\s*options\.method\s*\|\|\s*"POST"/);
  });

  it("fetchOidcDiscovery sends an explicit GET request", () => {
    const src = readFileSync(resolve(root, "src/lib/auth/oidc.js"), "utf8");
    expect(src).toMatch(/fetch\(discoveryUrl,\s*\{\s*method:\s*"GET"/);
  });
});
