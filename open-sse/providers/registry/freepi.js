export default {
  id: "freepi",
  priority: 85,
  alias: "fp",
  aliases: ["freepi", "free-pi"],
  uiAlias: "fp",
  display: {
    name: "FreePI",
    icon: "auto_awesome",
    color: "#3B82F6",
    textIcon: "FP",
    website: "https://freepi.ai",
    notice: {
      signupUrl: "https://freepi.ai",
      apiKeyUrl: "https://freepi.ai/dashboard/api",
    },
  },
  category: "oauth",
  authModes: ["oauth", "apikey"],
  hasOAuth: true,
  hasFree: true,
  features: {
    usage: true,
  },
  modelsFetcher: {
    url: "https://api.freepi.ai/client-version",
    type: "freepi",
  },
  transport: {
    baseUrl: "https://api.freepi.ai/v1/chat/completions",
    // No GET validateUrl on purpose: /me and /me/stats reject CLI tokens with 401
    // "invalid or expired token" even when chat completions succeed (verified), so
    // any GET-based probe marks a healthy account dead. Validation is a 1-token
    // completion in app/api/providers/[id]/test/testUtils.js.
    headers: {
      "x-client-version": process.env.FREEPI_CLI_VERSION || "0.6.48",
    },
  },
  oauth: {
    deviceUrl: "https://api.freepi.ai/auth/github/device",
    consentUrl: "https://api.freepi.ai/auth/consent",
    tokenUrl: "https://api.freepi.ai/auth/token",
    userInfoUrl: "https://api.freepi.ai/me/stats",
  },
  models: [
    // Free Unlimited (ignores account-wide 402/credit locks)
    { id: "particle", name: "Particle-1", isFree: true },
    // Free access tier (0.2x–0.8x usage)
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash" },
    { id: "gpt-oss-20b", name: "GPT-OSS 20B" },
    { id: "hy4-flash", name: "Hy4 Flash" },
    { id: "ling-3.1-flash", name: "Ling 3.1 Flash" },
    { id: "qwen3.7-flash", name: "Qwen 3.7 Flash" },
    { id: "solar-mini-4", name: "Solar Mini 4" },
    // Premium / usage-billed models
    { id: "abliterated-large-flash", name: "Abliterated Large Flash" },
    { id: "abliterated-large-v2", name: "Abliterated Large V2" },
    { id: "amazon-ergo-1.0", name: "Amazon Ergo" },
    { id: "claude-opus-5.6", name: "Claude Opus 5.6" },
    { id: "claude-sonnet-5.6", name: "Claude Sonnet 5.6" },
    { id: "deepseek-v4.1-flash-1017-ultrafast", name: "DeepSeek V4.1 Flash 600tps" },
    { id: "deepseek-v4.1-flash-abliterated", name: "DeepSeek V4.1 Flash Abliterated" },
    { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
    { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
    { id: "gemini-4-neon", name: "Gemini 4 Neon" },
    { id: "gemma-4-uncensored", name: "Gemma 4 Uncensored" },
    { id: "glm-4.7-flash-heretic", name: "GLM 4.7 Flash Heretic" },
    { id: "glm-5.4", name: "GLM 5.4" },
    { id: "gpt-6.2-astra", name: "GPT-6.2 Astra" },
    { id: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
    { id: "inkling-2-mini", name: "Inkling 2 Mini" },
    { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
    { id: "mimo-v2.6-flash", name: "MiMo V2.6 Flash (Xiaomi)" },
    { id: "mistral-5-flash", name: "Mistral 5 Flash" },
    { id: "mistral-5-nano", name: "Mistral 5 Nano" },
    { id: "qwen3.5-35b-darkbloom", name: "Qwen3.5 35B (Darkbloom)" },
    { id: "qwen3.6-plus-uncensored", name: "Qwen 3.6 Plus Uncensored" },
    { id: "qwen4-35b-a3b", name: "Qwen 4 35B A3B" },
    { id: "solar-pro-4", name: "Solar Pro 4" },
    { id: "ultra-ultra-fast-credits", name: "Ultra Ultra Fast (credits)" },
    { id: "uncensored-1.2", name: "Uncensored 1.2" },
  ],
};
