import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BaseExecutor } from "./base.js";
import { DefaultExecutor } from "./default.js";
import { FreePiExecutor } from "./freepi.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const syncRequire = createRequire(import.meta.url);

const loadLazy = (file, exportName, cacheKey, args = []) => ({
  file,
  exportName,
  cacheKey,
  args,
  importMod: () => {
    switch (file) {
      case "./antigravity.js": return import("./antigravity.js");
      case "./azure.js": return import("./azure.js");
      case "./claude.js": return import("./claude.js");
      case "./gemini-cli.js": return import("./gemini-cli.js");
      case "./google-ai-plan.js": return import("./google-ai-plan.js");
      case "./mistral.js": return import("./mistral.js");
      case "./github.js": return import("./github.js");
      case "./iflow.js": return import("./iflow.js");
      case "./qoder.js": return import("./qoder.js");
      case "./minimax-code.js": return import("./minimax-code.js");
      case "./kiro.js": return import("./kiro.js");
      case "./kimchi.js": return import("./kimchi.js");
      case "./kimi.js": return import("./kimi.js");
      case "./codex.js": return import("./codex.js");
      case "./chatgpt.js": return import("./chatgpt.js");
      case "./cursor.js": return import("./cursor.js");
      case "./vertex.js": return import("./vertex.js");
      case "./opencode.js": return import("./opencode.js");
      case "./opencode-go.js": return import("./opencode-go.js");
      case "./opencode-zen.js": return import("./opencode-zen.js");
      case "./grok-cli.js": return import("./grok-cli.js");
      case "./deepseek-web.js": return import("./deepseek-web.js");
      case "./arena-ai.js": return import("./arena-ai.js");
      case "./gemini-web.js": return import("./gemini-web.js");
      case "./kimi-web.js": return import("./kimi-web.js");
      case "./chatgpt-web.js": return import("./chatgpt-web.js");
      case "./ollama-local.js": return import("./ollama-local.js");
      case "./commandcode.js": return import("./commandcode.js");
      case "./xiaomi-tokenplan.js": return import("./xiaomi-tokenplan.js");
      case "./xiaomi-mimo.js": return import("./xiaomi-mimo.js");
      case "./codebuddy-cn.js": return import("./codebuddy-cn.js");
      case "./codebuddy-intl.js": return import("./codebuddy-intl.js");
      case "./trae.js": return import("./trae.js");
      case "./zed.js": return import("./zed.js");
      case "./windsurf.js": return import("./windsurf.js");
      case "./devin-cli.js": return import("./devin-cli.js");
      case "./zcode.js": return import("./zcode.js");
      case "./adcode.js": return import("./adcode.js");
      case "./alysis.js": return import("./alysis.js");
      case "./freecode.js": return import("./freecode.js");
      case "./agentastic.js": return import("./agentastic.js");
      case "./aws-quick.js": return import("./aws-quick.js");
      case "./jetbrains.js": return import("./jetbrains.js");
      default: throw new Error(`Unknown executor module: ${file}`);
    }
  },
  syncCreate: null,
});

const freepiEntry = {
  file: "./freepi.js",
  exportName: "FreePiExecutor",
  cacheKey: "freepi",
  args: [],
  importMod: () => Promise.resolve({ FreePiExecutor }),
  syncCreate: () => new FreePiExecutor(),
};

const chatgptEntry = loadLazy("./chatgpt.js", "ChatGptExecutor", "chatgpt");
const cursorEntry = loadLazy("./cursor.js", "CursorExecutor", "cursor");
const grokCliEntry = loadLazy("./grok-cli.js", "GrokCliExecutor", "grok-cli");
const deepseekWebEntry = loadLazy("./deepseek-web.js", "DeepSeekWebExecutor", "deepseek-web");
const arenaAiEntry = loadLazy("./arena-ai.js", "ArenaAIExecutor", "arena-ai");
const geminiWebEntry = loadLazy("./gemini-web.js", "GeminiWebExecutor", "gemini-web");
const kimiWebEntry = loadLazy("./kimi-web.js", "KimiWebExecutor", "kimi-web");
const chatgptWebEntry = loadLazy("./chatgpt-web.js", "ChatGptWebExecutor", "chatgpt-web");
const adcodeEntry = loadLazy("./adcode.js", "AdcodeExecutor", "adcode");
const alysisEntry = loadLazy("./alysis.js", "AlysisExecutor", "alysis");
const freecodeEntry = loadLazy("./freecode.js", "FreecodeExecutor", "freecode");
const agentasticEntry = loadLazy("./agentastic.js", "AgentasticExecutor", "agentastic");
const awsQuickEntry = loadLazy("./aws-quick.js", "AwsQuickExecutor", "aws-quick");
const jetbrainsEntry = loadLazy("./jetbrains.js", "JetBrainsExecutor", "jetbrains");

const executorFactories = {
  antigravity: loadLazy("./antigravity.js", "AntigravityExecutor", "antigravity"),
  azure: loadLazy("./azure.js", "AzureExecutor", "azure"),
  claude: loadLazy("./claude.js", "ClaudeExecutor", "claude"),
  "gemini-cli": loadLazy("./gemini-cli.js", "GeminiCLIExecutor", "gemini-cli"),
  "google-ai-plan": loadLazy("./google-ai-plan.js", "GoogleAiPlanExecutor", "google-ai-plan"),
  mistral: loadLazy("./mistral.js", "MistralExecutor", "mistral"),
  github: loadLazy("./github.js", "GithubExecutor", "github"),
  iflow: loadLazy("./iflow.js", "IFlowExecutor", "iflow"),
  qoder: loadLazy("./qoder.js", "QoderExecutor", "qoder"),
  "qoder-cn": loadLazy("./qoder.js", "QoderExecutor", "qoder-cn", ["qoder-cn"]),
  "minimax-code": loadLazy("./minimax-code.js", "MinimaxCodeExecutor", "minimax-code", ["minimax-code"]),
  "minimax-code-global": loadLazy("./minimax-code.js", "MinimaxCodeExecutor", "minimax-code-global", ["minimax-code-global"]),
  kiro: loadLazy("./kiro.js", "KiroExecutor", "kiro"),
  kimchi: loadLazy("./kimchi.js", "KimchiExecutor", "kimchi"),
  kimi: loadLazy("./kimi.js", "KimiExecutor", "kimi"),
  codex: loadLazy("./codex.js", "CodexExecutor", "codex"),
  chatgpt: chatgptEntry,
  cgt: chatgptEntry,
  "chatgpt-plan": chatgptEntry,
  siwc: chatgptEntry,
  cursor: cursorEntry,
  cu: cursorEntry, // Alias for cursor
  vertex: loadLazy("./vertex.js", "VertexExecutor", "vertex", ["vertex"]),
  "vertex-partner": loadLazy("./vertex.js", "VertexExecutor", "vertex-partner", ["vertex-partner"]),
  opencode: loadLazy("./opencode.js", "OpenCodeExecutor", "opencode"),
  "opencode-go": loadLazy("./opencode-go.js", "OpenCodeGoExecutor", "opencode-go"),
  "opencode-zen": loadLazy("./opencode-zen.js", "OpenCodeZenExecutor", "opencode-zen"),
  "grok-cli": grokCliEntry,
  gcli: grokCliEntry, // Alias
  gb: grokCliEntry, // Alias (Grok Build)
  "deepseek-web": deepseekWebEntry,
  dsw: deepseekWebEntry,
  "deepseek-cookie": deepseekWebEntry,
  "arena-ai": arenaAiEntry,
  arena: arenaAiEntry,
  lmsys: arenaAiEntry,
  "arena-web": arenaAiEntry,
  "gemini-web": geminiWebEntry,
  gweb: geminiWebEntry,
  "gemini-cookie": geminiWebEntry,
  "kimi-web": kimiWebEntry,
  kweb: kimiWebEntry,
  "kimi-cookie": kimiWebEntry,
  "chatgpt-web": chatgptWebEntry,
  cgw: chatgptWebEntry,
  "chatgpt-cookie": chatgptWebEntry,
  "ollama-local": loadLazy("./ollama-local.js", "OllamaLocalExecutor", "ollama-local"),
  commandcode: loadLazy("./commandcode.js", "CommandCodeExecutor", "commandcode"),
  "xiaomi-tokenplan": loadLazy("./xiaomi-tokenplan.js", "XiaomiTokenplanExecutor", "xiaomi-tokenplan"),
  "xiaomi-mimo": loadLazy("./xiaomi-mimo.js", "XiaomiMimoExecutor", "xiaomi-mimo"),
  "codebuddy-cn": loadLazy("./codebuddy-cn.js", "CodeBuddyExecutor", "codebuddy-cn"),
  "codebuddy-intl": loadLazy("./codebuddy-intl.js", "CodeBuddyIntlExecutor", "codebuddy-intl"),
  trae: loadLazy("./trae.js", "default", "trae"),
  zed: loadLazy("./zed.js", "default", "zed"),
  windsurf: loadLazy("./windsurf.js", "default", "windsurf"),
  "devin-cli": loadLazy("./devin-cli.js", "DevinCliExecutor", "devin-cli"),
  zcode: loadLazy("./zcode.js", "ZCodeExecutor", "zcode"),
  glm: loadLazy("./zcode.js", "ZCodeExecutor", "glm", ["glm"]),
  "glm-cn": loadLazy("./zcode.js", "ZCodeExecutor", "glm-cn", ["glm-cn"]),
  adcode: adcodeEntry,
  adc: adcodeEntry,
  alysis: alysisEntry,
  al: alysisEntry,
  "alysis-code": alysisEntry,
  aly: alysisEntry,
  freecode: freecodeEntry,
  fc: freecodeEntry,
  "free-code": freecodeEntry,
  agentastic: agentasticEntry,
  agt: agentasticEntry,
  "agentastic-dev": agentasticEntry,
  freepi: freepiEntry,
  fp: freepiEntry,
  "aws-quick": awsQuickEntry,
  aq: awsQuickEntry,
  jetbrains: jetbrainsEntry,
  jb: jetbrainsEntry,
  grazie: jetbrainsEntry,
  junie: jetbrainsEntry,
};

const executorCache = new Map();
const inflightLoads = new Map();
const defaultCache = new Map();

function instantiateExecutor(mod, entry) {
  const Ctor = entry.exportName === "default" ? (mod.default || mod) : mod[entry.exportName];
  return new Ctor(...entry.args);
}

/**
 * Resolve a provider executor asynchronously using lazy dynamic import(),
 * loading only the requested provider module into V8 memory.
 */
export async function getExecutorAsync(provider) {
  if (Object.hasOwn(executorFactories, provider)) {
    const entry = executorFactories[provider];
    if (executorCache.has(entry.cacheKey)) {
      return executorCache.get(entry.cacheKey);
    }
    if (entry.syncCreate) {
      const instance = entry.syncCreate();
      executorCache.set(entry.cacheKey, instance);
      return instance;
    }
    let pending = inflightLoads.get(entry.cacheKey);
    if (!pending) {
      pending = entry.importMod().then((mod) => {
        if (!executorCache.has(entry.cacheKey)) {
          executorCache.set(entry.cacheKey, instantiateExecutor(mod, entry));
        }
        return executorCache.get(entry.cacheKey);
      }).finally(() => {
        inflightLoads.delete(entry.cacheKey);
      });
      inflightLoads.set(entry.cacheKey, pending);
    }
    return pending;
  }
  if (!defaultCache.has(provider)) defaultCache.set(provider, new DefaultExecutor(provider));
  return defaultCache.get(provider);
}

/**
 * Synchronous executor lookup (prefers already-loaded cache; falls back to sync require in Node).
 */
export function getExecutor(provider) {
  if (Object.hasOwn(executorFactories, provider)) {
    const entry = executorFactories[provider];
    if (executorCache.has(entry.cacheKey)) {
      return executorCache.get(entry.cacheKey);
    }
    if (entry.syncCreate) {
      const instance = entry.syncCreate();
      executorCache.set(entry.cacheKey, instance);
      return instance;
    }
    const resolved = path.resolve(__dirname, entry.file);
    const mod = syncRequire(/* turbopackIgnore: true */ resolved);
    const instance = instantiateExecutor(mod, entry);
    executorCache.set(entry.cacheKey, instance);
    return instance;
  }
  if (!defaultCache.has(provider)) defaultCache.set(provider, new DefaultExecutor(provider));
  return defaultCache.get(provider);
}

export function hasSpecializedExecutor(provider) {
  return Object.hasOwn(executorFactories, provider);
}

export { BaseExecutor, DefaultExecutor, FreePiExecutor };

// In Vitest runs, populate dynamic executors via Vite's module loader so legacy
// synchronous getExecutor() unit tests still share vi.mock() and class prototypes.
if (process.env.VITEST === "true") {
  const seen = new Set();
  const preload = [];
  for (const [providerKey, entry] of Object.entries(executorFactories)) {
    if (seen.has(entry.cacheKey)) continue;
    seen.add(entry.cacheKey);
    preload.push(getExecutorAsync(providerKey).catch(() => null));
  }
  await Promise.all(preload);
}
