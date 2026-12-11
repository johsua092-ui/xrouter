export default {
  id: "deepseek-web",
  priority: 140,
  alias: "deepseek-web",
  aliases: [
    "dsw",
    "deepseek-cookie",
  ],
  uiAlias: "dsw",
  display: {
    name: "DeepSeek Web",
    icon: "bolt",
    color: "#4D6BFE",
    textIcon: "DSW",
    website: "https://chat.deepseek.com",
    notice: {
      apiKeyUrl: "https://chat.deepseek.com",
    },
  },
  category: "webCookie",
  authType: "cookie",
  authHint: "Paste userToken dari chat.deepseek.com (Buka chat.deepseek.com -> F12 -> Application -> Local Storage -> https://chat.deepseek.com -> cari key 'userToken' -> copy isinya)",
  transport: {
    baseUrl: "https://chat.deepseek.com/api/v0",
    // The cookie executor bridges this text-only web API to OpenAI tool calls.
    format: "openai",
    authType: "cookie",
  },
  models: [
    { id: "deepseek-v5-chat", name: "DeepSeek V5 Chat", contextLength: 128000 },
    { id: "deepseek-v5-reasoner", name: "DeepSeek V5 Reasoner (Thinking)", contextLength: 128000 },
    { id: "deepseek-chat", name: "DeepSeek V3/V4 Chat", contextLength: 128000 },
    { id: "deepseek-reasoner", name: "DeepSeek R1/V4 Reasoner (Thinking)", contextLength: 128000 },
    { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", contextLength: 128000 },
    { id: "deepseek-v4.1-pro", name: "DeepSeek V4.1 Pro", contextLength: 128000 },
    { id: "deepseek-v4.1-reasoner", name: "DeepSeek V4.1 Reasoner", contextLength: 128000 },
    { id: "deepseek-v3", name: "DeepSeek V3", contextLength: 128000 },
    { id: "deepseek-r1", name: "DeepSeek R1", contextLength: 128000 },
  ],
  passthroughModels: true,
};
