import { OPENCODE_CONSOLE_OAUTH } from "../shared.js";
import { isDeepSeekModel } from "../models/helpers.js";

export default {
  id: "opencode-go",
  priority: 210,
  alias: "opencode-go",
  aliases: [
    "ocg",
  ],
  uiAlias: "ocg",
  display: {
    name: "OpenCode Go",
    icon: "terminal",
    color: "#E87040",
    textIcon: "OC",
    website: "https://opencode.ai/auth",
    notice: {
      text: "OpenCode Go subscription: $5/mo (then 10/mo). Sign in with your OpenCode Console account or paste an API key.",
      apiKeyUrl: "https://opencode.ai/auth",
    },
  },
  category: "apikey",
  authModes: ["oauth", "apikey"],
  hasOAuth: true,
  oauth: OPENCODE_CONSOLE_OAUTH,
  transport: {
    baseUrl: "https://opencode.ai/zen/go/v1/chat/completions",
    headers: {},
    usage: {
      url: "https://opencode.ai/zen/go/v1/usage",
    },
  },
  // Multi-endpoint: pick the transport matching the client sourceFormat to skip
  // translation. Guarded per-model by `supportedFormats` (see chatCore) because
  // opencode-go models differ in endpoint support.
  transports: [
    {
      format: "openai",
      baseUrl: "https://opencode.ai/zen/go/v1/chat/completions",
      auth: { combined: true, header: "Authorization", scheme: "bearer" },
      quirks: {
        // The chat lane streams thinking under the OpenRouter-style alias
        // `delta.reasoning`, not `reasoning_content`, while /v1/responses returns
        // native reasoning items. Additive and a no-op when the upstream
        // already sends reasoning_content.
        reasoningAliasFields: true,
      },
    },
    { format: "claude", baseUrl: "https://opencode.ai/zen/go/v1/messages", auth: { combined: true, header: "x-api-key", scheme: "raw", anthropicVersion: true }, thinkingReplay: { textOnly: isDeepSeekModel } },
    { format: "openai-responses", baseUrl: "https://opencode.ai/zen/go/v1/responses", auth: { combined: true, header: "Authorization", scheme: "bearer" }, thinkingFormat: "openai-responses" },
    { format: "gemini", baseUrl: "https://opencode.ai/inference/go/v1/models", auth: { combined: true, header: "x-goog-api-key", scheme: "raw" } },
  ],
  // supportedFormats follow the endpoint table in https://opencode.ai/docs/go/
  models: [
    { id: "gemini-4-argon-contributor", name: "Gemini 4 Argon (Contributor)", targetFormat: "gemini", supportedFormats: ["gemini"] },
    { id: "deepseek-flash", name: "DeepSeek Flash", supportedFormats: ["openai"] },
    { id: "step-5", name: "Step 5", supportedFormats: ["openai"] },
    { id: "glm-5.4", name: "GLM 5.4", supportedFormats: ["openai"] },
    { id: "minimax-m4", name: "MiniMax M4", supportedFormats: ["openai", "claude"] },
    { id: "qwen4-max", name: "Qwen4 Max", targetFormat: "claude", supportedFormats: ["claude"] },
    { id: "deepseek-v4.1-flash-fast", name: "DeepSeek V4.1 Flash Fast", supportedFormats: ["openai"] },
    { id: "glm-5.3-fast", name: "GLM 5.3 Fast", supportedFormats: ["openai"] },
    { id: "kimi-k3.1-pro-fast", name: "Kimi K3.1 Pro Fast", supportedFormats: ["openai"] },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash (Vision)", supportedFormats: ["openai"] },
    { id: "glm-5.3", name: "GLM 5.3", supportedFormats: ["openai"] },
    { id: "glm-5.2", name: "GLM 5.2", supportedFormats: ["openai"] },
    { id: "glm-5.1", name: "GLM 5.1", supportedFormats: ["openai"] },
    { id: "glm-5", name: "GLM 5", supportedFormats: ["openai"] },
    { id: "kimi-k2.7-code", name: "Kimi K2.7 Code", supportedFormats: ["openai"] },
    { id: "kimi-k2.6", name: "Kimi K2.6", supportedFormats: ["openai"] },
    { id: "kimi-k2.5", name: "Kimi K2.5", supportedFormats: ["openai"] },
    { id: "kimi-k3", name: "Kimi K3", supportedFormats: ["openai"] },
    { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro", supportedFormats: ["openai"] },
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", supportedFormats: ["openai", "claude", "openai-responses"] },
    { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", supportedFormats: ["openai", "claude", "openai-responses"] },
    { id: "deepseek-v4-flash-vision-exp", name: "DeepSeek V4 Flash Vision (Exp)", supportedFormats: ["openai", "claude", "openai-responses"] },
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", supportedFormats: ["openai", "claude", "openai-responses"] },
    { id: "iceman-contributor-free", name: "Iceman Contributor Free", targetFormat: "openai-responses", supportedFormats: ["openai", "openai-responses"] },
    { id: "longcat-2.0", name: "LongCat 2.0", supportedFormats: ["openai"] },
    { id: "mimo-v2.6-flash", name: "MiMo V2.6 Flash", supportedFormats: ["openai"] },
    { id: "mimo-v2.6-pro", name: "MiMo V2.6 Pro", supportedFormats: ["openai"] },
    { id: "mimo-v2.5", name: "MiMo V2.5", supportedFormats: ["openai"] },
    { id: "mimo-v2.5-pro", name: "MiMo V2.5 Pro", supportedFormats: ["openai"] },
    { id: "mimo-v2-pro", name: "MiMo V2 Pro", supportedFormats: ["openai"] },
    { id: "mimo-v2-omni", name: "MiMo V2 Omni", supportedFormats: ["openai"] },
    { id: "minimax-m3", name: "MiniMax M3", supportedFormats: ["openai", "claude"] },
    { id: "minimax-m2.7", name: "MiniMax M2.7", supportedFormats: ["openai", "claude"] },
    { id: "minimax-m2.5", name: "MiniMax M2.5", supportedFormats: ["openai", "claude"] },
    { id: "space-bunny-free", name: "Space Bunny (MiniMax M3.1 Flash Free)", supportedFormats: ["openai", "claude"] },
    { id: "qwen3.8-max", name: "Qwen 3.8 Max", supportedFormats: ["openai", "claude"] },
    { id: "qwen3.8-flash", name: "Qwen 3.8 Flash", supportedFormats: ["openai", "claude"] },
    { id: "qwen3.7-max", name: "Qwen 3.7 Max", supportedFormats: ["openai", "claude"] },
    { id: "qwen3.7-plus", name: "Qwen 3.7 Plus", supportedFormats: ["openai", "claude"] },
    { id: "qwen3.6-plus", name: "Qwen 3.6 Plus", supportedFormats: ["openai", "claude"] },
    { id: "qwen3.5-plus", name: "Qwen 3.5 Plus", supportedFormats: ["openai", "claude"] },
    { id: "hy4-preview", name: "Hy4 Preview", supportedFormats: ["openai"] },
    { id: "hy3", name: "Hy3", supportedFormats: ["openai"] },
    { id: "hy3-preview", name: "Hy3 Preview", supportedFormats: ["openai"] },
    // In /zen/go/v1/models but absent from the docs endpoint table - chat lane is the fallback guess
    { id: "omen-alpha", name: "Omen Alpha", supportedFormats: ["openai"] },
    // Served by /zen/go/v1/responses only - the responses-only entry forces chatCore
    // past the sourceFormat-matched transports into translation (see chatCore guard).
    { id: "grok-4.7", name: "Grok 4.7", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "grok-4.6", name: "Grok 4.6", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "grok-4.5", name: "Grok 4.5", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "gpt-5.6-luna", name: "GPT 5.6 Luna", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "gpt-6-luna", name: "GPT 6 Luna", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "muse-wonder-1.0", name: "Muse Wonder 1.0 (Flagship)", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "muse-ember-1.1", name: "Muse Ember 1.1", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "muse-spark-1.2-contributor", name: "Muse Spark 1.2 Contributor", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    { id: "muse-spark-1.3-contributor", name: "Muse Spark 1.3 Contributor", targetFormat: "openai-responses", supportedFormats: ["openai-responses"] },
    // Served by /zen/go/v1/messages only: /chat/completions answers
    // "ModelProtocolUnsupported". Declaring targetFormat lets clients on the OpenAI
    // wire translate to Claude and land on the matched transport (chatCore guard).
    { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", targetFormat: "claude", supportedFormats: ["claude"] },
    { id: "jev-1.14", name: "Jev 1.14", kind: "systemone" },
  ],
  serviceKinds: ["llm", "systemone"],
  systemoneConfig: {
    baseUrl: "https://opencode.ai/inference/go/systemone/v1/systemone",
  },
  // Live catalogue; ids outside this curated list get their endpoint lane from the
  // family regex in providers/models/helpers.js (opencodeFamilyFormats).
  modelsFetcher: { url: "https://opencode.ai/inference/go/v1/models", type: "opencode-go" },
  passthroughModels: true,
  features: {
    usage: true,
    usageApikey: true,
  },
};
