"use server";

import { NextResponse } from "next/server";
import { getCachedCliStatuses, isRefreshRequest, withTimeout } from "../_cliDetect";
import { GET as claudeGet } from "../claude-settings/route";
import { GET as codexGet } from "../codex-settings/route";
import { GET as opencodeGet } from "../opencode-settings/route";
import { GET as droidGet } from "../droid-settings/route";
import { GET as openclawGet } from "../openclaw-settings/route";
import { GET as hermesGet } from "../hermes-settings/route";
import { GET as coworkGet } from "../cowork-settings/route";
import { GET as clineGet } from "../cline-settings/route";
import { GET as kiloGet } from "../kilo-settings/route";
import { GET as deepseekTuiGet } from "../deepseek-tui-settings/route";
import { GET as jcodeGet } from "../jcode-settings/route";
import { GET as grokBuildGet } from "../grok-build-settings/route";
import { GET as devinGet } from "../devin-settings/route";
import { GET as piGet } from "../pi-settings/route";
import { GET as ompGet } from "../omp-settings/route";
import { GET as crushGet } from "../crush-settings/route";
import { GET as forgeGet } from "../forge-settings/route";
import { GET as smeltGet } from "../smelt-settings/route";
import { GET as codewhaleGet } from "../codewhale-settings/route";

const STATUS_GETTERS = {
  claude: claudeGet,
  codex: codexGet,
  opencode: opencodeGet,
  droid: droidGet,
  openclaw: openclawGet,
  hermes: hermesGet,
  cowork: coworkGet,
  cline: clineGet,
  kilo: kiloGet,
  "deepseek-tui": deepseekTuiGet,
  jcode: jcodeGet,
  "grok-build": grokBuildGet,
  devin: devinGet,
  pi: piGet,
  omp: ompGet,
  crush: crushGet,
  forge: forgeGet,
  smelt: smeltGet,
  codewhale: codewhaleGet,
};

// Batch endpoint: gather all CLI tool statuses in one round-trip
export async function GET(request) {
  const forceRefresh = isRefreshRequest(request);
  const data = await getCachedCliStatuses(
    async () => {
      const summaryReq = new Request("http://localhost/api/cli-tools/all-statuses?summary=1");
      const entries = await Promise.all(
        Object.entries(STATUS_GETTERS).map(async ([toolId, getter]) => {
          try {
            const res = await withTimeout(getter(summaryReq), 2500, null);
            if (!res) return [toolId, null];
            const payload = await res.json();
            return [toolId, payload];
          } catch {
            return [toolId, null];
          }
        })
      );
      return Object.fromEntries(entries);
    },
    { forceRefresh }
  );
  return NextResponse.json(data);
}
