// River Pilot: sign in with a River account (OAuth 2.0 authorization code +
// PKCE, public client `river-pilot`, loopback redirect) and use the models
// River serves through its gateway. The launch offer serves Kimi 3.1 Pro free
// within its rolling 5-hour / 7-day usage limits (see /v1/offer).
//
// Wire API: OpenAI Responses (`POST /v1/responses`). River's own open-weights
// models (Kimi, DeepSeek, GLM, Qwen, ...) are served there; models the gateway
// lists as `owned_by: anthropic` live on `/v1/messages` and `owned_by: gemini`
// on `/v1beta/interactions` — those routes are not wired here.
//
// Token contract (verified against the live metadata document):
//   issuer  https://services.river.ai/river-pilot
//   token   https://services.river.ai/river-pilot/oauth/token
//   refresh grant_type=refresh_token, client_id=river-pilot, no client secret
export default {
  id: "riverpilot",
  priority: 162,
  alias: "riverpilot",
  aliases: ["river-pilot", "rp"],
  uiAlias: "riverpilot",
  category: "oauth",
  display: {
    name: "River Pilot",
    icon: "water",
    color: "#0A1433",
    textIcon: "RP",
    website: "https://river.ai/pilot",
    notice: {
      signupUrl: "https://river.ai/pilot",
    },
  },
  authType: "oauth",
  hasOAuth: true,
  authModes: ["oauth"],
  authHint: "Sign in with a River account (Google). Free Kimi 3.1 Pro launch offer, usage limits apply.",
  transport: {
    baseUrl: "https://services.river.ai/river-pilot/v1/responses",
    format: "openai-responses",
  },
  models: [
    { id: "moonshotai/Kimi-K3.1-Pro", name: "Kimi 3.1 Pro" },
  ],
  oauth: {
    issuer: "https://services.river.ai/river-pilot",
    clientId: "river-pilot",
    authorizationUrl: "https://services.river.ai/river-pilot/oauth/authorize",
    tokenUrl: "https://services.river.ai/river-pilot/oauth/token",
    revocationUrl: "https://services.river.ai/river-pilot/oauth/revoke",
    codeChallengeMethod: "S256",
  },
};
