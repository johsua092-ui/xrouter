# v0.3.2 (2027-01-01)

### Improvement & Bug Fix — Agentastic Executor Concurrency, Retry Backoff & Stability

- **Agentastic v0.25.1 desktop `User-Agent` parity, `/v1/usage/summary` telemetry & daily quota hardening** (`open-sse/services/tokenRefresh/providers.js`, `open-sse/providers/registry/agentastic.js`, `open-sse/services/usage/agentastic.js`, `open-sse/services/accountFallback.js`, `open-sse/config/errorConfig.js`, `open-sse/executors/agentastic.js`, `src/sse/services/auth.js`, `tests/unit/agentastic-provider.test.js`, `tests/unit/agentastic-auth-gate.test.mjs`, `tests/translator/__snapshots__/golden-url-header.test.js.snap`) — updated `AGENTASTIC_USER_AGENT` and transport default headers to `"Agentastic/0.25.1 (macOS; arm64)"` matching the latest desktop release to prevent Free-tier CLI `403` blocks; upgraded `getAgentasticUsage()` to consume `GET /v1/usage/summary?period=current&meter=customer_spend_nanos` for billing-cycle reset (`period.resets_at`), live concurrency slots (`limits.active_requests` / `max_concurrent_requests`), and RPM limits (with `/v1/usage` fallback); marked `agentastic:free` with `isFree: true`, matched `insufficient_quota`, `"free amount"`, `"other than particle"`, `"free coding credit"`, `"included usage is exhausted"`, `"usage limit reached"`, and `"reached today's"` quota errors (`agentasticDailyQuota`), skipped `CONCURRENT_RETRY_DELAYS_MS` loops when `isAgentasticDailyQuotaError()` matches `429` responses, exempted `agentasticNonFatal403` (`"is not included in this plan"`, `"on the free plan"`) from `isDeadAuth`, exempted `agentasticDailyQuota` from both `agentasticConcurrencyGate` and `isOutOfCredits`, scoped daily-quota locks exclusively to the 5 non-free models, and allowed `isAgentasticFreeBypass()` over stale `modelLock___all` entries.
- **Agentastic strict single-concurrency gate, non-sticky busy affinity & account-wide 429 cooldown** (`open-sse/executors/agentastic.js`, `open-sse/config/errorConfig.js`, `src/sse/services/auth.js`, `tests/unit/agentastic-provider.test.js`, `tests/unit/agentastic-auth-gate.test.mjs`) — released Agentastic `CACHE_AFFINITY` unconditionally whenever the sticky account is not `idle` (even when all accounts are busy/cooling) so concurrent bursts reach the least-loaded queue/cooldown scorer instead of piling onto busy accounts; matched Agentastic's `"as many requests running"`, `"concurrency limit"`, and fallback status `429` errors in `open-sse/config/errorConfig.js` with `4s` account-wide gate cooldowns (`modelLock___all` + `cooldownRegistry.mark(connectionId, ...)` without tripping the circuit breaker or marking `testStatus: "unavailable"` across all 6 `agentastic:*` models); enabled `retryOther: true` on `queue_overflow` / `queue_timeout` so overflow rotates immediately to another account; tightened `DEFAULT_MAX_QUEUE_SIZE` (`24 → 10`), raised `DEFAULT_ABORT_SETTLING_DELAY_MS` (`3000ms → 8000ms`) with immediate `cooldownUntil` tracking on abort, extended `CONCURRENT_RETRY_DELAYS_MS` (`[1500, 3000, 5000]`), raised `RESERVATION_TTL_MS` (`5000ms → 10000ms`), stabilized non-JWT `resolveAgentasticKey()` fallback via `connectionId`, and preserved consumed `429` error bodies when aborted mid-retry.
- **Agentastic executor `429` backoff, safe error reading & concurrency pacing** (`open-sse/executors/agentastic.js`, `tests/unit/agentastic-provider.test.js`) — added `safeReadAgentasticResponseText()` (checking `bodyUsed` inside `try/catch`) to eliminate synchronous `502 TypeError: Response.clone: Body has already been consumed.` crashes on `429` retries, matched `"as many requests running"` / `"Try again in N second"` hints in `isAgentasticRateLimitError()` and `parseAgentasticRetryDelayMs()`, changed retry backoff to `Math.max(parsedWait ?? 0, retryDelays[idx]) + jitter` with `CONCURRENT_RETRY_DELAYS_MS = [1500, 3000]` so retry `(2/2)` escalates past `1s` hints, and tuned `DEFAULT_SETTLING_DELAY_MS` (`600ms → 1200ms`), `DEFAULT_ABORT_SETTLING_DELAY_MS` (`1500ms → 3000ms`), `DEFAULT_MAX_QUEUE_SIZE` (`12 → 24`), and `MIN_EXHAUSTED_429_COOLDOWN_MS` (`3000ms`).

# v0.3.2 (2026-12-31)

### Feature — Native Agentastic, Alysis Code, Freecode & Malibu Providers

- **Native Agentastic provider (`agentastic` / `agt`)** (`open-sse/providers/registry/agentastic.js`, `open-sse/executors/agentastic.js`, `open-sse/services/usage/agentastic.js`, `src/lib/oauth/providers/agentastic.js`, `src/lib/oauth/utils/agentasticProxy.js`, `open-sse/services/tokenRefresh/providers.js`, `tests/unit/agentastic-provider.test.js`) — integrated Agentastic (`openai-responses` lane on `https://api.agentastic.ai/v1/responses`) with `agt` alias (preserving `ag` for Antigravity), Supabase PKCE loopback sign-in + token refresh (`refreshAgentasticToken()`), per-account FIFO single-concurrency queue gate (`acquireAgentasticQueueLock()` keyed by JWT `sub` claim) + `429 concurrency_limit_exceeded` retry, `/v1/user` + `/v1/usage` reporting, non-locking fallback rules in `open-sse/config/errorConfig.js`, and multi-account least-loaded dispatch in `src/sse/services/auth.js`.
- **Native Alysis Code provider (`alysis` / `al`) & `magpie-alysis-auth` parity refinements** (`open-sse/providers/registry/alysis.js`, `open-sse/executors/alysis.js`, `open-sse/services/usage/alysis.js`, `src/lib/oauth/providers/alysis.js`, `src/lib/oauth/utils/alysisProxy.js`, `src/app/api/providers/[id]/test/testUtils.js`, `tests/unit/alysis-provider.test.js`) — added multi-lane Alysis Code support (`/chat/completions`, `/responses`, `/messages`) with PKCE loopback OAuth (`desktop-sign-in`), per-key FIFO single-concurrency queue gate, `x-alysis-session` headers across all lanes + HMAC `x-alysis-cache-session` on chat, 60s/5s cached & deduplicated `getAlysisUsage()`, `probeAlysisGateway()` (`/llm/v1/models` `account_restricted` detection), hex/UUID `displayName` filtering, and accurate `vision` capability metadata (`glm-5.3-flash`, `gpt-6-luna`).
- **Native Freecode (`freecode` / `fc`) & Malibu (`malibu`) providers** (`open-sse/providers/registry/{freecode,malibu}.js`, `open-sse/executors/freecode.js`, `open-sse/services/{freecodeClient,usage/freecode}.js`, `src/lib/oauth/providers/freecode.js`, `tests/unit/freecode-provider.test.js`) — added DPoP-bound Freecode OAuth/device-code executor + client version sync, Malibu aggregator (`https://api.malibu.tech/v1`), and refreshed **FreePI** (`open-sse/providers/registry/freepi.js`, `open-sse/executors/freepi.js`) catalog models and client headers while retiring legacy `ovh`, `venice`, `gptme`, and `kilo-free` adapters.

### Improvement & Bug Fix — Responses SSE Resilience, Build Ergonomics & Dashboard UX

- **Agentastic & OpenAI Responses streaming metrics, `response.incomplete` usage & `thinkingFormat`** (`open-sse/utils/stream.js`, `open-sse/utils/usageTracking.js`, `open-sse/providers/capabilities.js`, `tests/translator/agentastic-sse-to-json.test.js`, `tests/unit/agentastic-provider.test.js`) — updated `createSSEStream()` `TRANSLATE` tracking (`recordRawTranslateMetrics()`, `recordTranslatedOutputMetrics()`) to count `openai-responses` text (`response.output_text.delta` / `.done`), reasoning deltas (`response.reasoning_summary_text.delta`, `response.reasoning_text.delta`), tool calls (`hasToolCalls` across `function_call`, `custom_tool_call`, and translated `tool_calls`), `totalContentLength` (for `estimateUsage()` fallback), and `upstreamError` (`error` / `response.failed`) instead of logging false `EMPTY STREAM` (`IN 0 · OUT 0`); added `response.incomplete` token extraction to `extractUsage()`; and aligned all 6 `agentastic:*` models (`free`, `fast`, `muse-ember`, `gpt-luna`, `flash-lite`, `mistral-flash`) to `thinkingFormat: "openai-responses"` so `THINK:high` forwards `reasoning: { effort, summary: "auto" }`.
- **Per-commit update notifications & scoped commit summary modal** (`src/shared/utils/updateNotification.js`, `src/app/api/notifications/scan/route.js`, `src/lib/db/repos/notificationsRepo.js`, `src/shared/components/NotificationBell.js`, `tests/unit/update-commit-summary.test.js`) — split `N` pending upstream commits into `N` individual `update` notifications (`commit:<sha>` dedupe key, `/dashboard/profile?commit=<sha>` link), added `pruneNotificationsByKind()` and deterministic `ORDER BY createdAt DESC, rowid DESC` sorting to clear obsolete aggregate update alerts, and scoped the `NotificationBell` update modal via `selectCommitForNotification()` so clicking a notification renders only that commit's summary.

- **Responses API SSE-to-JSON & `response.incomplete` handling** (`open-sse/handlers/chatCore/sseToJsonHandler.js`, `open-sse/translator/response/openai-responses.js`, `tests/translator/agentastic-sse-to-json.test.js`) — fixed `TypeError: Cannot read properties of undefined (reading 'id')` in `accumulateOpenAIChunks()` when upstream SSE streams emit zero delta chunks, added `response.incomplete`, `response.in_progress`, `response.output_text.done`, and `response.reasoning_text.delta` translation + `length` finish reason handling, and added EOF stream flush in `translateFramesToChunks()`.
- **Turbopack default build & lazy `sharp` CAPTCHA loading** (`package.json`, `src/lib/security/antiAbuseEngine.js`) — set `"build": "next build"` (Turbopack default, preserving `build:webpack`), declared `allowScripts` for `@prisma/client`, `better-sqlite3`, and `sharp`, and switched `antiAbuseEngine.js` to lazy-import `sharp` inside `try/catch` so builds on Linux hosts without `libvips` fall back cleanly instead of failing static collection.
- **Dashboard bulk API key upload, no-auth toggles, quota/usage visuals & responsive notifications** (`src/shared/utils/{bulkKeyFileParser,providerAvailability}.js`, `src/app/(dashboard)/dashboard/providers/[id]/AddApiKeyModal.js`, `src/shared/components/{NoAuthProxyCard,NotificationBell}.js`, `src/app/api/version/route.js`, `src/lib/{updateCheck,db/repos/usageRepo}.js`, `src/app/(dashboard)/dashboard/usage/components/{OverviewCards,ProviderLimits/QuotaProgressBar}.js`, `src/shared/constants/navigation.js`) — added multi-format bulk API key file upload, no-auth provider enable/disable toggle (`tests/unit/provider-availability.test.js`), hourly Today/24h usage sparklines, endpoint-aligned quota bar styling, Vouchers moved into Features nav, and Markdown commit summaries in responsive update notifications.

# v0.3.1 (2026-12-29)

### Improvement — Large-Scale Connection Pools, Startup Latency & UI Polish

- **Keyset pagination, virtualized pool UI & transactional bulk actions** (`src/lib/db/schema.js`, `src/lib/db/repos/connectionsRepo.js`, `src/app/api/providers/{route,bulk/route}.js`, `src/app/(dashboard)/dashboard/providers/[id]/{VirtualizedConnectionsList,AddApiKeyModal,ConnectionRow,page}.js`, `src/app/(dashboard)/dashboard/providers/page.js`, `src/sse/services/backgroundTokenRefresh.js`, `tests/unit/bulk-connections-scale.test.js`) — added composite and partial SQLite indexes on `providerConnections`, cursor/keyset pagination (`getProviderConnectionsPage()`, `getProviderConnectionSummary()`, `getExistingConnectionNames()`), transactional `PATCH`/`DELETE` bulk operations (`setActive`, `setProxyPool`, `applyOneToOnePools`, `delete`), `getActiveRefreshableConnections()` to skip large API-key pools during background token refresh, and a virtualized connection list for multi-thousand API-key pools.
- **Non-blocking startup warmup & `/api/models` SWR caching** (`custom-server.js`, `src/app/api/models/route.js`, `src/app/api/providers/suggested-models/filters.js`, `src/shared/components/UpdateBanner.js`) — pre-warmed guard and SQLite modules during server boot, served cached/fallback live free-provider suggestions immediately (`getSuggestedModelsNonBlocking()`), and deferred initial update checks by 3s so cold dashboard navigation stays responsive.
- **403 hints, `OAuthModal` loopback generalization & console log styling** (`open-sse/handlers/chatCore.js`, `src/shared/components/OAuthModal.js`, `src/app/(dashboard)/dashboard/console-log/ConsoleLogClient.js`) — expanded non-auth 403 error hints, generalized `LOOPBACK_PASTE_PROVIDERS` in `OAuthModal`, and restored semantic log-level colors in Console Log.

# v0.3.0 (2026-12-26)

### Feature — Smart Combo Routing & Empty-Stream Failover

- **Smart combo routing strategy** (`open-sse/services/systemoneRouter.js`, `src/sse/services/systemoneRouter.js`, `open-sse/services/combo.js`, `open-sse/config/runtimeConfig.js`, `src/app/(dashboard)/dashboard/combos/page.js`) — ported System One `smart` combo routing onto the combo pipeline with `strict`, `adaptive` (`confidenceThreshold`), and `per-turn` stickiness modes backed by an in-memory 2h conversation TTL while keeping tokenmaxxing, capability ranking, `defer`/`lastResort`, and `deepCopyBody`.
- **Empty-stream & zero-content failover** (`open-sse/services/emptyFailover.js`, `open-sse/translator/schema/{finishReasons,streamEvents}.js`, `src/sse/handlers/chat.js`, `tests/combo-strategy-port.mjs`) — peeks initial SSE bytes (replaying head chunks losslessly) and checks non-streaming JSON responses so 2xx turns completing without content (e.g. `MALFORMED_FUNCTION_CALL`) clear session stickiness and fail over to the next candidate while preserving content-filter responses (`tests/combo-strategy-port.mjs`, 9 checks).

# v0.3.0 (2026-12-25)

### Bug Fix — CodeBuddy OAuth Proxy Routing & OpenCode `proxyUrl` Forwarding

- **CodeBuddy OAuth `proxyAwareFetch` routing** (`src/lib/oauth/providers/{codebuddy-cn,codebuddy-intl}.js`) — updated `requestDeviceCode()` and `pollToken()` to call `proxyAwareFetch` with a native-`fetch` fallback instead of global `fetch` directly, ensuring OAuth flows obey env/connection proxies on hosts with sinkholed DNS.
- **OpenCode TLS `proxyUrl` normalization** (`open-sse/executors/opencode.js`, `open-sse/services/opencodeTlsClient.js`) — aligned `directFetch` and `opencodeTlsFetch` so both `proxyUrl` and `proxy` are accepted and forwarded cleanly when creating `wreq` TLS sessions.
- **CodeBuddy MITM DNS bypass trial & revert** (`open-sse/utils/proxyFetch.js`) — temporarily resolved `codebuddy.ai` / `www.codebuddy.ai` via Google DNS in `15272cf9` and reverted the bypass the same day in `d1c37cc2` (net 0 change on `HEAD`).

# v0.3.0 (2026-12-24)

### Feature — Encrypted SQLite Thinking Replay & Schema v20

- **Encrypted SQLite thinking persistence** (`src/lib/db/schema.js`, `src/lib/db/driver.js`, `src/lib/db/repos/thinkingRepo.js`, `open-sse/services/claudeThinkingStore.js`, `open-sse/services/codexThinkingStore.js`, `open-sse/services/thoughtSignatureStore.js`) — bumped `SCHEMA_VERSION` to `20` adding the `thinkingCache` table and `getAdapterSync()`, persisting encrypted Claude thinking blocks, Codex reasoning items, and Gemini/Antigravity thought signatures across restarts while excluding `thinkingCache` from JSON backups (`src/lib/db/backup.js`).
- **Provider thinking replay policies & log redaction** (`open-sse/providers/schema.js`, `open-sse/providers/registry/*.js`, `open-sse/handlers/chatCore.js`, `src/sse/handlers/chat.js`, `open-sse/utils/requestLogger.js`, `src/lib/db/repos/requestDetailsRepo.js`) — added explicit `thinkingReplay` policies across provider registries, Gemini/Antigravity tool-call thinking fallback handling, and reasoning/signature redaction in SSE debug and request detail logs.

### Feature — CodeBuddy Live Catalog, Capabilities & Usage Extensions

- **CodeBuddy live catalog & startup warmup** (`open-sse/providers/codebuddyCatalog.js`, `open-sse/providers/codebuddyModelData.js`, `open-sse/providers/codebuddyMetadataOverride.js`, `open-sse/services/codebuddyModels.js`, `src/instrumentation.js`, `src/app/api/providers/[id]/models/route.js`) — added live `/v3/config` catalog loading, metadata overrides, `/api/providers/[id]/models` enrichment, and non-blocking startup warmup via `instrumentation.js`.
- **Capabilities, thinking levels & pricing updates** (`open-sse/providers/capabilities.js`, `open-sse/providers/thinkingLevels.js`, `open-sse/providers/customCapsOverride.js`, `open-sse/providers/pricing.js`, `open-sse/config/providerModels.js`, `open-sse/providers/registry/opencode-go.js`, `src/app/api/v1/models/route.js`) — updated model capability, thinking level, and pricing metadata (including `claude-opus-5-6`, `claude-sonnet-5-6`, `muse-ember-1.0`/`1.1`, `gemini-4-carbon`/`neon`, and `opencode-go` deduplication), plus `systemone` `/v1/models` filtering and `thinking_levels` metadata.
- **Search, image usage, OpenRouter & per-key usage APIs** (`open-sse/handlers/search/callers.js`, `open-sse/handlers/search/normalizers.js`, `open-sse/providers/registry/jina-reader.js`, `open-sse/handlers/imageGenerationCore.js`, `open-sse/services/usage/openrouter.js`, `src/lib/db/repos/usageRepo.js`, `src/app/api/usage/keys/route.js`, `src/app/api/usage/usageQuery.js`) — added Jina Reader search request builder, image-generation usage reporting and recent-request ring retention, `getOpenRouterUsage()` balance/limit tracking, and `/api/usage/keys` per-key query filtering.

### Improvement — Routing, OpenCode Tool Compatibility & Auth Hardening

- **Capability-ranked combo routing** (`open-sse/services/capacityAdapter.js`, `open-sse/services/combo.js`) — introduced `createCapabilityRanker()` and `CAPABILITY_TIER` scoring so combos and nested fallbacks prioritize full-capability routes without dropping fallback candidates.
- **OpenCode tool-name restoration & client compatibility** (`open-sse/translator/index.js`, `open-sse/utils/opencodeFingerprint.js`) — restored tool names earlier before schema/request translation and enforced strict `canNormalizeInPlace()` guards with `foldedFingerprintToolKey`, `allowed_tools` retargeting, and Claude/`custom_tool_call` restoration while preserving `exec_command` normalization.
- **OAuth hardening, CloudFlare relay & UI polish** (`src/lib/oauth/providers/antigravity.js`, `src/shared/components/OAuthModal.js`, `src/app/api/oauth/[provider]/[action]/route.js`, `src/lib/oauth/utils/server.js`, `src/app/api/proxy-pools/cloudflare-deploy/route.js`, `src/app/(dashboard)/dashboard/providers/page.js`, `src/app/(dashboard)/dashboard/console-log/ConsoleLogClient.js`) — hardened Antigravity project/tier validation and `google-ai-plan` callback state verification, stripped forwarding headers in CloudFlare relay workers, extracted `sortProviderCards()`, and enhanced Console Log level/context highlighting.
- **Runtime, dependency updates & unit test coverage** (`.nvmrc`, `package.json`, `tests/unit/*.test.js`) — updated `.nvmrc` (`22.24.0`), `next` and `@next/third-parties` (`^16.5.3`), `node-forge` (`^1.4.5`), `undici` (`^7.30.5`), and `semver` overrides; added `resetDbAdapter()` cleanup for Windows SQLite locking in `tests/unit/compatible-provider-connections.test.js`; and expanded unit tests across thinking stores, CodeBuddy metadata, capabilities, OpenCode fingerprinting, combo auto-switching, usage attribution, and `/v1/models`.

# v0.2.3 (2026-12-24)

### Bug Fix — FreePI `x-ad-layout` Handshake Header

- **Send `x-ad-layout` on FreePI ad handshake & turn cycles** (`open-sse/executors/freepi.js`) — included `"x-ad-layout": "2"` in both `launchSessionHandshake()` and `fireAdCycle()` so `/ads/next` requests match the official CLI header shape and chat sessions sharing `x-session-id` are not flagged with `426 upgrade_required` (`"unofficial Freepi client"`).

# v0.2.3 (2026-12-23)

### Improvement — Ollama `think` & `options` Passthrough

- **Ollama native `think` & `options` passthrough** (`open-sse/translator/request/openai-to-ollama.js`) — forwarded `body.think` and merged native `body.options` fields (such as `num_ctx`, `keep_alive`, and `mirostat`) in `openaiToOllamaRequest()`.

### Improvement — ADCode 3.1.0 Recipe & Gateway Header Alignment

- **ADCode 3.1.0 recipe & header synchronization** (`open-sse/recipe/adcodeRecipe.js`, `open-sse/executors/adcode.js`, `open-sse/services/usage/adcode.js`, `src/lib/oauth/services/adcode.js`, `tests/unit/adcode-native.test.js`) — updated the encrypted ADCode recipe metadata (`ua: "ADCode/3.1.0"`, `x-adcode-ai-source: "agent"`, `x-adcode-paid-credits: "0"`, `x-adcode-ai-persona: "coding-assistant"`, `x-adcode-platform: "win32"`), aligned `buildAdcodeGatewayHeaders()` to read recipe headers and `ADCODE_USER_AGENT`, introduced shared `buildAdcodeUsageHeaders()` across `AdcodeExecutor.getUsage()`, `getAdcodeUsage()`, and `verifyAdcodeGatewayAccount()`, and added unit assertions covering recipe-to-header parity.

# v0.2.3 (2026-12-22)

### Bug Fix & Hardening — Request Debug Logger Storage & Retention, Antigravity Endpoint Order & Update Banner Status

- **Request debug logger `DATA_DIR` storage & FIFO retention** (`open-sse/utils/requestLogger.js`, `open-sse/utils/writableDataDir.js`, `src/lib/db/repos/dbMaintenanceRepo.js`, `.env.example`, `tests/unit/request-logger-retention.test.js`) — moved `ENABLE_REQUEST_LOGS=true` output out of `<cwd>/logs` (ephemeral rootfs) to `REQUEST_LOGS_DIR` or `<DATA_DIR>/logs` (ignoring Unix `/...` env paths on Windows), added bounded FIFO pruning (`REQUEST_LOGS_MAX_AGE_HOURS=24`, `REQUEST_LOGS_MAX_SESSIONS=500`, `REQUEST_LOGS_MAX_SIZE_MB=256`, preserving `translator/`) deduplicated per target directory via single-flight async execution and wired into `runDatabasePrune()`, and added rate-limited `ENOSPC` handling that disables further writes on the affected session and triggers an emergency prune.
- **Antigravity daily-cloudcode transport priority** (`open-sse/providers/registry/antigravity.js`) — prioritized `https://daily-cloudcode-pa.googleapis.com` ahead of `ANTIGRAVITY_IDE_BASE_URL` in `transport.baseUrls` to prevent `429 RESOURCE_EXHAUSTED` failures on tiered/hydrogen models while preserving fallback to the standard host.
- **Honest update banner & ahead-of-origin compare guard** (`src/lib/updateCheck.js`, `src/shared/components/UpdateBanner.js`) — ensured `getUpdateInfo()` sets `gitSaysUpdate` only when `behindBy !== null && behindBy > 0` (preventing local/ahead SHAs from appearing behind), and updated `UpdateBanner` to display `"Up to date: <version>"` when `behindBy` is zero.

# v0.2.3 (2026-12-20)

### Bug Fix — FreePI `403 intrusion_blocked` Account Rotation

- **Rotate instead of locking on FreePI `403 intrusion_blocked`** (`open-sse/config/errorConfig.js`) — added an `ERROR_RULES` entry matching `"intrusion_blocked"` (`cooldownMs: 0`, `lock: false`, `retryOther: true`) so an upstream per-account heuristic `403` rotates immediately to sibling FreePI accounts rather than locking all connections into a model-wide `503`.

# v0.2.3 (2026-12-19)

### Feature — ADCode Tagflow Native Provider (GitHub Device Flow)

- **ADCode Tagflow native provider & GitHub Device Flow authentication** (`open-sse/providers/registry/{adcode,index}.js`, `open-sse/providers/capabilities.js`, `open-sse/executors/adcode.js`, `open-sse/services/usage/{adcode,../usage}.js`, `public/providers/adcode.svg`, `src/shared/utils/providerIcon.js`, `src/lib/oauth/services/adcode.js`, `src/app/api/oauth/adcode/route.js`, `src/shared/components/AdcodeAuthModal.js`, `src/app/(dashboard)/dashboard/providers/[id]/page.js`, `src/app/api/providers/[id]/test/testUtils.js`, `tests/unit/adcode-native.test.js`) — registered `adcode` (`adc`, aliases `adcode`, `tagflow`) under OAuth Providers with verified Tagflow models (`tagflow-code-flash-1`, `tagflow-code-27b`, `gpt-6-luna`, `xpl-deepseek-v4.1-flash`, `xpl-deepseek-v4.1-flash-1017`), payload sanitization (`sanitizeAdcodePayload()`), bounded LRU/TTL in-memory token caching (`MAX_TOKEN_CACHE_ENTRIES = 256`) with single-flight refresh deduplication and `401` retry handling, aligned `stream` passthrough (`forceStream: false`), live `/v1/ai/tagflow/usage` quota mapping (`Session (5h)`, `Weekly`, `Free Tokens`), and GitHub Device Flow (`startAdcodeGithubSession()` / `pollAdcodeGithubSession()` via `github.com/login/device` with IPv4 `node:https` transport, bounded 64-entry session tracking, auto-open/auto-close `OAuthModal`-aligned modal UI, and connection probing via `getAdcodeUsage()`).

### Feature — FreePI Inference API Keys, Claude Compact Override, CommandCode 1.96.1 & Custom Prompt Presets

- **FreePI dual-upstream separation (API key vs OAuth CLI)** (`open-sse/executors/freepi.js`, `open-sse/providers/registry/freepi.js`, `open-sse/services/usage/freepi.js`, `src/lib/freepiStats.js`, `src/app/api/providers/validate/route.js`, `src/app/(dashboard)/dashboard/providers/components/ConnectionsCard.js`, `src/sse/services/auth.js`, `tests/unit/freepi-inference-apikey.test.js`) — split official API-key traffic (`https://inference.freepi.ai/v1`, `deepseek-v4.1-flash`, parallel-safe, direct key validation via `probeFreePiInferenceApiKey()`) from OAuth CLI token queues (`https://api.freepi.ai`), unlocked routing strategies when only API-key connections are present, and prevented API-key connections from entering FreePI CLI affinity or single-slot locking.
- **CommandCode 1.96.1, Claude Compact Model Override & Custom Prompt Presets** (`open-sse/providers/registry/commandcode.js`, `open-sse/rtk/customPrompt.js`, `open-sse/handlers/chatCore.js`, `src/shared/constants/cliTools.js`, `src/app/(dashboard)/dashboard/cli-tools/components/ClaudeToolCard.js`, `src/app/api/cli-tools/claude-settings/route.js`, `src/app/(dashboard)/dashboard/token-saver/TokenSaverClient.js`, `src/app/api/settings/route.js`, `src/lib/db/repos/settingsRepo.js`, `tests/unit/adapted-upstream-ports.test.js`) — updated CommandCode 1.96.1 model configuration, added `claudeCompactConfig()` and private compact header routing (`x-xrouter-claude-compact-model` / legacy header with API-key enforcement and outbound header stripping), and added multi-preset custom system prompts and few-shot conversation pairs (`injectCustomPrompt()`) in Token Saver.

### Improvement — 9router DB Compatibility, API Key Notes & Model Test Diagnostics

- **Database import/export compatibility** (`src/lib/db/helpers/apiKeyCompat.js`, `src/lib/db/index.js`, `tests/unit/db-9router-compat.test.js`) — added `buildNineRouterKeyCompatFields()` and `normalizeImportedApiKey()` across `exportDb()`, `importDb()`, and `importDbProgressive()` to map reset intervals, `allowedModels`/`access`, and USD-limit warnings while preserving XRouter's flat schema and invalidating API key validation caches after progressive imports.
- **API key notes on creation & shared validation** (`src/shared/utils/keyName.js`, `src/app/api/keys/{route,[id]/route}.js`, `src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js`, `tests/unit/api-key-note.test.js`) — extracted `validateKeyNote()` and `KeyNoteField`, enabled optional key `note` submission during `POST /api/keys` creation and key duplication, and unified update validation.
- **Model ping access resolution & UI reporting** (`src/app/api/models/test/ping.js`, `src/app/(dashboard)/dashboard/providers/[id]/CompatibleModelsSection.js`, `src/app/(dashboard)/dashboard/providers/page.js`, `tests/unit/model-test-routing.test.js`) — resolved unrestricted or prefix-matching active keys in `getInternalHeaders()` with context-marker stripping, counted `dualAuthTypes()` stats on API-key provider cards, and rendered failed model probe errors inline per row.

### Bug Fix & Hardening — Streaming Tool-Call IDs, ADCode Reasoning Clamp, SSE Errors, Chat Context Markers, Share Page Landscape, Topology Measurement, Runtime i18n & Sub-Modal Portal

- **ADCode Tagflow Flash 1 `reasoning_effort` clamping** (`open-sse/providers/thinkingLevels.js`, `open-sse/executors/adcode.js`, `tests/unit/adcode-native.test.js`) — scoped `tagflow-code-flash-1*` thinking levels to `["none", "low", "high"]` and normalized `reasoning_effort` inside `sanitizeAdcodePayload()` via `mapEffortToSupportedLevel()` so unsupported efforts (`minimal`, `medium`, `xhigh`) clamp cleanly (`minimal` → `low`, `medium`/`xhigh` → `high`) while keeping the full OpenAI effort set for `tagflow-code-27b`.
- **Passthrough SSE upstream error frame preservation** (`open-sse/utils/streamHelpers.js`, `open-sse/utils/stream.js`, `open-sse/handlers/chatCore/streamingHandler.js`, `tests/unit/stream-passthrough-error.test.js`) — preserved in-band `chunk.error` payloads in `hasValuableContent()` and propagated `upstreamError` across `createSSEStream()` and `buildOnStreamComplete()` so upstream SSE errors are forwarded and logged as `STREAM ERROR` rather than masked as `EMPTY STREAM`.
- **SSE passthrough tool-call ID continuity** (`open-sse/utils/stream.js`, `tests/unit/stream-toolcall-id-continuity.test.js`) — tracked the initial `tool_calls` ID per `index` in `streamToolCallIds` inside `createSSEStream()` so SGLang/vLLM/ADCode continuation argument chunks (`id: null`, `function.name: null`, `type: "function"`) no longer receive rotating synthetic `call_<ts>_<idx>` IDs mid-stream, and stripped `null` `id` and `function.name` fields on continuation deltas.
- **Context-marker scoping in chat resolution** (`src/sse/handlers/chat.js`, `tests/unit/chat-context-marker.test.js`) — returned `{ model, contextMarker, markerRoutable }` from `resolveRoutableModel()` and read `activeResolution` consistently in `handleChat()` to fix a `ReferenceError: contextMarker is not defined` crash on single-model requests.
- **Share page landscape responsiveness & exact API key latency lookup** (`src/app/share/[token]/page.js`) — updated responsive grids to Tailwind v4 `landscape:` breakpoints with bottom-pinned footer alignment, and matched `requestDetails` rows by `json_extract(data, '$.apiKey')` alongside legacy masked credentials.
- **Usage grouping refactor & ProviderTopology re-measurement** (`src/shared/utils/usageGrouping.js`, `src/shared/components/UsageStats.js`, `src/app/(dashboard)/dashboard/usage/components/{ProviderTopology,UsageTable}.js`, `tests/unit/usage-grouping-sort.test.js`) — extracted `sortData()`, `groupDataByKey()`, and `USAGE_VALUE_COLUMNS`, preserved measured node dimensions across rebuilds (`measuredById`), and added `MeasurementGuard` + timer cleanup in `ProviderTopology`.
- **Runtime i18n caching & Xiaomi MiMo cluster modal portal** (`src/i18n/runtime.js`, `src/shared/components/XiaomiMimoAuthModal.js`) — deduplicated locale JSON fetches with `translationCache`/`translationLoads` and paused `MutationObserver` on `en`, and portalled `XiaomiMimoAuthModal`'s cluster picker to `document.body` via `createPortal` with viewport scroll bounds.
- **Test baselines** (`tests/__baseline__/providers-baseline.json`, `tests/translator/__snapshots__/golden-url-header.test.js.snap`) — updated baseline snapshots to reflect current provider registry metadata.

# v0.2.2 (2026-12-16)

### Bug Fix — Provider API Key & Bulk Add

- **Provider API key creation, bulk naming & duplicate key blocker** (`src/shared/utils/bulkAdd.js`, `src/lib/db/repos/connectionsRepo.js`, `src/app/api/providers/{route,bulk/route}.js`, `src/app/(dashboard)/dashboard/providers/[id]/{AddApiKeyModal,page}.js`, `tests/unit/provider-duplicate-apikey.test.js`) — updated `planBulkAdd()` to use an amortized O(1) per-base cursor (`nextFreeName()`) so auto-named `Key N` entries gap-fill around existing connection names instead of overwriting prior rows, invalidated the connection snapshot in `bulkCreateProviderConnections()`, added duplicate `apiKey` blocking across single (`rejectDuplicateKey` returning `409 PROVIDER_KEY_DUPLICATE`) and bulk imports (returning skipped `duplicates` counts and fixing zero-count UI display), normalized provider alias matching on save/list, and reset `AddApiKeyModal` state with visible inline save error alerts.

### Feature — Providers & OAuth: ChatGPT (Plan), Google AI Plan Usage/Reconsent, Kimi Platform & Model Catalog Updates

- **ChatGPT (plan) OAuth provider & Responses API integration** (`open-sse/config/chatgpt.js`, `open-sse/executors/{chatgpt,index}.js`, `open-sse/providers/registry/{chatgpt,index}.js`, `open-sse/services/{tokenRefresh,tokenRefresh/providers,usage}.js`, `src/lib/oauth/providers/{chatgpt,index}.js`, `src/lib/oauth/utils/server.js`, `src/app/api/oauth/[provider]/[action]/route.js`, `src/shared/components/OAuthModal.js`, `tests/unit/chatgpt-plan.test.js`) — added the `chatgpt` (`cgt`, aliases `chatgpt-plan`, `siwc`) OAuth provider backed by the official Responses API, including dynamic client registration reuse, PKCE with nonce-bound ID-token verification, loopback callback proxy and manual callback fallback, token refresh throttling (`refreshChatgptToken`), tool-call validation, and updated `tests/__baseline__/providers-baseline.json`.
- **Google AI Plan quota reporting, nonce binding & reconsent recovery** (`open-sse/providers/registry/google-ai-plan.js`, `open-sse/services/usage/{google-ai-plan,../usage}.js`, `src/lib/oauth/providers/google-ai-plan.js`, `src/lib/oauth/utils/server.js`, `src/app/api/oauth/[provider]/[action]/route.js`, `src/app/api/providers/[id]/test/testUtils.js`, `src/shared/components/OAuthModal.js`, `tests/unit/google-ai-plan-usage-oauth.test.js`) — added per-model quota allowance queries via `v1alpha`, an RFC 8252 dynamic loopback OAuth proxy with 10-minute session polling, per-attempt OIDC nonces, targeted `prompt=consent` recovery when refresh tokens or quota scopes are omitted, and `acceptBodyPattern` handling for HTTP `400` plan-restriction responses during OAuth connection probes.
- **Kimi platform API key transport & validation sharing** (`open-sse/executors/{kimi,index}.js`, `open-sse/services/kimi.js`, `src/app/api/providers/[id]/test/testUtils.js`, `src/app/api/providers/validate/route.js`, `tests/unit/kimi-executor.test.js`) — routed `sk-kimi-` coding keys to the coding endpoint and Moonshot platform keys to `https://api.moonshot.ai` across OpenAI, Claude, and Responses formats via `KimiExecutor`, and shared `createKimiApiKeyProbe()` and `isKimiApiKeyAccepted()` across key validation and connection checks.
- **Codex CLI 0.177.1, GPT-6.2/6.3 pricing, Cursor Grok & MiniMax M3.1 Flash** (`open-sse/providers/pricing.js`, `open-sse/providers/registry/{codex,cursor,minimax-cn}.js`, `tests/unit/codex-gpt6-lite.test.js`) — updated `CODEX_CLI_VERSION` to `0.177.1`, added `gpt-6.3-astra` / `gpt-6.3-astra[1m]` and long-context pricing tiers (`gpt-6.3-astra`, `gpt-6.2-astra`, `gpt-6.2-sol`), added Cursor Grok catalog IDs (`grok-4.7` through `grok-composer-2`), and added `MiniMax-M3.1-Flash` to `minimax-cn`.

### Improvement — CLI Tools, Pi Model Metadata & Modal Consistency

- **Shared CLI API key resolution** (`src/app/api/cli-tools/resolveApiKey.js`, `src/app/api/cli-tools/{codewhale,copilot,crush,deepseek-tui,forge,grok-build,omp,opencode,pi,smelt}-settings/route.js`) — added `resolveCliApiKey()` to replace hardcoded fallback placeholders (`sk_xrouter` / `sk_9router`) with the active dashboard API key (or an empty string when unconfigured).
- **Pi capability configuration, unified model picker & CLI catalogs** (`src/shared/utils/{piModels,selectableModels}.js`, `src/app/api/models/route.js`, `src/shared/constants/cliTools.js`, `src/app/api/cli-tools/hermes-profiles/route.js`, `src/app/(dashboard)/dashboard/cli-tools/components/GenericCliToolCard.js`) — exposed `thinking_levels` from `/api/models`, unified active/live/custom/disabled model resolution (`buildModelGroups()`, `collectModelValues()`), added structured Pi model capability and thinking-level sanitization (`piModels.js`), added `/api/cli-tools/hermes-profiles` profile discovery, and updated MITM Antigravity, Hermes 0.21.5 auxiliary roles, and `amp` model lists.
- **CLI tool selector & modal refactoring** (`src/app/(dashboard)/dashboard/cli-tools/components/{ApiKeySelect,BaseUrlSelect,CoworkToolCard,MitmServerCard,MitmToolCard}.js`) — moved custom endpoint/API key editing and tool dialogs into the shared `Modal` component for consistent styling and behavior.

### Bug Fix & Hardening — Cursor Transport/Auth, Streaming & Topology Filtering

- **Cursor HTTP/2 proxy tunneling, Safe Storage decryption & session refresh** (`open-sse/utils/{cursorSession,cursorChecksum,proxyFetch}.js`, `open-sse/executors/cursor.js`, `open-sse/services/{tokenRefresh,tokenRefresh/providers}.js`, `src/lib/oauth/{providers/cursor,services/cursor}.js`, `src/app/api/oauth/cursor/{auto-import,import}/route.js`, `src/shared/components/CursorAuthModal.js`, `tests/unit/{cursor-agent-h2-proxy,cursor-agent-strict-proxy,cursor-session}.test.js`) — added HTTP `CONNECT` + TLS ALPN `h2` tunneling via `connectTlsThroughHttpProxy()` for strict proxies, Connect trailer error decoding and a `16 MiB` gzip cap in `decodeAgentFrames()`, macOS Cursor Safe Storage decryption (`decryptCursorSafeStorage()`), `refreshToken` and DPoP key persistence/refresh via `refreshCursorSession()`, and explicit rejection of undecrypted `cursor-safe-storage:` tokens.
- **Codex queue heartbeat tolerance & Kiro thinking budget** (`open-sse/executors/codex.js`, `open-sse/config/kiroConstants.js`, `tests/unit/{codex-settings-refresh,codex-stream-bootstrap,openai-to-kiro,kiro-thinking-effort-budget}.test.js`) — ignored `keepalive` queue heartbeats against `CODEX_SSE_BOOTSTRAP_MAX_EVENTS` (bounding hold duration with `CODEX_SSE_BOOTSTRAP_MAX_WAIT_MS`), and updated `buildKiroAdditionalModelRequestFields()` to send clamped `enabled` thinking budgets (`KIRO_THINKING_BUDGET_MAX = 32000`) when explicit `output_config.effort` is not provided.
- **Ollama UTF-8 streaming, OAuth callback error state, usage topology & Qoder names** (`open-sse/utils/ollamaTransform.js`, `src/app/callback/page.js`, `src/shared/components/UsageStats.js`, `src/shared/utils/providerCustomModels.js`, `tests/unit/ollama-transform-utf8.test.js`) — kept a stateful streaming `TextDecoder` across `TransformStream` chunks, added explicit error UI handling for OAuth callback `error` parameters, filtered unregistered provider connections out of `ProviderTopology`, and added `applyQoderModelNames()`.

# v0.2.1 (2026-12-11)

### Feature — Providers & OAuth: Google AI Plan, OpenCode Console OAuth, Desearch, MiniMax M4 & Capabilities Sync

- **Google AI Plan & OpenCode Console OAuth** (`open-sse/utils/dpop.js`, `open-sse/services/googleAiPlanAuth.js`, `open-sse/executors/google-ai-plan.js`, `open-sse/providers/registry/{google-ai-plan,opencode-go,opencode-zen}.js`, `open-sse/providers/shared.js`, `open-sse/services/tokenRefresh{,/providers}.js`, `src/lib/oauth/providers/{google-ai-plan,opencode-console}.js`, `src/lib/providerNormalization.js`, `src/app/api/providers/{route,[id]/route,[id]/test/testUtils}.js`, `src/app/api/oauth/[provider]/[action]/route.js`, `src/shared/components/OAuthModal.js`, `src/app/(dashboard)/dashboard/providers/[id]/page.js`, `public/providers/google-ai-plan.png`) — added RFC 9449 DPoP support, lazy `GoogleAiPlanExecutor`, `gemini-flash-lite-latest` capabilities, `dpopJwk` redaction in `sanitizeConnectionResponse()`, and OpenCode Console OAuth (`refreshOpencodeToken()`) while preserving XRouter's `/zen/go/v1/...` endpoints on `opencode-go`.
- **Desearch search provider & Mistral Vibe executor** (`open-sse/providers/registry/desearch.js`, `open-sse/services/desearch.js`, `open-sse/handlers/search/{index,callers,normalizers}.js`, `src/app/api/providers/validate/route.js`, `public/providers/desearch.png`, `open-sse/executors/{mistral,index}.js`) — added Desearch web search integration and registered `mistral` and `google-ai-plan` lazy executors.
- **MiniMax M4, live catalogs, capability overrides & provider quirks** (`open-sse/services/{minimaxModels,kiroModels}.js`, `open-sse/providers/{capabilities,customCapsOverride,pricing}.js`, `open-sse/providers/registry/{minimax,minimax-cn,opencode-go}.js`, `open-sse/translator/{formats/claude,concerns/paramSupport}.js`, `src/lib/modelCatalog/{liveCatalogs,sync}.js`, `src/app/api/providers/[id]/models/route.js`, `src/instrumentation.js`) — added MiniMax M4 models and live model discovery (`minimax-cn` alias preserved), `customCapsOverride.js` DB override source installed at instrumentation boot, `*glm-5.4*` vision/video/PDF flags, Kiro `TokenType: API_KEY`/`EXTERNAL_IDP` catalog handling without `profileArn`, and `opencode-go` `reasoningAliasFields` + `muse-ember-1.1-free` `stop` filtering.

### Feature — Media (TTS / STT / Image): xAI Grok TTS & STT, OpenRouter/Fish Audio TTS, Codex Image Usage & HuggingFace Router

- **xAI Grok TTS & STT, OpenRouter TTS & Fish Audio** (`open-sse/handlers/ttsProviders/{xai,openrouter,index}.js`, `open-sse/providers/registry/{xai,openrouter}.js`, `open-sse/config/ttsModels.js`, `open-sse/handlers/{ttsCore,sttCore}.js`, `src/shared/constants/ttsProviders.js`, `src/sse/handlers/{tts,stt}.js`, `src/sse/services/auth.js`) — added first-party xAI TTS & STT support (`options.authType` credential filtering), forwarded `body.response_format` alongside query params and called `clearAccountError()` on TTS success in `src/sse/handlers/tts.js`, aligned OpenRouter & Fish Audio TTS registry models, and removed duplicate `./venice.js` (`p157`) registry import in `open-sse/providers/registry/index.js`.
- **Codex image usage, HuggingFace router & Gemini Live STT** (`open-sse/handlers/imageGenerationCore.js`, `open-sse/handlers/imageProviders/{codex,huggingface}.js`, `open-sse/handlers/{codexSttAudio,geminiLiveStt}.js`, `open-sse/providers/registry/{gemini,huggingface}.js`) — passed `onUsage` and `body` into image adapter hooks, extracted `image_generation_call` items from Codex `response.completed`/`response.done` frames, updated HuggingFace fal-ai vs custom TGI `baseUrl` payload handling, and updated Gemini Live STT / Codex STT audio handling.

### Bug Fix & Hardening — Auth, Quota Recovery, Streaming, Database Schema & Dependencies

- **Claude & Codex 429 quota lock recovery** (`src/sse/services/claudeQuotaRecovery.js`, `src/sse/services/codexQuotaRecovery.js`, `src/app/api/usage/[connectionId]/{route,claude-reset/route}.js`, `src/sse/services/auth.js`) — added live OAuth usage recovery probes (`MAX_PROBE_ENTRIES = 500`) and grant-consume lock clearing for Claude, set `PROBE_TTL_MS = 180_000` for Codex, added background lock probing during account selection, and added `releaseRateLimitFromUsage()` on `/api/usage/[connectionId]`.
- **Database `apiKeys.note` additive schema & key metadata editing** (`src/shared/constants/apiKeys.js`, `src/lib/db/schema.js`, `src/lib/db/repos/apiKeysRepo.js`, `src/lib/db/index.js`, `src/app/api/keys/[id]/route.js`, `src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js`) — bumped `SCHEMA_VERSION` from `18` to `19`, added additive `note` column (`API_KEY_NOTE_MAX_LENGTH = 500`, `API_KEY_NAME_MAX_LENGTH = 100`) preserved across `exportDb`/`importDb`/`importDbProgressive`, and integrated validated `note` display/editing in the Endpoint UI while keeping XRouter ACL/limits/audit rules intact.
- **Claude thinking store, Responses idle timeout, Codex tools & system hardening** (`open-sse/services/{claudeThinkingStore,claudeTlsClient,lazyRuntime}.js`, `open-sse/executors/{claude,codex}.js`, `open-sse/utils/{claudeSignature,codexToolSchema,proxyFetch,responsesJsonIdleTimeout,stream}.js`, `open-sse/handlers/{chatCore,chatCore/sseToJsonHandler,responsesHandler}.js`, `open-sse/rtk/systemInject.js`, `open-sse/config/errorConfig.js`, `src/lib/tunnel/tailscale/tailscale.js`, `src/lib/headroom/detect.js`) — ported Claude thinking signature store, Responses JSON idle timeout handling (`RESPONSES_JSON_IDLE_TIMEOUT_MS` documented in `.env.example`), Codex boolean `tool.strict` preservation & SSE bootstrap handling, proxy dispatcher stale-socket retry & `directFetch.proxyCapable` routing in `proxyFetch.js`, Tailscale `execFileSync("pgrep")` probe, and Headroom pipx symlink detection.
- **Security dependency bumps** (`package.json`) — updated `wreq-js` (`^3.3.0`, installed `3.3.0`), `node-forge` (`^1.4.4`), `ws` (`^8.23.2`), and added npm `overrides` (`cross-spawn` `^7.1.2`, `dompurify` `^3.5.1`, `ip-address` `^10.7.4`, `@typescript-eslint/typescript-estree.minimatch` `^11.0.12`).

### Improvement — Dashboard UI & Runtime i18n

- **Runtime i18n attribute & UI translation** (`src/i18n/{runtime,RuntimeI18nProvider}.js`, `src/app/(dashboard)/dashboard/token-saver/TokenSaverClient.js`, `public/i18n/literals/{id,th,vi,zh-CN}.json`) — added attribute translation (`placeholder`, `title`, `aria-label`, `alt`) with symbol-backed source restoration, skipped `material-symbols-outlined` ligatures, triggered re-renders on locale change, and merged missing Combos/Token-Saver literals into `id`/`th`/`vi`/`zh-CN`.
- **Form & provider card UX** (`src/shared/components/Input.js`, `src/shared/utils/bulkAdd.js`, `src/app/(dashboard)/dashboard/providers/[id]/AddApiKeyModal.js`, `src/app/(dashboard)/dashboard/media-providers/web/page.js`) — added clear button to `Input`, extracted `nextConnectionName()` prefill on connection creation, and added per-provider connection toggles on `/dashboard/media-providers/web`.
- **Verified** — `combined-vitest` passed `34/35` files (`1` skipped on non-Linux; `342/345` tests passed, `3` skipped), `node --test` on `venice-proxy-health.test.js` & `proxy-tls-classification.test.js` passed (`17/17`), `verify-oauth-urls.mjs` & `wreq-js` `3.3.0` import check passed, and `npx next build` (Turbopack, `161/161` pages) + `node scripts/copy-standalone-assets.mjs` exited `0`.

### Improvement — Web-Cookie Providers: Pure-Protocol Execution, Live Catalogs, Tool-Call Bridging & Diagnostics

- **ChatGPT Web executor, Sentinel PoW & live session/usage probing** (`open-sse/executors/chatgpt-web.js`, `open-sse/executors/chatgptWebProtocol.js`, `open-sse/executors/index.js`, `open-sse/services/usage.js`, `open-sse/services/usage/chatgpt-web.js`, `open-sse/providers/registry/chatgpt-web.js`) — implemented `ChatGptWebExecutor` (`chatgpt-web`, aliases `cgw`, `chatgpt-cookie`) over XRouter's bounded `wreqSessionPool` (`chrome_133`) with `/api/auth/session` exchange, `Set-Cookie` rotation persistence to SQLite, `/backend-api/models` live catalog discovery (`fetchChatGptWebModels`), `/backend-api/sentinel/chat-requirements` SHA3-512 PoW solver (`solveChatGptPow`), `/backend-api/f/conversation` `delta_encoding: v1` incremental SSE reader (`ChatGptStreamReader`), `getChatGptWebUsage()`, and model context lengths across the static catalog.
- **Gemini Web `StreamGenerate` hardening & live `otAQ7b` model catalog** (`open-sse/executors/gemini-web.js`, `open-sse/executors/geminiWebProtocol.js`, `open-sse/providers/registry/gemini-web.js`) — split protocol logic into `geminiWebProtocol.js`, added `fetchGeminiWebModels()` (`batchexecute?rpcids=otAQ7b` with `gemini-auto` default fallback), `CARBON_SLOTS` support, `RotateCookies` + `Set-Cookie` persistence, incremental NDJSON frame parsing (`GeminiStreamFrames`), and pre-200 failure/error detection (`BardErrorInfo` codes and canned HTTP-200 failure responses).
- **DeepSeek Web protocol hardening & attachment/continuation support** (`open-sse/executors/deepseek-web.js`, `open-sse/executors/deepseekWebProtocol.js`, `open-sse/providers/registry/deepseek-web.js`) — extracted `deepseekWebProtocol.js` (`DEEPSEEK_APP_VERSION = "2.4.0"`, `probeDeepSeekAccount()`, `prepareDeepSeekFiles()`, `iterDeepSeekSse()`, `DeepSeekPatchReader`, search citation appending, multi-turn delta continuation, and up to `MAX_DEEPSEEK_CONTINUES = 20` continuation passes) and published `contextLength: 128000` across DeepSeek Web models.
- **Shared tool-call bridge, capabilities & dashboard/API wiring** (`open-sse/executors/webCookieToolBridge.js`, `open-sse/providers/capabilities.js`, `src/app/(dashboard)/dashboard/providers/[id]/{AddApiKeyModal,page}.js`, `src/app/api/providers/[id]/{models/route,test/testUtils}.js`, `src/app/api/providers/validate/route.js`) — added `heldFromToolBridge()` prefix holding across fence/marker/XML/`{"tool_calls":` shapes, forced `tools`/`vision`/`pdf` capability flags via `finalizeProviderCapabilities()`, wired live catalog refresh & account probes for `gemini-web`, `chatgpt-web`, and `deepseek-web`, and added `__Secure-next-auth.session-token` modal placeholder hints.
- **Verified** — `npx vitest run tests/unit/chatgpt-web.test.js tests/unit/deepseek-web.test.js tests/unit/gemini-web.test.js` passed (`31/31` unit tests across `gemini-web.test.js` `11/11`, `deepseek-web.test.js` `11/11`, and `chatgpt-web.test.js` `9/9`; `6/6` files / `62/62` tests including `.next/standalone`).

# v0.2.0 (2026-12-10)

### Improvement — Usage Analytics: Eliminate CPU Spikes on Timeframe Switching

- **Deduplicate period fetches & SSE initial load** (`src/shared/components/UsageStats.js`, `src/app/api/usage/stream/route.js`, `src/app/(dashboard)/dashboard/usage/components/{UsageChart,ErrorClassificationTab,ModelLeaderboardTab,TokenSavingsTab}.js`) — added `?skipInitial=1` to `/api/usage/stream` so switching periods sends a lightweight `pending` snapshot (`getActiveRequests()`) instead of re-running a duplicate full `getUsageStats()` query and triggering a double `UsageChart` refetch, and added `AbortController` cleanup across period tabs.
- **SQLite `GROUP BY` aggregation & bounded caches** (`src/lib/db/repos/usageRepo.js`, `src/lib/db/index.js`) — moved `today`, `24h`, `filterApiKey`, 48h `lastUsed` overlay, and hourly/minute chart buckets from full-row JS `JSON.parse()` / `new Date()` loops into SQLite `GROUP BY` queries; added bounded 5s `stats`/`chart`/`sparks` caches (with in-flight deduplication) and a 60s parsed `usageDaily` cache (`DAILY_CACHE_MAX = 400`) invalidated immediately on `saveRequestUsage()`, `importDb()`, and `importDbProgressive()` via `invalidateUsageCaches()`; switched metadata lookups to column-only cached queries; and lowered `recentRequests` scan limit from `1000` to `120`.
- **Add `usageHistory` indexes** (`src/lib/db/schema.js`) — bumped `SCHEMA_VERSION` from `17` to `18` and added `idx_uh_apikey_ts` (`(apiKey, timestamp DESC)`) plus partial index `idx_uh_nonzero_id` (`(id DESC) WHERE promptTokens > 0 OR completionTokens > 0`).
- **Verified** — `verify_usage_optimization.mjs` (`8/8` passed, confirming `idx_uh_apikey_ts` query plan, SQL bucket accuracy, and cache invalidation), `usage-charts.test.js` + `usage-topology-providers.test.js` (`22/22` passed), `run_vitest_shim.mjs` (`20/20` passed), and `npx next build` (Turbopack, `161/161` pages) + `node scripts/copy-standalone-assets.mjs` (exit `0`).

### Bug Fix — Database Endpoints: Password Rate Limiting, Summary Auth & Export Warnings

- **Per-IP password lockout & `?summary=true` auth** (`src/lib/auth/cliToken.js`, `src/app/api/settings/database/route.js`, `src/app/api/settings/database/jobs/route.js`, `src/app/api/settings/database/jobs/[jobId]/route.js`) — added `verifyPasswordWithRateLimit()`, `passwordAuthErrorResponse()` (`429` + `Retry-After` + `NO_STORE_HEADERS` via `loginLimiter.js`), and `hasValidAdminSession()` (rejecting `apikey` sessions); enforced password rate limiting across all `/api/settings/database*` endpoints without blocking `verifyPollToken()` or `x-9r-cli-token`; and gated `?summary=true` behind CLI token, admin session, or rate-limited password.
- **Warn on unrecoverable `autoBackup` fields** (`src/lib/db/index.js`, `src/app/api/settings/database/route.js`) — updated `exportDb()` (with `exportOpts.warnUnrecoverable` to prevent duplicate warnings during imports) to log `console.warn` and emit `X-AutoBackup-Unrecoverable` on `GET /api/settings/database`.
- **Verified** — `cli-token-auth.test.js`, `credential-vault.test.js`, and `import-job-poll-token.test.js` (`20/20` unit tests via `run_vitest_shim.mjs`; `5/5` DB plaintext checks).

# v0.2.0 (2026-12-09)

### Change — Database Storage: Plaintext Provider & Backup Credentials (9Router Parity)

- **Plaintext provider credentials & foreign ciphertext safety** (`src/lib/db/repos/connectionsRepo.js`, `src/lib/db/index.js`) — updated `connToRow()` and `prepareImportedConnection()` to persist `apiKey`, `accessToken`, and `refreshToken` as plaintext (decoding recoverable `enc:v1:...` values without re-sealing), preserved unreadable foreign `enc:v1:...` blobs across metadata edits and `cleanupProviderConnections()` via `SEALED_RAW_KEY`, unified `UNSEAL_ERROR_MSG`, and invalidated `getRouteSnapshot()` in `importDb()` / `importDbProgressive()`.
- **Shared CLI token auth & strict `no-store` headers** (`src/lib/auth/cliToken.js`, `src/app/api/settings/database/route.js`, `src/app/api/settings/database/jobs/route.js`, `src/app/api/settings/database/jobs/[jobId]/route.js`) — extracted constant-time `isValidCliToken()` / `isCliRequest()` (`crypto.timingSafeEqual` against `getConsistentMachineId("9r-cli-auth")`) and added `Cache-Control: no-store, private` / `Pragma: no-cache` headers across all database routes.
- **Plaintext auto-backup & Telegram tokens** (`src/lib/vault/credentialVault.js`, `src/lib/db/repos/autoBackupRepo.js`, `src/lib/db/repos/connectionRepo.js`, `src/shared/services/telegramBotService.cjs`) — added `decryptLegacyMachineSecret()` and `normalizeAutoBackupConfig()` for immediate legacy decode on import/export, stopped encrypting `tgBotToken`, `ghToken`, and `telegram.botToken` on write, validated 3-part AES-GCM hex strings in `decryptSecret()` so plaintext tokens with colons pass untouched, and aligned `telegramBotService.cjs` legacy key fallbacks.
- **Automatic plaintext migration & scoped file hardening** (`src/lib/db/migrations/004-decrypt-vault-plaintext.js`, `src/lib/db/migrations/index.js`, `src/lib/db/schema.js`, `src/lib/db/migrate.js`, `src/lib/db/paths.js`, `src/lib/db/driver.js`, `src/lib/db/backup.js`, `src/lib/db/adapters/{better,bun,node,sqljs}Adapter.js`) — added migration `#4` (`decryptVaultSecretsToPlaintext()`, `SCHEMA_VERSION` `16 → 17`) with `"1"` / `"partial"` state tracking, `ranLegacyImport` re-check, atomic rollback propagation, and scoped synchronous `withPrivateUmask()` (`0o077`) enforcing `0700` dirs and `0600` DB/WAL/SHM/backup files.
- **Verified** — `credential-vault.test.js`, `cli-token-auth.test.js`, `import-job-poll-token.test.js`, and `db-migration-chain.test.js` (`19/19` unit tests; `5/5` DB plaintext checks).

### Bug Fix — FreePI: Keep Free Unlimited Models Active, Recover 429 Concurrent Overlaps & Auto-Reset Stuck Sessions

- **Keep `isFree` models active across credit/cap locks** (`open-sse/services/accountFallback.js`, `src/sse/services/auth.js`, `open-sse/config/errorConfig.js`, `src/lib/db/repos/connectionsRepo.js`) — added `isFreePiFreeModel()`, `isFreePiCreditOrCapError()`, `isFreePiAuthDead()`, and `isFreePiFreeBypass()` so `free_unlimited` models (`particle`, `deepseek-v4.1-flash`, `glm-5.3-flash`, `deepseek-v4-flash`, `savant-1.4`) bypass `modelLock___all` and account cooldowns unless auth is dead (`401`/`needs_reauth`/`expired`), scoped credit/cap errors (`402`, `daily_cap`, `hourly_ceiling`, `insufficient_credits`) to the failing model only, and excluded credit-only FreePI errors from `pruneDeadProviderConnections()`.
- **Auto-reset stuck sessions & `savant-1.4` registry sync** (`open-sse/executors/freepi.js`, `open-sse/providers/registry/freepi.js`, `src/app/api/providers/suggested-models/filters.js`) — added `resetFreePiSessions()` (`POST https://api.freepi.ai/session/reset`) to retry once on `409 concurrent_session`, and registered `savant-1.4` (`isFree: true`).
- **Recover transient `429 concurrent` overlaps & shared queue state** (`open-sse/executors/freepi.js`, `open-sse/config/errorConfig.js`, `src/app/api/providers/[id]/test/testUtils.js`) — moved queue/session state onto `globalThis.__xrouterFreePiExecutorState`, serialized `probeFreePi()` through `acquireFreePiQueueLock()`, added abort-aware jittered backoff (`2000ms`, `3500ms`, `6000ms`) + `ABORT_SETTLING_DELAY_MS` (`2500ms`) for `429 concurrent` recovery, and marked `"one request at a time"` / `'"code":"concurrent"'` as non-locking (`lock: false, retryOther: true`).
- **Verified** — `node --test tests/unit/freepi-provider.test.js` (`76/78` passed including `5/5` new `429 concurrent` tests and `5/5` free-model lock tests; `1` pre-existing regex assertion failure at `clearAffinity` line 733 + parent suite).

# v0.1.8 (2026-12-08)

### Bug Fix — Venice Proxy Pool, Build & Installer Portability (#65, #66, #67, #68)

- **Venice proxy health ranking, TLS classification & portable proxy file (`#65`, `#67`)** (`open-sse/executors/venice.js`, `open-sse/utils/proxyFetch.js`, `tests/unit/{venice-proxy-health,proxy-tls-classification,venice-proxy-file}.test.js`) — added persistent per-lane proxy health ranking (`VENICE_PROXY_MAX_FAIL`, `VENICE_MAX_ATTEMPTS`, `VENICE_PROXY_TIMEOUT`), classified TLS cert errors via `isTlsCertError()` as proxy faults, and resolved `venice-proxies.txt` across `VENICE_PROXY_FILE`, `<DATA_DIR>`, and checkout root.
- **Standalone assembly & piped installer hardening (`#66`, `#68`)** (`assemble.sh`, `install.sh`, `tests/install/install-wizard.test.sh`) — resolved repository root dynamically via `BASH_SOURCE` in `assemble.sh`, and hardened `install.sh` for piped `curl | bash` (`/dev/tty` prompts, secret preservation on upgrade, atomic staged builds, `--dry-run`/`--skip-build`/`--skip-service`, and 37 shell assertions).

### Bug Fix — Runtime Memory & Semantic Cache: Heap Headroom & Payload Bounds

- **Container V8 heap allocation** (`Dockerfile`) — raised `NODE_OPTIONS` `--max-old-space-size` from `256` to `352` MB to prevent premature V8 heap OOM on 512 MB containers while leaving native memory headroom.
- **Bounded semantic cache footprint** (`open-sse/rtk/semanticCache.js`, `tests/unit/semantic-cache.test.js`) — scaled constrained-runtime defaults via `resolveSemanticCacheLimits()` (`200` default / `250` max entries, `8 MB` cap), skipped oversized prompts (`> 32 KiB`) and responses (`> 64 KiB`), removed unused `userNgrams` allocations, and enforced count/byte LRU eviction via `evictExcessEntries()`.
- **Verified** — semantic cache (`5/5`), token-saver options (`9/9`), and format/tool isolation guard (`4/4`) unit tests passed.

### Improvement — CLI Tools: Pure-Node Binary Discovery, Summary Mode & Bundle Split

- **Pure-Node `PATH` lookup & cached batch statuses** (`src/app/api/cli-tools/_cliDetect.js`, `src/app/api/cli-tools/all-statuses/route.js`, 19 `*-settings/route.js` routes) — replaced 18 concurrent `where`/`which` shell spawns with 30s-cached `isCommandAvailable()`, added 20s `getCachedCliStatuses()` TTL cache (`withTimeout(..., 2500, null)`, `?refresh=1`), and added lightweight `?summary=1` (`{ installed, hasXRouter }`) responses.
- **Lazy detail cards & non-blocking overview render** (`src/app/(dashboard)/dashboard/cli-tools/{page,CLIToolsPageClient}.js`, `components/{ToolSummaryCard,MitmLinkCard}.js`, `[toolId]/ToolDetailClient.js`) — removed barrel imports and unused `getMachineId()`, lazy-loaded all 14 detail cards with `next/dynamic`, and rendered cards immediately with `"Checking..."` badges.
- **Verified** — pure-Node 18-CLI probe measured `7.95–10.85ms` cold / `0.22–0.25ms` warm (vs `616.6ms`), `/dashboard/cli-tools` client bundle dropped from `849.8 KB` to `641.6 KB`, Turbopack build + standalone asset copy exited `0`, and `GET /api/health` returned `200`.

### Enhancement — Share Monitor & Manifest: Full-Width Landscape Dashboard & Orientation Unlock

- **Unlock PWA / mobile orientation** (`src/app/manifest.js`) — changed `orientation` from `'portrait-primary'` to `'any'` so landscape viewing works on mobile browsers and installed PWAs.
- **Full-width responsive `/share/[token]` layout** (`src/app/share/[token]/page.js`) — replaced `max-w-[980px]` with full-width responsive grids (`grid-cols-2 sm:grid-cols-3 lg:grid-cols-6` KPI cards, `sm:landscape:grid-cols-2 md:grid-cols-3` summary cards, `lg:grid-cols-12` charts + recent requests table), keeping `max-w-3xl` for `UnavailableState`.

# v0.1.8 (2026-12-07)

### Improvement — Runtime Optimization: Auth Guard Caching, Shared `globalThis` State, Lazy Executors & Bounded `wreq-js` Pool

- **Auth guard & server hot-path** (`custom-server.js`, `src/dashboardGuard.js`, `scripts/copy-standalone-assets.mjs`, `src/lib/consoleLogBuffer.js`) — isolated `ensureAuthGuardHooksRegistered()` behind a single-registration `guardHooksRegistered` flag so `getGuardModule()` only clears `guardModulePromise` on load failure without re-registering ESM hooks, added `try/catch` around `decodeURIComponent()` in `toGuardRequest()`, copied `scripts/auth-guard-hooks.mjs` in `copyStandaloneAssets()`, skipped cookie/session lookups when `auth_token` is absent, tightened `canAccessLocalOnlyRoute()` so remote access requires a valid JWT session plus same-host `Origin`, and reduced allocations in `consoleLogBuffer.js` (fast-path `stripAnsi()`, in-place `splice()`, skip queuing when `listenerCount("lines") === 0`).
- **DB caches, shared `globalThis` state & WAL checkpoint tuning** (`src/lib/db/index.js`, `src/lib/db/repos/{settingsRepo,apiKeysRepo,abuseRepo,connectionsRepo,requestDetailsRepo}.js`, `src/lib/db/adapters/{betterSqliteAdapter,nodeSqliteAdapter}.js`, `src/sse/services/{auth,antigravityQuota,circuitBreaker,conversationAffinity}.js`) — added a 5s `globalThis` cache to `getSettings()` (`__xrouterSettingsCache`, `invalidateSettingsCache()`), added a 3s guard cache (`API_KEY_GUARD_CACHE_MAX_SIZE = 500`, `invalidateApiKeyValidationCache()`) for unconstrained API key checks with invalidation across `apiKeysRepo.js`, `abuseRepo.js` (`setKeyAcl`, `deleteKeyAcl`), and `importDb()`, shared caches/mutex/timers/buffers across ESM and Next.js realms via `globalThis` (`connectionsRepo`, `requestDetailsRepo` with `flushTimer?.unref?.()` and single shutdown hook registration, `auth.js`, `antigravityQuota.js`, `circuitBreaker.js`, `conversationAffinity.js`), and switched periodic SQLite WAL checkpoints from `TRUNCATE` (60s) to non-blocking `PASSIVE` (5 min), keeping `TRUNCATE` on close/manual checkpoint.
- **Lazy executor registry & shared `wreq-js` session pool** (`open-sse/index.js`, `open-sse/executors/index.js`, `open-sse/handlers/{chatCore,embeddingsCore,imageGenerationCore,imageProviders/antigravity}.js`, `src/app/api/translator/{send,translate}/route.js`, `src/app/api/usage/[connectionId]/route.js`, `src/shared/services/quotaAutoPing.js`, `open-sse/services/wreqSessionPool.js`, `open-sse/services/{kiloTlsClient,opencodeTlsClient,zcodeTlsClient}.js`, `open-sse/executors/venice.js`) — converted `open-sse/executors/index.js` to lazy dynamic `import()` via `getExecutorAsync()` (keeping sync `getExecutor()` and Vitest preload compatibility) and migrated async handlers/routes; added `open-sse/services/wreqSessionPool.js` (`createWreqSessionPool()`, shared `getWreqModule()`, ref-counted `acquire`/`release`/`retire` leases) and migrated `kiloTlsClient.js`, `opencodeTlsClient.js`, `zcodeTlsClient.js` (`MAX_TLS_SESSIONS = 16`, 3m idle TTL), and `venice.js` (`MAX_TLS_SESSIONS = 16`, 5m idle TTL).
- **Tests** (`tests/unit/runtime-optimization.test.js`, `tests/unit/custom-server-peer-headers.test.js`, `tests/unit/db-concurrent.test.js`, `tests/unit/db-sqlite-vs-lowdb.test.js`) — added unit tests covering runtime optimization caches/pools/lazy executors and updated peer-header/SQLite concurrency assertions.

### Bug Fix — Auth / OIDC: MITM Bypass `GET` Default for Google OIDC Discovery

- **Fix** (`open-sse/utils/proxyFetch.js`, `src/lib/auth/oidc.js`, `tests/unit/oidc-google-discovery.test.js`) — updated `createBypassRequest()` to default to `options.method || "GET"` instead of `"POST"` (matching standard `fetch()` semantics) and explicitly passed `method: "GET"` in `fetchOidcDiscovery()`, preventing Google OIDC discovery failures through MITM bypass.

### Improvement — Auth Guard: Synchronous `module.registerHooks()` (`105ms -> 5ms` per Dynamic Request) (#64)

- **Symptom** — `AuthGuard` loaded `src/dashboardGuard.js` with `@/` aliases via worker-thread `node:module` `module.register()`, forcing a synchronous cross-thread round-trip on every Next.js dynamic module resolution (~144ms CPU / ~105ms median latency on `/api/health` and 404s, vs 1.2ms on static `/_next` assets).
- **Root cause** — worker-thread loader hooks (`makeSyncRequest`) serialized every dynamic resolution across threads on the hot path.
- **Fix** —
  - `custom-server.js`: `getGuardModule()` / `ensureAuthGuardHooksRegistered()` now register in-thread `nodeModule.registerHooks({ resolve: hooks.resolveSync, load: hooks.loadSync })` once per process (Node >= 22.15), falling back to `module.register()` when unavailable or failing.
  - `scripts/auth-guard-hooks.mjs`: extracted shared `aliasResult()`, added `resolveSync()` and `loadSync()` (serving both plain and `;base64` `data:text/javascript` shim URLs), and replaced `createRequire("node-machine-id")` in `NMID_SHIM` with direct `/var/lib/dbus/machine-id` / `/etc/machine-id` reading (plus UUID fallback) to avoid `require(esm)` cycles under synchronous hooks.
- **Verified** — live gateway probes reported in `#64`: `/api/health` `105ms -> 3.8ms` median, `404` `107ms -> 3.1ms`, `/v1/models` `110ms -> 3.8ms`; `/api/keys` and unauthenticated `/v1/models` still return `401`, and streaming completions return `200`.

# v0.1.7 (2026-12-07)

### Improvement — Runtime & Proxy Pools: Low-vCPU Harvester Optimization & Dynamic GC Threshold

- **Adaptive low-vCPU harvester & auto-scan pacing** (`src/lib/network/harvesterUtils.js`, `src/app/api/proxy-pools/harvest/route.js`, `src/app/api/proxy-pools/auto-scan/route.js`) — added `resolveHarvesterRuntimeConfig()` so `<= 1` vCPU containers automatically throttle to `tcpConcurrency = 24`, `maxActiveProbes = 8`, `autoScanBatchSize = 5`, and `batchYieldMs = 20` (vs `120 / 60 / 15 / 10` on `> 2` CPUs, overridable via `HARVEST_*` / `AUTO_SCAN_BATCH_SIZE` envs). Added `computeHarvestCandidateLimit()` (`400..1000` scaled by `target * 40`), `yieldEventLoop()` between batches, and `DEFAULT_MAX_HEALTHY_POOL = 40`.
- **Stream-bounded feed reader (`readBoundedText`)** (`src/lib/network/harvesterUtils.js`) — reads candidate proxy feeds chunk-by-chunk up to `DEFAULT_MAX_FEED_BYTES` (320 KiB) and immediately calls `reader.cancel()` once the byte cap is reached, avoiding buffering multi-megabyte dumps in memory.
- **Heap-aware periodic GC** (`custom-server.js`) — replaced fixed GC threshold with `resolveGcThresholdBytes()` (`Math.min(300 MB, 72% of --max-old-space-size / v8 heap_size_limit)`), preventing excessive GC thrashing or late heap growth in 256–512 MB containers.
- **Unit coverage** (`tests/unit/proxy-harvester-optimization.test.js`) — added tests for bounded stream reads, CPU-based defaults, env overrides, candidate bounds, event-loop yields, and multi-format proxy line parsing.

### Feature — Providers & Dashboard: Upstream Sync (Azure Pools, OAuth Reconnect, Codex Recovery, Capabilities)

- **In-place OAuth Reconnect** (`src/app/(dashboard)/dashboard/providers/[id]/page.js`, `src/app/api/oauth/[provider]/[action]/route.js`, `src/shared/components/OAuthModal.js`, `src/shared/components/EditConnectionModal.js`) — added `Reconnect` action in `EditConnectionModal` and `reconnectConnectionId` handling in `/exchange` & `/poll` (`saveOAuthConnection`) to refresh OAuth tokens in place without losing `id`, `name`, `priority`, `isActive`, or `providerSpecificData` (excluding custom-modal providers including `aws-quick` and `adcode`).
- **Azure deployment pools** (`open-sse/providers/azureDeployment.js`, `open-sse/executors/azure.js`, `src/shared/components/AzureDeploymentPoolFields.js`, `src/app/(dashboard)/dashboard/providers/[id]/AddApiKeyModal.js`, `src/shared/components/EditConnectionModal.js`, `src/app/api/v1/models/route.js`, `src/sse/services/auth.js`) — opt-in `"pool"` deployment routing mode with UI config, `/v1/models` publishing, credential selection filtering, and URL encoding.
- **Codex lock recovery & SSE bootstrap failover** (`src/sse/services/codexQuotaRecovery.js`, `open-sse/executors/codex.js`, `src/app/api/usage/[connectionId]/codex-reset-credits/route.js`, `open-sse/services/usage.js`, `src/sse/services/auth.js`) — clears stale local locks on out-of-band Codex quota resets (`getCodexUsage` probe rate-limited to 1/min with `probeTimes` capped at `MAX_PROBE_ENTRIES = 500`) and buffers up to 16 SSE handshake frames so startup overload triggers multi-account failover cleanly.
- **Models, capabilities & pricing** (`open-sse/providers/capabilities.js`, `open-sse/providers/pricing.js`, `open-sse/providers/registry/nvidia.js`, `open-sse/providers/registry/commandcode.js`, `open-sse/providers/registry/opencode-go.js`, `open-sse/providers/catalogOverride.js`, `src/lib/modelCatalog/sync.js`, `src/lib/db/repos/pricingRepo.js`) — added `GLM-5.4` (1M context, `zai-org/GLM-5.4` in CommandCode + 200K `maxOutput`), `minimaxai/minimax-m3.1-flash` (`openai` `thinkingFormat` on NVIDIA + string-typed schema constraint coercion), OpenCode-Go Jev System One, custom catalog limits, and synced Claude pricing tiers (including 1h cache & `long_context`).
- **Other provider & UI fixes** — Firecrawl v2 scrape migration (`open-sse/handlers/fetch/index.js`), Ollama Cloud unreported limits & NDJSON stream exemption, CodeBuddy single SSE completion (`open-sse/utils/codebuddyStream.js`), Zed PKCS#1 v1.5 decrypt hardening (`open-sse/shared/zedAuth.js`), Kiro `auto` vision/alias/refresh error handling, no-input Claude tool arg `"{}"` close (`open-sse/translator/response/claude-to-openai.js`), SSRF internal search endpoint override (`src/shared/utils/ssrfGuard.js`), browser language persistence (`src/i18n/preference.js`), and `MINIMAX_CODE_RESPONSE_HEADERS_TIMEOUT_MS` + abort-reason connect timeout (`open-sse/executors/base.js`, `open-sse/executors/minimax-code.js`).

### Hardening — Claude & Antigravity: CLI Fingerprint Alignment, 429 Guard & Resource Safety

- **Claude CLI identity & request shaping** (`open-sse/utils/claudeCliVersion.js`, `open-sse/utils/claudeCloaking.js`, `open-sse/providers/shared.js`, `open-sse/providers/registry/claude.js`, `open-sse/executors/default.js`, `open-sse/translator/formats/claude.js`, `open-sse/services/combo.js`, `src/sse/handlers/chat.js`, `src/sse/services/auth.js`) — aligned `CLAUDE_CLI_VERSION = "2.1.337"` & `CLAUDE_CODE_ENTRYPOINT = "cli"`, pinned `device_id`/`account_uuid` per connection (`ensureClaudeAccountIdentity`), sanitized incompatible params (`tool_choice` with thinking, `top_k`, invalid `top_p`), preserved `injectReasoningContent` -> `stripUnsupportedParams` order + non-stream `stream_options` stripping, classified unified 429 reset windows and request-scoped errors, and added bounded `MAX_ACCOUNT_IDENTITY_CACHE = 500` + `body.cancel()` on `!ok` responses.
- **Antigravity selective hardening (Antigravity Shield preserved)** (`open-sse/services/antigravity429Guard.js`, `open-sse/executors/antigravity.js`, `open-sse/executors/base.js`, `open-sse/providers/registry/antigravity.js`, `open-sse/config/appConstants.js`) — ported per-request 429 attempt budget & bounded refusal replay cache (`REFUSAL_MEMORY_MAX_ENTRIES = 500`), SQLite `getGeminiThoughtSignature` restore, native `buildIdeIdentity` labels, `normalizeClaudeToolResultTurns` (`GEMINI_ROLE`), Gemini-4 sampling param strip, HTTP streaming `peekFirstSseEvent` readiness watchdog + `"504": { attempts: 0 }`, and ZCode/Codex/Claude Agent SDK fingerprint rules + empty system part removal — while preserving Antigravity Shield (`antigravityPromptCloak`, `agyCliExecutor`, `antigravityTlsFetch`, `isAntigravityQuotaDrained`) and `"aicode-consumers"` fallback.

### Improvement — RTK Token Saver: Lossless Filters, Normalization & Test Output Compression

- **Lossless pipeline & normalization** (`open-sse/rtk/constants.js`, `open-sse/rtk/autodetect.js`, `open-sse/rtk/index.js`, `open-sse/rtk/filters/buildOutput.js`, `open-sse/rtk/filters/gitStatus.js`, `open-sse/rtk/filters/tree.js`, `open-sse/rtk/filters/dedupLog.js`, `open-sse/rtk/filters/ls.js`) — disabled lossy auto-filters (`git-log`, `git-diff`, `grep`, `read-numbered`, `smart-truncate`), preserved order in `buildOutput`, removed file/line truncation caps, exempted `Read`/`read_file`/`view` outputs, and added `normalizeToolResult()` for ANSI/CR redraw stripping while keeping XRouter RTK extensions (`semanticCache.js`, `pxpipe.js`, `caveman.js`, `antislop.js`, `headroom.js`, `kernel.js`, `ponytail.js`) intact.
- **Test output filters** (`open-sse/rtk/filters/pytest.js`, `open-sse/rtk/filters/goTest.js`, `open-sse/rtk/registry.js`) — added `pytest` and `goTest` filters that collapse passing noise while keeping failure traces and build errors verbatim.

# v0.1.6 (2026-12-05)

### Improvement — Proxy Pools: Datacenter-Grade Feed Mix, Yield Tiers & Bounded Reads

- **Rebuilt `HARVEST_FEEDS` around measured yield** (`src/app/api/proxy-pools/harvest/route.js`) — probed 33 candidate public feeds and kept the 19 that actually return `ip:port` rows. Dropped dead/silent sources (`stormsia`, `vakhov`, `proxyscrape v4`, `proxifly`, `hideip.me`, `proxy-list.download`, `MuRongPIG` 404, `KangProxy` 404, `ALIILPROXY` 404, `hanagai` 404, `yemixzy` 404). Datacenter egress is acceptable for rotation, so raw high-volume dumps now lead instead of residential-only lists.
- **Tiered ordering** — Tier 1 (8 very-high-yield dumps: `ErcinDedeoglu` 65.2k rows, `SevenworksDev` 162k, `databay-labs` 6.9k, `Anonym0usWork1221` 4.5k, `komutan234` 2.7k, `TheSpeedX` 2.1k, `jetkai` 1.8k, `casals-ar` 517k) fills `PRIORITY_FEED_COUNT = 8`; Tier 2 (9 curated medium-yield) and Tier 3 (Geonode JSON with `latency`/`upTime`/`asn` metadata) follow.
- **Bounded feed reads** (`MAX_FEED_BYTES = 400_000`) — the 517k-row `casals-ar` dump is truncated before `split("\n")`, so one oversized feed can no longer stall a cycle or spike RSS. Shuffle-then-slice keeps selection fair across the truncated window.
- **Verified** — all 19 feeds re-probed `HTTP 200` with non-zero `ip:port` counts (2026-12-05); `next lint` clean on the route; no change to probe pipeline (`TCP_CONCURRENCY = 120`, `MAX_ACTIVE_PROBES = 60`), naming, or auto-scan pruning.

# v0.1.5 (2026-12-05)

### Feature — Provider: Kilo Free (`kilo-free` / `kf`) No-Auth Provider, `wreq-js` TLS Layer & Strict Proxy Rotation

- **Dedicated No-Auth provider & catalog filtering** (`open-sse/providers/registry/kilo-free.js`, `open-sse/providers/registry/index.js`, `src/app/api/providers/suggested-models/filters.js`) — separated `kilo-free` (`kf`) from OAuth `kilocode` (`kc`) with 13 verified free chat models (`m?.isFree === true`, excluding auth-gated `pricing: "0"` and tool-only `scaledown/toolcall:free`) and `modelsFetcher` (`type: "kilo-free"`).
- **`wreq-js` TLS impersonation & fail-fast proxy routing** (`open-sse/services/kiloTlsClient.js`, `open-sse/executors/kilo-free.js`, `open-sse/executors/index.js`, `src/sse/services/auth.js`, `open-sse/executors/base.js`) — added `KiloFreeExecutor` + `kiloTlsFetch()` (`chrome_133` BoringSSL TLS, 64-entry LRU `sessionCache`, 12s `PROXY_CONNECT_TIMEOUT_MS`, pull-based stream cleanup on `broken pipe`), enforced `strictProxy` for `kilo-free` `noauth-proxy` connections, skipped redundant same-proxy `502` retries in `BaseExecutor` (`skipSameProxyRetry`), and added bounded tracking (`MAX_TRACKED_POOLS = 500`) to quarantine and auto-prune MITM (`CERTIFICATE_VERIFY_FAILED`), repeated `403` (`>= 2`), and repeated `502` (`>= 3`) proxies.
- **Bug fixes & branding** (`open-sse/utils/proxyFetch.js`, `src/sse/handlers/chat.js`, `public/providers/kilo-free.svg`, `src/shared/utils/providerIcon.js`, `src/shared/components/ProviderIcon.js`, `src/app/(dashboard)/dashboard/providers/[id]/page.js`) — defined `isTlsCertError()` in `proxyFetch.js` for `isStaleSocketError()`, stopped `499` client-abort cascade loops in `chat.js`, and added the `KiloLogo` SVG from `kilo.ai` with dark-mode inversion.
- **Background live-probe validation & context window priority** (`src/shared/services/freeCatalogSync.js`, `src/app/api/providers/suggested-models/route.js`, `src/shared/constants/models.js`, `src/app/api/models/route.js`, `src/app/api/v1/models/route.js`) — sequentially probes uncached `noAuth` chat models (`freeCatalogProbe`, 12h `2xx` / 6h `400-404` TTL), and prioritizes registry/live `contextLength` (`256k`–`1048k`) over capability fallbacks.

### Improvement — Proxy Pools: Harvester Sliding Pipeline, Auto-Scan Pruning & Naming

- **Expanded feeds & sliding worker pool** (`src/app/api/proxy-pools/harvest/route.js`, `src/lib/network/proxyTest.js`) — expanded `HARVEST_FEEDS` to 20 HTTP sources (including Geonode JSON), prioritized the top 8 fresh feeds (`PRIORITY_FEED_COUNT = 8`), replaced batch-blocking chunks with a sliding `TCP_CONCURRENCY = 120` + `MAX_ACTIVE_PROBES = 60` pipeline, added atomic `reservedCount` and `socket.destroy()` cleanup, updated naming to `XRouter-Proxy-<ip>_<port>-[<REG>]`, and cancelled unconsumed `407`/error bodies in `testProxyUrl()`.
- **Auto-scan dead pruning & live UI refresh** (`src/app/api/proxy-pools/auto-scan/route.js`, `src/app/(dashboard)/dashboard/proxy-pools/page.js`) — pruned unbound `isActive === false` / `testStatus === "dead"` entries immediately in `executeAutoScanCycle()`, and auto-refreshed `/dashboard/proxy-pools` when harvester `lastAdded` increments or finishes.
- **Verified** — `npx next build` (Turbopack) + `node scripts/copy-standalone-assets.mjs` (exit 0), `GET /dashboard/proxy-pools` (`200`), `GET /dashboard/providers/kilo-free` (`200`), `GET /providers/kilo-free.svg` (`200`), `GET /v1/models` (`13` `kf/*`, `0` `kc/*`), and `POST /v1/chat/completions` (`kf/baidu/ernie-5.5-flash-preview:free` → `HTTP 200`).

### Bug Fix — Images: `[400] You uploaded an unsupported image` on JetBrains

- **Symptom** — `jetbrains/gpt-6-luna` rejected any turn carrying a non-png/jpeg/gif/webp image: `[400]: You uploaded an unsupported image. Please make sure your image has of one the following formats: ['png', 'jpeg', 'gif', 'webp'].` A base64 payload declared as `application/octet-stream` failed differently: `[400]: Invalid MIME type. Only image types are supported.`
- **Root cause** — nothing normalized image encodings before dispatch. Clients happily send AVIF/TIFF/BMP/HEIC, or base64 with a wrong/absent MIME header (`application/octet-stream`, `image/svg+xml` on PNG bytes). The JetBrains executor is a plain OpenAI-compatible pass-through, so those bytes reached an upstream with a hard four-type allowlist.
- **Fix** — new `open-sse/translator/concerns/imageFormat.js`: `normalizeImageFormats(body, sourceFormat, targetFormat, provider)` re-encodes every image outside the allowlist into PNG (when the source has alpha) or JPEG q88 via `sharp`, and corrects a lying MIME header when the magic bytes already match an accepted type. Remote URLs are pulled in through the existing SSRF-guarded `fetchImageAsBase64` so the real MIME is verified instead of trusting the upstream's own fetch. Handles OpenAI (`image_url`), Responses (`input_image`), Claude (`base64`/`url` sources) and Gemini (`inlineData`) shapes. Gated to `STRICT_IMAGE_PROVIDERS = { jetbrains }`, per-image fail-open, wired into `open-sse/handlers/chatCore.js` right after the remote-image prefetch.
- **Verified** — unit probe on 6 encodings: `avif`/`tiff` → JPEG, `png-as-octet-stream`/`png-as-svg` → PNG, already-valid `png`/`webp` untouched, non-strict provider untouched, Claude-shape AVIF → JPEG. `next build` exit 0, `xrouter.service` restarted. Live on `jetbrains/gpt-6-luna` via `POST /v1/chat/completions`: png, jpeg, webp, **avif**, **tiff**, **octet-stream(PNG bytes)** → all **HTTP 200** (previously avif/tiff/octet 400). Claude-format `POST /v1/messages` with an AVIF block → **HTTP 200**.

### Hardening — Images: still `[400] unsupported image` when the payload itself is bad

- **Symptom** — after the re-encode fix, some turns still died with `[400] You uploaded an unsupported image` (or `Invalid base64 image_url`). Reproduced with three shapes on `jetbrains/gpt-6-luna` via `POST /v1/responses`: junk bytes labelled `image/png`, `image/heic` with fake PNG bytes, and an empty `data:image/png;base64,`.
- **Root cause** — two holes in `imageFormat.js`:
  1. the MIME used for the allowlist check was `sniffMime(buf) || declared`, so garbage labelled `image/png` passed the check untouched and the upstream rejected it;
  2. a payload that could not be re-encoded (empty, malformed data URI, unreadable bytes, >size cap) was left as-is instead of being dropped, so one broken screenshot failed the whole turn.
- **Fix** — bytes are now the only source of truth: `sniffMime()` null ⇒ never treated as valid, always re-encoded, and on failure the part is replaced with a text note (`[image omitted: unsupported image data]`) instead of being forwarded. Malformed `data:` URIs (empty payload / missing comma) are dropped outright, and the re-encode cap is a separate 40 MB (`REENCODE_MAX_BYTES`) so large inline screenshots are still converted. Added `describeImages(body, sourceFormat)` and a `MODALITY` debug line (`found` / declared MIME / byte length / real magic) for journal-only diagnosis.
- **Verified** — `POST /v1/responses` on `jetbrains/gpt-6-luna`: junk-bytes-png → **200**, heic-labelled garbage → **200**, empty base64 → **200**, valid 64×64 png + jpeg → **200**, text-only → **200**. Full regression on `POST /v1/chat/completions`: png / jpeg / webp / avif / tiff / octet-stream(PNG bytes) / svg-mime-on-PNG → all **200**; Claude-shape AVIF via `POST /v1/messages` → **200**. `next build` exit 0, `xrouter.service` active.

### Bug Fix — Translator: `[400] Invalid MIME type. Only image types are supported.`

- **Symptom** — single-message `openai-responses→openai` request to `jetbrains/gpt-6-luna` failed in ~1.7s with `[400]: Invalid MIME type. Only image types are supported.`
- **Root cause** — the `input_image` mapper forwarded `image_url || file_id || ""` as the Chat Completions `image_url.url` verbatim. Codex/Responses clients that upload an image by reference send only a `file_id` (`file-abc123`), or a `blob:`/`sandbox:` ref, sometimes with `image_url` as an `{ url }` object. A non-URL string lands in the upstream MIME parser, which reports an unsupported MIME type instead of a bad URL. A `data:` URL whose media type is not `image/*` (e.g. an attached PDF) hits the same 400.
- **Fix** — `open-sse/translator/request/openai-responses.js`: new `normalizeImageUrl()` resolves string / `{ url }` / `file_id` refs, and `isUsableImageUrl()` only forwards `http(s)://` or `data:image/<subtype>;base64,` URLs. Anything else becomes a text part `[image omitted: unresolved reference]`, so the turn degrades gracefully instead of failing the whole request.
- **Verified** — translator probe (`/tmp/probe_mime.mjs`, 7 shapes): bare `file_id`, `blob:` ref and `data:application/pdf` → omitted text; `data:image/png` and `{ image_url: { url } }` HTTPS → passed through untouched. `next build` exit 0, `xrouter.service` active, live `POST /v1/responses` on `jetbrains/gpt-6-luna` with the exact `file_id`-only payload → **HTTP 200**, reply `Gambarnya tidak terlihat di sini.` (1.75s).

### Bug Fix — Translator: `role:'tool'` Rejected After Nameless/Hosted Calls or Pruned `function_call` Items

- **Symptom** — `jetbrains/gpt-6-luna` turned every tool continuation into `[400]: Invalid parameter: messages with role 'tool' must be a response to a preceeding message with 'tool_calls'.` — surfaced ~15s in, only after a turn that had issued tools.
- **Root cause** — two paths in `open-sse/translator/request/openai-responses.js` produced an assistant message without usable `tool_calls`, and tool results were emitted unconditionally:
  - a Responses item that is a hosted/nameless call (`name` empty — Codex `request_user_input`, `web_search`, `image_generation`) creates the buffered assistant shell, then `continue`s before pushing any tool_call, leaving `tool_calls: []`;
  - a `function_call_output` whose parent `function_call` was pruned by client-side compaction still became a bare `role:"tool"` message.
  Both shapes are invalid for strict chat-completions validators, which require every `role:"tool"` message to answer an id advertised in the immediately preceding assistant `tool_calls`.
- **Fix** — `open-sse/translator/request/openai-responses.js`:
  - new `flushAssistant()`: the buffered assistant turn is only pushed when it carries at least one real tool_call; an empty `tool_calls` shell is dropped (or the key deleted when the turn still has content), so no phantom parent is emitted.
  - new `repairOrphanToolResults()`: walks the assembled messages, tracks the live tool_call ids per assistant turn, and flattens any unmatched `role:"tool"` entry into a `user` message (`Tool output (<call_id>): …`) instead of dropping the data — the conversation keeps working after compaction instead of 400-ing.
- **Verified** — translator probe (`/tmp/probe_tool.mjs`, 4 shapes: nameless call, valid pair, orphan output, two-calls-one-output): `VIOLATIONS: none` in all, valid `assistant(1) → tool` ordering preserved. `next build` exit 0, `xrouter.service` active on `:20129`, live `POST /v1/responses` on `jetbrains/gpt-6-luna` → **HTTP 200** for both the orphan/nameless payload (answer `Merah`) and the normal tool round-trip (`200`, 1.25s).

### Bug Fix — Share Monitor: Scope Usage History & Latency by `lastResetAt`

- **Symptom** — after an API key's usage was reset (`lastResetAt`), `/share/[token]` continued aggregating historical `usageHistory` and `requestDetails` latency entries from before the reset.
- **Root cause** — `collect()` in `src/app/share/[token]/page.js` queried `usageHistory` and `requestDetails` filtered only by `apiKey` without checking `keyRow.lastResetAt`.
- **Fix** — `src/app/share/[token]/page.js`: parsed `keyRow.lastResetAt` into `resetAt` ISO timestamp and added `AND timestamp >= ?` to all `usageHistory` and `requestDetails` latency queries when `resetAt` is present.

### Bug Fix — Share Monitor: Block `/share/[token]` When API Key Is Disabled

- **Symptom** — a `/share/[token]` link remained accessible and continued serving usage metrics even after its underlying API key was disabled (`isActive = false`) in the dashboard.
- **Root cause** — `SharePage` in `src/app/share/[token]/page.js` only validated `getShareToken(token)` and fetched `getApiKeyById(share.apiKeyId)` without checking `!key || !key.isActive`.
- **Fix** — `src/app/share/[token]/page.js`: extracted `UnavailableState`, returned `"Link unavailable"` when `!key`, and blocked access with `"Apikey is disabled"` before `collect()` / `touchShareToken()` when `!key.isActive`.
- **Verified** — `npx next build` + `node scripts/copy-standalone-assets.mjs` (exit 0, 161/161 static pages).

### Feature — Share Monitor: Token Quota & Rate Limit Counter

- **Added Token Quota section on `/share/[token]`** (`src/app/share/[token]/page.js`) — displays `usedTokens` against configured `tokenLimit` with remaining tokens, percentage used, progress bar (`bg-danger` at `>= 95%`), reset interval (`resetInterval`), and configured `rpmLimit` / `tpmLimit` when set. Keys without a cap (`tokenLimit <= 0`) show `usedTokens` with `unlimited`.
- **Verified** — `npx next build` (Turbopack) + `node scripts/copy-standalone-assets.mjs` (exit 0, 161/161 static pages).

### Bug Fix — Auth: Enforce Provider Prefix in `allowedModels` Gate & `/v1/models` Listing

- **Symptom** — a key restricted to a provider-qualified model (e.g. `fp/deepseek-v4.1-flash`) also exposed and admitted models from other providers sharing the same bare model name (e.g. `other/deepseek-v4.1-flash`) in both `GET /v1/models` and `validateApiKey()`.
- **Root cause** — `matchesAllowedModels()` in `src/lib/db/repos/allowedModels.js` stripped the `provider/` prefix (`reqBare` / `allowedBare`) before comparing, so any matching bare model name bypassed provider-prefix scoping.
- **Fix** — `src/lib/db/repos/allowedModels.js`: removed `reqBare` / `allowedBare` prefix stripping from `matchesAllowedModels()` so exact, `prefix*`, and `*suffix` patterns match against the full model string (including provider prefix) case-insensitively, aligning with `buildAllowedModelsSql()`.
- **Verified** — `allowedModelsSqlSelfCheck.mjs` (11/11), `allowedModelsReconcileSelfCheck.mjs` (15/15), prefix probe (`fp/deepseek-v4.1-flash`, `fp/*`, `*/deepseek-v4.1-flash`), and `npx next build` + `copy-standalone-assets.mjs` (exit 0).

### Bug Fix — Translator: Responses-only params leaked into Chat Completions → `[400] Unknown parameter: 'text'`

- **Symptom** — every turn from a Responses-API client (Codex / Droid / Grok CLI) against a strict upstream died with `[400] Unknown parameter: 'text'.` — seen repeatedly on `jetbrains/gpt-6-luna` (`FMT: openai-responses→openai`, `STREAM`, `2 MSG` and `6 MSG · 3 TOOL`, tiap `THINK:medium/low`). Refresh token sukses, error identik, jadi bukan kredensial.
- **Root cause** — `open-sse/translator/request/openai-responses.js` hanya membuang `input`, `instructions`, `include`, `prompt_cache_key`, `store`, `reasoning`, `client_metadata`, `max_output_tokens`. Field Responses-only `text` (`{"format":{"type":"text"},"verbosity":"medium"}`), `truncation`, dan `previous_response_id` lolos mentah ke body upstream. `open-sse/executors/jetbrains.js` punya daftar buang sendiri (`top_p`, `logprobs`, `stop`, `modalities`, `audio`, `metadata`) tapi juga tidak memuat ketiganya. JetBrains (dan validator ketat lain: Groq, Mistral, Cerebras) menolak key tak dikenal, bukan mengabaikannya.
- **Fix** —
  - `open-sse/translator/request/openai-responses.js`: envelope `text` di-salvage dulu — `format.type === "json_schema"` dipetakan ke `response_format.json_schema` (name + schema + strict), `json_object` ke `response_format: {type:"json_object"}` — lalu key-nya dibuang. Ikut dibuang: `truncation`, `previous_response_id`, `conversation`, `background`, `max_tool_calls`, `context_management`, `prompt`.
  - `open-sse/executors/jetbrains.js`: sabuk pengaman lapis dua — `text`, `truncation`, `previous_response_id` dihapus juga di executor, buat jalur yang tidak lewat translator.
- **Verified** — probe `translateRequest` + `JetBrainsExecutor`: payload akhir bersih (`ILLEGAL: none`), `text` hilang, `json_schema` tetap ke-map ke `response_format`. `next build` exit 0, `xrouter.service` restart, lalu live smoke lewat `POST /v1/responses` pada `jetbrains/gpt-6-luna`: stream teks `200 PONG` (in 22 / out 5 token) dan stream tool-call `200` (`function_call` → `shell` + `function_call_arguments.delta` terbentuk normal), dengan `text` + `truncation` + `previous_response_id` tetap dikirim klien. `vitest` 19/19 pass di suite responses.

### Feature — Provider: GPT.me (keyless Luna / Terra) (#58)

- **New provider `gptme`** (aliases `gm`, `gpt-me`, `gptme-web`) — the gpt.me web chat answers anonymous callers, so this is a `free`/`noAuth` provider with no cookie, bearer or client signature to manage. Sourced from `https://gpt.me/assets/chat/{chat,core,tool}.js`.
- **Wire format** — `POST https://gpt.me/api/chat {"model","role","messages"}`. The system prompt is a top-level `role` string (the server prepends its own product prompt), so system/developer messages are folded into `role` and `messages` carries only the user/assistant transcript. Images pass through as `image_url` parts.
- **Models** — `gpt-6-luna` (1M) and `gpt-6-1-terra` (1M, thinking). `gpt-6-sol` is advertised on the site but answers `403 model_locked` to the web chat, so it is refused with a clear 403 instead of burning a request.
- **Allowance handling** — 5 messages per egress IP per UTC day, +5 once via `POST ?unlock=1`, then `429 {"error":{"code":"limit"}}`. The executor unlocks the bonus once and retries the same turn; a per-minute `{"error":{"code":"rate"}}` is reported as a retryable 429. Per-IP capacity means rotation belongs to the proxy pool (`gptme` in provider strategies).
- **Tool calling** — no native function calling upstream, so `tools`/`tool_choice` are rendered into the `role` text and the reply's fenced `tool_call` block is parsed back into standard `tool_calls` via `webCookieToolBridge.js` (buffered per turn, so a call is never half-emitted).
- **Verified** — `tests/unit/gptme-provider.test.js` (16 cases: registry/catalogue wiring, alias routing, payload flattening, SSE filtering, tool bridging, unlock retry, locked model) and opt-in live smoke `tests/unit/gptme-live.smoke.test.js` against the real endpoint through a proxy (`200`, text + tool call).

### Bug Fix — Routing: Hold Billing-Exhausted (`402`) Connections Out of Rotation (#57)

- **Symptom** — `402` billing/credit-exhausted errors are a whole-account condition, yet connections kept getting re-selected under other models and hitting `402` repeatedly.
- **Root cause** — `open-sse/config/errorConfig.js` gave `402` only the short 2-minute `long` cooldown, and `src/sse/services/auth.js` (`markAccountUnavailable`) locked only the single model that returned `402` instead of the entire connection.
- **Fix** —
  - `open-sse/config/errorConfig.js`: added `COOLDOWN.billing` (`24h`) and applied it to the `402` rule.
  - `src/sse/services/auth.js`: `markAccountUnavailable()` now sets `modelLock___all` (account-wide lock) on `402`. Self-healing is preserved: the first successful call (`clearAccountError`) clears the account-wide lock and resets the connection to active once credits are refilled.

### Bug Fix — API / Cerebras: Sanitize Unsupported Image Parts & Repair Pruned Tool Sequences (#56)

- **Symptom** — Cerebras returned `400 invalid_multimodal_input` when any message contained an unsupported image MIME type (e.g. `image/gif`), and `400 wrong_api_format` when RTK context pruning cut history at an orphan `role: "tool"` message without its preceding `tool_calls` assistant turn.
- **Root cause** — `default.js` passed all `image_url` data URIs verbatim regardless of provider format support, and `rtk/contextPruning.js` sliced message tails without repairing broken `tool_calls`/`tool` pairs.
- **Fix** —
  - `open-sse/providers/registry/cerebras.js`: declared `quirks.imageFormats = ["png", "jpeg", "jpg", "webp"]` and `quirks.strictToolSequence = true`.
  - `open-sse/executors/default.js`: added `sanitizeImageParts()` to replace unsupported data-URI image parts with a short text note (no-op for string content or providers without the quirk), and enforced `strictToolSequence`.
  - `open-sse/utils/toolSequence.js` & `open-sse/rtk/contextPruning.js`: added idempotent `repairToolSequence()` to convert orphan `tool` messages into `user` turns and synthesize missing tool results for unanswered `tool_calls` across both `messages` and `responses` inputs.

### Bug Fix — Auth: entitlement 403 treated as an expired token → 5-12s hang before "provider failed after retries"

- **Symptom** — any request to a model the account is not entitled to (e.g. freepi `kimi-k3.1-pro`, `gpt-6.2-astra`, `gemini-4-neon`, `uncensored-1.2`) hung 5-12s and then returned `provider failed after retries`, indistinguishable from an upstream outage. Measured in the live log: 5023ms, 11339ms, 12125ms, 12907ms for four consecutive 403s.
- **Root cause** — `open-sse/handlers/chatCore.js` treated every `401`/`403` as an auth failure and ran `refreshWithRetry(..., 3)`. Entitlement answers (`model_requires_credits`, `insufficient_quota`, `image_input_not_allowed`, `ads_required`, `permission`, `quota`, `credit`, `billing`, `policy`) carry the same `403` status, so three refresh attempts ran against a perfectly valid token and the real error only surfaced after they failed.
- **Fix** — `open-sse/handlers/chatCore.js`: a `403` is now peeked via `isNonAuthForbidden()` (cloned body, 256 KB cap) before the refresh path. Entitlement/policy `403`s skip the refresh and pass the upstream error through immediately; `401`s and genuine auth `403`s keep refreshing as before. Fail-open: an unreadable body falls back to the previous behaviour.
- **Verified** — post-deploy, same key: `fp/kimi-k3.1-pro` `403` in 1.10s (was 11.34s), `fp/uncensored-1.2` `403` in 1.39s (was 12.91s), `fp/deepseek-v4.1-flash` `200` 2.59s, `fp/particle` and `fp/glm-5.3-flash` `200`, 110k-token + 20-tool stream `200` in 3.85s, zero `refresh failed` lines after restart.

# v0.1.4 (2026-12-03)

### Bug Fix — Streaming: `createDsmlScrubber()` stripped trailing `\n` from SSE frames

- **Symptom** — streaming requests (e.g. `fp/glm-5.3-flash` in Arena / OpenAI SSE clients) appeared `empty` (`in 0 out 0 total 0`) even though the server logged `HTTP 200` with generated tokens (`OUT 86`).
- **Root cause** — `createDsmlScrubber()` in `open-sse/utils/dsmlToolCalls.js` split each chunk on `\n`, popped the trailing `""` from single-frame chunks (`"data: {...}\n"`), and rejoined with `.join("\n")`, which dropped the trailing newline. All SSE frames arrived concatenated on one line (`data: {...}data: {...}data: [DONE]`), causing line-based SSE parsers to fail `JSON.parse` silently.
- **Fix** —
  - `open-sse/utils/dsmlToolCalls.js`: updated `createDsmlScrubber()` to slice strictly at `lastIndexOf("\n")`, preserve trailing newlines on complete frames, hold incomplete lines in `lineCarry` until `\n` or `flush()`, and isolate `contentCarry` from raw SSE framing.
  - `tests/unit/dsml-scrubber.test.js`: added unit tests covering per-frame `\n` preservation, split-chunk buffering, and DSML markup scrubbing.
- **Verified** — `node --test tests/unit/dsml-scrubber.test.js` (3/3 pass), `npx next build` + `copy-standalone-assets.mjs`, and live `POST /v1/chat/completions` stream on `fp/glm-5.3-flash` (`200`, 42 SSE lines, non-empty `content` + `usage`).

### Bug Fix — Deploy: standalone build ships without `open-sse/rtk` → AuthGuard fail-closed 503

- **Symptom** — a build that compiled cleanly answered `503` on every route after the swap. The first deploy of this release failed this way and was rolled back to `01b46a8`.
- **Root cause** — `src/lib/db/repos/promptInjectionRepo.js` imports the repo-local engine by alias (`open-sse/rtk/refusalShield.js`, plus dynamic `await import("open-sse/rtk/kernelPrompt.js")`). Next file-tracing only follows what webpack resolved, so those files never landed in `.next/standalone/open-sse/`. `AuthGuard` loads the prompt-injection repo at startup, threw `ERR_MODULE_NOT_FOUND`, failed closed, and the gateway went dark while the build itself reported success.
- **Fix** —
  - `next.config.mjs`: added `outputFileTracingIncludes` (`./open-sse/**/*`, `./src/lib/db/**/*`) so the alias-imported engine source is pinned into the standalone trace.
  - `scripts/copy-standalone-assets.mjs`: copies the full `open-sse` source tree into standalone (skipping `node_modules`/`.old`/`.cache`) instead of a single hand-picked file, so new dynamic imports can never silently break a deploy again.
  - `scripts/safe-deploy.sh`: the chat smoke test now probes `${XR_PORT:-20129}` instead of hardcoded `20128` (the 9Router port) — the old probe could read another service's `200` while this build was serving `503`s.
  - `scripts/safe-deploy.sh`: the smoke key now falls back to any active key in the live DB when `/root/.hermes/cache/scratch/freepi_key` is absent — a missing key file used to downgrade every deploy to `skipping chat smoke test`, which is how the 503 shipped in the first place.
- **Verified** — post-deploy: `systemctl is-active xrouter` = active, `/api/health` = `200`, `standalone/open-sse/rtk/*` present, live `POST /v1/chat/completions` on `fp/deepseek-v4.1-flash` returned `200` with content `OK` (non-stream).

### Chore — Provider list: drop `autoclaw`

- Removed the unused `autoclaw` provider connection (and its 419 `usageHistory` rows) from the live DB; no `autoclaw` code exists in the tree, so nothing shipped. Rollback copy: `/opt/xrouter-data/db/data.sqlite.bak-autoclaw-*`.

### Bug Fix — FreePI / DeepSeek: DSML tool-call markup leaking into assistant text

- **Symptom** — `fp/deepseek-v4.1-flash` (and other DeepSeek-family models behind FreePI) sometimes emitted raw internal tool-call markup such as `<|DSML|tool_calls>` / `<|DSML|invoke name="get_weather">` inside `content`. The client then rendered protocol tags as visible text. This only happened when the model decided to call a tool but the request carried **no tool schema**, so the markup had nothing to bind to and spilled into prose. Requests that did send `tools` were unaffected (the bridge already parsed those into real `tool_calls`).
- **Root cause** — `open-sse/utils/dsmlToolCalls.js` only exported a parser used when the caller wanted tool calls; there was no path that cleaned markup out of ordinary assistant text, and the streaming pipeline never saw a scrubber.
- **Fix** —
  - `open-sse/utils/dsmlToolCalls.js`: added `stripDsmlMarkup()` (drops `<|DSML|…>` / leftover `invoke`/`parameter`/`tool_calls` tags, collapses leftover blank lines, fail-open when the text holds no markup) and `createDsmlScrubber()` (SSE transform that rewrites `delta.content` / `message.content`, holds back a partial `<` opening marker across chunk boundaries so a tag split mid-frame never reaches the client, cheap no-op on frames without markup).
  - `open-sse/handlers/chatCore/streamingHandler.js`: pipe every chat stream through the DSML scrubber (before the guardrail masker).
  - `open-sse/handlers/chatCore/nonStreamingHandler.js`: strip leaked markup from `message.content` on the JSON path.
  - `open-sse/executors/freepi.js`: import the helpers so the FreePI executor keeps them in the same module graph.
- **Verified** — live probes against `fp/deepseek-v4.1-flash` (stream + non-stream, with and without tools): no `DSML` tags in raw SSE or assembled content; ordinary prompts (`2+2`, Tokyo weather without tools) return clean prose; service `active`, `/v1/models` still lists the full catalogue.

# v0.1.3 (2026-12-02)

### Bug Fix — FreePI Image-Lock Isolation, Guardrails Hook & Vault Unseal Logging

- **FreePI image handling & reasoning budget floor** (`open-sse/config/errorConfig.js`, `open-sse/executors/freepi.js`) — changed `image_input_not_allowed` to request-scoped (no cooldown, no account lock), replaced image parts with short markers on vision-less FreePI accounts instead of failing turns on `403`, and added configurable `FREEPI_MIN_MAX_TOKENS` output clamping (`1024` default) so reasoning models do not exhaust the budget with empty content.
- **Shared guardrails pipeline, prompt-injection matching & vault diagnostics** (`open-sse/guardrails/{detectors,engine,sseMasker}.js`, `open-sse/rtk/refusalShield.js`, `open-sse/handlers/chatCore/{streaming,nonStreaming}Handler.js`, `src/app/api/guardrails/route.js`, `src/lib/guardrails/{hook,resolver,store}.js`, `src/lib/db/repos/promptInjectionRepo.js`, `src/lib/vault/credentialVault.js`, `src/sse/handlers/chat.js`) — added shared streaming/non-streaming post-response guardrail hooks and `/api/guardrails`, decoupled target vs. condition matching in prompt-injection rules, and added `vault.key` / `VAULT_MASTER_KEY` resolution with explicit unseal-failure reason logging.

### Bug Fix — Docker Runtime: Copy `jose` and `bcryptjs` into Standalone Image

- **Symptom** — containers built from `Dockerfile` started `custom-server.js` but returned HTTP `503 {"error":"Auth guard unavailable"}` with `[AuthGuard] load failed: Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'jose' imported from /app/src/lib/auth/dashboardSession.js`.
- **Root cause** — Next.js standalone output tracing omitted `jose` and `bcryptjs` required at runtime by the ESM AuthGuard hook (`scripts/auth-guard-hooks.mjs`).
- **Fix** — `Dockerfile`: added `COPY --from=builder` rules for `node_modules/jose` and `node_modules/bcryptjs` into the final runtime stage.
- **Verified by** — Northflank Docker build (`kaniko`) and live HTTP probes (`GET /` → `307 /dashboard`, `GET /v1/models` → `401`).

### Enhancement — UI: Provider Cards, Sidebar Layout & Dark Theme Surfaces (#50 + Local Polish)

- **UI Polish (#50)** —
  - `src/app/(dashboard)/dashboard/providers/page.js`, `src/app/globals.css`, `src/shared/components/*`: polished provider card spacing/heights (`min-h-[110px]`), refined off-state toggle visibility, unified corner radius scale across components, enlarged sidebar text, and improved dark/ember surface contrast.
  - `next.config.mjs`: updated dev watcher ignore pattern to `.next[^/]*` and moved dev indicator to bottom-right so sidebar footer controls remain clickable.
- **Provider Card Active Indicator Restoration** —
  - `src/app/(dashboard)/dashboard/providers/page.js`: restored the `2px` top accent hairline & glow following the active theme palette (`bg-primary` / `var(--color-primary)`) on active `ProviderCard`s (`!allDisabled && (connected > 0 || isNoAuth)`) and kept the enable/disable `Toggle` switch always visible.

### Bug Fix — CredentialVault: Portable DB Backup/Restore, Auto-Quarantine & Summary Logging

- **Symptom** — restoring a DB backup onto another machine or after an OS/container rebuild triggered repeated `[CredentialVault] Failed to unseal credential: Unsupported state or unable to authenticate data` errors and left broken connections active.
- **Root cause** — `exportDb()` exported raw `enc:v1:...` ciphertexts bound to the source machine's `machineIdSync()`, `importDb()` / `importDbProgressive()` wrote them without re-sealing or checking decryptability, and `unsealCredential()` logged on every read without quarantining unrecoverable connections.
- **Fix** —
  - `src/lib/vault/credentialVault.js`: added `tryUnsealCredential(stored, options)` with `{ silent }` support and deduplicated error logging (`failedUnsealLogCache`).
  - `src/lib/db/repos/connectionsRepo.js`: consolidated lazy credential getters via `defineLazyCredentialField()`; on unseal failure, persists `isActive = 0`, `needsReauth = true`, and `testStatus = "needs_reauth"` to SQLite, invalidates router snapshot, and emits a single batched summary warning.
  - `src/lib/db/index.js`: unseals `providerConnections` credentials in `exportDb()`, re-seals plaintext credentials for the target machine in `importDb()` / `importDbProgressive()`, and marks unrecoverable foreign `enc:v1:...` rows as `needs_reauth`.

### Bug Fix — Database Import: Preserve Poll Token & Prevent Mid-Import 401 "Invalid password"

- **Symptom** — importing a DB backup with a valid password showed an `"Invalid password"` error notification even though the import succeeded in the background.
- **Root cause** — `POST /api/settings/database/jobs` omitted `pollToken` from its `202` response (causing the dashboard to fall back to `x-9r-password` polling while `importDbProgressive()` overwrote `settings`), and `importJobs.js` cleared `pollTokenHash = null` before `configureTelegramBackup()` and `status = "done"`.
- **Fix** —
  - `src/app/api/settings/database/jobs/route.js`: included `pollToken: job.pollToken` in the `202` JSON response.
  - `src/lib/db/importJobs.js`, `src/app/api/settings/database/jobs/[jobId]/route.js`, `src/app/api/settings/database/route.js`, `src/app/(dashboard)/dashboard/profile/page.js`: retained `pollTokenHash` for the job TTL and surfaced `unrecoverableConnections` / `warning` in import responses and dashboard status.
- **Verified by** — `tests/unit/credential-vault.test.js` (7/7 passed), `tests/unit/import-job-poll-token.test.js` (5/5 passed), and Next.js Turbopack production build.

# v0.1.2 (2026-12-01)

### Bug Fix — Dashboard Chat: Add `/api/dashboard/chat/completions` Route

- **Symptom** — sending messages from `/dashboard/basic-chat` failed because `/api/dashboard/chat/completions` did not exist.
- **Fix** —
  - `src/app/api/dashboard/chat/completions/route.js`: added authenticated dashboard completions bridge forwarding to `handleChat` with `{ dashboardSession: true }`; rejects unauthenticated and `apikey`-scoped sessions (`401`).
  - `src/sse/handlers/chat.js`: bypasses `requireApiKey` only when invoked internally with `options.dashboardSession`.
- **Verified by** — `tests/unit/dashboard-chat-route.test.js` (6/6 passed) and unauthenticated HTTP probe (`401 Unauthorized`).

### Enhancement — Custom Provider Catalogs, Prefix Guard & Cookie Tool Calling

- **Fix** —
  - `src/lib/compatibleProviderModels.js` & `src/app/api/usage/available-models/route.js`: unified OpenAI/Anthropic-compatible `/models` discovery and exposed live custom provider catalogs in Usage Analytics.
  - `src/shared/utils/providerPrefix.js`, `src/app/api/provider-nodes/route.js`, `src/app/api/provider-nodes/[id]/route.js`: prevented custom node prefixes from colliding with reserved built-in provider IDs/aliases while preserving SSRF and dead-route guards.
  - `open-sse/providers/registry/deepseek-web.js` & `gemini-web.js`: routed web-cookie transport through canonical `"openai"` format for tool-calling support (`tests/unit/web-cookie-tool-calling.test.js` 8/8 passed).
  - `src/lib/auth/permissionPaths.js`: allowed `manageApiKeys` sessions read-only access to `/api/providers`, `/api/provider-nodes`, and `/api/providers/[id]/models` (`permissionPathsSelfCheck.mjs` passed).
  - `src/app/(dashboard)/dashboard/providers/components/AddCompatibleModal.js`: removed duplicate `submitError` state declaration.

# v0.1.1 (2026-11-30)

### Refactor — OpenCode Free: Align Provider Registry & Backend Executor with 9router Decolua & Preserve Dynamic Green FREE Badges

- **Symptom** — navigating to `/dashboard/providers/opencode` rendered an empty connection state instead of the no-auth proxy card, and test requests suffered from 429/502 errors due to non-canonical `/inference/openai/v1` endpoint paths and unmetered model deviations in the local registry.
- **Root cause** — root-level `category: "free"` and `noAuth: true` had been omitted from the provider registry in XRouter, causing `FREE_PROVIDERS["opencode"]` to evaluate to undefined; the backend executor had deviated from the official Zen v1 API endpoints; and the live model catalog had lost its upstream `https://opencode.ai/zen/v1/models` alignment.
- **Fix** —
  - `open-sse/providers/registry/opencode.js`: restored 9router Decolua upstream baseline (`category: "free"`, `noAuth: true`, `x-opencode-client: "desktop"`, `reasoningInject: { scope: "all" }`, and `modelsFetcher: https://opencode.ai/zen/v1/models`).
  - `open-sse/executors/opencode.js`: reverted backend executor to canonical `/inference/v1/` routing (`responses`, `messages`, `chat/completions`) with clean session management and exported helper utilities (`hasValidOpencodeVersion`, `generateRequestId`, `translateSessionId`, `generateSessionId`).
  - `src/app/(dashboard)/dashboard/providers/[id]/page.js`: enhanced dynamic `isFree` badge calculation so custom models ending with `-free` (e.g. `oc/beam-free`) and models on `isFreeNoAuth` providers reliably trigger the green `FREE` badge on `ModelRow.js`.
- **Verified by** — Next.js Turbopack production build (`cmd.exe /c npx next build`), standalone asset synchronization (`node scripts/copy-standalone-assets.mjs`), clean daemon launch, and live HTTP API verification.

# v0.1.1 (2026-11-29)

### Bug Fix — Deploy: Post-Deploy Chat Path Smoke Test and Failure Rollback Guard (#47)

- **Symptom** — a build could succeed cleanly with exit code 0 yet fail at runtime if a renamed or unexported reference slipped through (e.g., `ReferenceError: callerFingerprint is not defined`, serving HTTP 500 on every completion request until manual rollback).
- **Root cause** — compilation checks did not exercise the live runtime HTTP request path post-restart.
- **Fix** — `scripts/safe-deploy.sh`:
  - Added an automated post-restart smoke test using `XR_SMOKE_KEY_FILE` (default `/root/.hermes/cache/scratch/freepi_key`).
  - Sends a live completion request to `http://127.0.0.1:20128/api/v1/chat/completions`.
  - If the response is not HTTP 200, the deploy script immediately aborts loudly and prints the rollback command.
- **Verified by** — live deployment verification and simulated non-200 failure rollback triggers.

### Bug Fix — FreePI: Multi-Thread Caller Sticky Identification & Persistent Pinning (#46)

- **Symptom** — the initial fallback sticky mechanism remembered only a single account per caller API key, causing concurrent sessions (e.g. two Codex windows sharing an API key) to fight over the same account. Furthermore, rewritten keys were not persisted, forcing every compaction turn to re-evaluate.
- **Root cause** — 1-to-1 key-to-account mapping without session hash differentiation and absence of persistent DB pins for rewritten keys.
- **Fix** — `open-sse/services/callerSticky.js` & `src/sse/services/auth.js`:
  - Created dedicated `callerSticky` module tracking up to 4 concurrent threads per caller API key, identified by the hash of the last served message.
  - Only reuses an account if message hashes match or if the caller has exactly one active thread.
  - Automatically writes the database affinity pin for rewritten keys upon resolution, ensuring thread stickiness survives server restarts.
  - Exported `callerFingerprint` from `callerSticky.js` to eliminate runtime reference errors.
- **Verified by** — 12 unit tests covering thread matching, compaction with single thread, multi-thread isolation, array-style message history, and fingerprint stability.

### Bug Fix — Deploy: NVM & Local NPM Resolution Under Non-Login Shells (#45)

- **Symptom** — running deployments via background nohup or non-interactive shells failed with `./scripts/safe-deploy.sh: line 13: npm: command not found` before modifying any files.
- **Root cause** — non-login shells did not source user profile files, leaving NVM binary paths absent from `PATH`.
- **Fix** — `scripts/safe-deploy.sh`: explicitly resolves and sources NVM environment paths and local Node/npm binaries.
- **Verified by** — headless deployment script execution in non-login environments.

### Bug Fix — FreePI: Thread Retention Across Client Compaction and Rewrite (#44)

- **Symptom** — when client agents (e.g. Codex) compact long conversations, the initial user message is replaced by a summary and synthetic environment blocks are re-rendered. As a result, `deriveConversationKey` generated a completely new key, missing the existing affinity pin and falling through to least-loaded routing onto a different account, triggering the upstream 403/200 policy violation.
- **Root cause** — key derivation included unstable prelude blocks and system instructions that mutated across compaction turns.
- **Fix** —
  - `open-sse/services/conversationAffinity.js`: excluded system prompts and synthetic environment prelude blocks (`<environment_context>`, `<user_instructions>`, `<permissions>`, `<repo_state>`) from conversation key hashing.
  - Retained fallback account stickiness by remembering the last-serving account ID for active API keys to absorb compaction pin misses.
- **Verified by** — multi-turn live testing with mutated system prompt and summarized history maintaining account continuity (`8d81ada0`) with 200 OK responses in 2.16s.

### Chore — Deploy: Zero-Downtime Staging Dist Build (`.next-new`) (#42)

- **Symptom** — during production builds, Next.js wrote directly into `.next` while the server was actively serving traffic, resulting in transient `500 InvariantError: The client reference manifest for route "/dashboard/console-log" does not exist` errors during the 2-minute build window.
- **Root cause** — in-place Turbopack compilation overwriting active runtime manifests.
- **Fix** — `scripts/safe-deploy.sh`: compiles into `.next-new` (staging dist via `NEXT_DIST_DIR`), validates `BUILD_ID` and standalone directory integrity, then atomically swaps `.next-new` into `.next` before daemon restart.
- **Verified by** — zero InvariantErrors observed during build cycles and successful atomic rollback capability.

### Bug Fix — FreePI: Reasoning-Aware Stream Peek & Upstream Inactivity Timeout Guard (#43)

- **Symptom** — the stream peek mechanism stalled on reasoning-first models (like `particle`), waiting for text content until up to 8 KB of reasoning tokens buffered (increasing TTFB to 1.29s). Furthermore, `reader.read()` lacked a timeout, causing requests to hang indefinitely if upstream sent initial HTTP headers and then stopped sending data.
- **Root cause** — peek condition only checked text delta instead of any delta, and absence of an initial socket read deadline.
- **Fix** — `open-sse/executors/freepi.js`:
  - Updated peek to immediately unblock on any non-empty delta (including `reasoning_content`), dropping TTFB from 1.29s to 0.79s.
  - Armed the stream peek read with a 15-second timeout, falling back gracefully to the replay pump if upstream stalls.
- **Verified by** — TTFB latency benchmarks and stream reader timeout unit assertions.

# v0.1.1 (2026-11-28)

### Bug Fix — FreePI: Intercept In-Stream Policy Refusal ("This conversation belongs to another free-pi account") in 200 Responses (#40)

- **Symptom** — when a conversation belonged to another account, upstream did not only return HTTP 403; it also returned HTTP 200 with the policy warning (`"This conversation belongs to another free-pi account. Sharing or rotating accounts isn't allowed..."`) as plain assistant reply text. Streaming clients rendered this as model output and repeated it every turn, while the gateway treated it as a successful turn (`status: 200`, usage `ok`), bypassing the account fallback path.
- **Root cause** — upstream returned policy rejections as a 200 OK stream payload instead of an HTTP-level error status code.
- **Fix** — `open-sse/executors/freepi.js`:
  - Implemented an initial stream peek (bounded at 8 KB, stopping as soon as non-policy content arrives).
  - If the account mismatch sentence is detected, intercepts the stream and synthesizes the standard FreePI 403 error recognized by the gateway fallback mechanism (`retryOther: true`, no cooldown, no account lock).
- **Verified by** — unit tests verifying detection logic, byte-exact replay of valid streams, and propagation into the retry pipeline.

### Feature — FreePI: Upstream Catalog Synchronization (Three New Models) (#39)

- **Overview** — synchronized the static registry with `https://api.freepi.ai/client-version` which introduced three new models.
- **Details** — added `deepseek-v4.1-flash-abliterated`, `inkling-2-mini`, and `ultra-ultra-fast-credits` to `open-sse/providers/registry/freepi.js`, allowing requests for these models to route through the gateway instead of being rejected pre-flight.
- **Verified by** — provider registry validation and catalog tests.

### Bug Fix — JetBrains Executor: `content: null` Round-Trips and Unsupported-Parameter 400s

- **Symptom** — coding agents pointed at `jetbrains/gpt-6-luna` died on the second turn of every tool loop with `[400]: Invalid value for 'content': expected a string, got null.` OpenCode additionally failed on its very first request with `Unsupported parameter: 'top_p'`, `Unsupported value: 'temperature' does not support 0.2 with this model`, and `Unsupported parameter: 'stop'`.
- **Root cause** — the upstream `api.jetbrains.ai` OpenAI surface validates message and parameter schema far more strictly than OpenAI itself, while agent clients (T3 Code, OpenCode, any OpenAI-compatible harness) legitimately emit `assistant.content: null` alongside `tool_calls`, `role: "tool"` messages with `content: null`, and their own default sampling parameters. The executor passed the body through untouched, so a single null field — semantically identical to an empty string — killed an otherwise valid turn and burned a fallback cycle.
- **Fix** — `open-sse/executors/jetbrains.js` (`transformRequest`):
  - Every message `content` is normalised to a real string before the request leaves the router: `null`/`undefined` → `""`, missing key → `""`, non-string scalars coerced, and array content rebuilt by dropping null parts and replacing `{type: "text", text: null}` with `""`. `tool_calls`, `tool_call_id` and role ordering are left exactly as the client sent them.
  - Parameters verified unsupported on this model are stripped instead of forwarded: `top_p`, `stop`, `logprobs`, `top_logprobs`, `modalities`, `audio`.
  - `temperature` is dropped unless it is exactly the only accepted value (`1`); `metadata` is dropped unless `store === true`; `parallel_tool_calls` is dropped when the request carries no tools.
  - Existing behaviour kept intact: `max_tokens` → `max_completion_tokens` with the 4096 floor, `stream_options.include_usage: true` on streaming, `reasoning_effort: "none"` when tools are present, and the 922K input ceiling guard.
- **Verified by** — live probes against `http://127.0.0.1:20128` on `jetbrains/gpt-6-luna` after `next build` + service restart: OpenAI null-content tool round-trip **200**, assistant `content` key omitted **200**, OpenCode-style parameter bundle (`temperature 0.2` + `top_p` + `stop` + `metadata` + `parallel_tool_calls`) **200**, `parallel_tool_calls` without tools **200**, streaming null-content tool round-trip **200**, Anthropic `/v1/messages` `tool_use`/`tool_result` with `content: null` **200**, and a full loop returning `finish_reason: "stop"` with the tool's answer as final text. Pre-patch baseline reproduced the upstream 400 for the same payloads.

### Feature — JetBrains AI (Grazie) Provider & `gpt-6-luna` (1.05M Context)

- **Overview** — Integrated JetBrains AI (Grazie / Junie) as a first-class provider in XRouter under alias `jb` (also accepting `jetbrains`, `grazie`, `junie`), providing access to `gpt-6-luna` with a 1.05M token total context window and 922K tokens input capacity.
- **Authentication & OAuth PKCE** —
  - `src/lib/oauth/constants/oauth.js` & `src/lib/oauth/providers/jetbrains.js`: Implemented OAuth 2.0 PKCE flow (`client_id: "junie-cli"`, scope `offline_access openid jb-authn-service`).
  - Upstream redirect whitelist enforces loopback on port `62345` with path `/`. Added dedicated proxy lifecycle handlers `startJetbrainsProxy` / `stopJetbrainsProxy` in `src/lib/oauth/utils/server.js`, routed via `/api/oauth/jetbrains/start-proxy` and polled in `OAuthModal.js`.
  - Automated `postExchange` flow exchanges user ID token for Grazie-Lite license (`GZL`) and JWT at `https://api.jetbrains.ai/auth/jetbrains-jwt/license/obtain/grazie-lite`.
  - Added instant dual-channel callback dispatch (`BroadcastChannel("oauth_callback")`, `window.opener.postMessage`, `localStorage`) via `renderJetbrainsSuccessPage` and handled `status: "done"` in `OAuthModal.js` to ensure the modal closes with zero latency when the popup completes.
  - Sits on `globalThis.__jetbrainsOAuthRuntime` with 10-minute session TTL pruning to avoid memory accumulation from abandoned auth attempts.
  - Registered `stopJetbrainsProxy` in `route.js` on `action === "stop-proxy"` for immediate socket cleanup upon modal cancellation.
- **Runtime & Execution (`open-sse`)** —
  - `open-sse/providers/registry/jetbrains.js`: Registered `jetbrains` provider with model `gpt-6-luna` (`category: "oauth"`, `hasOAuth: true`, `hasFree: true`).
  - `open-sse/executors/jetbrains.js`: `JetBrainsExecutor` with transport to `https://api.jetbrains.ai/user/v5/llm/openai/v1/chat/completions`.
  - Normalizes `max_tokens` into `max_completion_tokens` (minimum 4096 floor to safeguard reasoning token budgets).
  - Injects `stream_options.include_usage: true` when streaming.
  - Injects required headers: `Grazie-Agent`, `X-Forced-License-Free: "2"`, and `Grazie-Authenticate-JWT`.
  - Pre-flight context guard enforces the 922,000 input tokens ceiling (~5.2M characters) and immediately returns a non-penalizing `400 invalid_request_error` without triggering connection backoff or locking.
  - Empty stream resolution: Injects `reasoning_effort: "none"` on requests with tools to satisfy upstream JetBrains constraints against concurrent tool-use and active reasoning, and updated `hasValuableContent` in `streamHelpers.js` to safeguard usage SSE chunks.
- **Quota & Usage** —
  - `open-sse/services/usage/jetbrains.js`: Implemented `getJetBrainsUsage` query pipeline reading local daily token metrics (`usageDaily` and `usageHistory`) by connection ID, eliminating the "Usage API not implemented for jetbrains" error and updating live in `/dashboard/quota`.
  - Added official Junie green SVG and PNG logos (`public/providers/jetbrains.svg`, `jetbrains.png`) integrated into `ProviderLimitCard.js` and `providerIcon.js`.
- **Token Refresh & Hardening** —
  - `open-sse/services/tokenRefresh/providers.js`: Implemented `refreshJetBrainsToken` with automatic Grazie JWT renewal.
  - Armed all refresh and token-exchange fetch calls with `signal: AbortSignal.timeout(15000)` to guard against hung sockets, promise retention in `dedupRefresh`, lock deadlocks, and background scheduler stalls.
  - `src/app/api/providers/[id]/test/testUtils.js`: Added `jetbrains` to `OAUTH_TEST_CONFIG` supporting one-click connection tests in the UI.
- **Verified by** Next.js Turbopack build, asset replication, and live API completion tests on `http://localhost:20128/api/v1/chat/completions` (both non-streaming and streaming SSE chunks with tools).

# v0.1.1 (2026-11-27)

### Bug Fix — Providers UI: Prevent Removed Upstream Models From Keeping Stale `FREE` Badges

- **Symptom** — after FreePI dropped `deepseek-v4-flash` from `https://api.freepi.ai/client-version` (reducing its live unlimited models from 4 to 3), XRouter still displayed `FREE` badges on 4 FreePI models in both the provider detail page and the model selector modal.
- **Root cause** — `dashboard/providers/[id]/page.js` and `ModelSelectModal.js` only overrode `isFree` when a matching entry existed in the live suggested catalog (`liveModel !== undefined`); when an upstream model was removed altogether rather than flipped to `free: false`, the lookup returned `undefined` and fell back to the static registry flag (`isFree: true` in `open-sse/providers/registry/freepi.js`).
- **Fix** —
  - `src/app/(dashboard)/dashboard/providers/[id]/page.js`: when `suggestedModels` loads cleanly (`!suggestedModelsError && suggestedModels.length > 0`), any built-in model missing from the live list resolves `isFree` to `false` instead of falling back to `model.isFree`.
  - `src/shared/components/ModelSelectModal.js`: when `freeCatalogModels[providerId]` has live entries and a hardcoded model is absent (`live === undefined`), explicitly resets `h.isFree = false`.
- **Verified by** Next.js Turbopack production build (`npx next build` + `node scripts/copy-standalone-assets.mjs`) and live runtime check on port `20128`.

### Bug Fix — Antigravity: Competing-Client System Fingerprints, 90s googleapis Keep-Alive, IDE 2.34.0

- **Symptom** — generations against Antigravity return a bare `429 RESOURCE_EXHAUSTED` ("Quota Exhausted") within a few turns whenever the client system prompt carries Claude Code / Codex CLI harness text, and turns spaced more than ~4s apart pay a fresh TCP+TLS handshake (~100–200 ms) on every request.
- **Root cause** — the backend fingerprints the `systemInstruction` text of competing agent harnesses (`You are Claude Code…`, `You are a coding agent running in the Codex CLI…`, the dual-use security-tools paragraph, the "pasted into the message by the user" warning) and treats a match as an unentitled client. Separately, `resolveKeepAliveTimeouts()` applied the 4s default to every host, tearing down Google Frontend sockets that HTTP/1.1 keeps open for minutes.
- **Fix** —
  - `open-sse/config/appConstants.js`: five new `ANTIGRAVITY_PROMPT_REWRITES` rules (case-insensitive regex) that reword those harness phrases into neutral text instead of deleting lines, plus the official 2.34.0 `ANTIGRAVITY_DEFAULT_SYSTEM` identity (`Antigravity Agent`, `<USER_REQUEST>` framing).
  - `open-sse/executors/antigravity.js`: applies the rewrite table to every `systemInstruction.parts` entry during `transformRequest()`; parts that end up empty are dropped and the whole `systemInstruction` is removed when nothing is left.
  - `open-sse/config/runtimeConfig.js`: `GOOGLE_KEEPALIVE_TIMEOUT_MS = 90_000` plus `isGoogleApisHost()`; `resolveKeepAliveTimeouts(targetUrl)` now returns 90s for `*.googleapis.com` (matching the Antigravity Go `IdleConnTimeout`) and the previous 4s everywhere else, with `FETCH_KEEPALIVE_TIMEOUT_MS` still overriding both.
  - `open-sse/utils/proxyFetch.js`: `getDirectDispatcher(insecure, targetUrl)` threads the request URL into keep-alive resolution, so the dispatcher cache key includes the resolved timeout.
  - `open-sse/translator/request/openai-to-gemini.js`: the `developer` role is treated as system, and multiple system messages accumulate into `systemInstruction.parts` instead of overwriting each other.
  - `open-sse/providers/shared.js` and `src/mitm/antigravityIdeVersion.js`: spoofed IDE version 2.33.0 → **2.34.0** (user-agent `antigravity/hub/2.34.0 darwin/arm64`), so the MITM metadata rewrite and the runtime headers cannot disagree.
- **Verified by** `tests/unit/antigravity-prompt-rejection.test.js` (rewrite table plus empty-part pruning) and `tests/unit/antigravity-billing-header-rewrite.test.js` (IDE version bump); both green across 9 changed files.

### Bug Fix — FreePI: Upstream Client-Version Gate (`426`) and Self-Healing Header

- **Symptom** — every FreePI request began failing with `426 upgrade_required: your free-pi-cli 0.6.25 is below the required minimum (0.6.28)`. The whole pool went dark while the accounts and tokens were still healthy.
- **Root cause** — `open-sse/executors/freepi.js` hardcoded `CLI_VERSION = "0.6.25"` into `x-client-version`; the upstream raised its minimum to 0.6.28 (also the current npm `latest`), and a hardcoded literal cannot be lifted without a redeploy.
- **Fix** —
  - `open-sse/executors/freepi.js`: the version is now mutable (`cliVersion`, default `0.6.28`) and overridable with `FREEPI_CLI_VERSION` (upper case — the first cut camel-cased it and the override was dead, now guarded by a test). Exports `getFreePiCliVersion()` and `parseRequiredCliVersion()`.
  - A `426` no longer fails the request: `parseRequiredCliVersion()` reads the minimum out of the body, `compareVersions()` lifts the header when the required version is newer, and the call retries once — the next upstream bump heals itself without a deploy.
  - `open-sse/providers/registry/freepi.js` and `src/app/api/providers/[id]/test/testUtils.js` each carried their own `0.6.25` copy; both now share `FREEPI_CLI_VERSION || "0.6.28"`, so connection tests stop reporting dead accounts for a version the executor had already fixed.
- **Verified by** `tests/unit/freepi-provider.test.js` (426 body parsing, header lift, override spelling) plus a live check: three `fp/particle` completions and one `fp/deepseek-v4.1-flash` request returned 200 with content, and the journal has no `426` since the deploy.

### Performance — Connection Touch Throttling (`lastUsedAt` Write Churn)

- **Symptom** — every routed request opened a SQLite transaction; measured end to end at 72.6 KB and 64 write syscalls per request once WAL churn was included, which is pure overhead on the hottest path of the gateway.
- **Root cause** — `updateProviderConnection` persisted `lastUsedAt` on every request in the strategy branch **and** in the cache-affinity branch (the path a warm conversation actually takes). Least-loaded routing reads live queue depth, so `lastUsedAt` is telemetry, not routing input.
- **Fix** — `src/sse/services/auth.js`: `touchConnection()` now throttles to one write per connection per `XR_CONNECTION_TOUCH_MS` (default 5000 ms, `0` disables throttling) and fires it fire-and-forget so the request path never waits. Round-robin deliberately keeps its per-request write because `consecutiveUseCount` is routing input. `perf(auth)` follow-up (`01e9fe51`) routes the cache-affinity branch through the same `touchConnection()` — it skips the `consecutiveUseCount` bump, since recency ordering only needs `lastUsedAt`.
- **Verified by** `tests/unit/freepi-provider.test.js` (round-robin still counts, throttled path stops writing every turn).

### Bug Fix — FreePI: Reasoning-Only Turns on a Small Output Budget

- **Symptom** — 69 of 296 live requests (23%) returned `finish_reason=length` with an empty message and no content.
- **Root cause** — particle always emits `reasoning_content` before any content, so a small `max_tokens` is consumed entirely by reasoning and the turn ends with nothing to show. Reproduced and bounded: `max_tokens` 30 and 60 produce empty replies, 120 is fine.
- **Fix** — `open-sse/executors/freepi.js`: `FREEPI_MIN_MAX_TOKENS` (default 256, `0` disables) with `clampFreePiMaxTokens(body)` raises a too-small budget inside `transformRequest()` and logs the caller's original value — `[FREEPI] raised max_tokens 30 → 256 (reasoning would have consumed the budget)`. A floor is used instead of a retry: detecting an empty stream means buffering the whole response before replying, and a retry would double upstream usage on 23% of traffic.
- **Verified by** the reproduction matrix (30/60/120) and the added assertions in `tests/unit/freepi-provider.test.js`.

### Bug Fix — FreePI: Mid-Thread Account Rotation (`403 belongs to another free-pi account`)

- **Symptom** — the next turn in a pinned thread failed with `403 This conversation belongs to another free-pi account. Sharing or rotating accounts isn't allowed; use one account per person.`, and the dashboard offered a round-robin strategy for a provider that pins conversations by design.
- **Root cause** — three independent routes into rotation: the dashboard exposed round-robin for FreePI, a stored or API-written round-robin was honoured by the strategy branch, and the mid-conversation rotation guard failed the turn outright instead of walking to the account that owns the thread.
- **Fix** —
  - Dashboard (`dashboard/providers/[id]/page.js`, `providers/components/ConnectionsCard.js`): round-robin is no longer offered for FreePI (slot-aware/least-loaded is shown instead) and a stored round-robin renders as least-loaded so the select never blanks.
  - `src/sse/services/auth.js`: a stored round-robin is absorbed for FreePI and resolved by queue depth, with a single warning per process instead of silently rewriting the operator's config.
  - `open-sse/config/errorConfig.js`: the pin error becomes `{ provider: "freepi", text: "belongs to another free-pi account", cooldownMs: 0, lock: false, retryOther: true }` — fall back, cool nothing down, lock nothing; `accountFallback.js`, `streamingHandler.js`, `chat.js` and `conversationAffinity.js` propagate `retryOther` so other request-scoped FreePI refusals keep their normal handling.
- **Verified by** `tests/unit/freepi-provider.test.js` — 48 passing, including the error rule (retryable, no cooldown, no account lock) and the strategy override.

# v0.1.1 (2026-11-25)

### Features & Hardening — FreePI Arena Multi-Model Parallel Streaming & Watchdog

- **Model-Isolated Conversation Affinity**:
  - `src/sse/services/conversationAffinity.js`: Injected `${targetModel}\0` prefix into the conversation affinity anchor hash (`deriveConversationKey`).
  - Previously, concurrent turns with the same prompt text/system instruction (such as parallel multi-model benchmarking in the Arena dashboard) derived identical affinity keys, causing different models to compete for the same FreePI account slot and triggering concurrency stalls or timeouts.
  - Adding the model identifier ensures distinct conversation keys and allows parallel multi-model dispatch across accounts.
- **Dynamic Single-Turn Slot Bypass**:
  - `src/sse/services/auth.js`: Added single-turn affinity release when a FreePI account slot is busy.
  - Single-turn requests (no assistant history or explicit session ID) no longer stick rigidly to a busy account slot. If the assigned account is currently executing a stream (`!pressure.idle`), affinity is cleared and routing dynamically selects an idle account slot.
- **Stream Inactivity Watchdog & Abort Listener**:
  - `open-sse/executors/freepi.js`: Added a 60-second inactivity watchdog (`STREAM_INACTIVITY_TIMEOUT_MS = 60_000`) and client abort signal listener in `wrapStreamWithQueueLock`.
  - Automatically releases the account queue lock if upstream stops emitting chunks for 60s or if the client disconnects, preventing permanently locked account slots from stranded streams.
  - Exported compatibility helper functions: `isFreePiSlotAvailable`, `getFreePiQueueStats`, and `evictFreePiSlot`.
- **Chat Parameter Safety**:
  - `src/sse/handlers/chat.js` & `src/sse/services/auth.js`: Forwarded `body` in `options` to `getProviderCredentials` and safely defaulted `const body = options?.body || null;` to fix `ReferenceError: body is not defined`.
- **Regression Suite**:
  - Added `tests/unit/freepi-parallel-stream.test.js` validating multi-model concurrent streaming, watchdog timeout eviction, and slot-aware fallback routing (10/10 PASS).

### Features & UI — FreePI Pool Metrics, Strategy Selector & Slot Reservation

- **Provider Pool Telemetry & Metrics API**:
  - `open-sse/executors/freepi.js` & `src/app/api/providers/freepi/stats/route.js`: Added real-time metric counters (`getFreePiMetrics()`) tracking total requests, queue overflows/timeouts, upstream 429s, auth failures, ad impression cycles, and handshakes.
  - Exposed via authenticated `GET /api/providers/freepi/stats` joining server telemetry with database account records.
- **Provider Dashboard UI & Strategy Selector**:
  - Added account pool status indicators (`idle`, `busy`, `rate_limited`, `needs_reauth`) and queue count meters to the FreePI provider management page.
  - Added interactive dispatch strategy selector: `fill-first`, `round-robin`, and `least-loaded` (slot-aware).
  - The standalone pool card added in this wave was reverted again (`5958462e`, 141 lines across `dashboard/providers/[id]/page.js` and `ProvidersCard` siblings) — queue and account telemetry now stays in the connection list plus `GET /api/providers/freepi/stats`; only the strategy selector ships.
- **Selection-Time Slot Reservation**:
  - Implemented `reserveFreePiSlot(token, ttlMs = 5000)` to mark accounts as reserved during connection selection, preventing race conditions where multiple parallel requests pick the same idle account before dispatch.
- **Tunable Post-Stream Settling Delay**:
  - Introduced `FREEPI_SETTLING_DELAY_MS` (clamped 0–2000ms, default 500ms) allowing operators to tune socket reset margin and boost per-account throughput by up to 40% at 200ms.

### Documentation — Setup Wizard URL

- Fixed repository clone URL in `README.md` install command from `x-router` to `xrouter`.

# v0.1.1 (2026-11-24)

### Bug Fix — Mistral Strict Chat Schema & Reasoning Effort Clamping

- **api.mistral.ai validates request bodies with `extra="forbid"`**, rejecting foreign fields with HTTP 422 `extra_forbidden` (e.g. `body.thinking` and `body.messages[i].assistant.reasoning_content`).
- `open-sse/translator/thinkingUnified.js` & `open-sse/registry/mistral.js`:
  - Added `"mistral"` thinking format: suppresses `thinking` objects and rewrites reasoning requests into top-level `reasoning_effort` clamped to the target model's advertised level set (`low|medium|high` or `none|low|high|xhigh`).
  - Models without reasoning capabilities send no reasoning parameters, matching official API expectations.
- `open-sse/executors/default.js`:
  - Reordered request transformation to run `stripUnsupportedParams` *after* `injectReasoningContent`. This ensures provider-level field stripping rules take precedence over model-level placeholder rules, resolving both Mistral 422 errors and Groq 400 errors on multi-turn reasoning conversations.
- Added regression test suite `tests/unit/mistral-strict-schema.test.js`.

### Bug Fix — FreePI GitHub Device-Flow Error Surfacing & Account Deduplication

- **Device Flow Error Surfacing**:
  - `src/lib/oauth/providers/freepi.js` & `src/app/api/oauth/freepi/poll/route.js`: Mapped upstream error responses (`403 consent_required`, `404 not_found`, `429 rate_limited`) to standard OAuth error fields.
  - Eliminated the 15-minute silent polling hang when consent failed or device codes expired, failing fast with descriptive user messages.
  - Added bounded timeouts for `/auth/github/device` (10s) and `/auth/consent` (6s), with proper handling of server `retry_after` back-off headers up to 60s.
- **Account Identity Deduplication**:
  - Resolved account identity hierarchically across `/auth/token`, retried `/me/stats` (2 attempts), and `/me` fallback.
  - Prevents empty email fields from creating duplicate database rows for the same account on re-login, avoiding split single-concurrency queue limits.

### Features & Performance — FreePI Slot-Aware Routing & Resource Hygiene

- **Bounded Process Memory & Token Key Hashing**:
  - Replaced raw ~477-byte token strings with 22-character SHA-256 hashes (`tokenKey`) as keys in process-lifetime maps (`sessionMap`, `lastImpressionMap`, `launchHandshakeMap`, `tokenQueues`), preventing credentials from appearing in heap dumps and drastically reducing memory overhead.
  - Added a 5-minute unreferenced background sweep dropping sessions idle for >6 hours, expired impressions, and empty queues. Capped all maps at 500 entries with oldest-first eviction.
- **Admission Control & Honest Health Checks**:
  - Replaced failing `/me/stats` health probes with real 1-token output verification.
  - Queue admission rejections (`QUEUE_OVERFLOW` and `QUEUE_TIMEOUT` after 120s) now return 429 without arming account cooldowns or locking models, enabling immediate failover to alternative accounts.
- **Slot-Aware Account Dispatch**:
  - Introduced `least-loaded` dispatch strategy selecting the account with the lowest queue depth.

### Bug Fix — Antigravity Prompt Guard False-Positive on Plain Requests

- **A bare `RESOURCE_EXHAUSTED` (generic 429 message with no details) was unconditionally mapped to `HTTP 400` with `ANTIGRAVITY_PROMPT_REJECTED_MESSAGE`**, claiming the system prompt carried third-party agent fingerprints, even when the request carried no `systemInstruction` at all (such as model test pings from the dashboard or basic user turns).
- `open-sse/executors/antigravityPromptGuard.js`: `isAntigravityPromptRejection(status, bodyText, hasSystemInstruction)` now returns `false` if `hasSystemInstruction` is `false`.
- `open-sse/executors/antigravity.js`: Track `this._hasSystemInstruction` during `transformRequest()` and verify `hasSystemInstruction` in `parseError()` and `computeRetryDelay()`. Plain requests without system instructions preserve true upstream rate-limit / quota status (`429: Resource has been exhausted (e.g. check quota)`), eliminating misleading error banners.
- Unit tests in `tests/unit/antigravity-prompt-rejection.test.js` updated and passing.

### Refactor — OpenCode Daemon Deprecation & Proxy Pool Routing

- Removed the obsolete "Use Local Service Daemon" toggle and state from `src/shared/components/NoAuthProxyCard.js`.
- Cleaned up daemon bridge handling and fallback formatting from `open-sse/executors/opencode.js` and `src/sse/services/auth.js`.
- Requests for OpenCode now cleanly route through native proxy pool endpoints with automatic rotation and failover.

### Features & Parity — Decolua Core Integrations & Network Hardening

- **AWS Quick & SigV4 Protocol**: Added `open-sse/config/awsConstants.js` and hardened SSE backpressure, frame budget planning, and pool cleanup.
- **Kiro Protocol Adapter**: Added `open-sse/utils/kiroCreateResponse.js` and enhanced conversation state translation and model normalization for Kiro `/v1/responses`.
- **Gemini Long Decode**: Added `open-sse/utils/geminiLongDecode.js` supporting multi-hop REST chunked decoding over Cloud Code and Gemini REST endpoints.
- **ProxyFetch & Network Resilience**: Enhanced proxy-aware fetch handling in `open-sse/utils/proxyFetch.js` with improved timeout and socket pooling.
- **MITM Identity Normalization**: Aligned `src/mitm/antigravityIdeVersion.js` with upstream 9router standards for chat generation endpoints.

# v0.1.0 (2026-11-22)

### Bug Fix — Antigravity 403 `USER_PROJECT_DENIED` From a Quota-Project Header It Should Never Send

- **Every consumer Antigravity account was answering `403 USER_PROJECT_DENIED` out of `v1internal:generateContent`** — `"Caller does not have required permission to use project aicode-consumers. Grant the caller the roles/serviceusage.serviceUsageConsumer role"`. The call then tripped the breaker (`cooldown=45s`), parked the connection for 120s and locked `modelLock_<model>`, so the model read as *all accounts locked* while the token itself was perfectly fresh.
- Cause was one header, not the credentials: `open-sse/executors/antigravity.js` sent `x-goog-user-project: aicode-consumers` on every request. `aicode-consumers` is Antigravity's **internal consumer identifier** (it still belongs in the request body as `project`) and not a Cloud project the caller can spend against, so Google IAM read the header as a quota-billing delegation and denied it.
- `buildHeaders` now emits `x-goog-user-project` **only when a real, provisioned GCP project is present** — non-empty, not `aicode-consumers`, not a legacy fake pid (`useful-spark-a1b2c` and friends). Consumer requests go out with no quota-project header at all, which lets Google bill against the project bound to the OAuth token, exactly like the IDE does. The body's `project` field is unchanged.
- **Regression suite** `tests/unit/antigravity-shield-protections.test.js` +2 cases: header absent for missing / canonical / legacy-fake project ids, and still forwarded verbatim for an authentic GCP project. 12/12 PASS on `node --test`.
- Live after rebuild + `systemctl restart xrouter`: `ag/gemini-3.8-flash-high` completed `200` (TTFT 1600ms, IN 84571, OUT 49) and the journal has **zero** `USER_PROJECT_DENIED` / `permission or project error (403)` lines since the restart.

### Bug Fix — Antigravity 429 That Is a Prompt Refusal, Not Quota

- **A bare `RESOURCE_EXHAUSTED` (generic message, no `details`) from Antigravity is a refusal of the request body, not a quota signal.** It repeats for the same body on every attempt while real quota errors carry `quotaResetTimeStamp` / `RetryInfo`. Until now that response armed a 2-minute account cooldown, locked `modelLock_<model>`, and surfaced as `503 … use another provider`, so a chat whose system prompt carried known third-party agent text could never succeed no matter how much quota was left.
- New `open-sse/executors/antigravityPromptGuard.js`:
  - `isAntigravityPromptRejection(status, bodyText)` — true only for a 429 whose body is the bare message with no `details`; real quota 429s and non-429s are untouched.
  - `moveSystemInstructionToContents(body)` — moves `systemInstruction` parts into the front of the first user turn. Antigravity fingerprints `systemInstruction` only, so the same text sent in a user turn passes; this converts a new, unlisted fingerprint into one extra round trip instead of a permanent failure.
  - `readBodyOnce(response)` — shares a single body read between the retry hook, the rejection check and `parseError`, including `proxyAwareFetch`'s DNS-bypass responses that have no `clone()` and drain on `text()`.
  - `ANTIGRAVITY_PROMPT_REJECTED_MESSAGE` — the explanation shown when even the moved retry is refused.
- `open-sse/executors/antigravity.js`: after the direct HTTP dispatch, one retry with the moved body when the response is a prompt rejection (image models skipped — they never send `systemInstruction`); `parseError` reports a prompt rejection as a **400** with no `resetsAtMs`, so no cooldown is armed and combos advance instead of hammering a healthy account; `computeRetryDelay` vetoes retries for the bare body since the same body is refused identically.
- `open-sse/config/appConstants.js`: `ANTIGRAVITY_PROMPT_REWRITES` now rewords instead of deleting — the Hermes identity/`Be direct` lines, `skill_view(name='hermes-agent')` and the docs URL are preserved; adds the `Claude Code` identity lines, `x-anthropic-billing-header`, the `pasted_content` sentence, the dual-use security sentence, the OpenClaw identity and the `opencode` rename. Deleting the line also deleted identifiers the model was supposed to receive.
- **Regression suite** `tests/unit/antigravity-prompt-rejection.test.js` (18 cases): classifier matrix, drained-body single read, system→user move, retry veto for the bare body with backoff still applied to empty 429s, 400 mapping with no `resetsAtMs`, real quota 429 left as 429, and rewrite coverage for Hermes/Claude Code/OpenClaw/billing header/dual-use. 18/18 PASS.
- Smoke: live gateway on the pre-patch build answered the Claude Code identity prompt with `[429] Resource has been exhausted … use another provider` (HTTP 503). End-to-end 200 after the patch could not be captured from this host: `generateContent` now returns `403 UNSUPPORTED_LOCATION` for the linked account from this VPS region (verified directly against `cloudcode-pa.googleapis.com`), so the account is geo-blocked here regardless of prompt.

### Features & Hardening — Venice.ai Keyless Webchat Handshake & OpenAI Tool Bridge Integration

- **Venice.ai Client Attestation Lifecycle & TTL Preemption**:
  - Implemented `isTokenFresh(expiresAt)` with a 60-second grace margin (`TOKEN_EXPIRATION_GRACE_MS = 60_000`) in `open-sse/executors/venice.js`. Stale or expiring tokens are preemptively purged from the queue before dispatch, eliminating upstream 401/403 token expiration failures.
  - Implemented in-flight mint deduplication (`inFlightMints` Promise map) to collapse concurrent requests into a single batch minting call (`count: 5`), preventing rate limiting and race conditions during burst traffic.
  - Added transient auto-retry with 400ms delay on HTTP 429/5xx responses matching official client error recovery behavior.
- **Venice.ai Session Pooling & Cookie Affinity**:
  - Added persistent `sessionPool` caching `wreq-js` Chrome 133 TLS sessions per proxy/direct connection with 10-minute TTL. Preserves Cloudflare protection cookies (`__cf_bm`, `_cfuvid`) between minting and inference while cutting chat response latency by 300–800ms through TLS socket reuse.
  - Added automatic proxy rotation/failover across `localProxies` on connection drops or timeouts.
- **OpenAI Tool Bridge & Tool Calling Alignment**:
  - Aligned plugin runtime flag naming between `src/lib/plugins/customPluginsRuntime.js` and `open-sse/handlers/chatCore/nonStreamingHandler.js` (`isOpenaiToolBridgeActive` / `isToolBridgeActive`), fixing broken bridge invocation for non-streaming completions.
  - Integrated native tool definitions serialization in `VeniceExecutor.formatPayload()`, mapping client tools into the webchat system prompt and formatting tool results (`role: "tool"` / `role: "assistant"` with `tool_calls`) into conversational transcripts.
  - Integrated `applyOpenAIToolBridge` on Venice completion answers, automatically promoting prose tool invocations (`<tool_call>...`, `to=...`, etc.) into valid OpenAI `tool_calls` structures. Verified live end-to-end via `POST /v1/chat/completions`.
- **Venice.ai Upstream Parity & Headers Alignment**:
  - Updated middleface version from `0.1.1267` to official upstream `0.1.1272`.
  - Injected official `User-Agent: venice-middleface/0.1.1272`, `x-venice-middleface-version: 0.1.1272`, and `x-venice-request-timestamp-ms` headers across all inference and mint calls.
  - Expanded unit test suite in `tests/unit/venice-provider.test.js` validating TTL grace margins, stale cache purging, in-flight deduplication, and tool definitions/transcripts (10/10 PASS).

### Features & Hardening — FreePI Session Launch Handshake & Stream Queue

- **FreePI Session Launch Handshake (`session_start`)**:
  - Implemented `launchSessionHandshake()` in `open-sse/executors/freepi.js` delivering official FreePI launch handshake telemetry: requests banner ad with `x-ad-trigger: launch`, pings TryGravity tracking pixel (`ad.imp_url`), reports impression to `/ads/impression`, and synchronizes profile/meter via `GET /me`.
  - Wired eager launch handshake into GitHub OAuth `postExchange` (`src/lib/oauth/providers/freepi.js`) and lazy executor pre-warming with 55m TTL cache to eliminate prompt cold-start latency and prevent false 403 `ads_required` pauses.
  - Injected `x-ad-context: none` header directly into chat completion requests in `FreePiExecutor.buildHeaders()`.
- **FreePI Single-Concurrency Stream Queue**:
  - Implemented per-token FIFO mutex queue in `open-sse/executors/freepi.js` enforcing strict upstream single-concurrency limit (`limit = 1`) to eliminate `429 concurrent: one request at a time` rejections during prompt speculation or burst requests.
  - Wrapped active SSE streaming responses with `TransformStream` lifecycle tracking (`flush` and `cancel`) so concurrency locks are safely held across the entire token stream duration.
  - Added 500ms post-stream grace settling delay before unlocking next queued turn to allow upstream socket reset.
  - Updated unit tests in `tests/unit/freepi-provider.test.js` validating launch handshake, `x-ad-context: none`, and serial FIFO queue order (1/1 suite PASS).

### Features & Hardening — Antigravity Direct HTTP Native Safe Architecture

- **Antigravity Direct HTTP Safe Recipe & Native TLS Impersonation**:
  - Implemented `open-sse/services/antigravityTlsClient.js` delivering Chrome 133 BoringSSL TLS 1.3 ClientHello with GREASE extension and Google cipher suite via `wreq-js`, matching official desktop Antigravity IDE and `language_server.exe` native fingerprints.
  - Added connection proxy support and LRU TLS session caching (`MAX_TLS_SESSIONS = 32`) to prevent native memory leaks while providing graceful fail-open resilience to native `fetch`.
  - Injected official `Client-Metadata` headers (`ideType: "ANTIGRAVITY"`, `ideName: "antigravity"`, `pluginType: "GEMINI"`, `ideVersion: "2.32.1"`), canonical `x-goog-user-project: aicode-consumers`, and `x-request-source: local` into `buildHeaders()` in `open-sse/executors/antigravity.js`.
  - Enforced canonical `project: "aicode-consumers"`, native `requestId` format, and stripped `requestType: "agent"` on chat path in `transformRequest` to prevent Google edge fake 429 RESOURCE_EXHAUSTED.
  - Implemented proactive quota monitoring engine `open-sse/services/antigravityQuotaMonitor.js` querying `v1internal:retrieveUserQuotaSummary` with 120s TTL caching; automatically skips connections with remaining quota `<= 2%` before hitting Google rate limits to protect accounts from abuse flags.
  - Fixed leftover internal staging domain `daily-cloudcode-pa.googleapis.com` to production `cloudcode-pa.googleapis.com` in `src/lib/usage/antigravityTier.js`.
  - Added comprehensive test suite `tests/unit/antigravity-direct-http-safe-recipe.test.mjs` (4/4 PASS).

# v0.1.0 (2026-11-21)

### Bug Fixes — Refresh Storm From Connections Without a `refreshToken`

- **An OAuth connection with an empty/missing `refreshToken` entered the refresh pipeline anyway, on every request and every scheduler tick**, in `src/sse/services/tokenRefresh.js` and `open-sse/services/oauthCredentialManager.js`. Such a connection can never refresh successfully, so each attempt burned an upstream call path, a lock, and a log line while the token stayed dead — and with many empty connections the loop had no spacing or batch cap, which is where the intermittent X Router slowness came from.
  - `canRefreshCredentials(provider, credentials)` is now the single gate. It requires a non-empty string `refreshToken`, with an explicit allowlist for providers whose refresh flow does not use one (`vertex`, `vertex-partner`, `zed`).
  - `checkAndRefreshToken()` consults the gate **before** `shouldRefreshCredentials()` and skips without touching upstream. `force: true` no longer bypasses an active cooldown, so background sweeps cannot hammer a dead connection either.
  - `refreshProviderCredentials()` returns `null` up front for non-refreshable credentials, protecting every other caller (models catalog, usage probes, provider probes).
- **Added a per-connection refresh cooldown** (`markRefreshCooldown` / `getRefreshCooldown` / `clearRefreshCooldown`): a connection that cannot refresh is parked for `REFRESH_NO_TOKEN_COOLDOWN_MS` (default 10 min) and a connection whose refresh failed is parked for `REFRESH_FAIL_COOLDOWN_MS` (default 30 s). A successful refresh clears the entry. The map is bounded by `REFRESH_MAX_COOLDOWN_ENTRIES` (500) with expired-first pruning.
- **Bounded the background sweep**: `backgroundTokenRefresh` now filters out connections on cooldown and processes at most `REFRESH_MAX_PER_TICK` (default 25) per tick, deferring the rest to the next tick instead of firing a full burst after downtime.
- Tunables live in `REFRESH_GUARD_CONFIG` (`open-sse/config/runtimeConfig.js`) — no magic numbers at the call sites.
- **Added regression suite** `tests/unit/refresh-guard.test.js` (13 cases): empty/missing token rejected, allowlisted providers pass, cooldown hit/expiry/clear, `force` cannot bypass cooldown, scheduler skips empty connections entirely and honours the per-tick cap. 13/13 PASS. Full `unit/` delta measured in a clean worktree: **317 failed / 2853 passed** with the patch vs **317 failed / 2840 passed** at HEAD — no new failures, 13 new passes.

### Features & Hardening — Antigravity Direct HTTP Native Safe Architecture

- **Antigravity Direct HTTP Safe Recipe & Native TLS Impersonation**:
  - Implemented `open-sse/services/antigravityTlsClient.js` delivering Chrome 133 BoringSSL TLS 1.3 ClientHello with GREASE extension and Google cipher suite via `wreq-js`, matching official desktop Antigravity IDE and `language_server.exe` native fingerprints.
  - Added connection proxy support and LRU TLS session caching (`MAX_TLS_SESSIONS = 32`) to prevent native memory leaks while providing graceful fail-open resilience to native `fetch`.
  - Injected official `Client-Metadata` headers (`ideType: "ANTIGRAVITY"`, `ideName: "antigravity"`, `pluginType: "GEMINI"`, `ideVersion: "2.32.1"`), canonical `x-goog-user-project: aicode-consumers`, and `x-request-source: local` into `buildHeaders()` in `open-sse/executors/antigravity.js`.
  - Enforced canonical `project: "aicode-consumers"`, native `requestId` format, and stripped `requestType: "agent"` on chat path in `transformRequest` to prevent Google edge fake 429 RESOURCE_EXHAUSTED.
  - Implemented proactive quota monitoring engine `open-sse/services/antigravityQuotaMonitor.js` querying `v1internal:retrieveUserQuotaSummary` with 120s TTL caching; automatically skips connections with remaining quota `<= 2%` before hitting Google rate limits to protect accounts from abuse flags.
  - Fixed leftover internal staging domain `daily-cloudcode-pa.googleapis.com` to production `cloudcode-pa.googleapis.com` in `src/lib/usage/antigravityTier.js`.
  - Added comprehensive test suite `tests/unit/antigravity-direct-http-safe-recipe.test.mjs` (4/4 PASS).

### Bug Fixes — False "Cross-origin request blocked" Behind Tunnels / Reverse Proxies

- **Fixed the origin gate rejecting legitimate dashboard POSTs whenever X Router sits behind a proxy that rewrites `Host`** (abc-tunnel, cloudflared, ngrok, nginx `proxy_set_header Host`), in `src/middleware.js`.
  - Symptom: connecting the Muse (Meta Model API) provider failed instantly with `Connection Failed — Cross-origin request blocked`; the same 403 hit every mutating `/api/*` call (OAuth poll/exchange, provider save, key rotation, settings).
  - Cause: the gate derived "our own host" only from `x-forwarded-host` / `host` and compared it to the browser `Origin`. A tunnel terminates TLS and forwards to the loopback port, so `Host` arrives as `127.0.0.1:<port>` while `Origin` is the public hostname — a permanent mismatch.
  - Fix: `Sec-Fetch-Site: same-origin | same-site | none` is now accepted as browser-attested same-site proof before any host comparison. Browsers forbid scripts from forging `Sec-Fetch-*`, so a cross-site page still cannot pass; `cross-site` remains hard-blocked, including when an attacker scripts a self-consistent `Origin`.
  - Hardened the fallback path for clients that send no `Sec-Fetch-Site`: the allowlist now also matches the first entry of a comma-separated `x-forwarded-host` chain and the hostname of the configured public origin (`BASE_URL`, `PUBLIC_BASE_URL`, `NEXT_PUBLIC_BASE_URL`, `APP_URL`, `SITE_URL`, `NEXTAUTH_URL`), with malformed values ignored instead of throwing.
  - Non-browser callers (no `Origin`, no `Sec-Fetch-Site`) and `/api/auth/*` keep passing untouched; `/v1/*` stays out of the matcher so API-key CORS consumers are unaffected.
- **Added regression suite** `tests/unit/middleware-origin-gate.test.js` (10 cases): tunnel host-mismatch allowed, cross-site blocked with spoofed and unspoofed origins, env allowlist, forwarded-host chain, no-header non-browser client, read-only requests, and auth-endpoint exemption. 10/10 PASS.
- **Parity:** the same gate is mirrored in `go-migration/src/middleware.js` so the Go port does not reintroduce the bug.

### Features & Fixes — Venice.ai Free Provider & Antigravity Safe Architecture Protections

- **Venice.ai provider integration**:
  - Integrated `venice` as a dedicated free no-auth provider (`open-sse/providers/registry/venice.js`, `open-sse/executors/venice.js`, `src/sse/services/auth.js`, `src/app/api/models/test/ping.js`, `src/app/api/providers/[id]/models/route.js`, `src/shared/utils/providerIcon.js`).
  - Added support for 6 free un-authenticated models (`deepseek-v4-1-flash-uncensored`, `olafangensan-glm-4.7-flash-heretic`, `venice-uncensored-1-2`, `qwen3-coder-480b-a35b-instruct-turbo`, `nvidia-nemotron-3-nano-30b-a3b`, `nvidia-nemotron-3-ultra-550b-a55b`).
  - Integrated client attestation token minting via `wreq-js` Chrome 133 TLS impersonation, automatic proxy rotation from local proxy pool or user proxy file (`VENICE_PROXY_FILE`), and NDJSON-to-SSE stream conversion.
- **Antigravity Shield safe architecture & anti-ban protections**:
  - Pinned all Antigravity endpoints to official production `https://cloudcode-pa.googleapis.com` in `open-sse/providers/shared.js`, `open-sse/providers/registry/antigravity.js`, and `open-sse/services/projectId.js`, completely eliminating access to Google internal staging domains (`daily-cloudcode-pa.googleapis.com`) that triggered edge security bans.
  - Standardized project ID fallback to Google's official consumer identifier `aicode-consumers` in `open-sse/executors/antigravity.js` and `open-sse/services/projectId.js`, replacing non-existent synthetic project hashes (`cloudaicompanion-proj-[hash]`).
  - Removed aggressive `:onboardUser` polling loops on HTTP 403 errors in `src/sse/handlers/chat.js` and capped retry limits to prevent rapid-fire API ban triggers.
  - Sanitized `Client-Metadata` headers and request metadata to match official Antigravity IDE specs, stripping anomalous duplicate snake_case/camelCase keys.
  - Added explicit `TOS_VIOLATION` detection in `AntigravityExecutor.parseError` with actionable appeal guidance and official link (`https://forms.gle/hGzM9MEUv2azZsrb9`).
  - Restored clean native `node:test` suite in `tests/unit/antigravity-shield-protections.test.js` (10/10 PASS).

### Features & Fixes — FreePI Provider, Nous OAuth Test & Circuit Breaker Model Isolation

- **FreePI provider & dynamic free badge**:
  - Integrated `freepi` as a dedicated free provider (`open-sse/providers/registry/freepi.js`, `open-sse/executors/freepi.js`, `src/lib/oauth/providers/freepi.js`, `open-sse/services/usage/freepi.js`).
  - Added dynamic `FREE` badge reflection for live model status and set usage limits to unlimited.
  - Added auto-retry mechanism in `FreePiExecutor` (`open-sse/executors/freepi.js`) for transient 429 concurrent limit (`one request at a time`) with 2.1s delay.
  - Enforced strict conversation affinity in `src/sse/services/conversationAffinity.js` and prevented mid-conversation account rotation/fallback in `src/sse/handlers/chat.js` to stop FreePI `belongs to another free-pi account` rejections.
  - Registered request-scoped error rules for FreePI model credit requirements and conversation ownership in `open-sse/config/errorConfig.js`.
- **Nous provider connection test**:
  - Registered `nous` in `OAUTH_TEST_CONFIG` (`src/app/api/providers/[id]/test/testUtils.js`) with custom token validation and refresh handler.
  - Updated validation probe model from retired `poolside/laguna-xs-2.1:free` to active `upstage/solar-mini4:free` with multi-model fallback.
- **Per-model circuit breaker & error isolation**:
  - Fixed false global account lockouts in `src/sse/services/auth.js`: model-specific errors (HTTP 400 unsupported model on plan, HTTP 404/406, or HTTP 429 per-model rate limit) now quarantine only the requested model (`modelLock_${model}` and per-model cooldown) without tripping the global account circuit breaker or setting `testStatus: "unavailable"` on the connection in database.
  - Succeeded requests immediately heal transient circuit breaker entries via `recordCircuitSuccess(connectionId)`.
- **Fix ReadableStream locked error on streaming requests**:
  - Enhanced `isEventStreamResponse` in `open-sse/transformer/jsonToStreamConverter.js` to recognize Responses-API and forceStream providers whose upstream frames omit explicit `text/event-stream` content-type.
  - Fixed `open-sse/handlers/chatCore.js` to avoid reading and draining the response body when the upstream is an active stream, and ensured any unparseable JSON error returns cleanly rather than falling through to `handleStreamingResponse` with a locked body.
  - Ensured explicit `content-type: text/event-stream` on re-assembled SSE bodies in `open-sse/executors/codex.js`.

# v0.1.0 (2026-11-20)

### Contributed — Naub (PR #4–#13), consolidated

All Naub PRs are merged into `main`; this entry records them in one place for a clean changelog.

- **OAuth / token refresh** (#13, #9, #10): zcode & glm OAuth token auto-refresh prevents 2-hour session expiry; Nous device-code flow registered in the OAuth modal + API routes; minimax-code device flow passes its PKCE code challenge.
- **Features** (#12, #11): Nous quota & billing usage with minting-fallback retirement and quota UI cleanup; Antigravity prompt-trigger filter, detail-free 429 resilience, and circuit self-healing.
- **MITM / transport** (#8, #6, #4): Gemini MITM tooling + batch proxy parser improvements; Antigravity identity rewrite normalized to decolua/9router behavior; `SSL_CERT_FILE` override removed so Go uses the native system CA store.
- **Providers** (#7, #5): OpenCode folds conversation scope into a stable upstream session; internal Antigravity sandbox mirrors removed so 429s are no longer converted into 403s.

### Fixed — Kiro client-version gate + AWS OIDC TLS handshake (upstream #5622 / #5613)

- **Kiro identity**: every Kiro / Amazon Q call now identifies as Kiro IDE `1.4.154` (SDK `1.0.0`, `windows`, `10.0.26200`, node `22.21.1`) via one shared `buildKiroIdentityHeaders` builder — inference, model catalog, usage, profile lookups and API-key validation can no longer drift below Kiro's client-version floor and get `This version of Kiro is no longer supported`.
- **AWS OIDC TLS**: default TLS ECDH curve list is now `X25519:prime256v1:secp384r1` so Identity Center / Builder ID token exchange stops resetting on an X25519-only handshake; `NINEROUTER_TLS_ECDH_CURVE` still overrides.
- **Transport**: offer `X25519:prime256v1:secp384r1` in the TLS handshake instead of X25519 alone — AWS OIDC reset X25519-only handshakes, so adding a Kiro IAM Identity Center / Builder ID account failed with `fetch failed` (#5613). X25519 stays first; `NINEROUTER_TLS_ECDH_CURVE` still overrides the list.

# v0.1.0 (2026-11-18)

### Fixed — login page stuck on "Loading…" after rebuilds (prod served a deleted build)

Opening `/login` (or any dashboard page) after a server rebuild hung forever on the app's own
"Loading…" screen — even after Ctrl+F5, on every device, not just the tab that was open.

- **Symptom.** The HTML rendered, then every `/_next/static/chunks/<hash>.js` request 404'd.
  A hard reload fetched the same dead HTML, so the page never finished booting.
- **Root cause.** Not browser cache and not code: the production process had been running
  since the previous day with its working directory
  `/root/xrouter/.next/standalone (deleted)`. Every `npm run build` replaces `.next/`
  in-place, so the running server kept serving HTML from the *deleted* build in memory while
  the chunk files it referenced no longer existed on disk. The HTML was a ghost: 10/10
  chunks it referenced were missing from disk.
- **Fix.** Restart the service after builds (the new process re-resolves
  `.next/standalone` and serves a consistent HTML+chunk pair). Verified post-restart:
  login 200, **10/10 referenced chunks return 200**, dashboard 307 to login as expected,
  public URL 200, RSS ~200 MB, cwd no longer `(deleted)`.
- **Prevention already shipped.** The `global-error.js` boundary from this same release
  auto-reloads stale-chunk crashes; this incident adds the operational rule the boundary
  can't cover — the server itself must be restarted when `.next/` is replaced under it.

### Fixed — dashboard self-heals stale-chunk crashes after every rebuild

After each server rebuild, open dashboard tabs showed the built-in Next.js error boundary
("This page couldn't load — Reload to try again"): the cached HTML referenced
`/_next/static/chunks/<hash>.js` files whose hashes the new build reshuffled, so lazy route
loads 404'd and React surfaced `ChunkLoadError`. Recovery was a manual hard reload, every
time, for every user.

- **Fix.** A custom `src/app/global-error.js` now detects the stale-chunk family
  (`ChunkLoadError`, "Loading chunk N failed", "Failed to fetch dynamically imported module",
  "error while loading route") and reloads automatically via `location.replace` — the broken
  URL never enters history.
- **Loop guard.** A `sessionStorage` counter (max 2 auto-reloads within a 10 s window) stops a
  genuinely broken page from reloading forever; after the window the counter resets, so
  occasional stale chunks still self-heal days apart. Server-error digests (`NEXT_*`) never
  reload — a 500 would only be masked.
- **Dependency-free boundary.** One `react` import, inline styles, own `<html>/<body>` per the
  global-error contract: it renders even when the rest of the bundle failed to load. Manual
  Reload and `reset()` buttons remain for cases the auto-path declines.

**Verification.** 9 source-contract tests + an 8-case runtime smoke that compiles the JSX with
the project's own SWC and executes the extracted detector against real error shapes
(ChunkLoadError names/messages, server digests, plain TypeErrors, null). Production build
verified the boundary in the bundle (`_global-error` route emitted).

# v0.1.0 (2026-11-18) — earlier

### Fixed — MITM cert chain + bypassed OAuth bodies + Antigravity prompt/catalog (four fixes)

Four failure chains from the 2026-11-18 Antigravity reports and upstream PRs #5738/#5734.

- **Bypassed OAuth requests lost their body (regression of the oauth2 bypass).**
  `- Symptom.` The proactive token-refresh loop failed every 5 minutes with
  `400 {"error":"unsupported_grant_type","error_description":"Invalid grant_type: "}`.
  `- Root cause.` Once `oauth2.googleapis.com` entered `MITM_BYPASS_HOSTS`, the refresh went
  through `createBypassRequest`, whose body write was
  `typeof body === "string" ? body : JSON.stringify(body)`. A `URLSearchParams` body
  stringified to `"{}"`, and a web `Headers` instance spread to `{}` — Google received an
  empty form payload. `- Fix.` Headers normalize through `entries()`;
  `URLSearchParams`/`Buffer`/`toString()`-able bodies serialize the way `fetch()` would;
  `Content-Length` is set from the serialized body when missing; response headers resolve
  case-insensitively with a `get()` helper.

- **~20% of MITM leaf certs were rejected by Go outright.**
  `- Root cause.` node-forge treats `cert.serialNumber` as **hex**, but the code assigned a
  random **decimal** string. A first hex digit ≥ 8 (e.g. `"958622"`) encodes with the MSB
  set, and Go's strict `crypto/x509` reads a **negative serial** (RFC 5280 §4.1.2.2 violation)
  — the TLS handshake died before trust was even evaluated. `- Fix.` Serials are now
  `"01" + 15 random bytes` — always a positive ~16-byte integer.

- **Leaf certs lacked `authorityKeyIdentifier`.**
  Windows CryptoAPI (`CertGetCertificateChain`, which Go uses natively) resolves the chain by
  AKI→SKI matching; without the extension the leaf could fail to chain to the installed Root
  CA. The AKI now embeds the root's `subjectKeyIdentifier`.

- **Antigravity fake 429 + stale model catalog (upstream #5738 / #5734).**
  OpenClaw's system-prompt header ("You are a personal assistant running inside OpenClaw.")
  triggers a fake `429 RESOURCE_EXHAUSTED` upstream — rewritten to Antigravity, same as the
  Claude Code rules. The provider models route now calls the live per-account
  `v1internal:fetchAvailableModels` (Hub fingerprint headers; `-disabled`/`tab_`/internal
  filtered) instead of the sandbox `/v1internal:models`, and antigravity joined the dashboard
  live-catalog providers — accounts stop advertising models they cannot serve
  (`404 NOT_FOUND`).

**Verification.** 12 tests in `mitm-cert-oauth.test.js` including end-to-end leaf generation
(positive serial, AKI == root SKI, `verifyCertificateChain` passes) plus an 8-case runtime
serialization smoke executing the real extraction block (URLSearchParams → form-encoding,
Headers → entries, Content-Length, GET no-body, Buffer, plain JSON); 62/62 across the MITM
and opencode-session suites; production build verified the fixes in the bundle.

# v0.1.0 (2026-11-17)

### Added — OpenCode free-tier gates bypassed for third-party clients (port of decolua/9router#5725)

Claude Code, Codex CLI, and other non-OpenCode apps routed through the OpenCode free tier
kept hitting `429 FreeUsageLimitError` with quota remaining. Upstream (PR by Tonklaistonton)
found five hidden client-fingerprint gates; this ports the three code fixes.

- **Pair gates on tool names.** The upstream 429s the *pairs* `ReportFindings` +
  `ScheduleWakeup` and `ReportFindings` + `DeferredToolPlaceholder` in under 350 ms while
  each member alone passes — Claude Code ships all three on every request. Codex has the same
  shape with `exec_command` + `write_stdin`. The common member of each pair now travels under
  the existing `run_command` alias, clearing both pairs without touching other names.
- **Name+schema gate (fourth gate).** Claude Code's `Edit(old_string, new_string)` and
  `Read(file_path)` are fingerprinted by name *and* parameter shape, so a renamed caller still
  carried the gate-triggering schema. New `GATED_NAME_SCHEMA_RULES` alias them to
  `file_edit`/`file_read` only when the name matches **and** the schema declares the gate
  properties — near-misses (lowercase `read`, offset-only `Read`) stay untouched.
- **Per-client session pools.** Every app sharing one 9Router API key pooled into a single
  upstream session; upstream quota is per session on the anonymous "Bearer public" lane, so
  two agents running together exhausted it while a native opencode client kept its own pool.
  Session identity now includes the detected client tool, or a sha256 of the raw User-Agent
  when none is detected — each downstream app gets its own stable pool.
- **Dev origins.** `allowedDevOrigins` permits `127.0.0.1`/`localhost` so the dashboard HMR
  websocket connects in development.

**Verification.** 3 new fingerprint tests + 2 new session tests, all green; 46/46 across the
opencode-lifetime and MITM suites; production build verified the gates landed in the bundle.
The 9 pre-existing failures in `opencode-fingerprint.test.js` are unchanged from the
unpatched baseline (verified via stash). Upstream's snapshot entries for the
chatgpt/deepseek/gemini/muse-web providers are omitted — those providers do not exist in this
fork.

### Fixed — Antigravity OAuth login hit the MITM cert (x509 unknown authority)

Antigravity sign-in failed while MITM DNS was enabled:

```
Post "https://oauth2.googleapis.com/token":
tls: failed to verify certificate: x509: certificate signed by unknown authority
```

- **Symptom.** The Antigravity OAuth token exchange died on TLS verification even though the
  X Router Root CA was trusted — and the same error class had been reported for
  `cloudcode-pa.googleapis.com` in the previous fix.
- **Root cause.** `oauth2.googleapis.com` is **not** a MITM target (`mitmToolHosts.js` only
  redirects the `cloudcode-pa` pair), but the MITM-bypass list in `proxyFetch.js` covered only
  the chat hosts. With MITM DNS writing `127.0.0.1` entries into the hosts file, any fetch
  whose host was missing from the bypass list resolved to the local interceptor and was
  answered with the X Router Root CA — which the Go OAuth client rejects. The chat hosts were
  protected; the auth endpoints were not.
- **Fix.** Added the Google auth endpoints to `MITM_BYPASS_HOSTS`:
  `oauth2.googleapis.com`, `accounts.google.com`, `www.googleapis.com`,
  `openidconnect.googleapis.com` — token exchange now resolves the real IP via 8.8.8.8, same
  as the chat hosts. A second gap found by the new suite: `runtime.us-east-1.kiro.dev` was in
  `TOOL_HOSTS` but missing from the bypass list (same loop class, one provider over); added.
- **Verification.** Revert-tested (entry removed → suite fails → restored → green); 8 runtime
  assertions including negative cases (`translation.googleapis.com` must **not** bypass);
  22/22 across both MITM suites; production build verified the list landed in the bundle.

### Fixed — Antigravity MITM certificate trust (Go backend rejected the Root CA)

Antigravity's backend failed every call with:

```
Post "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist":
tls: failed to verify certificate: x509: certificate signed by unknown authority
```

The error text is from Go's `net/http`/`crypto/tls`, which is the tell: the process
reaching Cloud Code is `language_server.exe`, a Go binary — not the Electron shell. Three
defects combined to produce it, and a fourth was found while fixing the third.

- **Symptom 1 — the cert was installed and trusted, yet Go still refused it.**
- **Root cause 1.** `manager.js` only exported `NODE_EXTRA_CA_CERTS` so "Node-based GUI apps
  trust the MITM cert". Go's `crypto/x509` does not read that variable at all — on Windows it
  consults the system root store (which *was* updated) but ignores `NODE_EXTRA_CA_CERTS`.
  Go reads `SSL_CERT_FILE` from the process environment. Without it, `language_server.exe`
  had no path to the MITM Root CA regardless of the Windows store being correct.
- **Fix.** `startServer` now sets **both** `NODE_EXTRA_CA_CERTS` (Electron) **and**
  `SSL_CERT_FILE` (Go) on Windows via `setx` and on macOS via `launchctl setenv`, guarded by
  `fs.existsSync(rootCA.crt)` — Go will not fall back to the system store when
  `SSL_CERT_FILE` points at a missing file, so an unguarded path would be worse than none.
  `stopServer` clears both, so no stale trust survives MITM being switched off.

- **Symptom 2 — the dashboard showed "cert not trusted" while MITM served a cert from a
  different directory entirely.**
- **Root cause 2.** `src/lib/dataDir.js` rejects Unix-style `DATA_DIR` values on Windows
  (`/var/lib/xrouter` → `%APPDATA%\xrouter`). `src/mitm/paths.js` had no such guard, so with a
  Linux-targeted `.env` the dashboard read `%APPDATA%\xrouter\mitm` while the MITM server
  created and served certs from `D:\var\lib\xrouter\mitm`. The UI status could never match
  the cert in use.
- **Fix.** `paths.js` now applies the identical guard and fallback wording. A third offender
  found during the fix: `src/lib/mitmAliasCache.js` read `process.env.DATA_DIR` raw, bypassing
  the guard entirely; it now imports `DATA_DIR` from `dataDir.js` so all consumers resolve one
  directory.

- **Symptom 3 — "Trust Certificate" in the dashboard returned HTTP 403 on Windows even when
  the user was happy to approve a UAC prompt.**
- **Root cause 3.** The route checked `checkPrivilege()` before the `action === "trust-cert"`
  branch, so a non-admin X Router returned 403 and the UAC path in `winElevated.js`
  (`Start-Process -Verb RunAs`) never ran. The certificate was therefore never installed
  automatically.
- **Fix.** The admin gate is skipped only for `win32 && action === "trust-cert"`, letting the
  existing elevation path show the UAC prompt. `enable`/`disable` still require real admin, and
  `trustCert` in `manager.js` still demands a sudo password off Windows instead of silently
  running unprivileged.

Verified by a revert test (guard disabled → 2 tests fail → guard restored → green), a 14-test
unit suite, a 6-case runtime smoke test that executes the real resolver with `platform` faked
to `win32`, a production `npm run build`, and a live server on `:28080` exercising the route
(401 before 500; no regression on switch enable/disable). Production on `:20128` was not
touched.

### Fixed — five OpenCode resource-lifetime leaks (audit round 2)

Second audit pass over `opencodeServiceBridge.js` / `opencodeTlsClient.js` after the
fork-bomb fix. All five findings were reproduced against the source at `35953b9` and
verified by a revert test (fix removed → new test fails → fix restored → green).

- **Symptom A — server RSS climbed steadily on hosts using rotating proxies.** No request
  was in flight, the daemon pool was within its cap of 4, and the V8 heap was flat, yet
  memory kept growing until the box was restarted.
- **Root cause A.** `opencodeTlsClient.js` cached sessions in an unbounded
  `const sessionCache = new Map()`. Every distinct `proxyUrl` — a rotating residential
  proxy mints a new one per rotation — was a cache miss and allocated a fresh native
  wreq/Rust TLS session. That allocation lives outside the V8 heap, so Node's GC never
  reclaims it. `proxyDaemonPool` (4) and `serviceSessionPool` (100) were both capped; this
  cache was the one that was missed.
- **Fix A.** `MAX_TLS_SESSIONS = 32` with an LRU eviction pass that calls `close()` on every
  session it drops (closing is the actual fix — the cap only makes closing happen), and
  cache hits are re-inserted so a hot proxy is not the first evicted.

- **Symptom B — orphaned `opencode.exe` processes on Windows, each holding ~175 MB and the
  daemon port.** Killing a daemon appeared to succeed, the pool counted it as gone, yet the
  process survived and the next start collided on the port.
- **Root cause B.** Daemons spawn with `shell: process.platform === "win32"`, so
  `child.pid` belongs to `cmd.exe`, not `opencode.exe`. `child.kill()` reaps the shell and
  leaves the grandchild running. `opencodeCliRunner.js` already solved this with
  `taskkill /F /T /PID`; the bridge was never given the same treatment.
- **Fix B.** New `killDaemonProcess()` helper uses the same `taskkill /F /T` tree walk on
  Windows and `SIGKILL` elsewhere, and **every** daemon-kill site now routes through it —
  LRU eviction, daemon reaper, unhealthy-entry retirement, and `abandonDaemon`. A partial
  migration would have left the orphan open on whichever path kept the old call, so the
  regression test asserts no direct `.kill()` remains.

- **Symptom C — pooled sessions on an externally managed daemon held live connections
  forever.** Each session pins one long-poll `/api/event` reader plus one client-MCP
  WebSocket. Nothing ever released them.
- **Root cause C.** A daemon started via `getOpencodeServiceInfo()` is never entered into
  `proxyDaemonPool`, so `scheduleDaemonReaper` never sees it — and never sees the sessions
  hanging off it either. `serviceSessionPool` had a size cap (100) but no TTL, so abandoned
  sessions accumulated until the cap filled instead of being reclaimed.
- **Fix C.** 30-minute idle TTL swept every 5 minutes by an unref'd interval. Turn
  boundaries (`beginTurn`/`endTurn`) and upstream events now stamp `lastUsedAt`, and the
  sweeper skips any session that owns in-flight work (`inFlight` | `activeTurn` |
  `pendingCalls` | `queuedCalls`) — a session mid-turn must never be closed under itself.

- **Symptom D — Node refused to exit for up to 30 seconds at a time.** Shutdown stalled;
  under churn the delay stacked.
- **Root cause D.** The MCP relay's graceful-drain `setTimeout(..., 30_000)` was not
  unref'd, so each pending timer pinned the event loop. A grace period is a courtesy, not
  work in flight.
- **Fix D.** `unref()` the drain timer, matching the already-correct pattern in
  `executors/opencode.js`.

- **Symptom E — Ctrl+C ran the cleanup and then hung.** The daemons were reaped but the
  process never terminated.
- **Root cause E.** Registering any `SIGINT`/`SIGTERM` listener cancels Node's default
  termination, and `cleanupAllDaemons` never called `process.exit()`. Harmless under an
  orchestrator that terminates the group; a hang when the bridge is run directly.
- **Fix E.** Handlers moved to `process.once` (a second Ctrl+C must not queue another
  sweep) and exit with the conventional `130` (SIGINT) / `143` (SIGTERM) codes.

**Verification.** `tests/unit/opencode-resource-lifetime.test.js` (17 new assertions, one
per finding plus guards that no direct kill survives and that no busy session is swept),
`opencode-daemon-lifetime.test.js` updated to assert the new kill path and ordering,
`opencode-session.test.js` green. 50/50 across the three files. Revert-tested: removing
the `unref` fails finding 4. No regressions — `opencode-fingerprint`,
`opencode-free-tool-choice`, and `opencode-muse-spark-thinking` are red at baseline and at
HEAD with identical counts.

### Fixed — OpenCode daemon pool could disown a live daemon or kill it via SIGPIPE

Follow-up to the process-leak fix. The pool is now bounded and single-flight, but three
lifetime defects survived and could each reproduce the same class of failure by a different
route.

- **Symptom A — a healthy daemon vanished from the pool while its process kept running.**
  Every request then saw an empty slot and spawned a replacement, rebuilding the unbounded
  growth the earlier fix removed.
- **Root cause A.** `getDaemonForProxy()` retired an unhealthy cached entry with
  `existing.process.kill()` but never cleared `existing.reaperTimer`. The abandoned 10-minute
  timer stayed armed and later fired `proxyDaemonPool.delete(poolKey)` — which removes
  *whatever now occupies that key*, i.e. the healthy replacement. The reaper also deleted
  its slot without confirming the slot still held its own entry.
- **Symptom B — daemons died silently moments after a successful start.** No exit reason, no
  log line; the first chat request after readiness was enough.
- **Root cause B.** `detachLogPipes()` called `.destroy()` on `p.stdout` / `p.stderr` while
  `opencode serve --print-logs` was still running. Closing the read end of a pipe whose
  writer is alive raises `SIGPIPE` on the daemon's next log flush, killing it on the far side
  of the handshake.
- **Root cause C (found while fixing B).** The same helper already called
  `removeListener("data", onData)` immediately before destroying the pipes. That unhook is
  sufficient to stop consumption, which made the `destroy()` call redundant *and* harmful:
  zero benefit, full SIGPIPE risk.
- **Root cause D.** `abandonDaemon()` destroyed the stdio pipes *before* signalling, leaving
  a window where the child died of `SIGPIPE` rather than our `SIGKILL` — losing both the exit
  code and the log line that explains the failure.
- **Fix.** Four changes, all in `opencodeServiceBridge.js`:
  - **Retire cached entries completely.** `getDaemonForProxy()` now deletes the slot first,
    then clears `existing.reaperTimer` and nulls the handle, then kills the process.
  - **Identity guard in the reaper.** Before evicting, `scheduleDaemonReaper()` compares
    `proxyDaemonPool.get(poolKey)` against its captured `info` and returns early on mismatch,
    so a stale timer can never reclaim a slot it no longer owns. It also nulls its own timer
    handle once fired.
  - **Detach by draining, never by closing.** `detachLogPipes()` keeps `removeListener` and
    replaces `destroy()` with `resume()`: the fd stays open so the writer never sees a broken
    pipe, while bytes are discarded instead of buffered.
  - **Signal before cleanup.** `abandonDaemon()` sends `SIGKILL` first, then destroys the
    descriptors, so termination is always attributable to us.
- **Verification.** `tests/unit/opencode-daemon-lifetime.test.js` (new, 7 assertions) passes
  7/7. Reverting the identity guard makes it fail, confirming the test pins the defect rather
  than describing it. `opencode-session.test.js` stays 26/26. No regression:
  `opencode-go-session`, `opencode-go-models`, `opencode-go-transport-routing` produce a
  byte-identical pass/fail split with and without this change (the `opencode-go-*` reds are
  pre-existing upstream-path failures, not caused here).
- **Not changed.** The 2000 ms readiness wait and `MAX_PROXY_DAEMONS = 4` are tuning choices,
  not defects. On a constrained box the supported answer remains disabling *Use Local Service
  Daemon* and using the TLS HTTP wire, which spawns no local process at all.

# v0.1.0 (2026-11-16)

### Fixed — OpenCode free lane threw a TypeError on every request without a proxy

- **Symptom.** Any `opencode/*-free` call routed through the TLS client failed with
  `TypeError: Cannot read properties of null (reading 'proxyUrl')`, surfaced to clients as a
  502 on the free lane.
- **Root cause.** `BaseExecutor.execute()` forwards its own `proxyOptions` as the third
  argument to `directFetch`. That value is `null` whenever no proxy is configured, so the
  `extra = {}` parameter default in `open-sse/executors/opencode.js` never fired and
  `extra.proxyUrl` dereferenced `null`.
- **Fix.** Read the proxy through optional chaining (`extra?.proxyUrl`) instead of relying on
  a default that only applies to `undefined`.
- **Verification.** `tests/unit/opencode-session.test.js` now passes 26/26 (was 20 failing).
  `tests/unit/opencode-fingerprint.test.js` produces a byte-identical failure list with and
  without this change, confirming no regression.

### Fixed — OpenCode session tests asserted a superseded v1 contract

- **`generateRequestId` emitted `crypto.randomUUID()`.** Upstream expects the canonical
  `msg_` + 12 hex + 14 base62 shape, mirroring `generateSessionId`. Eleven assertions caught
  the mismatch; the generator now follows the documented format.
- **Stale expectations corrected in `tests/unit/opencode-session.test.js`.** The User-Agent
  assertion still described the v1 form `opencode/1.18.31` while the code emits the v2
  `opencode/<channel>/<version>/<client>` shape; `tool_choice: "none"` was expected to survive
  even though it is deliberately stripped to avoid a 403 FreeTierError; the fingerprint tool
  set was described as a quartet though it is the `edit/glob/grep/read/shell` quintet; and
  `bash` was expected on the Responses lane where the canonical name is `shell`.
- **Daemon path no longer reached from tests.** The executor gates the service-daemon branch
  on `NODE_ENV === "test"`, which Vitest does not set on its own, and the request path calls
  `opencodeTlsFetch` rather than `proxyAwareFetch`. The test now sets the environment and
  mocks the TLS client, so it no longer attempts a real outbound connection.

### Fixed — OpenCode local daemon leaked a process per request, pinning every core at 100% CPU

- **Symptom.** With "Use Local Service Daemon" enabled, `htop` showed dozens of
  `/usr/local/bin/opencode serve --port 0 --print-logs` processes for a single XRouter
  instance. 24 live daemons at ~175 MB each consumed 7.6 GB of 7.75 GB RAM, load average
  climbed past 15 on a 4-core box, and CPU stayed pinned at 100% until the processes were
  killed by hand.
- **Root cause.** `getDaemonForProxy()` in `open-sse/services/opencodeServiceBridge.js`
  raced a 2s readiness timer against the daemon's `server listening on ...` log line. When
  the timer won — a slow start, or log output the regex could not match — the promise
  resolved via `getOpencodeServiceInfo()` and **nothing called `p.kill()`**. The spawn had
  also never been written to `proxyDaemonPool`, which happens only on the success path, so
  the process was unreachable by the idle reaper, the pool, and the shutdown hook alike.
  Every subsequent request found an empty pool and spawned another orphan. The same
  failure existed on the `p.on("error")` branch. `isOpencodeServiceAlive()` compounded it
  by calling `getDaemonForProxy()` whenever it was handed no info, so one request could
  start two daemons when the first readiness wait timed out. `proxyDaemonPool` itself had
  no size bound, so a rotating proxy URL — each one producing a fresh `poolKey` — turned
  the leak into a fork bomb with no ceiling.
- **Fix.** Four changes, all in `opencodeServiceBridge.js`:
  - New `abandonDaemon(p, detach)` kills the child with `SIGKILL` and destroys its stdio
    pipes. Called on both the readiness timeout and the spawn `error` branch, so no code
    path can leave an untracked daemon alive.
  - New `registerDaemon(poolKey, info)` bounds the pool at `MAX_PROXY_DAEMONS` (4) and
    evicts the least-recently-used daemon — killing it and closing its sessions — when a
    new entry would exceed the cap.
  - Single-flight via `proxyDaemonPending`: concurrent callers for the same `poolKey`
    await one shared spawn instead of each starting their own.
  - `isOpencodeServiceAlive()` is now a pure probe. It returns `false` for missing info
    instead of spawning, so a health check can never create a daemon.
  - The listener-URL success path detaches log pipes (a daemon's own logger writing into
    a buffer nobody drains is wasted RAM per daemon).
- **How it was verified.** Two throwaway harnesses against the real module with a stub
  binary (`OPENCODE_BIN`) that never prints a listener URL and refuses to die. Before the
  fix, three concurrent callers spawned **3 daemons**. After, **1**, and a `/proc` scan
  confirmed **zero** surviving processes once the readiness timeout fired. The pre-fix
  file was then swapped back in and the identical test failed again, confirming the test
  catches the bug rather than passing by accident.

### Fixed — dashboard rendered a blank white screen: every JS chunk 404'd from the standalone build

- **Symptom.** Opening `/dashboard` showed a white page frozen on `Loading...` forever.
  No crash, no error page — the HTML shell loaded, the app never booted. First reported
  as "layar freeze warna putih", which is exactly what it looks like from the browser.
- **Root cause.** The production process serves `.next/standalone/` (`xrouter.service`
  sets `WorkingDirectory=/root/xrouter`, and `custom-server.js` prefers
  `server.js`/`.next/standalone/server.js`). A fresh `next build` regenerates
  `.next/static/chunks/*` under `.next/`, but Next does **not** copy the client bundle
  into the standalone tree — that has always been a manual copy step
  (`cp -r .next/static .next/standalone/.next/static`, plus `public/`). After this
  rebuild the copy was missed, so `standalone/.next/static/chunks/` contained **0 files**
  against 74 in the real build. The HTML referenced the correct hashed filenames, but
  every `GET /_next/static/chunks/*.js` answered 404, so no client code ever executed
  and React had nothing to hydrate.
- **How it was caught.** Not from logs — the server journal was clean, `/dashboard`
  answered a healthy `307` and `/login` a `200` in 19ms. Reproduced in a real browser
  and compared: the shell rendered, `document.body.innerText` was only `Loading...`,
  and all twelve `<script src>` entries returned **404** when re-fetched. That isolated
  it to asset delivery rather than the auth guard, a React error, or a slow origin.
- **Fix.** Copied `.next/static` and `public/` into the standalone tree after the build.
  `standalone/.next/static/chunks/` now holds all 74 files, `public/` all 18 entries;
  `GET /_next/static/chunks/20n_drg1zb0_1.js` answers `200` with 31016 bytes.
  Verified in the browser: the login page renders in full, all twelve chunks return
  `200`, and `/dashboard` unauthenticated redirects to `/login` instead of hanging.
- **Note for the next rebuild.** This step is not automated by Next and is easy to lose
  again: after `next build`, always
  `cp -a .next/static .next/standalone/.next/static` and
  `cp -a public .next/standalone/public` before restarting the service. Build output
  stays gitignored, so the copy is deployment state, not a commit.

### Fixed — Next.js 16 async request APIs read synchronously: three routes returned 400/500 every time

- **Symptom A — request payload detail never loaded.** `GET /api/usage/request-details/[id]`
  answered `{"error":"Missing request id"}` (400) for every id in the database. The
  admin "what did this request actually send" view was dead.
- **Symptom B — backup/restore polling never advanced.** `GET
  /api/settings/database/jobs/[jobId]` answered `{"error":"Missing job id"}` (400) on
  every poll, so the dashboard sat on a job that never reported progress or completion.
- **Symptom C — `POST /api/shutdown` threw before checking its token.** `headers()` was
  dereferenced directly, so `.get` was called on a Promise
  (`TypeError: headers(...).get is not a function`). Production-only guard returns 403
  earlier, so this surfaced in dev — the route could never authenticate.
- **Root cause.** Next.js 16 returns `params` and `headers()` as Promises for route
  handlers. Both routes read `context?.params?.id` / `context?.params?.jobId`
  synchronously, which on a Promise is `undefined` — the `if (!id)` guard then treated
  every well-formed request as malformed. Confirmed in the installed framework source,
  not from docs: `node_modules/next/dist/server/request/params.js` —
  `createRenderParamsInProd()` returns `makeUntrackedParams()`, which returns
  `Promise.resolve(...)`; `app-route/module.d.ts` declares
  `params?: Promise<Record<string, string | string[] | undefined>>`.
- **Fix.** `const { id } = await context.params` and `const { jobId } = await context.params`;
  `const authorization = (await headers()).get("authorization")`. The other 26 dynamic
  API routes already awaited correctly — this was two files out of twenty-eight, which is
  why the earlier sweep for `const { id } = params` missed them: both used the two-argument
  `(request, context)` signature instead of destructuring in the parameter list.
- **Also fixed — `defaultProps` on five function components.** React 19 ignores
  `defaultProps` on function components and dropped every one of them silently:
  `TrendCard`, `OverviewCards`, `Sparkline`, `ActivityHeatmap`, `AvailableModelsCard`.
  `trend = []`, `title = ""`, `visible = false` and friends were therefore `undefined` at
  render time, so `trend.length` and `.map()` calls could throw on the first mount. Each
  was converted to an ES6 default parameter, which is the form React 19 honours.
- **Audit scope.** Swept `src/` for the whole class rather than the reported instances:
  `context?.params`, `params.` outside `await`, synchronous `cookies()`, `headers()`,
  `draftMode()`, `searchParams` in server components, removed React 19 APIs
  (`ReactDOM.render`, `findDOMNode`, `createFactory`, string refs, legacy lifecycles).
  Remaining hits are all clean: every other dynamic route awaits, every `cookies()` call
  awaits, and the two `searchParams` reads that looked synchronous are inside
  `"use client"` components using `useSearchParams()`, which is not affected.
- **Verified.** `grep -rn "context?.params\|headers().get\|defaultProps" src` now returns
  zero hits. `next build` compiles the six touched files.

### Fixed — `Auth guard unavailable` stuck forever: a promise cached its own failure and never retried

- **Symptom.** Every dashboard request answered `{"error":"Auth guard unavailable"}`
  (HTTP 503) until the process was restarted. One transient failure at boot — a
  file briefly missing, an import that threw once — pinned the whole server.
- **Root cause: the load slot cached failure, not just success.** `getGuardModule()`
  guarded its work with `if (!guardModulePromise)`, so the module was imported at
  most once per process. On any failure the promise resolved to `null` and stayed
  assigned; the guard never ran again, and because the two call sites fail
  *closed* by design (503 rather than opening the gates), the cached `null`
  turned a one-off miss into a permanent outage.
- **Fix.** The slot is now re-armed from the promise's own `finally`, and only
  while it still points at that same promise — a settled failure clears the slot,
  the next request loads again, and a slow in-flight load is never duplicated or
  discarded. Fail-closed behaviour is unchanged: the current request still
  answers 503, and nothing is served unauthenticated in the meantime.
- **Second fix: the standalone layout no longer hard-fails the guard.** Both
  paths were built with a bare `path.join(__dirname, ...)`. When the server runs
  from `.next/standalone/` (the layout the production `start` script uses),
  `__dirname` is the standalone directory and neither `scripts/auth-guard-hooks.mjs`
  nor `src/dashboardGuard.js` lives directly under it — `existsSync` failed and
  the guard reported itself unavailable on every request. Resolution now probes
  `__dirname` and its parent, which covers both the repo root and standalone.
- **Verified.** A fixture that starts with neither file present returns `null`
  (fail-closed, correct); after the files appear, the very next call loads the
  module instead of returning the cached `null`. Pre-fix the second call stayed
  `null` forever. `node --check custom-server.js` clean.
- **Not a regression from the catalogue revert.** `tests/unit/dashboard-guard.test.js`
  reports 22 failures on a plain checkout: the suite's `vi.mock` for
  `@/lib/auth/dashboardSession` predates that module gaining the
  `getDashboardAuthSession` export. Reproduced identically on the unmodified
  tree — pre-existing mock drift, unrelated to the guard fix above.

### Fixed — Antigravity model catalogue restored: pruning against a free-tier sample hid models higher tiers serve

- **Reverted the catalogue trim from `4a31766`.** That revision reconciled
  `open-sse/providers/registry/antigravity.js`, the `MODEL_SYNONYMS` /
  `MODEL_PATTERNS` tables and several tests against one live
  `v1internal:fetchAvailableModels` call — from a single `free-tier` account.
  The inference made from it ("absent from this account" ⇒ "not served at all")
  was wrong upward: a Pro or Ultra plan serves `gemini-4-argon-*`, the
  `claude-*-5-5-*` family and the 3.6/3.7 flash ids, all of which the trim
  removed from the dashboard.
- **Restored.** `gemini-4-argon-{high,medium,low}` (and the unadorned alias),
  `gemini-3.7-flash-*`, `gemini-3.6-flash-*`, `gemini-3.1-pro-low`,
  `claude-sonnet-5-5-*`, `claude-opus-5-5-*` are advertised again; the 3.8 flash
  tiers map back onto `gemini-3.8-flash-tiered(<tier>)`; the `-disabled` suffixed
  gemini-4 spellings are dropped in favour of the enabled names a serving plan
  answers. The registry diff against `4a31766^` is now empty — 29 entries in,
  29 entries restored.
- **Second pass on `MODEL_SYNONYMS` (`3cd70b9`).** The first pass restored the
  registry but left two carries of the same free-tier sync behind:
  `gemini-3.6-flash-*` and `gemini-3.7-flash-*` still folded onto the 3.8 tier,
  where the pre-`4a31766` table pointed them at their own ids. Upstream answers
  those names directly, so folding pinned every 3.6/3.7 caller to 3.8
  regardless of what was requested. Both families now resolve to themselves —
  the registry advertises all six ids and `extractModel` already handled the
  `3.6/3.7/3.8-flash-tiered` paths. Dropdown no longer offers a name that folds
  silently onto a lower tier.
- **Stale comments corrected in the same pass.** Both files still carried the
  trim's narration ("claude 5.5 → not served on this tier", "gemini 3.6/3.7 →
  folded onto the 3.8 tier", self-referencing keys described as "the worst
  case" that "404'd upstream"). Those claims are the reason the table looked
  trimmed; left in place they would have re-justified the trim to the next
  reader. Rewritten to describe the restore and why one tier's fetch is the
  floor, not the ceiling.
- **Spoofing left untouched, deliberately.** The identity layer that shipped in
  the same revision — IDE version stamping (`antigravityIdeVersion.js`,
  `ANTIGRAVITY_IDE_VERSION` in `projectId.js`), the `BodyRewriter` /
  `RewriteBody` UA+project rewrite in Go, `NON_CHAT_URL_PARTS`, and the
  `URL_PATTERNS` generateContent matching — is preserved verbatim. Only the
  model catalogue was reverted.
- **Tests realigned to the restored catalogue** rather than to the trim:
  `antigravity-ide-version`, `antigravity-tier-claude55`,
  `antigravity-identity-spoof`, `gemini-38-integration` — each assertion that
  had been pinned to the trimmed set now asserts the restored set. Verified on
  the restored tree: core Antigravity suite 66 passed / 5 files in 446 ms;
  3.6 / 3.7 / 3.8 / claude-5.5 suites 17 passed / 3 files. The single failure
  (`gemini-36-integration`, cloudcode host list) reproduces on the unmodified
  tree — pre-existing, not caused by this revert. The full-suite run was
  deliberately skipped: twelve parallel workers exhaust the box, and the
  affected surface is verified file by file.

### Fixed — Dashboard navbar crashed on every load: `ERR_INVALID_ARG_TYPE` from a dynamic route that never awaited its params

- **`TypeError: Provided value cannot be bound to SQLite parameter 1.`** at
  `Object.get (src/lib/db/adapters/nodeSqliteAdapter.js:68)` via `connectionsRepo.js`
  fired on each dashboard render (the navbar path that loads GLM gift cards and
  ZCode status). Root cause was a Next.js 16 migration miss, not the database:
  dynamic route `params` became an async Promise in Next 16, so a bare
  `const { connectionId } = params;` reads `undefined`. That `undefined` travelled
  into `SELECT * FROM providerConnections WHERE id = ?` as a bind value, and
  `node:sqlite` — unlike `better-sqlite3`, which silently coerces — throws
  outright. Reproduced in isolation: `bind undefined => ERR_INVALID_ARG_TYPE`,
  `bind null => ok`.
- **Caller-side repair (the real fix).** Added the missing `await` at all five
  remaining sites: `src/app/api/usage/[connectionId]/glm-claim/route.js` (GET +
  POST), `src/app/api/usage/[connectionId]/glm-reset-cards/route.js` (GET + POST),
  and `src/app/api/usage/[connectionId]/zcode-bridge/route.js`. The sibling routes
  (`route.js`, `claude-reset`, `codex-reset-credits`) already awaited, which is how
  the regression hid — the pattern was known, three files were simply missed.
  A repo-wide audit of `src/app/api/` now reports **zero** un-awaited `= params;`
  across all 46 dynamic route handlers.
- **Adapter-side belt (defence in depth).** `cleanParams()` in
  `nodeSqliteAdapter.js` now maps `undefined → null`, so the two SQLite adapters
  stay interchangeable no matter which one the driver chain selects. Documented
  caveat: `WHERE col = NULL` is never true, so this converts a loud crash into a
  zero-row lookup — it must not be the only repair, which is why the caller-side
  `await` lands alongside it.
- Verified: adapter harness 7/7 (undefined no longer throws, valid id still
  resolves, NUL-byte stripping preserved on `run`/`get`/`all`), route harness 7/7
  (all six `[connectionId]` handlers carry `await params`), and a Promise-resolution
  simulation showing raw `params` yields `undefined` while `await params` yields the
  real id. DB suite unchanged — the same 3 pre-existing `db-concurrent` atomicity
  failures appear with the patch stashed, so no regression.

### Fixed — Antigravity 403 storm: quota cache went blind on free-tier accounts

- **Free-tier Antigravity connections returned `[403]: HTTP 403` on nearly every
  request (938 of 1341 logged attempts).** Two independent defects stacked:
  1. `getAntigravityUsage` skipped the entire per-model block for free-tier
     accounts (`if (!isFreeTier && data.models)`), so the returned quota map was
     `{}` for every free-tier read. `getAntigravityModelQuota()` then resolved
     `null` at the auth pre-filter (`src/sse/services/auth.js`), which read as
     "quota unknown" rather than "quota exhausted" — the account was never
     skipped and each request burned a fresh upstream 403 that was then recorded
     as an account error.
  2. `refreshGoogleToken` swallowed every non-OK OAuth response into a bare
     `return null`, so a revoked/`invalid_grant` refresh token was indistinguish-
     able from a transient network blip. The connection kept a dead bearer and
     retried forever instead of being flagged for reauth.

  The per-model block now runs for all tiers; on free-tier it projects the weekly
  family reading (`gemini_weekly` / `claude_gpt_weekly`) onto the per-model keys
  instead of trusting `fetchAvailableModels`, which reports the weekly limit as if
  it were a rolling window. `refreshAntigravityQuota` arms a short
  `TOKEN_REJECTED — CACHE_BLOCK 300s` window whenever upstream rejects the bearer
  (`authentication expired`, `invalid_grant`, `refresh_token*`), so the pre-filter
  skips a known-dead token rather than hammering upstream. `refreshGoogleToken`
  now classifies the OAuth failure (`permanent` + `code`) before returning.
- **Verified:** `antigravity-freetier-quota-smoke` against the live account before
  the fix resolved `null` for every model (`PRE_FILTER: BLIND`); after the fix the
  same path returns 16 quota keys and the pre-filter resolves
  `gemini-3.8-flash-high => 0% reset=…` (`PRE_FILTER: ARMED`). 18 Antigravity
  suites pass (123 tests), and the full unit suite is unchanged elsewhere.

### Changed — Runtime upgraded to Next.js 16.4.2 / React 19.2.4

- **The dashboard now builds and runs on Next.js 16 with React 19.** Twenty-four
  files were carried over from the pre-release line: the framework bump in
  `package.json`, the Turbopack build pipeline (`next build --webpack`, the
  `build:fresh` clean-build helper, `scripts/cleanBuild.mjs`), the standalone-asset
  copier, `next.config.mjs`, `custom-server.js`, provider model config, the
  dashboard guard, and the affected route handlers and SSE services.
- Verified on this host: `Compiled successfully in 2.7s`, 160/160 static pages
  generated, exit 0. Turbopack reports 22 non-fatal warnings.
- No merge was performed. The two branches share no common ancestor, so the upgrade
  was applied as a file-level carry-over, leaving this branch's commit history
  intact.

### Fixed — OpenCode daemon bridge: readiness parser matched no current build

- **Every free-lane request logged `[BRIDGE] OPENCODE daemon unreachable — falling
  back to TLS HTTP` and paid a readiness delay, even though the daemon binary was
  installed and booted cleanly.** The startup parser required two log lines to agree:
  a listening URL and a `server password <x>` line. Current daemon builds (1.19.x)
  emit the URL with an `opencode` prefix (`opencode server listening on http://…`)
  and no longer print the password line at all, so the match never settled and the
  worker was discarded in favour of the TLS HTTP path.
  The URL match now accepts both prefixes, and the password line is optional — when
  absent, the value injected via `OPENCODE_SERVER_PASSWORD` is reused for the auth
  header, which is the same secret the daemon booted with.
- **Readiness wait trimmed from 4s to 2s.** A failed spawn no longer stalls the
  request for the full window before falling back. Idle memory is unchanged.

### Fixed — Auth redirect: loopback port no longer stripped, IPv6 hosts parsed correctly

- **Opening the dashboard over `http://localhost:20128` bounced to port 80 and failed
  with ERR_CONNECTION_REFUSED.** The redirect builder scrubbed the internal node ports
  (`8080`, `20128`) off every host, including loopback — where the process actually
  listens — so the `Location` header came back as `http://localhost/login`. The port is
  now preserved when the request host is loopback (`localhost`, `127.0.0.0/8`, `[::1]`,
  `0.0.0.0`, `*.localhost`); on a public hostname the strip still runs, so no internal
  port leaks to a real domain. Verified: `localhost:20128` → `localhost:20128/login`,
  while `x.example.com` → `x.example.com/login`.
- **IPv6 loopback hosts were mis-split.** `host.split(":")` broke `[::1]:20128` into
  `[` + `:1]:20128`, yielding a malformed redirect target. Host/port parsing is now
  bracket-aware.

### Fixed — ZCode plan gateway: stable device identity, complete fingerprint

- **The plan gateway rejected turns with 405 code 3012 "unusual activity" because the
  caller's identity drifted.** The device mid was re-derived from a hash on every
  request instead of living on the connection, so the gateway saw a new device each
  turn. Login now mints a device id and a session seed once, stores them on the
  connection, and every later turn and usage read reuses them. Re-linking an account
  looks the existing row up by email/UUID and carries the same identity forward rather
  than registering a second device.
- **Session ids were scoped to the connection id only, so the absent-seed fallback was
  identical across accounts.** Sessions are now keyed through `HMAC(sessionSeed,
  connection)` — stable for one account, distinct between accounts.
- **`anthropic-version` and `anthropic-beta` were deleted from every request.** Both are
  part of the client identity bundle the gateway fingerprints, so dropping them
  mismatched the profile and produced the 405/3012 answer. Both are now declared
  explicitly on every lane, with the desktop client's SDK user agent rather than a bare
  `ZCode/<ver>` string.
- **App version was declared inconsistently across surfaces** — the chat executor and
  the start-plan usage read said `3.16.3` while the claim handshake said `3.17.1` and
  the plan resolver said `3.17.2`, so the gateway saw three different clients. All
  fingerprint constants now live in one module (`open-sse/config/zcodeIdentity.js`):
  start-plan lane `3.16.3`, coding-plan/usage lane `3.17.2`.
- **The claim sweep fell back to a hardcoded device mid** for every connection. It now
  uses the identity stored on the connection, so the handshake matches the chat turns.

### Fixed — Tunnel toggle: state now reflects the live process, not a build-time snapshot

- **The enable/disable buttons were no-ops.** Only the `status` probe had opted out of
  static optimisation; the six other tunnel routes (`enable`, `disable`,
  `tailscale-enable`, `tailscale-disable`, `tailscale-check`, `tailscale-install`) were
  still being evaluated at build time, so their POST answers were frozen into a `.body`
  payload. Clicking the toggle hit that snapshot and `enableTunnel()` never ran. All
  seven routes are now force-dynamic.
- **The toggle flipped back to OFFLINE on reload.** `isCloudflaredRunning()` treated a
  missing or stale PID file as "process is dead" and returned without ever checking the
  process table. After a server restart or when the data dir was swapped, a live
  cloudflared was reported dead, so `getTunnelStatus().enabled` was `false` while the
  tunnel was up. The PID file is now a fast path only: the probe falls back to scanning
  for a cloudflared quick-tunnel process and reclaims the file.
- **Enable took ~24 s to answer.** The route waited for a 15 s post-spawn health probe
  plus an 8 s DNS warmup before responding — long past the point the browser gave up, so
  the button appeared to do nothing. The probe is capped at 6 s, the warmup wait is gone,
  and monitoring starts in the background.
- **Duplicate cloudflared processes.** Because the process probe answered `false` with a
  stale PID file, the connectivity watchdog believed the tunnel was down every ~15 s and
  restarted it, stacking a second quick tunnel that raced the first for `state.json`.
  With the probe fixed the watchdog sees the live process and stands down; the manager
  also refuses to double-spawn when a process is up but state was lost.
- **The status poll was gated on the flag it exists to correct.** The dashboard polled
  only while it already believed the tunnel was enabled, so a single wrong read stayed
  wrong until a manual reload. It now polls unconditionally.

### Fixed — Antigravity: account fingerprint was one IDE generation behind

- Spoofed client version was `2.24.0` (macOS arm64) while the Antigravity desktop
  product has shipped `2.32.1` with a much newer language server. The IDE-version
  string and the `antigravity/hub/<ver> <os>/<arch>` user-agent are now sourced
  from a single constant (`open-sse/providers/shared.js`) and bumped to `2.32.1`.
- The OAuth config (`src/lib/oauth/constants/oauth.js`) now imports the version and
  user-agent instead of duplicating literals, so the token-exchange request and
  the runtime request headers can no longer drift apart.
- `ANTIGRAVITY_CHROME_VERSION` added so the `X-Goog-Api-Client` header matches the
  Electron/Chromium engine that the real hub reports.

### Fixed — Antigravity: six spoofing gaps closed across Node and MITM

- **One IDE identity, not three.** `open-sse/services/projectId.js` still stamped
  `ideVersion: "1.107.0"` while `open-sse/providers/shared.js` carried `2.32.1`.
  A caller sending the old value reached the upstream identity check as a
  generation-old client and was answered with `404 Requested entity was not
  found.` The module now imports `ANTIGRAVITY_IDE_VERSION` from `shared.js`, so
  every producer reads the same constant.
- **The MITM only rewrote two of six identity endpoints.** `URL_PATTERNS.antigravity`
  matched `:generateContent` / `:streamGenerateContent` only, so
  `loadCodeAssist` (the endpoint that returns `UNSUPPORTED_CLIENT`),
  `onboardUser`, `fetchAvailableModels`, and `retrieveUserQuotaSummary` passed
  through unrewritten. All four are now matched, and the new
  `NON_CHAT_URL_PARTS` entries keep them on the identity-rewrite path without
  being mistaken for chat traffic in `passthrough()`.
- **An absent `metadata` object silently disabled the rewrite.**
  `shouldRewriteMetadata` returned `false` when the incoming body carried no
  `ideVersion`, so a body with no metadata at all was forwarded untouched.
  `stampAntigravityIdentity()` now always writes `metadata.ideVersion`,
  `ideType`, and `ideName` on identity endpoints.
- **The chat path never got the spoof at all.** `applyAntigravityIdeVersionOverride`
  was called from `passthrough()` only; `intercept()` — the path chat traffic
  actually takes — rewrote nothing. `handlers/antigravity.js` now applies the
  override before dispatch and `server.js` rewrites on the intercept branch as
  soon as headers are read.
- **Client-version regex was greedy.** `/antigravity\/([^\s]+)/` captured
  `hub/2.32.1` as the platform token, so the rewritten user-agent came out as
  `antigravity/hub/1.0.0`. An anchored `UA_PLATFORM_RE` keeps the caller's
  platform and pins the version to `2.32.1`; `content-length` is recalculated
  after the body is stamped so the request cannot be truncated.
- **Model registry now mirrors the live catalogue.** `fetchAvailableModels`
  answers with 22 models; the registry advertised `gemini-4-argon-medium`
  (upstream: `-disabled`), `3.7-flash` (mapped to `3.8-flash-tiered`), and a
  `claude-*-5.5-*` family that no longer exists. Registry, `MODEL_SYNONYMS`, and
  the MITM `MODEL_PATTERNS` were synchronised to the catalogue the upstream
  actually serves.
- **Verified against a live account.** Identity handshake (`loadCodeAssist`,
  `fetchAvailableModels`, `retrieveUserQuotaSummary`, `onboardUser`) answers
  `200` with `currentTier: free-tier` and the provisioned project; an
  intentionally corrupt token still answers `401 UNAUTHENTICATED`, confirming
  the credential path is exercised. End-to-end chat through the router returns
  a live completion (`gemini-3.8-flash-medium` and `claude-opus-4-6-thinking`).
  The Antigravity suite went from 14 failing on the untouched baseline to
  122 passing / 0 failing, with no new failures across the wider run.
- `tests/vitest.config.js` now excludes `**/.next/**`: a stale standalone build
  was being collected as a second copy of the suite and double-reporting results.

### Added — Antigravity: persist `cloudaicompanionProject` + `tierId` from the OAuth exchange

- `mapTokens` in `src/lib/oauth/providers/antigravity.js` now resolves and stores
  `projectId` and `tierId` into `providerSpecificData` on the freshly created
  connection, so a brand-new account does not need to launch the Antigravity
  desktop app once just to obtain its provisioned project.
- `src/sse/handlers/chat.js` backfills `projectId`/`tierId` from
  `providerSpecificData` when a refreshed credential arrives without them, and
  promotes them onto the connection's top level fields the executors read.

### Fixed — Bulk add: connections could silently target `api.openai.com`

- Reported symptom: adding a batch of keys produced connections that all failed
  with `401` against OpenAI instead of the intended upstream.
- Root cause: `bulkCreateProviderConnections()` persisted
  `providerSpecificData: entry.providerSpecificData || {}` verbatim, and the
  executor resolved the URL as
  `credentials?.providerSpecificData?.baseUrl || OPENAI_COMPAT_BASE`, with
  `OPENAI_COMPAT_BASE` pointing at `https://api.openai.com/v1`. Any bulk entry
  that arrived without a per-entry `baseUrl` therefore sent its non-OpenAI key
  straight to OpenAI.
- Two-layer fix. First, `bulkCreateProviderConnections()` now inherits `baseUrl`
  from the owning provider node (new helper `resolveNodeBaseUrl(db, provider)` in
  `src/lib/db/repos/connectionsRepo.js`; the node id is the connection's
  `provider` value, verified against the live DB). Second, `BaseExecutor` gained
  `compatFallbackBaseUrl(credentials)`, wired into the `openai-compatible-*` and
  `anthropic-compatible-*` branches of `buildUrl` in both
  `open-sse/executors/base.js` and `open-sse/executors/default.js`, so
  pre-existing connections with an empty `providerSpecificData` fall back to a
  configured base URL instead of the OpenAI default.

### Fixed — MITM: stale Antigravity model mapping

- Ported the functional part of the upstream `/dashboard/mitm` update: the
  Antigravity `MODEL_SYNONYMS` / `MODEL_PATTERNS` in `src/mitm/config.js` now
  resolve `gemini-default` to `gemini-3.8-flash-medium` and recognise the
  Gemini 3.6 and Claude 5.5 model families. The remaining upstream differences
  were cosmetic (brand rename, hardcoded colors) and were not ported.

### Fixed — Build could not complete: obfuscated `dynamic` export in share route

- `bun --bun next build` aborted with a Turbopack "can't recognize the exported"
  error from `src/app/api/keys/[id]/share/route.js`, which had been replaced by a
  large obfuscated body that expressed `dynamic` as a call expression.
- Restored the literal `export const dynamic = "force-dynamic";` line. No logic
  changes were made to that file. The build now completes.

# v0.1.0 (2026-11-14)

### Fixed — Tunnel toggle frozen by a build-time snapshot of `/api/tunnel/status`

- Root cause: `GET /api/tunnel/status` took no request argument and read no dynamic
  API, so Next.js statically optimised it during `next build` and emitted a
  `status.body` payload containing the tunnel state captured at build time. The
  server kept answering from that frozen body, which is why the dashboard button
  never changed when the tunnel state changed and why a page refresh snapped the
  switch back to "off".
- The route now opts out of static optimisation (`dynamic = "force-dynamic"`,
  `revalidate = 0`, `fetchCache = "force-no-store"`), so every request probes the
  live process and `state.json` instead of replaying the build snapshot.
- Verified end to end against the running server: enable → status reports the new
  URL, disable → `running:false` and cloudflared reaped, re-enable → reports the
  new URL again.

### Fixed — Tunnel status stuck at "off" while cloudflared was running

- Root cause: `GET /api/tunnel/status` served tunnel/tailscale probes from a
  process-lifetime cache (`global.__tunnelStatusCache`). On a long-lived server the
  cached probe was written *before* the tunnel was enabled, so the dashboard never
  saw the state change: `settingsEnabled:false`, `running:false`, empty `tunnelUrl`
  — even though `cloudflared` was up, `settings.tunnelEnabled` was `true`, and
  `state.json` held a valid `shortId`/`tunnelUrl`.
- The route now probes `getTunnelStatus()` / `getTailscaleStatus()` on every request
  and the short-lived cache was removed. Download progress was already live.
- `getTunnelStatus()` no longer trusts a lone `settings.tunnelEnabled` read: a
  present `state.json` `shortId` is treated as evidence the tunnel is up too, so a
  settings read that lands mid-write (or on a stale adapter handle) cannot flip the
  toggle back off.
- Verified on the running server: enable → `enabled:true, running:true` with a live
  public URL; the toggle now tracks enable/disable immediately. Version unchanged (stable `0.2.5`).

# v0.1.0 (2026-11-13)

### Fixed — MiniMax Code: "this device code can no longer be exchanged" after a successful login
- Root cause: the `/device-code` leg sends a PKCE S256 challenge for MiniMax Code,
  but the `/poll` leg still listed both MiniMax providers in `noPkceProviders` and
  passed `null` as the verifier. MiniMax binds the granted device code to the
  challenge, so the first exchange failed on a PKCE mismatch — and because an OAuth
  device code is single-use, the failed attempt burned it. The user saw
  "Connection Failed / this device code can no longer be exchanged" *after*
  finishing the browser login, which made it look like the login had failed.
- `minimax-code` and `minimax-code-global` are removed from `noPkceProviders` so
  they fall through to the PKCE branch and forward `codeVerifier`.
- That branch now also forwards `extraData`; MiniMax still needs
  `extraData._minimaxPollByUser` to select `user_code` over `device_code`.
- Verified against account.minimax.io: device code is issued, then polled with the
  verifier and returns `authorization_pending` (accepted, awaiting user) instead of
  a burned code. Other `noPkceProviders` members are device-code flows without
  PKCE and are unaffected.
### Fixed — MiniMax Code: opaque "fetch failed" replaced with a diagnosable error
- `minimax-code` / `minimax-code-global` surfaced transport failures as a bare
  `fetch failed`, which the OAuth modal rendered as "Connection Failed" with no
  hint of the endpoint that died. The China site (`account.minimax.cn`, Aliyun
  Beijing) is unroutable from several regions while the international site
  (`account.minimax.io`) resolves fine, so the two flows were indistinguishable
  to the user.
- `postForm` now wraps `fetch` and raises `MiniMax Code could not reach <host>
  (fetch failed): <UND_ERR_CAUSE>. This is a network/egress problem, not a
  credential problem — ...`, naming the host and the underlying undici cause.
- Behaviour on a reachable host is unchanged; verified against
  `account.minimax.cn` (CONNECT_TIMEOUT, now reported by name) and
  `account.minimax.io` (HTTP 200, device code issued).
## MiniMax Code sign-in failed with "requires a PKCE code challenge":
- **Fixed**: the device-code route exempted MiniMax from PKCE and passed
  `codeChallenge: undefined`, but the shared provider's device-code request
  carries PKCE S256 and hard-throws without a challenge. Both ids were moved
  off the no-PKCE device list so they receive `authData.codeChallenge` again.
## MiniMax Code could not be signed into at all: the sign-in modal never reached its device-code branch

The MiniMax Code providers (both the China site and the international one) shipped with a full OAuth implementation — a PKCE S256 device flow against `account.minimax.cn` / `account.minimax.io`, registered in the provider table and covered by unit tests — but the dashboard's sign-in modal did not know they existed. Three separate lists in the sign-in path each had to name a provider before any of that code could run, and none of them named MiniMax.

The sign-in modal keeps its own list of providers that use the device-code flow, and a provider missing from that list falls through to the authorization-code path instead. MiniMax's `/authorize` correctly returns `authUrl: null` (it has no redirect to offer — the flow hands the user a code to type in), and the modal's guard against opening a null URL then refuses with "uses device-code login but is not wired in the OAuth modal device-code list". The sign-in never started. Registering MiniMax in the device-code list is what makes the code that was already written actually reachable.

Two matching gaps sat behind it on the server, both of which would have surfaced only after the modal could get that far. The poll endpoint forwards per-provider state to the provider's token call, which MiniMax needs for its user-code variant: MiniMax's China site sometimes answers the initial device-code request without a `device_code` at all, and its variant polls the token endpoint with the `user_code` in that slot instead. The provider implementation switches on a flag returned from the device-code response, and the modal has to carry that flag back into the poll body for the switch to see it — neither the flag nor the poll branch existed. The poll endpoint also classified MiniMax in its PKCE group, which sends no per-provider state and demands a code verifier; MiniMax's user-code variant has no verifier to send, so it belongs in the non-PKCE group with the other device-code providers.

Fixed: added both MiniMax providers to the modal's device-code list, to the device-code request list and to the poll's non-PKCE list, and taught the modal to carry the poll-by-user flag into the poll body. Both the China and international sites are covered. Version held at 0.2.5.
Fixed: added both MiniMax providers to the modal's device-code list, to the device-code request list and to the poll's non-PKCE list, and taught the modal to carry the poll-by-user flag into the poll body. Both the China and international sites are covered. Version held at 0.1.0.

## Deploy Relay menu: the Cloudflare item lost its click, and Deploy Worker gave no feedback

Two defects in the relay deploy path on the proxy-pools dashboard.

The first is the menu item itself. Every `<Button>` rendered a bare `<button>`
with no `type`, so inside a `<form>` it defaulted to `type="submit"` — the
browser's implicit submit behaviour, not a click handler. The relay menu sits
where an enclosing form is present, and the Cloudflare entry is the first item
in it, so its click was being consumed by an accidental submit instead of
`openCloudflareModal()`. The rest of the entries sat further down the menu and
are reached differently, which is why only this one looked dead.

`Button` now pins `type="button"` unless the caller passes one. All sixteen
`<Button type="submit">` call sites keep submitting, because an explicit type
still wins. This is the correct default for a UI kit: a button is a UI
affordance until it is told otherwise.

The second defect is the modal's own action. `Deploy Worker` toggled
`deploying` but never rendered that state, so the button looked identical
before, during and after the request — the same dead-button impression even on
a successful deploy, and no indication that a slow Worker upload was still in
flight. It now takes `loading={deploying}`, which reuses the spinner and
disable path every other long-running action in the app already uses.

Reported against the proxy-pools relay menu; neither defect is specific to
Cloudflare — any relay deploy from that menu runs through the same `Button`.

## Proxy pool / Cloudflare relay writes fail on an upgraded database

Symptom reported on a running install:

    Error deploying Cloudflare relay: SqliteError: NOT NULL constraint failed:
    proxyPools.url

The route is not at fault. `proxyPools` stores its payload in a JSON `data`
column and the insert never mentions `url`. The database on disk still carried
the legacy `url NOT NULL` column, and `CREATE TABLE IF NOT EXISTS` never
rebuilds a table that already exists — so the old column stayed and rejected
every insert.

Fix: the schema sync no longer only adds columns. It also detects columns that
the current schema no longer declares and that would block a write — `NOT NULL`
without a default — and removes them, falling back to a full table rebuild when
SQLite refuses a direct drop. Existing rows and declared columns are preserved;
harmless nullable/defaulted leftovers are left in place.

An upgraded database now migrates itself on boot. A fresh database is
unaffected.

# v0.2.4 (2026-11-13)
# v0.2.4 (2026-11-13)

## A shadowed reserved prefix falls through to its built-in

A provider node whose prefix collides with a built-in provider id or alias
(`oc`, `openai`, `anthropic`, `google`, `cf`, …) previously disabled the
built-in route outright. The resolver skipped the node-lookup block whenever
the prefix was reserved, so a node registered on `oc` could not be reached at
all, while a node registered under a reserved prefix from an older layout still
won the lookup and turned `oc/<model>` into a hard `404 No credentials are
serving …`. Either way the built-in provider never saw the request.

The node lookup now always runs, and a node that shadows a reserved prefix is
only allowed to win when it actually holds an active connection. A node with
no credentialed connection is skipped and the reserved built-in keeps the
route. A node whose connections cannot be read preserves the previous
behaviour, so a database hiccup cannot silently reroute traffic.

This restores the intended three-way behaviour for reserved prefixes:

- node with credentials → node wins, as before;
- node without credentials → built-in takes over, no 404;
- plain `npm start` with the bridge withdrawn → the built-in provider serves
  `oc/<model>` unchanged, because the bridge is a dispatch concern and is not
  registered as a node.

The name that is currently shadowed is logged once per resolution with the
node id and the reason it was skipped, so a misconfigured node is visible
instead of silently dropped.

`getProviderConnections` is now imported by the resolver to make that decision.

# v0.2.3 (2026-11-13)

## Close the anonymous model-catalogue and usage surfaces

Two families of dashboard read routes sat behind a path-prefix rule that was
wider than the routes themselves. The guard compared a request path against a
list of literals with `pathname === p || pathname.startsWith(p + "/")`, and two
of those literals named a *parent*, not a leaf:

- `/api/models` published every child under it.
- `/api/usage` published every child under it.

So `GET /api/models/catalog`, `/api/models/custom`, `/api/models/disabled`,
`/api/models/alias`, `/api/models/availability` and `/api/models/catalog-sync`
answered 200 to a caller carrying no credential at all. The catalogue route
returns the installed-model inventory, every custom model declared per provider
and the active node list, and it resolves each custom provider entry by calling
that provider's own `/models` with the configured key. `/api/usage/api-keys`
answered 200 too, returning one row per generated key with masked key values,
quotas, token usage and creator names.

The distinction that made this worse than a scoped allowlist leak: it was not
tied to any one team or key. Anything that could reach the host read the whole
inventory, and the usage children resolved an anonymous caller to the
unrestricted session because `getSessionContext()` returns `FULL_PERMISSIONS`
and a null key filter when there is no session — the routes below it were
written assuming the guard had already rejected the request.

- `PUBLIC_MODELS_DISCOVERY_PATHS` and `PUBLIC_USAGE_DISCOVERY_PATHS` are new
  exact-match sets. The roots stay public (the claim/market portals and external
  clients read `GET /api/models` and `GET /api/usage` with no session); every
  child now falls through to the deny-by-default `/api/*` rule and requires
  dashboard auth.
- `isPublicApi` treats `/api/models` and `/api/usage` as exact-only; every other
  entry in the flat public list keeps its old prefix behaviour, so nothing else
  moved.
- `isModelsDiscoveryPath` reads the same literal set instead of a hardcoded list
  with `/api/models/` and `/api/model/` prefix branches, which is what let a
  discovery classification bleed onto the catalogue children.
- `/api/auth/oidc/*` and `/api/auth/saml/*` are unchanged: they stay reachable
  unauthenticated by design (callback and ACS legs are the identity provider
  calling in) and each handler runs its own check.

Verified against the guard module directly: 20 routes that were reachable
anonymously are closed, and 15 public routes including `/api/models`,
`/api/models/test`, `/api/usage`, `/api/v1/models`, `/api/v1beta/models`,
`/api/vouchers/claim` and the auth/health roots still return public, with zero
regressions.

Also carries the model-listing allowlist work: `/v1beta/models` and
`/v1/models/info` now share one allowlist source, so the two endpoints agree on
which ids a team-scoped key may see instead of one being the more permissive
oracle for the other.

# v0.2.2 (2026-11-13)

## Give the Windows build worker an off switch, and read build toggles from .env

The production build still died with `Ineffective mark-compacts near heap limit`
on Windows after v0.2.1. The tracing fix was real and stayed in — the config
validator warning is gone — but a second, independent cause was hiding behind it.

`experimental.webpackBuildWorker` was hard-coded to `true`. Nothing could turn it
off: `NEXT_DISABLE_WEBPACK_BUILD_WORKER=1` was named in the comment above it, but
the flag was never wired to anything, so the value never changed and the run
still climbed to the heap ceiling — 4 GB, 6 GB and 8 GB builds all died at the
limit after 11-16 minutes, each one stopping within a few MB of whatever ceiling
it was given.

The same shell did not reach the other toggle either. `NEXT_DISABLE_MEMORY_OPTIMIZATIONS=1`
was read straight from `process.env`, and on Windows the config is loaded in a
child process that does not reliably inherit `set VAR=1` from the launching
shell, so the documented escape hatch silently did nothing there.

- `webpackBuildWorker` now follows a real toggle, and defaults to **off on
  Windows** — where the forked child neither receives the shell's `NODE_OPTIONS`
  nor frees its heap between invalidation passes — while staying on for
  Linux and macOS. `NEXT_DISABLE_WEBPACK_BUILD_WORKER=1` forces it off
  everywhere, `=0` forces it on.
- Build toggles are read from the environment first and then from `.env`, so a
  switch set in the project file works on every platform instead of only where
  the variable happens to be inherited.
- Linux behaviour is unchanged: worker on, `webpackMemoryOptimizations` on,
  `Compiled successfully`, peak 2223 MB in 1:49.

Verified on the server: default resolves `webpackMemoryOptimizations: true`,
`webpackBuildWorker: true`; `NEXT_DISABLE_WEBPACK_BUILD_WORKER=1` resolves
`false`; `NEXT_DISABLE_MEMORY_OPTIMIZATIONS=1` drops the key entirely.

## Stop the production build walking the Windows profile into a heap death spiral

The `next16` line still declared `experimental.serverComponentsExternalPackages`.
Next 15 renamed that key to the top-level `serverExternalPackages`, and Next 16
rejects the old spelling outright. The failure was not cosmetic: the unresolved
key makes the config validator drop the tracing block from the resolved config,
so `outputFileTracingRoot` and its excludes never applied. On a Windows checkout
the file tracer then followed the legacy "Application Data" junction — which
points at the profile it already lives in — until the scandir loop pushed the
build heap past its ceiling.

Symptoms it produced, all from the same root cause:

- `Unrecognized key(s) in object: 'serverComponentsExternalPackages' at "experimental"`
- `FATAL ERROR: Ineffective mark-compacts near heap limit` after ~11 minutes
- `build worker exited with code: 134` (SIGABRT)

### Fixes

- `next.config.mjs` detects the installed Next major and only declares the
  legacy `experimental.serverComponentsExternalPackages` key on Next <= 14. On
  Next 15/16 the key is absent, which is what the validator requires — an
  explicit `undefined` is not enough, the key itself must not be present.
- The Windows profile junction set (`Application Data`, `Local Settings`,
  `Recent`, `SendTo`, `Start Menu`, `Templates`, `NetHood`, `PrintHood`, and the
  rest of the self-referencing legacy names) is excluded from file tracing, along
  with `npm-cache` and `node_modules/.cache`.
- `productionBrowserSourceMaps: false`. Source maps are the second-largest
  consumer in a production webpack pass and the standalone output never ships
  them.

### Measured

Same machine, same Next 16.4.6, build heap left at the Node default:

- Peak resident set: 4062 MB (failing) to 1802 MB, a 56% drop
- Wall clock: ~694 s to 50.8 s
- Config validator warnings: 1 to 0

# v0.2.0 (2026-11-13)

## Update to Next 16, with a build that survives a small machine

The dashboard and gateway move from Next 14 to Next 16 (React 19), matching the
`next16` line. The more important half is why the previous attempt at that
upgrade could not be built: the production build ran the JavaScript heap out of
memory on a consumer Windows machine, and it did so twice — at the default
ceiling and again with `--max-old-space-size=8192`. A larger ceiling cannot fix
a run that already fails at the ceiling, so the peak itself had to come down.

- `next.config.mjs` now sets `webpackMemoryOptimizations` and
  `webpackBuildWorker`. The first drops the caches webpack retains between
  invalidation passes, which is where the heap accumulates; the second runs the
  compilation in its own worker so the framework's overhead no longer stacks on
  the same heap the bundler is saturating. Both lower the peak rather than raise
  the limit.
- Both are reversible for diagnosis: `NEXT_DISABLE_MEMORY_OPTIMIZATIONS=1`
  restores the previous behaviour without a code change.
- `scripts/cleanBuild.mjs` and its `build:fresh` script remove the previous
  `NEXT_DIST_DIR` before compiling. Reading a stale route graph back on top of
  the new build is the largest avoidable per-run spike, so consecutive builds
  stay flat.
- `NEXT_DIST_DIR` is respected, so a parallel side-by-side build is not deleted.

## Breaking

Next 16 and React 19. Nothing else changes — the routing, translation and
persistence paths are untouched.

# v0.2.0 ({date})

## Update to Next 16 with a build that survives a small machine

The dashboard and gateway move from Next 14 to Next 16 (React 19), matching the
 line. The more important half is why the previous attempt at that
upgrade could not be built: the production build ran the JavaScript heap out of
memory on a consumer Windows machine, and it did so twice — at the default
ceiling and again with . A larger ceiling cannot fix
a run that fails at the ceiling; the peak itself had to come down.

-  now sets  and
  . The first drops the caches webpack retains between
  invalidation passes, which is where the heap accumulates; the second runs the
  compilation in its own worker so the framework's overhead no longer stacks on
  the same heap the bundler is saturating. Both lower the peak rather than raise
  the limit.
- Both are reversible for diagnosis: 
  restores the previous behaviour without a code change.
-  and its  script remove the previous
   before compiling. Reading a stale route graph back on top of
  the new build is the largest avoidable per-run spike; builds are now flat
  between consecutive runs.
-  is respected, so a parallel side-by-side build is not deleted.

## Breaking

Next 16 and React 19. The tree is unchanged otherwise; nothing else in the
routing, translation or persistence paths is touched.

# v0.1.0 (2026-11-09)

- **Rotate an API Key From the API (Secret Swap Without Losing Access)**:
  - New `POST /api/keys/[id]/rotate` mints a fresh secret for an existing key and keeps its id, name, `isActive` and access config — a leaked or shared key can be swapped without rebuilding its restrictions by hand. `rotateApiKey()` sits with the other key repositories and uses the server's own machine id, so a legacy `sk-{random}` key also upgrades to the current `sk-{machineId}-{keyId}-{crc8}` shape as it rotates.
  - The response uses the same flat shape as `POST /api/keys` (the object carries the new secret in `key`), so a client that created a key does not have to special-case this endpoint.
  - Rename already existed in this fork — `PUT /api/keys/[id]` accepted `name` with duplicate detection — and its validation now runs through the same shared `keyName` helper as create, which adds the 100-character cap.
  - Verified live on a throwaway key: secret changed; id, name, `allowedModels` and `isActive` preserved; the old secret is rejected with **401**; the new secret is accepted with **200**. Probe keys were deleted afterwards (9 keys remain, none of them test keys).
  - The upstream PR also shipped dashboard UI for rename + rotate. That is not ported here because this fork's `EndpointPageClient` has since diverged (anti-abuse work); the endpoint is fully usable over the API in the meantime.
- **Image Generation Now Honours the Proxy Configuration**:
  - The image pipeline ignored proxies entirely: unlike `chatCore`, `imageGenerationCore` never read `connectionProxyEnabled` / `connectionProxyUrl` / `vercelRelayUrl` / `connectionProxyPoolId`, so every image request left on the host's own address while chat traffic was tunnelled. It now resolves the same `proxyOptions` shape chat uses, logs the same `[PROXY]` line, and routes through `proxyAwareFetch`.
  - Covered: the main request and the post-refresh retry, `refreshCredentials`, `urlToBase64` (image-URL providers plus both base64 fallbacks), the adapter `parseResponse` bag, and the executor-delegating adapters. The polling loops in `blackForestLabs`, `falAi`, `nanobanana` and `runwayml` poll through the proxy too, and the Antigravity adapter forwards `proxyOptions` into the executor along with its own 401/403 refresh-and-retry.
  - Verified in-process with a dead proxy (`http://127.0.0.1:1`): without one there is no proxy log and the call goes direct; with one the line `[PROXY] BLACK-FOREST-LABS | probe-model | conn=unknown | pool=none | url=http://127.0.0.1:1` appears and `proxyAwareFetch` attempts the hop. Live image request still answers 200 with a real image.
  - Note: as with chat, a failed proxy falls back to a direct connection unless `strictProxy` is set — unchanged semantics, now applied to image traffic as well.
- **Expose Reasoning Levels on `/v1/models` and Write Effort Variants for OpenCode**:
  - `/v1/models` now publishes `thinking_levels` — the same selectable set the dashboard picker uses — so a client can build its effort selector straight from the gateway instead of keeping a per-model table of its own. The field is omitted entirely for a model with no reasoning.
  - **Live: 505 of 674 models now carry it (was 0).** e.g. `ag/gemini-4-argon-high → ["low","medium","high"]`, `cc/claude-opus-5-5 → ["low","medium","high","xhigh","max"]`, `oc/glm-5.3-flash-free → ["minimal","low","medium","high","xhigh"]`.
  - `POST /api/cli-tools/opencode-settings` now writes opencode `variants` (`{level: {reasoningEffort: level}}`) per model, derived from those same levels, resolving the `alias/model` form through `ALIAS_TO_ID` / `PROVIDER_ID_TO_ALIAS`. Variants the user has already tuned are preserved — generated only when absent.
- **OpenCode Free Lane: Retry Transient Overload, Drop Spent Sessions**:
  - The free lane sheds load with `429 {"message":"The inference service is overloaded…"}` even after the request passes the TLS gate. The executor now classifies a gated rejection: `overloaded` → retry with backoff (8 attempts, 800 ms → 4 s, ~20 s total, abort-aware); any other 429 or a 403 → treat the session as spent and drop the memoised id, so the next request mints a fresh one instead of reusing a flagged session until restart. Every other response is handed back untouched, and the discarded 429's stream is released rather than left half-read.
  - Verified live: a real quota 429 (`Free usage limit reached`) is classified as session-spent and returns in ~4 s instead of looping for 20 s.
- **Stream Watchdog: One Budget, Two Named Phases + Antigravity Headroom**:
  - The stall timer now reports the phase it caught: with no upstream byte yet it aborts as `stream first-chunk timeout` (prefill), mid-stream as `stream stall timeout`.
  - Antigravity declares `stallTimeoutMs: 600000` — Argon high-reasoning prefill can exceed the global budget on large contexts.
  - `RESPONSES_EVENT.REASONING_TEXT_DELTA` added to the stream-event schema.
  - Note: the upstream companion change (releasing the empty-content peek on the first non-empty reasoning frame) belongs to the combo empty-failover subsystem, which this fork does not carry, so that release is not part of this port.
- **Port Upstream Fixes: Codex/Claude Identity Staleness, Antigravity Schemas, STT Multipart, Zed Tool Errors**:
  - **Codex identity**: advertises CLI `0.167.1` (was `0.159.0`). OpenAI began refusing `gpt-6.1-sol` from older identities with *"The 'gpt-6.1-sol' model requires a newer version of Codex"*.
  - **Codex extended context**: registered `gpt-6.1-sol[1m]` and `gpt-6.1-terra[1m]`, and taught `handleChat` to keep the `[1m]` marker when the registry genuinely resolves it — an extended-context request used to be stripped down to the base model and quietly ran on the base window. Client-annotation cases are still stripped as before.
  - **Claude identity**: advertises Claude Code `2.1.290` (was `2.1.280`, which Fable 5.2 rejects as `claude_code_version_too_old`), and registers `claude-fable-5-2` with its capabilities and pricing.
  - **Antigravity schemas**: `~optional` added to the unsupported annotations, so a tool schema carrying it no longer earns `400 INVALID_ARGUMENT: Unknown name "~optional"`.
  - **STT multipart**: uses undici's `FormData`. The global Web-API polyfill lacks undici's internal symbols, so Node's `fetch` fell back to `String(body)` and sent a literal `"[object FormData]"`.
  - **Zed / Claude wire**: every `tool_result` now carries `is_error` as a bool, so a failed tool call is no longer presented as a success.
  - Verified: the new codex identity, the `[1m]` marker resolving through `parseModel` / `isValidModel`, the new Claude model, `~optional` in the constraint list, and the extended-context capability; build clean and service live.
- **Fix 502 on Proxied OpenCode Requests — `cacheKey is not defined`**:
  - `opencodeTlsFetch` read a `cacheKey` that only existed inside `getSession`. When a proxied OpenCode call came back **429**, the cleanup line threw `ReferenceError: cacheKey is not defined`; the catch logged `[OpenCodeTLS] Session fetch failed (cacheKey is not defined)` and, in strict-proxy mode, rethrew it — which surfaced as **502** on proxied traffic while direct calls quietly fell back to native `fetch` and kept working. That asymmetry is exactly what the request log showed.
  - Proxy normalization and the cache key are now one pair of helpers — `normalizeProxyUrl()` / `sessionKeyFor()` — used by **both** functions, so a session is deleted under the same key it was stored with. The failure path also deletes the normalised key now instead of the raw `proxyUrl`, which used to miss the cache entry entirely and leave a broken session behind.
  - Verified two ways: driving the 429 branch through a local 429 server returns a `429` Response with no ReferenceError and no warning (it previously logged `Session fetch failed (cacheKey is not defined)`), and a live `oc/glm-5.3-flash-free` request through the router now answers **200** with the expected completion.
- **Share Monitor Restyled to the Workspace Theme, Now With Latency and Usage Detail**:
  - The public share page used a standalone dark palette of its own, so it ignored the workspace theme. Rebuilt in the dashboard's own instrument-plate language from the shared tokens — `rounded-[6px]`, one hairline border, divided header strip, ember accent bar, uppercase micro-labels, tabular figures — so it now follows the ember palette in both light and dark.
  - Added real readings rather than decoration: time-to-first-token and total latency (avg / p50 / p95 plus a spread bar, read from the retained request details), a 14-day requests-per-day column chart, a model-mix bar list, a succeeded/failed split, and a newest-first recent-requests table.
  - Every chart is hand-authored inline SVG bound to the theme's colour tokens — no chart library, no generated imagery, no placeholder data; a panel with nothing to show says so instead of drawing a zero.
  - Verified: `/share/<token>` answers 200 with every panel populated.
- **Fix Share Links Pointing at the Server's Own Bind Address**:
  - Links minted from a key row came out as `http://0.0.0.0:3000/share/<token>` — unopenable — because the URL was built from the Next server's own origin, and that server binds `0.0.0.0`. New `src/lib/publicUrl.js` resolves the origin from the host the caller actually used (`x-forwarded-host` + `x-forwarded-proto`, `x-9r-forwarded-host`, then `host`), falls back to a configured `PUBLIC_BASE_URL` / `BASE_URL` / `NEXT_PUBLIC_BASE_URL`, and only then to the request origin with a loopback/wildcard host rewritten. A bind address is never handed out.
  - `GET`/`POST /api/keys/[id]/share` now use it, and the share modal prefers the browser's own `window.location.origin` when displaying and copying a link — so the copied URL is the host the operator is actually on, whatever the proxy does.
  - Verified live: behind the proxy the link resolves to `https://x.aikernel.qzz.io/share/KYXy7rNbJZhneR_JWV85DElJ`; hit directly it resolves to `http://127.0.0.1:3000/share/<token>`. Equivalence of the resolver was checked against its predecessor across proxy, direct, wildcard, funnel and no-header requests — identical output on every case.
- **Anti-Abuse Controls Wired Into the Dashboard**:
  - **Console Log** now has two tabs: the live log, and a **Banned IPs** panel listing manual bans next to the automatic auto-jail rows — with a ban form (IP, reason, minutes; `0` = permanent), refresh, and an Unban that clears whichever tier is holding the address.
  - **Bulk edit keys** gained *Denied models pattern* and *Allowed providers*. They live in the separate `apiKeyAcls` table, so they travel as a nested `acl` and are written once per selected key rather than through `keys/bulk`.
  - Every key row has a **Share usage** action: mint a read-only `/share/<token>` link (default 30 days, `0` = never), copy it, watch its view count, revoke it.
- **Anti-Abuse Guard: Durable IP Bans, Per-Key Deny/Provider ACL, Public Usage Shares**:
  - Three **new** tables — `ipBans`, `apiKeyAcls`, `shareTokens` — with `SCHEMA_VERSION` 15 → 16 (additive sync creates them; the version bump also takes the pre-schema backup). They are separate on purpose: `apiKeys` and `teams` keep the exact shape an older build expects, so an exported database still restores into a build that has never heard of these tables.
  - New `src/lib/db/repos/abuseRepo.js`: ban CRUD + `isIpBanned` (an expired row prunes itself on read), per-key ACL get/set/delete, and share-token mint / resolve / revoke / touch. Model patterns reuse `allowedModels.js`, so a **deny** pattern means exactly what an **allow** pattern means (`gpt-4*`, `*opus`, exact id).
  - Enforcement in `validateApiKey` (`apiKeysRepo.js`): a banned client IP is refused **before any key is looked up** (new `IP_BANNED`, so a blocked client cannot probe which keys exist), and the key's — or its team's — `apiKeyAcls` row is consulted for `MODEL_DENIED` and `PROVIDER_NOT_ALLOWED`. `chat.js` maps all three reason codes to explicit 403s.
  - Routes: `GET/POST/DELETE /api/security/bans` (manual bans are listed beside the automatic jail `ipJail.js` already ran — two tiers: durable/human vs temporary/automatic), `GET/POST/DELETE /api/keys/[id]/acl`, `GET/POST/DELETE /api/keys/[id]/share`.
  - Public `GET /share/<token>`: a read-only monitor for one key — all-time / today / this month requests and tokens, error count, success rate, recorded cost, plus a view counter. Added to `PUBLIC_WEB_PAGES` so it needs no session. It answers with aggregates only; no key value, no provider credential, and no way to make a request.
  - Verified locally: ban → durable row with expiry and a 403 at the gate; a denied model on a real key → `403 {"message":"Model \"opencode/gpt-4o\" is denied for this API key"}`; `/share/<token>` renders unauthenticated with HTTP 200. All smoke-test rows (ban, ACL, share token) were reverted afterwards.
- **Retire Five Providers (DuckDuckGo Web, Koma Free, OpenSatan, Ptero, Kilo Gateway)**:
  - Deleted `open-sse/providers/registry/{duckduckgo-web,koma-free,opensatan,ptero,kilo-gateway}.js` and their executors `{koma-free,opensatan,ptero,kilo-gateway}.js`; removed every import/map/export from `providers/registry/index.js` and `executors/index.js`.
  - Dropped the leftover special-cases: the `opensatan` no-auth shortlist in `executors/base.js`, the `kilo-gateway` no-auth injection in `src/sse/services/auth.js`, the `kilo-gateway` validation case in `/api/providers/[id]/test/testUtils.js`, the icon-map entries in `providerIcon.js`, and the Telegram bot's provider menu + callback regex.
  - Purged any `providerConnections` rows for those ids (0 rows existed).
- **OpenCode UA Version Now Read From OpenCode's Own Updater**:
  - New `open-sse/services/opencodeVersion.js`: the version comes from `https://opencode.ai/update/api/latest/cli/npm`, refreshed in the background at most every 6h, with `2.2.5` as the cold-start floor and `OPENCODE_VERSION` as an explicit pin. Never blocks a request.
  - `executors/opencode.js` and `executors/opencode-zen.js` no longer carry hardcoded versions (`2.2.5` / `2.0.32`) — both compose the UA per request via `getOpencodeUa()`. The updater already names `2.2.6`, so the old literal was one release stale.
- **Fix Kilo Gateway 401 INVALID_TOKEN (Kilo Now Requires Auth)**:
  - `open-sse/providers/registry/kilo-gateway.js` was registered as keyless (`noAuth: true`, `authType: "none"`), but `api.kilo.ai/api/gateway/chat/completions` now returns `401 INVALID_TOKEN` for all 12 models (only `/models` is still public). Switched to `authType: "apikey"` / `authModes: ["apikey"]` with `hasFree: false` so the dashboard collects a real key.
  - Removed the hardcoded `kilo-gateway` no-auth bypass in `open-sse/executors/default.js#buildHeaders`, so the `Authorization: Bearer <key>` header is actually sent upstream.
- **Show Tailscale Funnel Local Port in Dashboard + Robust Status Detection**:
  - Added `getFunnelTargetPort()` (parses `funnel status --json` proxy target) and exposed `port`/`localPort` in `/api/tunnel/status` and `getTailscaleStatus()` in `src/lib/tunnel/tailscale/{tailscale,manager}.js`.
  - Endpoint card in `EndpointPageClient.js` now renders a `PORT <n>` badge and `Funnel https://...ts.net → 127.0.0.1:<port>` line; badge state now falls back to `running` when `settingsEnabled` is stale, fixing the false "OFFLINE".
- **Render Tailscale Auth URL Action Button in UI**:
  - Rendered explicit "Open Login Page" action button and copy button on the Tailscale card and inside the modal in `EndpointPageClient.js` when authentication is required, preventing dead states.
- **Fix Tailscale Dynamic Socket Detection (Resolves 'timed out without auth URL')**:
  - Dynamically detect and bind to the active system Tailscale daemon socket (`/run/tailscale/tailscaled.sock` or `/var/run/tailscale/tailscaled.sock`) when the local userspace socket is absent, allowing `tailscale up` and `tailscale status` to capture the login AuthURL immediately.
- **Fix Dashboard Freeze, Event Loop Stalls & High CPU on Large Connection Tables (11.8k+)**:
  - **Master Key Caching**: In `src/lib/vault/credentialVault.js`, cached the derived master key in memory to eliminate redundant synchronous `machineIdSync` sub-process calls on every single decryption.
  - **Lazy Credential Unsealing**: In `src/lib/db/repos/connectionsRepo.js`, implemented lazy property getters on `rowToConn` for `apiKey`, `accessToken`, and `refreshToken`, so loading table rows and route snapshots performs zero upfront AES decryptions until a specific connection is dispatched.
  - **Direct Provider Queries & Scoped Invalidation**: In `src/lib/db/repos/connectionsRepo.js`, updated `getProviderConnections` with a provider filter to hit SQLite directly via indexed query instead of rebuilding the monolithic 11.8k connection snapshot, increased snapshot TTL to 5 seconds, and scoped `invalidateConnectionSnapshot` strictly to structural routing mutations (ignoring volatile heartbeat/usage counter updates).
- **Fix ReferenceError in Cloudflare Tunnel Status**:
  - In `src/lib/tunnel/cloudflare/manager.js`, removed undefined `tunnelActive` variable on fallback check in `getTunnelStatus()`.
- **Fix Tailscale Root Installation on Linux**:
  - In `src/app/api/tunnel/tailscale-install/route.js` and `src/lib/tunnel/tailscale/tailscale.js`, enabled passwordless root execution and direct daemon spawning without sudo when running as UID 0.
- **Fix SQLite Fallback in Antigravity Tier Probe & Telegram Bot Service**:
  - Implemented dynamic fallback to `better-sqlite3` when `node:sqlite` is unavailable in `src/lib/usage/antigravityTier.js` and `src/shared/services/telegramBotService.cjs`, preventing build-time and runtime crashes in non-Node 22.5+ environments.
- **Restore Upstream Decolua Tailscale Flow, Port KiloCode Keyless Gateway, OpenCode-CC Hardening & Granular Auto-Backup**:
  - **Decolua Tailscale Flow**: Restored canonical upstream Decolua Tailscale manager, daemon spawning, installation route, and endpoint modal logic.
  - **KiloCode Keyless Gateway**: Registered `kilo-gateway` (`kgw`) with zero-auth public access and 10 verified free models (`nvidia/nemotron-3.5-super-vl:free`, `kilo-auto/free`, `stealth/glyph-cluster`, etc.).
  - **OpenCode Hardening (opencode-cc)**: Added 38,000-character tool surface limit in `open-sse/utils/opencodeFingerprint.js`, normalized `prompt_cache_retention` to `prompt_cache_options: { mode: "implicit" }`, and added 400ms burst pacing in `open-sse/executors/opencode.js`.
  - **Granular Auto-Backup Scope (Telegram 45MB Mitigation)**: Added section-level data selection in `src/lib/db/repos/autoBackupRepo.js`, `src/shared/services/telegramBackup.js`, and profile modal; excluded heavy usage logs by default to keep backups compact under Telegram limits.

# v0.1.0 (2026-11-08)

- **Complete Port of OhMyRouter Features (2.A, 2.B, 2.D, 2.E) with Model Bypass Vault Encryption**:
  - **2.A (Vercel Multi-Relay Deployment)**: Upgraded `/api/proxy-pools/vercel-deploy` and modal to support deploying up to 23 parallel Vercel Edge relays with auto-naming (`#1` to `#23`).
  - **2.B (P99.9 Microsecond Latency Profiler)**: Implemented `OverheadTracker` ring-buffer in `open-sse/utils/overheadTracker.js` with phases (`ingress.format_detect`, `upstream.execute`) and exposed telemetry report at `/api/telemetry/latency`.
  - **2.D (Hermes Sync + Model Bypass Encryption)**: Implemented `src/lib/persona/hermesSync.js` to mirror active persona to `$HERMES_HOME/SOUL.md` or `$SYNAPSE_HOME/SOUL.md` with automatic backups; encrypted all Model Bypass Prompt Injections at rest using AES-256-GCM Vault (`src/lib/vault/credentialVault.js`).
  - **2.E (State Snapshot Routing)**: Implemented in-memory 1-second route snapshot grouped by provider in `connectionsRepo.js` eliminating N+1 queries.

- **Fix Team Custom API Key Validation & Permitted Models Filtering**:
  - In `src/lib/db/repos/apiKeysRepo.js`, removed hardcoded `xteam-` prefix restrictions in `getApiKeyByKey()` and `validateApiKey()`, allowing any custom prefix or key name (e.g. `yteam-*`, `sk-*`, custom tokens) to authenticate against the `teams` table.
  - Linked `getAllowedModelsOfKey()` to the `teams` table so client requests fetching `/v1/models` with a team API key strictly see only their permitted models (e.g. `mine`).
  - In `src/lib/db/repos/allowedModels.js`, added support for JSON array format parsing in `parseAllowedModels()`.
  - Updated Teams UI input description in `src/app/(dashboard)/dashboard/teams/page.js` to highlight support for custom prefixes.

- **Eliminate Semantic Cache False Hits & Enable Remote Tunnel Access**:
  - Enforced strict token-identity sequence matching in `open-sse/rtk/semanticCache.js` so different prompts (even with similar keywords) never false-hit.
  - In `src/dashboardGuard.js`, allow authenticated dashboard sessions (`isAuthenticated`) to access tunnel management endpoints (`/api/tunnel/*`) remotely, fixing the 403 error that caused the Tailscale modal to dismiss prematurely.
  - In `EndpointPageClient.js`, surface HTTP error responses directly in `handleInstallTailscale()` and keep install logs visible on error.

- **Fix Tailscale Installation Flow (Decouple Login Timeout & Auto-Close Modal)**:
  - In `src/lib/tunnel/tailscale/tailscale.js`, decoupled installer from blocking `startLogin()` so `installTailscale()` finishes immediately upon package install without 15s login timeout.
  - In `EndpointPageClient.js`, keep Tailscale modal open on successful install showing installed status and explicit Connect action rather than abruptly dismissing the modal.

- **Fix Tailscale Daemon Execution on Linux Root Environments**:
  - In `src/lib/tunnel/tailscale/tailscale.js`, resolve absolute path for `tailscaled` daemon across `/usr/sbin`, `/usr/bin`, and `/usr/local/bin` candidates.
  - Bypass `sudo` spawning in `startDaemonWithPassword()` when running directly as root (`process.getuid() === 0`) to prevent sudo prompt hangs.

- **Complete Port of 9RouterX Features (A1, B1, B2, B4)**:
  - **A1 (OpenCode Stealth)**: Preserved Bun/BoringSSL exact HTTP/2 pseudo-header and header order (`content-type`, `authorization`, `user-agent`, `x-opencode-*`) to evade Cloudflare WAF 403 FreeTierError.
  - **B1 (Persona Enhancements)**: Implemented per-preset model exclusion rules and Gemini `safetySettings: BLOCK_NONE` API bypass in `promptInjectionRepo.js` and `openai-to-gemini.js`.
  - **B2 (Credential Vault)**: Implemented AES-256-GCM sealed credential storage in `src/lib/vault/credentialVault.js` with automatic seal/unseal hooks in `connectionsRepo.js` (backward compatible with plaintext legacy data).
  - **B4 (Multi-Key Policy Plans)**: Enforced Team & Plan governance constraints (RPM/TPM limit, daily/monthly spend USD cap, daily/monthly request volume caps) in `apiKeysRepo.js`.

- **Fix Tailscale Installer Sudo Password Requirement for Root Users**:
  - In `src/app/api/tunnel/tailscale-install/route.js` and `tailscale.js`, allow passwordless install when running as `root` (`process.getuid() === 0`) using direct `sh` spawn.
  - Added optional Sudo Password input field in Tailscale installation modal on Endpoint page so users can provide credentials when required.

- **Preserve Bun/BoringSSL HTTP Header Ordering in OpenCode Executor**:
  - Aligned header order in `open-sse/executors/opencode.js` with OpenCode CLI upstream fingerprint (`opencode_stealth.go` specification) to prevent Cloudflare WAF header-order flagging on free-tier requests.

- **Fix Stream Stall Timeout on Long-Running Reasoning Models (GLM-5.3-Flash)**:
  - Extended default stall watchdog `STREAM_STALL_TIMEOUT_MS` from 360s to 600s (10 minutes) in `runtimeConfig.js` and set explicit 600s stall threshold for `glm` provider.
  - Added downstream tap monitoring in `pipeWithDisconnect` (`open-sse/utils/streamHandler.js`) to continuously reset watchdog activity during slow token emission and reasoning phases.

- **Dynamic Cooldown Registry & Intelligent 429 Rate-Limit Quarantine (voidllm pattern)**:
  - Implemented `src/sse/services/cooldownRegistry.js` inspired by VoidLLM (`internal/cooldown/registry.go`).
  - Separates temporary rate limits (`HTTP 429` / `FreeUsageLimitError`) from permanent circuit-breaker failures, preventing premature key deletion.
  - Automatically isolates throttled accounts/models during their cooldown window and seamlessly fails over to backup connections without user interruption.
  - Opportunistic memory eviction and auto-healing on successful requests.

- **Dual-Stage Semantic Prompt Caching (messkan/prompt-cache pattern)**:
  - Upgraded `open-sse/rtk/semanticCache.js` from basic hash-only caching to a dual-stage caching engine: Tier 1 exact SHA-256 hash match (0ms) and Tier 2 lexical-semantic similarity engine combining word-level cosine similarity and character trigram Jaccard similarity.
  - Added configurable similarity threshold (`setSemanticSimilarityThreshold`, default 0.85) and separated metrics for exactHits vs semanticHits.
  - Fixed streaming handler completion caching to prevent raw stream payload bypass.

- **Fix OVH Cloud Kepler AI Base URL Endpoint & SQLite ALTER TABLE ADD COLUMN**:
  - Fixed 404 URL in `open-sse/providers/registry/ovh.js` and `open-sse/executors/default.js` by targeting `/chat/completions` instead of bare `/v1`.
  - Resolved SQLite restriction error `Cannot add a UNIQUE column` by splitting column addition and creating a separate unique index on `teams(apiKey)` in `teamsRepo.js` and `schema.js`.

- **Helicone-Grade Observability Enhancement in Request Logs**:
  - Enhanced request logging in `usageRepo.js` and `RequestLogger.js` with per-request real-time USD cost metrics and status badges inspired by Helicone observability patterns.
  - Added auto-rebind support in `testProxyUrl` and `proxy-pools/[id]/test` for `v2ray-builtin-tunnel` so Xray child processes automatically respawn if offline.

- **Enhance VMess TLS Profile Parsing (ALPN & Fingerprint)**:
  - Extracted `fp` and `alpn` parameters from VMess JSON configs in `src/lib/v2ray/parser.js` and forwarded to Xray TLS stream settings for optimal handshake negotiation.

- **Fix Teams Database Schema & Enforce Spend Limit (USD) Governance**:
  - Added self-healing `ensureTeamsSchema` in `teamsRepo.js` to ensure the `apiKey` column exists on the `teams` table, fixing `table teams has no column named apiKey`.
  - Implemented real-time spend limit enforcement in `validateApiKey` (`apiKeysRepo.js`) checking both `dailySpendLimitUsd` and `monthlySpendLimitUsd` from `usageHistory` costs.
  - Refined `getPricingForModel` fallback in `pricing.js` to prevent over-eager zeroing of models and ensure estimated cost in USD tracks appropriately.

- **Fix DefaultExecutor Authorization for Keyless OVH Provider**:
  - Added early check in `DefaultExecutor.buildHeaders()` to strip `Authorization` header for `ovh` and no-auth providers so upstream doesn't return `403 Forbidden: authentication failed`.

- **Backport Decolua Upstream PRs (#5486, #5508, #5509)**:
  - **PR #5486**: Preserved explicit `thinking.budget_tokens` on DeepSeek models (`thinkingUnified.js`) so compatible hosts don't reject requests as missing budget.
  - **PR #5508**: Sanitized third-party CLI agent markers (Claude Code, Cursor, Cline) in `codebuddy-intl.js` while preserving user system prompts to prevent Tencent WAF 11101 rejections.
  - **PR #5509**: Migrated `opencode-go` executor and registry from deprecated `/zen/go/v1` routes to official `/inference/go/v1` endpoints.

- **Fix Missing getSettings Import in Single Model Route**:
  - Imported `getSettings`, `isValidApiKey`, and `apiKeyGateFailure` in `src/app/api/v1/models/[...model]/route.js` to fix `ReferenceError: getSettings is not defined` when client fetches `/v1/models/{model}`.

- **Fix Xray Modern Outbound TLS Configuration**:
  - Removed deprecated `allowInsecure` property from Xray TLS outbound configurations in `src/lib/v2ray/parser.js` to ensure compatibility with Xray-core v26+.

- **Fix Model Test Endpoint Authorization in Permission Paths**:
  - Registered `/api/models/test` under `src/lib/auth/permissionPaths.js` with `manageModels`, `manageProviders`, and `manageApiKeys` permissions so dashboard UI model testing does not fail with 401 when Require API Key is active.

- **Fix OVH Keyless Auth & Internal Test Ping**:
  - Registered `providerId === "ovh"` in `src/sse/services/auth.js` to ensure virtual no-auth credentials are automatically supplied.
  - Fixed internal `pingModelByKind` to inject the gateway API key so `requireApiKey` validates properly on test probes.
  - Ensured standalone `.next/server/pages` is copied in `scripts/copy-standalone-assets.mjs` to resolve `_error.js` missing module warning.

- **Move Teams to Features Menu Group**:
  - Relocated `/dashboard/teams` from core routing nav items into `WORKSHOP_ITEMS` (Feature+ group) in navigation constants, Sidebar, and LeftRail as requested by Naub.

- **Port OpenCode Zen 4-Pillar Playbook Validations**:
  - Enforced atomic mathematical sequence clamping `counter = (counter + 1) & 0x0F` on `generateSessionId` to satisfy upstream backend's `0xfff - low < 16` integrity check.
  - Automatically deleted prohibited `tool_choice: "none"` across all request lanes to prevent upstream `403 FreeTierError`.
  - Clamped `reasoning_effort` (`xhigh`/`max` -> `high`) in `dropAdaptiveReasoningEffort` to avoid HTTP 400 parameter errors.

- **Native V2Ray / VLESS / Trojan Link Ingestion in Proxy Pools**:
  - Implemented `parseV2RayLink` in `src/lib/v2ray/parser.js` supporting `vmess://`, `vless://`, `trojan://`, and `ss://` with automatic TLS, WebSocket, Reality, and gRPC profile mapping.
  - Added Xray lifecycle manager (`src/lib/v2ray/manager.js`) auto-binding local SOCKS5 (`10855`) and HTTP (`10856`) proxy ports and registering directly into `proxyPools`.
  - Added UI modal in `/dashboard/proxy-pools` for 1-click V2Ray tunnel connection and proxy pool assignment.

- **Fix Keyless Models Internal Ping Authorization**:
  - Suppressed Bearer injection on internal health test probes for keyless models (`ovh/*`, `koma/*`, `opensatan/*`) in `ping.js`.
  - Added team API key authentication support in `validateApiKey` (`apiKeysRepo.js`).

- **Integrate Standard Categorized ModelSelectModal in Teams Page**:
  - Replaced ad-hoc model list with standard system `ModelSelectModal` (same component used in Endpoint & Combos) supporting categorized provider tabs, live search, prefix tags, and batch selection.

- **Upgrade Teams Governance with Auto-Key (`xteam-*`) and Model Picker**:
  - Implemented automatic high-entropy `xteam-*` API key generation with 1-click clipboard copy.
  - Added interactive search & multi-checkbox model picker to whitelist specific catalog models per team.
  - Linked virtual team authentication in `apiKeysRepo.js` so client requests with `xteam-*` authenticate automatically.

- **Fix Keyless Provider Base Executor Authorization**:
  - Automatically stripped `Authorization: Bearer` headers for `ovh` in `open-sse/executors/base.js` and `ping.js` to fix HTTP 403 error.

- **Dedicated Teams Governance Tab & UI in Dashboard**:
  - Added modern Next.js UI tab `/dashboard/teams` in sidebar and navigation with cards, live toggles, and edit modal for group spend/rate limits.
  - Connected `/api/teams` REST endpoints backed by local SQLite `teams` table.

- **Fix OVH Keyless Auth & Static Model Discovery**:
  - Suppressed Bearer header injection on keyless/noAuth providers in `open-sse/executors/base.js`.
  - Added dedicated static resolver for `ovh` in `/api/providers/[id]/models/route.js`.

- **Add Free Keyless Provider OVH Cloud (Kepler AI)**:
  - Registered `ovh` (`open-sse/providers/registry/ovh.js`) with keyless access to high-context reasoning models: `Qwen3.6-27B` (262K context), `Qwen3.8-27B` (262K context), `gpt-oss-120b` (131K context), and `Mistral-Small` (131K context).
  - Verified 100% native OpenAI tool calling & streaming compatibility.

- **Port Multi-Tenant Teams Schema & Endpoints to Go Core**:
  - Implemented `teams` SQLite database schema in `internal/database/db.go` with multi-tier quota limits (RPM, daily/monthly spend in USD, model whitelisting).
  - Implemented `/admin/v1/teams` REST endpoints in Go Core (`internal/gateway/server.go`) for team governance.

- **Register Gemini Web in Go Core Models Catalog**:
  - Registered `gemini-web/gemini-2.5-flash` and `gemini-web/gemini-2.5-pro` in Go Core `handleModels` catalog.

- **Align Go Core Diagnostic Proxy Subpath**:
  - Aligned default target in `handleTestProxy` (`internal/gateway/server.go`) to canonical `/inference/openai/v1/models`.

- **Port OpenCode Quota Classifier from Kandev PR #5120**:
  - Added explicit regex-aligned error rules for `FreeUsageLimitError`, `free usage limit reached`, and `AI_APICallError` in `open-sse/config/errorConfig.js` to trigger automatic routing failover to the next connection instead of surfacing generic runtime errors.

- **Documentation & Distribution Cleanup**:
  - Deprecated and removed global NPM package instructions (`npm install -g xrouter-ai`, `npx xrouter-ai`) and badges from `README.md` to align with the repository's native Git & Go Core distribution model.

- **Port Complete Magpie OpenCode Specification**:
  - Upgraded OpenCode fingerprint tool definitions to full 5 core tools (`edit`, `glob`, `grep`, `read`, `shell`) with exact upstream schemas.
  - Injected OpenTelemetry trace headers (`b3`, `traceparent`) on every request to pass OpenCode 2.2.5+ telemetry verification.

- **Fix Tailscale Installer Hanging ("Bengong") and Socket Detection**:
  - Streamed `child.stderr` in `installTailscaleLinux` so apt-get progress is pushed to the UI in real time rather than freezing.
  - Dynamically resolved active socket flag (`getActiveSocketFlag`) between system daemon (`/var/run/tailscale/tailscaled.sock`) and custom userspace socket.
  - Broadened `parseAuthUrl` regex to match any `https://login.tailscale.com/*` auth URL.

- **Align OpenCode Free Tier Endpoint Subpath**:
  - Pointed free-tier executor URL to canonical `/inference/openai/v1/*` matching official CLI binary reverse-engineering findings.

- **Port OpenCode Stale Limit Auto-Clear from OpenCode-Unlimited**:
  - Automatically clear sticky `provider.free-limit` cached error flags from local `opencode.db` on session eviction to prevent permanent rate-limit lockouts.

- **Harden OpenCode TLS Session Recycling on Rate Limit**:
  - Evict TLS session from cache immediately upon receiving HTTP 429 response in `opencodeTlsClient.js` to ensure the next request gets a fresh TLS handshake and bypasses sticky throttling buckets.

- **Port OpenCode Zen Dynamic Project ID Rotation (Bypass Quota Limit)**:
  - Integrated `generateRandomProjectId()` (40-hex git-commit-shaped hash) from `TiaraBasori/OpenCode2API` in `open-sse/executors/opencode.js`.
  - Replaced static `"global"` project header with dynamic rotation, isolating quota buckets per request to avoid premature HTTP 429 `FreeUsageLimitError`.

- **Fix NPM CLI Update Check False Downgrade Prompt**:
  - Filtered legacy `0.6.x` published registry versions in `cli/cli.js` from triggering an update prompt when running the new `0.1.0` series locally.

- **Version Bump to v0.1.0 (Node.js) & v0.0.1 (Go Core)**:
  - Advanced package version to `0.1.0` in `package.json` and `cli/package.json` for major feature milestone.
  - Reset Go Core micro-gateway version to `0.0.1` in `internal/config/config.go`.
  - Full feature parity between Go Core and Node.js runtime.

# v0.0.8 (2026-11-05)

- **Port Go Core Diagnostic Proxy Test to Node.js Gateway**:
  - Implemented `/api/test-proxy` endpoint in Next.js router (`src/app/api/test-proxy/route.js`) using `undici` and `ProxyAgent` for full feature parity with Go Core.

- **Fix Missing Gift Card Button for ZCode Connections**:
  - Expanded `isGlm` check in `ProviderLimits/index.js` to include `conn.provider === "zcode"`, ensuring connections registered under `zcode` display the Gift button alongside `glm`.
  - Updated bridge page copy as requested.

- **Fix GLM & ZCode Event Gift Card Balance Overwrite Bug**:
  - Fixed dictionary key collision in `parseZcodeStartPlanBalance` (`zcode.js`) and `getGlmUsage` (`glm.js`) where multiple entitlements sharing model name `GLM-5.3-Flash` (such as 500M Weekend Build / 300M Global Build and 5M Start Plan) overwrote each other.
  - Distinctly labels event gift bansos buckets with associated plan names (e.g. `GLM-5.3-Flash (ZCODE WEEKEND BUILD)`), displaying both massive gift card balances and daily start plan quotas in full.
  - Added active plan badge to connection header on the Quota Tracker card.

- **Update Contributor Credits in README & CHANGELOG**:
  - Cleaned up contributor credits: Naub (`naummi`) is designated as Lead System Architect, Core Model Reverse-Engineering, Protocol Decryption, and Frontier Gateway Intelligence alongside decolua and Bayu.

- **Update README Contributor Rankings**:
  - Elevated Naub (`naummi`) to position #1 with elite title: *Lead System Architect, Core Model Reverse-Engineering, Protocol Decryption, and Frontier Gateway Intelligence*.
- **Streamline ZCode Web Bridge**:
  - Removed obsolete Step 2 manual rewards link in favor of 1-Click Auto Claim with Aliyun Traceless Captcha bypass.

- **Google Server-Side Antigravity Project ID Provisioning (True Haizhu Protocol)**:
  - Eliminated client-side random project string generation (`cloudaicompanion-proj-...`).
  - Implemented true server-side provisioning flow matching `HaizhuAntigravity`: sends `Client-Metadata` headers and triggers `onboardUser` polling followed by `loadCodeAssist` re-fetch to extract the genuine Google-assigned project ID.

- **Fix GLM Quota Card Display for Bansos & Event Gifts**:
  - Fixed condition in `ProviderLimits/index.js` where `quota.message` was intercepting and suppressing `QuotaTable`, hiding claimed event gift tokens and bansos balances.
  - Enhanced `open-sse/services/usage/glm.js` and `open-sse/services/usage/zcode.js` to ensure token grant balances (e.g. 300M / 500M gifts) properly set `totalTokens` and `usedTokens` and render in the quota card.

- **Integrate Aliyun Traceless Captcha Solver for ZCode Gift Cards (300M/500M Event Claim)**:
  - Added official Aliyun Web SDK Traceless Captcha engine integration in `src/app/api/usage/[connectionId]/zcode-bridge/route.js` using ZCode active scene `11xygtvd` and prefix `no8xfe` to auto-resolve `captchaVerifyParam` without manual slider interaction.
  - Added automatic plan resolution in `src/app/api/usage/[connectionId]/glm-claim/route.js` for `claim_auto` payload to sweep active campaign gifts (e.g. `zcode-v3-start-plan-1030-wk`, `zcode-v3-start-plan-nt-1026`).

- **Generate Canonical `cloudaicompanion-proj-...` Project ID Fallback**:
  - Replaced random adjective-noun (`swift-spark-...`) project generation with canonical Google format `cloudaicompanion-proj-${crypto.randomBytes(8).toString('hex')}` across `open-sse/executors/antigravity.js`, `open-sse/translator/formats/gemini.js`, and `open-sse/services/projectId.js`.
  - Added auto-generation and persistence of `cloudaicompanion-proj-...` in `src/sse/handlers/chat.js` and `src/lib/oauth/providers/antigravity.js` when Google API does not return a project ID, ensuring new accounts can immediately serve requests.

- **Antigravity Fatal Account State & Ban Detection**:
  - Added explicit error mapping rules in `errorConfig.js` for Google Antigravity fatal codes: `TOS_VIOLATION`, `ACCOUNT_STATE_INVALID`, `RESTRICTED_AGE`, `VALIDATION_REQUIRED`, and location restrictions.
  - Automatically locks and isolates banned/suspended accounts to avoid polling dead credentials.

- **Fix OpenCode MiMo Tool Call Unaliasing (`run_command` -> original tool name)**:
  - Added `state.toolNameMap` unaliasing resolution in `openai-to-claude.js` response translator so concealed caller tools (e.g. `run_command` aliased from client terminal tools) are accurately restored before sending back to Claude Code / Roo / Cline, eliminating `Model generated invalid tool call: run_command` errors.

- **Antigravity Auto-Onboarding for New Accounts (Haizhu Protocol)**:
  - Fixed inverted `if (projectId)` condition in `src/lib/oauth/providers/antigravity.js` so un-onboarded accounts automatically poll `onboardUser` to provision a `cloudaicompanionProject` on first login.
  - Aligned onboarding payload with Google Antigravity v1.107.0 specifications (`ideType: ANTIGRAVITY`, `ideName: antigravity`, `ideVersion: 1.107.0`) in `open-sse/services/projectId.js`.
  - Tuned onboarding polling parameters to 6 attempts with 5-second intervals for fast, reliable project ID resolution.

- **Sync ZCode Allowed Models (Clean Stale Legacy Models)**:
  - Removed deprecated `GLM-5.2` and `GLM-5-Turbo` from ZCode registry and `ZCODE_START_MODELS` list. Upstream ZCode Start Plan now strictly allows only `GLM-5.3` and `GLM-5.3-Flash`, preventing upstream `400 code 3006 model not allowed` errors during model testing and routing.

- **OpenCode Precise 429 Retry-After & FreeUsageLimit Parsing**:
  - Implemented `parseError` in `OpenCodeExecutor` to extract upstream `resets_at`, `resets_in_seconds`, and HTTP `retry-after` headers, preventing blind immediate retries that trigger client rate limit warnings.

- **UI Button for Start Plan Free Tier Handshake**:
  - Added dedicated one-click button in `ProviderLimits/index.js` ("Activate Start Plan (8M Token Free Tier)") to trigger the 4-step handshake directly from the UI without needing external captcha.

- **ZCode Start Plan Free Tier Handshake Activation & Connection Sweep**:
  - Implemented 4-step sequential handshake in `open-sse/services/usage/glm.js` (`checkAndClaimZcodeStartPlan`):
    - `GET /api/v1/marketing/touch?seq=1`
    - `GET /api/v1/incentive/referral/summary`
    - `GET /api/v1/zcode-plan/billing/preview?app_version=3.17.1`
    - `GET /api/v1/zcode-plan/billing/balance?app_version=3.17.1`
  - Added support for auto-provisioned Start Plan ID `zcode-v3-start-plan-0817` (8M tokens: 3M GLM-5.3 + 5M GLM-5.3-Flash).
  - Added GLM connection sweep & sync endpoint in `src/app/api/usage/[connectionId]/glm-claim/route.js` to automatically set `isActive = true` when `zcode-v3-start-plan-0817` is present, or `isActive = false` when empty/exhausted to avoid 1005 loop.
  - Bumped gateway and CLI package versions to `0.0.8`.

# v0.0.7 (2026-11-04)

- **ZCode & GLM Stability Overhaul (Anti-405/3012 & Anti-3009 Concurrency Pacing)**:
  - Implemented `KeyedMutex` in `ZCodeExecutor` enforcing strict 1-concurrency per account with 1500ms post-stream pacing delay to eliminate upstream `429 code 3009` and prevent subsequent `405 code 3012` softblocks.
  - Added stream release hook (`hookStreamRelease`) to safely unlock account mutex on stream completion or client disconnect.
  - Added comprehensive OpenAI-to-Anthropic tool and message normalizers (`normalizeZcodeTools`, `normalizeZcodeToolChoice`, and `normalizeZcodeMessages` with strict user/assistant role alternation).
  - Enhanced `normalizeStartPlanResponse` mapping both code 1005 (quota) and code 3009 (concurrency limit) to HTTP 429 for seamless multi-account rotation.
  - Fixed `extra?.proxyUrl` null-reference bug during directFetch proxy resolution.

- **Automated Security Secret Generation in Setup Wizard**:
  - Configured `install.sh` to automatically generate `JWT_SECRET` (64-char hex) and `MACHINE_ID_SALT` (32-char hex) alongside `API_KEY_SECRET` without requiring interactive manual prompts.
  - Documented automatic secret generation behavior in `README.md` while maintaining support for explicit CLI flag overrides.

- **CodeBuddy / WorkBuddy Support & Hunyuan hy4 Model Addition**:
  - Registered `hy4` alongside `hy4-preview` in `codebuddy-cn` and `codebuddy-intl` registries, capability mapping, and thinking levels.
  - Added `workbuddy` / `workbuddy-cn` and `workbuddy-ai` / `workbuddy-intl` provider aliases across gateway registries and Go Core model listing.

- **Port PR #5459: Track and Display Separate Gemini 4 Argon Quota**:
  - Added dedicated `/argon/i` matcher in `open-sse/services/usage/antigravity-weekly.js` to extract `gemini_argon_weekly` and `gemini_argon_session` independently from Gemini (Flash / Pro).
  - Isolated `argonModels` from regular Gemini session exhaustion in `open-sse/services/usage/google.js`.
  - Added dashboard representation and sort mapping for `gemini_argon` / `gemini_argon_session` in `ProviderLimits/utils.js`.
  - Implemented `gemini_argon` model family support and `getAntigravityModelQuota` resolver in `src/sse/services/antigravityQuota.js` and `auth.js`.

- **Harden OpenCode Proxy Resilience & Failover**:
  - Added seamless try/catch daemon failover to Direct TLS client (`opencodeTlsFetch`) in `OpenCodeExecutor.execute` to prevent 502 crashes during proxy network glitches.
  - Enabled SOCKS5 proxy support in daemon environment (`ALL_PROXY` / `all_proxy`) and added auto-protocol normalization for raw host:port proxies.
  - Passed `useServiceDaemon` strategy state to no-auth credential resolution and shortened proxy quarantine cooldown to 3m for rapid auto-recovery.

- **Low-Spec Environment Optimization (1GB RAM / 1 Core / 1GB Disk)**:
  - Configured Node gateway runtime with `--expose-gc --max-old-space-size=512` in `package.json` and CLI launcher, with automated background V8 garbage collection when heap crosses 300MB.
  - Tuned Go Core SQLite cache to `cache_size(-1000)` (~1MB) and disabled memory-mapped I/O `mmap_size(0)` in `internal/database/db.go` to prevent virtual memory ballooning on 1GB hosts.
  - Reduced Go Core memory limit to `GOMEMLIMIT=64MiB` with aggressive OS page return `GODEBUG=madvdontneed=1` in `Dockerfile.go`.

- **OpenCode Proxy & Protocol Alignment Fixes**:
  - Aligned `OPENCODE_UA` to official OpenCode v2.2.5 (`opencode/latest/2.2.5/cli`).
  - Added native `ws` dependency and `globalThis.WebSocket` fallback in `OpenCodeClientMcpRelay.connect` to resolve MCP tool communication in Node.js runtime.
  - Guarded `opencodeTlsFetch` to filter serverless HTTP relays (Vercel/Workers) from raw TCP CONNECT proxy tunneling.

- **Fix OpenCode Daemon Binary Resolution & Service Integration**:
  - Added robust absolute binary path resolution (`resolveOpencodeBin`) checking `/usr/local/bin/opencode` and `~/.opencode/bin/opencode` before falling back to PATH.
  - Aligned native on-demand daemon runner in `opencodeServiceBridge.js` with OpenCode v2.2.5 (`/api/session` and `/api/session/:id/prompt`), bypassing Cloudflare WAF bot blocks.

- **Fix ZCode WAF 3012 by Aligning System Prefix with Proven Capture**:
  - Restored verified `seg0` + `seg1` system prefix from `Zcode2api` research (`UPSTREAM-3012.md`), eliminating the unexpected `Gen UI` visualization block that triggered upstream template divergence.
  - Aligned lightweight 4-header client profile (`ZCode/3.16.3 ai-sdk/anthropic/3.0.81`) for Start-Plan lane.
  - Normalized model aliases to uppercase canonical (`GLM-5.3-Flash`, `GLM-5.3`).

- **Align Start-Plan metadata.user_id with Official ZCode Specification**:
  - Implemented official JSON-serialized `metadata.user_id = {"device_id": mid, "account_uuid": "", "session_id": sid}` as proven by ZCode repo `anthropic-request-metadata.ts` to fully satisfy upstream WAF validation.

- **Option B Native ZCode Electron Engine (Stripped Headless Daemon)**:
  - Integrated native headless ZCode binary (`/opt/zcode-engine/zcode`) running `bridge-worker.mjs` on localhost:29999.
  - Automatically auto-spawns on demand with a 10-minute idle reaper (RSS ~85MB, 0% GUI/GPU overhead).
  - Wired directly into `ZCodeExecutor` with seamless failover to `zcodeTlsFetch`.

- **Fix GLM & ZCode Start-Plan Base Endpoint & Business Token Refresh**:
  - Restored Start-Plan base URLs to `https://zcode.z.ai/api/v1/zcode-plan/anthropic` to prevent 401 `token expired or incorrect` caused by Ultra Gateway rejecting start-plan JWTs.
  - Allowed `refreshZcodeJwt` in `ZCodeExecutor.refreshCredentials` to use `credentials.accessToken` as fallback when `oauthAccessToken` is absent.

- **Add Remote Proxy Test Endpoint to Go Core**:
  - Implemented `/api/test-proxy` in `internal/gateway/server.go` allowing remote diagnostic testing of proxy endpoints directly from Koyeb cloud infrastructure.

- **Add Lightweight Dockerfile.go for Koyeb & Container Deployments**:
  - Created multi-stage `Dockerfile.go` for static Zero-CGO compilation with minimal ~25MB Alpine runner image.
  - Set default `GOMEMLIMIT=128MiB` and non-root execution for 24/7 cloud stability without OOM.

- **Migrate ZCode & GLM Default Base to Ultra Gateway**:
  - Switched default start-plan and registry base URLs from deprecated `/api/v1/zcode-plan/anthropic` to official ZCode v3.17 Ultra Gateway (`https://zcode.z.ai/api/v1/ultra-zai/anthropic`), completely bypassing legacy 3012 WAF edge blocks.
  - Enforced strict proxy mode in `opencodeTlsClient.js` and `zcodeTlsClient.js`: when a proxy is configured, requests strictly route through the proxy with zero silent direct IP leakages.

- **Harden OpenCode Proxy Error Pattern Matching**:
  - Expanded `isProxyErr` in `opencodeTlsClient.js` to catch `operation timed out`, `timed out`, `timeout`, and `broken pipe` so slow or dead proxies immediately trigger direct TLS failover.

- **Fix ZCode WAF 3012 TLS Cipher Fingerprint & Header Alignment**:
  - Upgraded `zcodeTlsClient.js` to `chrome_133` BoringSSL cipher list with strict Post-Quantum key exchange emulation.
  - Replaced `HTTP-Referer` with standard browser `Origin: https://zcode.z.ai` and `Referer: https://zcode.z.ai/`.
  - Preserved `directFetch` in `ZCodeExecutor` retry loop with rotated UUIDv4 `userId` and fresh session salt.

- **Fix ZCode WAF 3012 by Dropping Anthropic-Beta & Lock Client to 3.16.3**:
  - Removed `CLAUDE_API_HEADERS` ("Anthropic-Beta: claude-code-...") from `open-sse/providers/registry/glm.js` that triggered WAF code 3012 bot detection.
  - Stripped `anthropic-beta` in `ZCodeExecutor.buildHeaders` and pinned client version to `3.16.3`.

- **Fix Bulk API Key Import & Parameter Overflows**:
  - Fixed `TypeError: normalizeProviderId is not a function` in `/api/providers/bulk` by importing `resolveProviderId`.
  - Implemented synchronous single-transaction `bulkCreateProviderConnections` in `connectionsRepo.js` to eliminate nested transaction exceptions and instantly insert 2000+ keys.
  - Chunked bulk DELETE queries into 500 IDs per statement to stay well below SQLite host parameter limits.

- **Native Chrome BoringSSL TLS Client for ZCode & GLM (WAF 3012 Bypass)**:
  - Directly integrated `zcodeTlsFetch` (`wreq-js` Chrome 131 BoringSSL / Post-Quantum TLS 1.3) into `ZCodeExecutor` for both `zcode` and `glm` providers.
  - Eliminated Cloudflare/Z.ai edge HTTP 405 `code: 3012 (request has been blocked due to unusual activity)`.
  - Full proxy awareness via `directFetchProxy` with zero external ports or daemon overhead.

- **Fix ZCode Start Plan 3012 WAF & Subscription Auto-Lane Bypass**:
  - Restored complete `# ZCode Desktop Context` stock system prompt blocks in `zcodePrompt.js` required by zcode.z.ai WAF.
  - Skip unnecessary `/api/biz/subscription/list` checks when a valid start-plan `zcodeJwtToken` is present to eliminate false token-expired warnings.
  - Unified model casing (`GLM-5.3-Flash`, `glm-5.3-flash`, `GLM-5.3`, `glm-5.3`) across both `zcode` and `glm` providers.

- **Fix ZCode Daemon Port Collision & Direct Failover**:
  - Moved ZCode native daemon bridge to dedicated port `29999` to avoid collision with internal Next.js/gateway proxies on port `28888`.
  - Added automatic instant failover in `open-sse/executors/zcode.js`: if local daemon responds with 401/403/502, request immediately falls back to direct upstream TLS HTTP.
  - Disabled erroneous OAuth refresh loop on GLM and ZCode connections in `open-sse/services/tokenRefresh.js`.

- **ZCode Native Headless Daemon Bridge (Option A)**:
  - Added lightweight on-demand ZCode headless daemon bridge in `open-sse/services/zcodeServiceBridge.js` on localhost:28888.
  - Implemented 10-minute idle reaper to guarantee zero background memory leaks / OOM prevention.
  - Wired seamless routing in `open-sse/executors/zcode.js` prioritizing the local daemon with transparent fallback to direct TLS HTTP.

- **OpenCode Direct Fetch Proxy & ProxyConnect Recovery**:
  - Wired `directFetchProxy: true` in `open-sse/executors/opencode.js` so connection proxy pools correctly utilize `wreq-js` TLS impersonation instead of failing open to undici.
  - Added direct TLS impersonation recovery on dead proxy tunnel failures in `open-sse/services/opencodeTlsClient.js`.

- **Port Decolua Upstream Engine Stabilizations**:
  - **PR #5374**: Abort upstream stream controller immediately on client disconnect without 500ms lag.
  - **PR #5431**: Drop Claude Code identity system prompt blocks on `anthropic` API key requests to prevent misleading credit error 400.
  - **PR #5321**: Added `gemini-3.8-flash-tts` and `gemini-3.8-flash-lite-tts` models to Gemini provider registry and TTS catalog.

- **Fix OpenCode TLS ProxyConnect Fallback**:
  - Added dead proxy detection on `wreq-js` tunnel/ProxyConnect failure in `opencodeTlsClient.js`.
  - Fallback request automatically bypasses dead proxy to native direct fetch without dropping the completion turn.

- **GLM Reset Card Grant Type & Cooldown Recovery (OmniRoute PR #18840 & #18864 Port)**:
  - Preserved provider `grantType` in GLM reset card parsing, request bodies, and route handlers without inventing or stripping namespaces.
  - Added automatic connection health and cooldown recovery after confirmed reset card redemption, clearing `testStatus: active`, `rateLimitedUntil: null`, and `modelLock_*` locks.

- **ZCode Ultra Gateway & Dual-Authorization Architecture (v3.17.2 Port)**:
  - Added official Ultra Gateway base endpoints (`/api/v1/ultra-zai/anthropic` and `/api/v1/ultra/anthropic`) discovered from ZCode 3.17.2 monorepo reverse engineering.
  - Added native `X-ZCode-Authorization: Bearer <zcodeJwtToken>` dual-authorization header alongside standard model API key in `open-sse/executors/zcode.js`.
  - Bumped internal ZCode client version references to `3.17.2` while keeping the lightweight pure HTTP wire architecture intact.

- **ZCode & GLM Concurrency Limit Cooldown & Stable Device MID**:
  - Added specific error classification rule for upstream concurrency limit errors in errorConfig.js to apply short 5-second cooldown instead of punitive exponential account lockout.
  - Added deterministic x-device-mid UUID generation via stableDeviceMid(credentials) in open-sse/executors/zcode.js matching desktop Electron client behavior.
  - Updated ZCode runtime system prompts in open-sse/services/zcodePrompt.js to canonical 3.17.1 ContextBuilder structure.

- **Fix ZCode Upstream 3012 Prompt-Shape Rejection**:
  - Aligned ZCode system prompt to canonical 3.16.3 desktop asset (>1500 chars) including full `# ZCode Desktop Context` block.
  - Hardened 3-block system alignment in `alignZcodeSystem` to prevent duplicating stock ZCode prompt blocks when caller passes pre-formed system blocks.
  - Ensured compliance with upstream ZCode gateway content inspection on `/api/v1/zcode-plan/anthropic/v1/messages`.

- **Fix Standalone Preloaded wreq-js Instance & Zero-Import ZCode TLS Impersonation**:
  - Preloaded `wreq-js` instance into `globalThis.__xrouter_wreq__` in both `custom-server.js` and standalone `server.js` before Next.js server initialization.
  - Prioritized `globalThis.__xrouter_wreq__` directly in `zcodeTlsClient.js` and `opencodeTlsClient.js`, bypassing webpack chunk dynamic import isolation completely (`Cannot find package 'wreq-js'`).
  - Cleaned up entrypoint require hook injection in `scripts/copy-standalone-assets.mjs`.
- **Fix Standalone Webpack Scope wreq-js Native Loader & 3012 WAF Bypass**:
  - Resolved `eval("require")` reference failure in Webpack standalone chunk scope where `require` was not in lexical scope, leading to `wreq-js unavailable` and failing open to native fetch.
  - Implemented global require bootstrap hook (`globalThis.__xrouter_native_require__`) initialized at entrypoint (`custom-server.js` and standalone `server.js`).
  - Added multi-tier resolution using `process.getBuiltinModule("module")`, dynamic `Function` constructor require/import completely invisible to Webpack AST analysis, candidate `package.json` resolution, and direct `.cjs` file resolution.
  - Hardened both `zcodeTlsClient.js` and `opencodeTlsClient.js` against standalone Next.js bundling quirks.
- **Fix Standalone & CLI wreq-js Native Loader & 3012 WAF Bypass**:
  - Fixed webpack module bundling issue where `import("node:module")` resolved to undefined, causing `cjs fallback: e is not a function` and failing open to native fetch.
  - Replaced broken webpack-intercepted loader in `zcodeTlsClient.js` and `opencodeTlsClient.js` with multi-tier native require (`__non_webpack_require__` / `eval("require")`), candidate package.json `createRequire`, and direct filesystem resolution.
  - Added `serverComponentsExternalPackages: externalPkgs` to `next.config.mjs` experimental block for Next.js 14 compatibility so `wreq-js` is properly treated as an external package.
  - Added `wreq-js` and `@wreq-js` native bindings to `cli/scripts/build-cli.js` bundle step (`ensureModuleInBundle`) to ensure CLI packages ship with TLS impersonation.
  - Updated `scripts/copy-standalone-assets.mjs` to copy native bindings across all standalone output targets.
- **Fix Standalone wreq-js & Native Bindings Resolution**:
  - Fixed `Cannot find module 'wreq-js'` in Next.js standalone mode by copying `node_modules/wreq-js` and native bindings `node_modules/@wreq-js` in `scripts/copy-standalone-assets.mjs`.
  - Added robust fallback module resolution across ESM import, CJS require, and root `package.json` resolution in `zcodeTlsClient.js` and `opencodeTlsClient.js`, preventing fallback to native fetch and 405/3012 bot blocks.
- **ZCode TLS Impersonation (BoringSSL Chrome 131) & Edge Anti-Abuse 3012 Bypass**:
  - Hardened ZCode HTTP transport via `wreq-js` (`zcodeTlsClient.js`) delivering Chrome 131 BoringSSL / Post-Quantum TLS 1.3 ClientHello matching desktop Electron and Ciii-ATM/zcode-gateway, with connection proxy pool integration.
  - Dropped `anthropic-beta` headers by default to match official desktop client behavior.
  - Aligned ZCode system prompt to official 1213-char prefix, dropping desktop visualization placeholder that tripped edge WAF rules.
  - Normalized GLM model IDs to PascalCase (`GLM-5.3-Flash`, `GLM-5.3`, `GLM-5.2`, `GLM-5-Turbo`) and stripped `context_management` and `tool.strict`.
  - Locked ZCode client version to `3.16.3` and aligned OS version to valid Windows build `10.0.26100`.

# v0.0.7 (2026-11-02)

- **ZCode & GLM Concurrency Lock & Disconnect Guard**:
  - Implemented per-token FIFO concurrency queue (concurrency = 1) in `ZCodeExecutor` via `KeyedMutex` to eliminate request collisions (error 1113 / quota conflict).
  - Added immediate upstream abort and socket teardown upon client disconnect to prevent hanging SSE slots on Z.ai.
  - Ensured reliable lock release across stream completion, client cancellation, and upstream error branches.

# v0.0.6 (2026-11-02)

- **GLM / ZCode Auth Spoofing & Circuit Breaker Recovery**:
  - Spoofed official desktop client fingerprint (`X-Device-Mid`, `win32-x64`, `10.0.26300`) across `ZCodeExecutor` and connection test utilities to prevent Z.ai edge 405/3012 bot blocks.
  - Added auto-recovery canary probe (10m TTL) for circuit breaker `EXHAUSTED` state, preventing accounts from getting permanently locked/skipped after transient errors.
  - Routed GLM test probes through `fetchWithConnectionProxy` with complete client header impersonation.

# v0.0.5 (2026-10-31)

- **Koma Free Zero-Auth Provider (Unlimited Tokens & Native Tool Calling)**:
  - Added `koma-free` (alias `koma`) with vLLM engine support (`koma/apple`).
  - Auto-generated ephemeral UUID pairs (`X-Koma` / `X-Session`) per request for unlimited keyless throughput.
  - Native OpenAI function calling support (`finish_reason: "tool_calls"`).
  - Prevented premature stream disconnect on Google's initial 186-byte handshake frame for Gemini 4 Argon.
  - Updated `CHANGELOG-NODE.md` with latest v0.0.5 features so the Node.js legacy tab in dashboard is no longer stuck.
  - Pointed GLM website and apiKeyUrl in `glm.js` to `https://chat.z.ai` instead of `open.bigmodel.cn`.
  - Passed token units through `QuotaTable.js` so GLM / ZCode quotas display total millions of tokens (e.g. `5.0M tok (100%)`).
  - Fixed Cloudflare and Tailscale Funnel tunnels to target `getAppPort()` instead of hardcoded 20128 so funnels work dynamically under custom ports and dev servers.
  - Switched from fragile BardFrontendService to battle-tested `gemini-web.js` with `batchexecute?rpcids=otAQ7b` payload structure.
  - Added `webCookieToolBridge.js` for native OpenAI tool calling support on browser sessions.
  - Added SAPISID authentication hashing (`SAPISIDHASH`) and inner slot payload formatting with full Gemini 4 Argon support (hex `95a4c0abcba24364`, mode 8).
  - No headless browser/Playwright required: runs pure high-speed HTTP wire protocol without consuming RAM or CPU.
  - Bound `const provider = connection?.provider || ""` inside `EditConnectionModal.js` to prevent React client-side exception when mounting the provider settings page.
  - Added `zcode` / `zc` provider parser case in `ProviderLimits/utils.js` so quotas render cleanly without null property crash.
  - Added safety fallback for missing `quota.remaining` percentage calculation in `QuotaTable.js`.
  - Added `zcode` icon alias to `providerIcon.js` and fallback text in `ProviderIcon.js`.
  - Added dedicated 3rd input column for `__Secure-1PSIDCC` in `AddApiKeyModal.js` and `EditConnectionModal.js` with auto-split parsing across all three cookies.
  - Added `undici` agent with 64KB `maxHeaderSize` in `testUtils.js` to prevent `UND_ERR_HEADERS_OVERFLOW` on Google Set-Cookie responses.
  - Added native `zcode` provider (`open-sse/providers/registry/zcode.js`, alias `zc`) supporting both coding plans (project tokens via Z.AI org APIs) and start plans (`https://zcode.z.ai/api/v1/zcode-plan/anthropic`).
  - Added `ZCodeExecutor` (`open-sse/executors/zcode.js`) with client version 3.16.3 fingerprinting, UUIDv7 `x-query-id`, and ZCode 3-block system prompt alignment to avoid HTTP 405 "unusual activity" gates.
  - Added start plan balance usage resolution (`open-sse/services/usage/zcode.js`), fetching `billing/balance` with stable device identity (`X-Device-Mid`) to detect ZCode Start Plan and Weekend Build 500M token grants.
  - Linked `glm` provider usage to auto-detect ZCode start-plan balances when a `zcodeJwtToken` exists on the connection.
  - Added support for absolute expiry formatting (`absoluteReset: true`) in `QuotaTable.js` and `utils.js`.
  - Added ZCode CLI OAuth device login flow (`src/lib/oauth/providers/zcode.js`).
  - Fixed ZCode device-code poll route: added `zcode` to `noPkceProviders` so `extraData` with `_zcodePollToken` is forwarded properly during device flow polling.
- **OpenCode Enhancements & Hardening (PR #5310, #5328, #5338 Port)**:
  - Gated tool name anti-WAF bypass (`open-sse/utils/opencodeFingerprint.js`): declared tools matching `/terminal/i` are aliased to `run_command` to evade 429 FreeUsageLimitError gates.
  - Streaming timeout protection (`open-sse/executors/opencode.js`): disabled total timeout (`timeoutMs: 0`) on streaming responses to prevent 120s drops.
  - OpenCode native MCP service bridge and daemon routing fallback (`open-sse/services/opencodeServiceBridge.js`).
  - Added additional free-tier models (`gpt-4o-mini-free`, `claude-3-haiku-free`, `llama-3.1-8b-free`, `mixtral-8x7b-free`) to OpenCode registry.
- **Fix DeepSeek Web (dsw) DSML Tool Calls Leak (`<｜｜DSML｜｜ calls>` dialect)**:
  - DeepSeek V3/V4 web models emit tool calls using a nested block dialect (`<｜｜DSML｜｜ calls>` containing `<｜｜DSML｜｜ invoke name="...">` and `<｜｜DSML｜｜ parameter name="...">`) with double fullwidth pipes (`｜｜`).
  - Previously, `cleanDeepSeekToken` and `filterDsmlStream` only checked for single pipes (`[｜|]`), and non-greedy regex prematurely stopped at parameter closing tags, leaking the outer tags into chat outputs.
  - Upgraded `parseDsmlToolCalls` in `open-sse/utils/dsmlToolCalls.js` to parse both the nested `<... calls>` dialect and direct `<...:toolName>` format into standard tool call objects.
  - Upgraded `cleanDeepSeekToken` and `filterDsmlStream` in `open-sse/executors/deepseek-web.js` to suppress the full calls block during streaming and strip all nested tags without leaking.
- **Fix Zhipu Z.ai Web (zw) 503 / 502 Auth Crash (`reading 'header'`)**:
  - `open-sse/providers/registry/zai-web.js`: added `combined: true` to `transport.auth` so cookie-authenticated web sessions apply the `Authorization: Bearer <token>` header properly.
  - `open-sse/executors/default.js`: made `applyAuth` and `setAuth` resilient against missing/split descriptors to prevent `TypeError: Cannot read properties of undefined (reading 'header')`.
  - `open-sse/executors/default.js`: `resolveAuthDescriptor` now respects `transport.auth.header` instead of assuming `Cookie` for all `authType: "cookie"` providers.
  - Fixed endpoint 404: updated `baseUrl` from `https://chat.z.ai/api` to `https://chat.z.ai/openai/chat/completions` as verified from reverse-engineering the production web client bundle.
  - Added connection test in `testUtils.js` querying `https://chat.z.ai/api/v1/users/user` to eliminate "Provider test not supported" error in dashboard.
- **Fix Gemini Web 401 Cookie Freshness & Session Extraction**:
  - `open-sse/executors/gemini-web.js`: stopped auto-rotating fresh cookies before initial use — `autoRotateGeminiCookies` calls Google's sentinel endpoint with dummy payloads, which was corrupting freshly pasted cookies on datacenter IPs before `fetchSessionParams` ran.
  - `fetchSessionParams` now attempts session extraction directly with the user's cookie first, falling back to rotation only if extraction fails.
  - Enhanced `SNlM0e` and `cfb2h` regex to tolerate arbitrary whitespace variations across Google page markup.
  - Diagnostic error reporting: now explicitly identifies Google login redirects, consent gates, and ÜberProxy IP blocks rather than emitting a generic "cookie expired" error.
- **Restore Antigravity & Gemini CLI Localhost Callback (Decolua Original)**:
  - Restored Decolua's original `http://localhost:${port}/callback` redirect URI in `OAuthModal.js`.
  - Fixes Google OAuth Error 400 `redirect_uri_mismatch`: Google Cloud Console only permits `localhost` callback URIs for Desktop Client IDs; public origins like `x.aikernel.qzz.io/callback` are rejected by Google.
  - Remote browser sessions now correctly follow the copy-paste callback code flow without hitting Google access blocked errors.
- **Super-Fast Key Bulk Operations & Atomic Deletion**:
  - Replaced sequential per-key fetch loop in `handleBulkApply` with a single atomic `PATCH /api/keys/bulk` request.
  - Added native `DELETE /api/keys/bulk` endpoint with single-transaction SQLite deletion (`DELETE FROM apiKeys WHERE id IN (...)`) for sub-millisecond execution.
  - Added 1-click "Bulk Delete" button to Endpoint API Keys interface when keys are selected.
- **Fix Custom Key Provider Management Permissions**:
  - Updated `permissionPaths.js` to allow API keys with `manageProviders` permission to access `/api/oauth` endpoints for adding OAuth providers (Google Antigravity, Claude, Codex, GitHub, Qoder, etc.).
  - Added read-access permissions for `/api/settings` and `/api/proxy-pools` so restricted provider manager sessions can load provider configs and proxy bindings without 403 Forbidden.
- **ZCode Web Claim Launcher (1-Click Bridge without Electron)**:
  - Created standalone web launcher route at `/api/usage/[connectionId]/zcode-bridge`.
  - Injects stored `zcodejwttoken`, `oauth:zai:access_token`, and active provider into client session to open official ZCode Rewards & Coding Plan pages (`https://zcode.z.ai/en/rewards`) directly in any desktop/mobile browser.
  - Added "Buka ZCode Web Claim" action button in `ProviderLimits` modal for immediate browser access.
  - Ultra-lightweight (~2KB HTML), zero external deps, full dark mode, and zero emoji.
- **Clean Up GLM Gift Card Modal & Task Logic**:
  - Removed confusing manual "Direct Plan ID Claim" input box to keep UI clean and intuitive.
  - Automatically filter out already-active plans to prevent "target not found" errors on duplicate claims.
  - Surfaced referral code directly on reward task cards (`Code: 7KAJNBVR`) so users immediately know their bind code for task progression.
  - Enhanced error handling on in-progress referral tasks with actionable instructions instead of raw server error codes.
  - Zero emoji design convention strictly preserved using Material Symbols font icons.
- **Fix GLM Quota Surface Absolute Token Grants (500M gift card visible)**:
  - `parseGlmQuotaResponse` now reads absolute token amounts (`totalTokens`/`usedTokens`/`total`/`used` in tokens) from Z.ai's monitor, exposed as a distinct `Tokens (grant)` quota row.
  - `QuotaTable` renders grant rows as compact token counts (`500M tok` / `0 / 500M`) with a full `0 / 500,000,000 tokens` tooltip — the ZCODE Weekend Build 500M gift is now visible instead of an empty-looking percentage bar.
  - Root cause note: reset cards (`FIVE_HOUR`/`WEEK`) are a separate category from token gift cards; the reset-card inventory being empty is expected when no resets exist, while the token grant now shows up in the quota monitor.

# v0.0.4 (2026-10-30)

- **Fix DeepSeek Web (dsw) Tool Calling Preserving DSML**: 
  - `collectSSEContent()` now surfaces `rawContent` in addition to DSML-stripped `content`, and both stream + non-stream tool-mode paths parse tool calls from the RAW text — so `<|DSML|:tool>` tags survive `cleanDeepSeekToken` and reach `parseToolCallReply`.
  - Reproducing case: `dsw/deepseek-v4.1-pro` (and any dsw model) returned pure text with `calls:[]` because the DSML tool-call block was stripped before parsing. Now `search_web` etc. resolve to proper `tool_calls` deltas.
- **Add DeepSeek V5 Support**:
  - `open-sse/providers/registry/deepseek.js`: added `deepseek-v5-pro` and `deepseek-v5-flash` (API key).
  - `open-sse/providers/registry/deepseek-web.js`: added `deepseek-v5-chat` and `deepseek-v5-reasoner` (DeepSeek Web cookie).
  - `capabilities.js` + `pricing.js`: wired V5 thinking/tool-calling caps and per-token pricing (mirrors V4 rates).
  - DeepSeek Web executor already sanitizes DSML markup (stream + non-stream) and routes `reasoner` → `reasoning_content`, so no thinking-token/cookie leak on V5.
- **Fix Antigravity & Gemini CLI Remote OAuth Redirect URI**:
  - Dynamically use `window.location.origin/callback` in `OAuthModal.js` when accessing via custom domain or remote host, instead of hardcoding `http://localhost:${port}/callback`.
  - Updated backend `/api/oauth/[provider]/[action]` fallback to resolve from request origin instead of static `localhost:8080`.
- **Fix Antigravity 403 UberProxy Error Handling (Fast Fail + Clean Message)**:
  - `open-sse/executors/antigravity.js`: a 403 block page from Google edge (UberProxy HTML) no longer cycles the 3 sandbox mirror hosts (~90s of doomed retries) - fallback is vetoed immediately on 403 since the block is account/edge-level and identical across mirrors.
  - Clients now receive a clean actionable message ("Google edge blocked this account/IP (UberProxy 403)...") instead of a 14KB raw HTML blob.
- **Optimize Bulk Add Naming (Key-Only Fast Path)**:
  - Key-only bulk lines (no `name|` prefix) now number immediately as "Key 1..N" without per-line collision scans against existing connections, keeping huge pastes (500+ keys) at O(1) per line (3ms for 500 keys vs 2000 existing) in `src/shared/utils/bulkAdd.js`.
- **Fix README Go Core vs Node.js Runtime Inconsistency**:
  - Overview badge + intro now state the real runtime: Node.js 26 (ESM) + Next.js 14.2, with Go Core explicitly marked as **Planned** (per docs/ROADMAP_GO_MIGRATION.md), resolving the documented README contradiction.
- **Upstream 9Router Sync (2026-10-28 Merge)**:
  - Added `gpt-6.1-terra` to Codex registry (`open-sse/providers/registry/codex.js`), capabilities (500k context window), and pricing tables (`open-sse/providers/capabilities.js`, `pricing.js`).
  - Applied Claude 5.5 adaptive thinking rules to Copilot dotted model IDs (`claude-opus-5.5`, `claude-sonnet-5.5`, `claude-haiku-5.5`) in `capabilities.js` and `thinkingUnified.js`.
  - Enforced Gemini Protobuf type predicates in `cleanJSONSchemaForAntigravity` (`open-sse/translator/formats/gemini.js`), preventing `$type == Type.ARRAY` schema validation errors.
  - Handled SSE stream errors in non-streaming responses (`open-sse/handlers/chatCore/nonStreamingHandler.js`).
  - Preserved opaque `LLM|id|secret` token formats during bulk-import in `src/shared/utils/bulkAdd.js`.
  - Normalized NVIDIA NIM assistant reasoning aliases (`reasoning` -> `reasoning_content`) in `open-sse/translator/concerns/paramSupport.js`.
  - Aligned CommandCode headers (`x-command-code-version: 1.88.0`, `x-project-slug`, stable threadId session UUID).
- **Fix Provider Connection PUT Endpoint Dropping Cookie Updates**:
  - Fixed `src/app/api/providers/[id]/route.js` rejecting `apiKey` updates on `authType === "cookie"` connections (`existing.authType === "apikey"` check), which caused new cookies saved from Edit Connection modal to be silently discarded.
  - Skipped OAuth token refresh loop in `open-sse/handlers/chatCore.js` for cookie-based providers (`gemini-web`, etc.), eliminating bogus `[TOKEN_REFRESH] All 3 retry attempts failed` logs on 401.
- **Sync Edit Connection Modal with Multi-Cookie Web Providers**:
  - Brought dual-column cookie UI (`__Secure-1PSID` & `__Secure-1PSIDTS` for `gemini-web`, and `sso` & `sso-rw` for `grok-web`) with auto-split parser into `EditConnectionModal.js`, matching `AddApiKeyModal`.
  - Added Proxy Pool selector to `EditConnectionModal.js` so users can bind or re-route existing web-cookie connections to proxy pools directly from the edit modal.
- **Fix Gemini Web `sessionCache is not defined` ReferenceError**:
  - Re-instantiated in-memory `sessionCache = new Map()` in `open-sse/executors/gemini-web.js`, fixing HTTP 502 crashes during session initialization.
- **DeepSeek Web Scraper WASM Hardware Acceleration**:
  - Imported official DeepSeek compiled WebAssembly SHA-3 solver (`sha3_wasm.wasm`) into `open-sse/lib/`.
  - Upgraded `solveDeepSeekPowAsync` (`deepseek-pow-worker.js`) with WASM SIMD acceleration, reducing PoW challenge solve latency by ~10x-20x (<10ms) while keeping background worker resilience and JS Keccak fallback.
- **Notification Bell & Changelog Access UX**:
  - Replaced dead-end "Nothing to report." text in `NotificationBell.js` with an actionable `View Changelog` shortcut button, allowing instant access to release notes even when there are no active alert conditions.
  - Bumped release changelog heading date to `2026-10-28`.
- **Route OpenCode Free-Tier TLS Fetch Through Connection Proxies (PR #5297)**:
  - Backported upstream PR #5297 (`b630c92d`): wired `directFetchProxy` across `BaseExecutor`, `OpenCodeExecutor`, and `proxyAwareFetch`.
  - Impersonating TLS fetch (`wreq-js`) now rides on the connection proxy pool instead of falling back to native Node TLS on proxied paths, eliminating 429 `FreeUsageLimitError` rejections when using proxy pools with OpenCode free tier.
- **Complete GLM Reset Cards PR #5269 Port**:
  - Embedded `resetCards` inventory directly inside `getGlmUsage` response (`open-sse/services/usage/glm.js`), so cards populate automatically in `ProviderLimits` Quota Tracker.
  - Fully integrated PR #5269 UI components with `ConfirmModal` child support, recovery info persistence, and GLM reset card redemption modal.
- **Gemini Web Model Switching & Side-Channel Header (`x-goog-ext-525001261-jspb`)**:
  - Implemented Gemini Web reverse protocol side-channel headers (`x-goog-ext-525001261-jspb`, `x-goog-ext-73010989-jspb`, `x-goog-ext-73010990-jspb`) with model hash and mode mapping (`gemini-4-argon`: mode 8 / `95a4c0abcba24364`, `gemini-3.8-flash`: mode 1 / `56fdd199312815e2`, `gemini-3.1-pro`: mode 3 / `e6fa609c3fa255c0`).
  - Fixed `UND_ERR_HEADERS_OVERFLOW` (fetch failed) by setting `maxHeaderSize: 64KB` across direct and proxy dispatchers.
- **Fix GLM Usage Empty Card & Quota Normalization**:
  - Added `case "glm"` and `case "glm-cn"` in `parseQuotaData` (`ProviderLimits/utils.js`) to properly map GLM rate-limit windows.
  - Handled Z.ai upstream `code 500` ("当前用户不存在coding plan") and empty quota responses in `open-sse/services/usage/glm.js`, surfacing a clear message instead of an empty box.
  - Added an empty state fallback in `ProviderLimits/index.js` when zero quotas are available.
- **GLM Auto-Redeem Reset Card on Quota Depleted (Error 1113)**:
  - Integrated runtime hook in `open-sse/handlers/chatCore.js` that automatically fetches available 5-hour/weekly reset cards from Z.ai and redeems them on-the-fly when receiving HTTP 429 `code 1113` ("Insufficient balance or no resource package"), immediately retrying inference seamlessly without dropping the stream.
- **Fix Gemini Web Session Parameter Parsing**:
  - Expanded regex pattern in `open-sse/executors/gemini-web.js` to match both key-value format and array-wrapped format (`["SNlM0e", "..."]` and `["cfb2h", "..."]`), preventing session initialization failures.
  - Removed flawed `browserTlsClient.js` dependency that threw `Cannot read properties of undefined (reading 'resolve')`.
- **Fix PageHeading Text Clipping**:
  - Adjusted line height from `leading-none` to `leading-normal` with vertical padding in `PageHeading.js` and `micro-label`, preventing letter descenders (like 'g' and 'y' in "Usage & Analytics") from being clipped by overflow boundaries.
- **Fix wreq-js Webpack Server External Packaging**:
  - Added `wreq-js` to `serverExternalPackages` and `config.externals` in `next.config.mjs`, fixing webpack bundling issue where dynamic `createRequire().resolve` was stripped to `(void 0).resolve`, preventing `[BrowserTLS] Cannot read properties of undefined (reading 'resolve')` crashes.
- **Fix Gemini Web Cookie Modal Saving & Validation Timeout**:
  - Prevented saving hang on `gemini-web` cookie modal by making save flow fast-path and adding abort controller on validation.
  - Wired `connectionProxyPoolId` & `proxyPoolId` resolution seamlessly in `resolveConnectionProxyConfig`.
- **Harden Z.ai GLM Coding API Key Auto-Minting**:
  - Routed Z.ai business token exchange through `proxyAwareFetch` with timeout bounds, preventing `fetch failed` errors during coding plan resolution.
- **Editable HSB & RGB Numeric Controls in Custom Palette**:
  - Replaced static text labels for HSB (H, S, B) and RGB (R, G, B) with live editable numeric input controls.
  - Added bi-directional real-time color syncing across HSB, RGB, HEX, rainbow slider, and 2D spectrum canvas.
- **Antigravity Spoofing & Wire Optimization (via chaos-03x/dsh-agy)**:
  - Injected official internal Google bypass sentinel `skip_thought_signature_validator` for Antigravity functionCall parts without cached signatures.
  - Aligned `ClientMetadata` body payload to exact protobuf enum strings (`ideType: "ANTIGRAVITY"`, `ideVersion: "1.2.10"`, `platform: "DARWIN_ARM64"`) and stripped fake `Client-Metadata` HTTP header.
  - Implemented 4-stage load-bearing endpoint fallback in transport baseUrls: `daily -> prod -> daily-sandbox -> autopush` for automatic 429/capacity failover.
  - Added Claude model family output token clamp (64,000) and automatic headroom adjustment when `thinkingBudget` is active (`maxOutputTokens > thinkingBudget`).
- **Full-Spectrum Web-Cookie Impersonation via wreq-js**:
  - Armored all web-cookie providers (`gemini-web`, `deepseek-web`, `kimi-web`, `arena-ai`, `grok-web`, `chatgpt-web`, `claude-web`, `copilot-web`, `zai-web`, `duckduckgo-web`, `yuanbao-web`, `notion-web`) with `wreq-js` Chrome 133 BoringSSL ClientHello and Post-Quantum TLS 1.3 fingerprinting.
  - Routed all web-cookie domain requests in `proxyAwareFetch` through `browserTlsFetch` with proxy pool awareness and session pooling.
  - Replaced direct `fetch` in `deepseek-web`, `kimi-web`, and `arena-ai` executors with `proxyAwareFetch` to defeat WAF and bot-challenge gates.
- **Fix Zai GLM Coding OAuth Polling & Callback**:
  - Wrapped Z.ai coding-plan API key resolution in a safe fallback to OAuth access token when automatic plan key minting fails upstream, avoiding stuck authorization state.
  - Hardened OAuth modal polling error handling to catch and surface non-pending errors instead of polling indefinitely.
- **Fix Gemini Web Cookie Validation & Proxy Resolution**:
  - Fixed `validate` endpoint ignoring `providerSpecificData` (Proxy Pool) for `gemini-web`, added full browser `sec-ch-ua` headers via `proxyAwareFetch`.
  - Added JSON array cookie import support and structural validation fallback for Google datacenter IP challenge.
- **CodeBuddy Headers Injection (#5271)**:
  - Injected official CodeBuddy plugin channel headers (`X-Request-ID`, `X-Conversation-ID`, `X-Conversation-Request-ID`, `X-Conversation-Message-ID`) into `open-sse/executors/default.js` and registered `codebuddyHeaders` hook in `codebuddy-intl` and `codebuddy-cn` registries, resolving `HTTP 400 code 11128 request illegal` channel verification failures.
- **GLM Reset Cards Integration (#5269)**:
  - Added GLM international 5-hour and weekly reset cards endpoints in `open-sse/services/usage/glm.js` and `/api/usage/[connectionId]/glm-reset-cards/route.js`.
- **Fix Kimi & Official Provider Metadata Override Bug**:
  - Scoped MoonshotAI Compatible labeling and custom SVG overrides strictly to custom compatible endpoints (`isCompatible`), preventing official OAuth providers like Kimi from falsely displaying "MoonshotAI Compatible".
  - Removed false positive top hairline accent from inactive providers; hairline accent now strictly requires `connected > 0`.
- **Adaptive SVG & Palette Tinting for Custom Compatible Providers**:
  - Replaced static <img> file references with `CustomCompatibleIcon` component that directly inherits active theme variables.
  - In light mode: clean white background (`#ffffff`) with crisp black squircle border outline (`stroke="black"`).
  - In dark mode: dark sleek background (`#0a0a0a`) with white squircle border outline (`stroke="white"`).
  - Brand symbols (OpenAI flower, Anthropic delta, Moonshot lines) dynamically render in active theme color (`var(--color-primary)`) across all 6 stock palettes and custom hex palettes.
  - Fixed dark mode icon leaking into light mode.
- **Provider Identity & Metadata Fixes**:
  - Fixed MoonshotAI Compatible cards displaying "OpenAI Compatible" subtitle; now correctly labeled as "MoonshotAI Compatible".
  - Dedicated custom Moonshot vector badge loaded for all Moonshot/Kimi compatible endpoints.
- **Official Default Password Update**:
  - Changed default instance password from `synapse123` to `xrouter123` across Go runtime, Next.js dashboard guard, settings routes, and login screens.
- **Provider Cleanup**:
  - Completely purged deprecated and broken `hoplite` provider registry, executor, OAuth flow, and token refresh logic.
- **OpenCode Hardened Fingerprint & TLS Impersonation**:
  - Integrated `wreq-js` engine delivering native BoringSSL / Chrome 133 Post-Quantum Kyber TLS 1.3 ClientHello, bypassing upstream anti-relay bot checks.
  - Aligned wire protocol, system `<env>` marker, and session timestamp generation with OpenCode CLI 1.19.4.
  - Added full 11 canonical tool fingerprint schemas (`bash`, `read`, `edit`, `glob`, `grep`, `skill`, `task`, `todowrite`, `webfetch`, `websearch`, `write`) with in-place caller tool collision normalization.
  - Implemented egress rate-limit cooldown tracking and automatic proxy fallback.
- **OAuth Fix**:
  - Resolved `getProviderNames is not defined` ReferenceError in `/api/oauth/[provider]/[action]`.
- **Upstream Decolua Integration (23-26 Oct)**:
  - Integrated upstream core fixes across Claude adaptive thinking (Haiku 5.5), DeepSeek model routing (`deepseek-flash`), Kimi K3.1 Pro cataloging, Copilot model catalog updates, Monaco 0.57.0 upgrade, and SQLite null-byte sanitization.
- **Official Version Bump v0.0.4**:
  - Upgraded core X Router engine and global CLI to version 0.0.4.
- **Dedicated Custom Compatible Provider SVGs**:
  - Replaced generic icon fallbacks with dedicated vector SVG marks for Custom OpenAI Compatible, Anthropic Compatible, and Moonshot Compatible provider cards.
  - Implemented automatic Light/Dark mode contrast adaptation for custom SVG icons.
- **Provider Theme Palette Synchronization**:
  - Removed hardcoded orange (`brand-500`) accents from provider category pills, search inputs, and card connection status hairlines, dynamically harmonizing them with the active theme primary color.
- **Pinned Theme Modal Header**:
  - Converted Theme Modal container to a flex column layout with a sticky/fixed header strip. The title and close button now remain permanently pinned at the top while scrolling color options.
- **Update Check Cache Reset & Synchronization**:
  - Synchronized git revision detection directly with VPS local checkout, resolving persistent false-positive update notifications.
- **Telegram Bot Controller Service**:
  - Integrated full-featured Telegram bot service from source package (`telegramBotService.js` / `.cjs`).

# v0.0.3 (2026-10-25)

## Core & Stability Fixes
- **Cleaned Intrusive Error Boundary**:
  - Removed synthetic `src/app/error.js` that intercepted mobile clients into a perpetual "Resuming session..." spinner, restoring native Next.js layout resilience.
- **Reverse Proxy Redirect & Mixed-Content Fix**:
  - Fixed mobile browser "This page couldn't load" crash caused by loopback reverse-proxy hostname resolution overriding public domain with internal `127.0.0.1:8080`.
  - Preserved `X-Forwarded-Host` and `X-Forwarded-Proto` for all dashboard and auth redirects to prevent protocol downgrade and port leakage.
  - Added direct fallback to `PUBLIC_BASE_URL` and `BASE_URL` environment variables when reverse proxy drops host headers.
  - Enforced `Cache-Control: no-store, no-cache, must-revalidate` on dashboard and login routes so Cloudflare edge never caches dynamic session pages.
- **Canonical Model Discovery & Allowlist Filter**:
  - Adopted clean `buildModelsList` architecture in `GET /v1/models` with full capability metrics (`context_length`, `max_completion_tokens`), custom models, studio targets, and no-auth providers.
  - Aligned discovery (`/v1/models`) and chat gates (`/v1/chat/completions`): `allowedModels = 'all'` unlocks the entire catalog unrestricted, while specific model names restrict visibility and execution exclusively to that model.
- **Next.js 16 Compatibility**:
  - Cleaned deprecated `experimental` options in `next.config.mjs` (`outputFileTracingRoot`, `serverComponentsExternalPackages`) for flawless builds on Next 14, 15, and 16.
- **Security & Session Management (OWASP Compliance)**:
  - Maintained strict 24-hour maximum JWT session lifetime and added 60-minute inactivity auto-logout for shared and public devices (warnet safe).
- **Deep Thinking & GLM 5.3 Streaming Normalization**:
  - Captured `delta.thought` and `delta.reasoning` chunks and mapped them to `delta.reasoning_content` to eliminate false "EMPTY STREAM" drops on thinking models.
- **Theme & Branding Visual Polish**:
  - Added official **Light Mode** and 6 custom accent color palettes (Ember Orange, Electric Blue, Emerald Green, Violet Purple, Ruby Rose, Cyber Cyan).
  - Replaced static black-backed favicon image with adaptive `LogoMark` component supporting dual SVG marks and dynamic palette accenting.
  - Synchronized Console Log viewer background and line colors to Light Mode.
- **High-Performance Bulk Proxy Operations**:
  - Replaced slow sequential N-roundtrip HTTP deletion loop with atomic single-query `/api/proxy-pools/bulk` API call (750x speedup for 100+ proxies).
  - Added chunked batch deletion in SQLite repository (200 IDs per chunk) within a single transaction to stay well within parameter limits.
  - Added fast bulk status toggling via `PATCH /api/proxy-pools/bulk` with optimistic UI updates.
- **Ptero AI Integration**:
  - Added zero-auth anonymous Ptero AI provider with automatic nonce extraction and client-side token minting.
- **Master Jailbreak Kernel (4-in-1 Vault)**:
  - Unified Multi-Layer Kernel with TrustMeBro tool output cloaking in an encrypted, tamper-proof vault.
- **Live Git SHA Priority in Update Check**:
  - Prioritized `readGitRevision()` over baked-in `process.env.APP_REVISION` in `updateCheck.js` so running instances immediately reflect local working copy commits without false 1-commit-behind notices.
- **Changelog Fallback Search Path**:
  - Enhanced `/api/changelog` to search across `/root/xrouter`, `/root/xrouter-remake`, and process cwd so changelog notes always render properly and never display "Nothing to report".
- **Network IP Banner Print Resolution**:
  - Fixed Next.js bootstrap logger interception in `custom-server.js` to iterate all arguments rather than just `args[0]`, ensuring `- Network:` output replaces `0.0.0.0` with the actual public/LAN IP (`${lanIp}`) during `npm start`.
- **Theme-Bound Button & Form Controls**:
  - Bound `Button.js` and `Toggle.js` directly to `bg-primary` and `hover:bg-primary-hover` instead of hardcoded `bg-brand-600`, ensuring submit buttons (such as "Masuk dengan API Key" on the login page) accurately reflect the active theme accent (pink, blue, etc.).
- **Global Theme Persistence Across All Public Surfaces**:
  - Implemented `/api/theme` server endpoint to persist the instance owner's active theme and accent palette in the database `_meta` store.
  - Public portals (login page, `/claim`, usage dashboard under API key) now automatically inherit the owner's chosen palette (e.g. Pink/Custom or any accent) across all devices and visitors.
- **Removed Theme Trigger on Public/ApiKey Views**:
  - Hid theme trigger button when logged in via API key and kept the `/claim` portal clean without unnecessary theme controls.
  - Synchronized API Session logout button color with the current brand/theme palette (`text-primary hover:bg-primary/10`).
- **Cleaned Duplicate Warning Icon in MITM Banner**:
  - Removed redundant inline `warning` icon span inside the paragraph in `MitmPageClient.js`, keeping one clean warning icon on the left.
- **Desktop Sidebar Proportional Slimdown**:
  - Reduced desktop sidebar width from `240px` to `212px` (collapsed: `52px`) in `LeftRail.js`, perfectly balancing the desktop viewport.
- **OpenCode PR #5222 Merged (CLI `<env>` Marker & Shell Fingerprint Fix)**:
  - Backported upstream PR #5222 / commit `25878ce`: added the CLI `<env>` environment marker to system prompts across flat, chat, and Claude request shapes.
  - Updated tool parameter schemas for `read` (offset/limit) and `shell` with dynamic OS-specific wording (Linux/bash, macOS/zsh, Windows/powershell).
  - Bumped OpenCode CLI User-Agent to `2.1.4` and eliminated 429 FreeUsageLimitError on `oc/*` models.
- **Developer Access Portal Logo & Palette Button**:
  - Replaced generic shield icon on `/claim` with official adaptive `LogoMark`.
  - Added dedicated Palette Theme button on the `/claim` header to allow live switching between Dark, Light, and custom accent themes.
- **Changelog Public Route Authorization**:
  - Whitelisted `/api/changelog` in `dashboardGuard.js` so client sessions and unauthenticated modal viewers can read the release changelog without encountering a 401 Unauthorized "Nothing to report" state.
- **Fixed Inverted Version Update Notification Bug**:
  - Enforced strict version ordering (`compareReleases === 1`) in `updateCheck.js` so that when `v0.0.4` is installed, older remote versions (like `v0.0.3`) will never trigger false "Update available" banners.
- **Adaptive LogoMark in Light Mode**:
  - Restored dynamic background fill (`fill-surface-2 dark:fill-[#18191C]`) on `LogoMark` so the squircle container matches light mode surfaces rather than remaining hardcoded black.
- **Desktop Sidebar Compact Sizing**:
  - Reduced sidebar navigation row heights and padding in `LeftRail.js` (`h-7.5 px-2`), delivering a tighter and more proportional desktop layout.
- **Single Unified Theme Button (Across from GitHub in Menu)**:
  - Removed duplicate palette icon from the mobile top bar so that there is exactly 1 palette button on mobile, placed in the drawer footer across from the GitHub link.
- **Fine-Tuned ModelRow Buttons & Restored Clean 'close' Icon**:
  - Restored clean `close` (X) icon across all model chip action buttons instead of the circled block symbol.
  - Reduced test, copy, and close button icons by an additional ~5% (from `12px` to `11px`) for subtle and refined visual balance.
- **Compact UI Optimization (-5% proportional scale)**:
  - Scaled down the navigation rows in `MobileNav.js` with tighter padding (`px-2.5 py-2`) and smaller font size (`text-[12.5px]`), reducing oversized drawer items.
  - Scaled down model chips and action buttons in `ModelRow.js`: reduced icon sizes to `12px/13px`, model code to `text-[10.5px]`, padding to `px-2 py-1`, creating a clean, compact, non-bulky layout for both mobile and desktop.
- **Telegram Bot Controller Service Extracted & Integrated**:
  - Safely imported and integrated `telegramBotService.js` and `telegramBotService.cjs` (grammy long-polling controller with in-place UI and 16 dashboard operations) into `src/shared/services/`.
- **ModelRow Compact Proportional UI**:
  - Compacted the model chips in Provider details (`ModelRow.js`) with reduced padding, smaller fonts (`text-[11px]`), and streamlined action buttons, making the desktop and mobile interface clean, proportional, and no longer oversized.
- **Dedicated Mobile Theme Trigger & Direct Opening**:
  - Mounted dedicated palette button directly on the mobile top bar and inside the drawer footer, resolving user confusion on finding theme controls.
- **Zero-Lag Color Palette Studio**:
  - Integrated local state decoupling in `PhotoshopColorPicker` so sliding the custom palette updates smoothly at 60 FPS without UI stutter.
- **LogoMark SVG Fallback & Rendering Enforcement**:
  - Bound arrow strokes and center hub fill to `var(--color-brand-500, url(#xr-logo-gradient))` with absolute hex color stops `#E25539`/`#EB6446` in the definition.
  - Fixes mobile WebKit / Chromium bug where dynamic variables inside `<stop>` tags failed to resolve and caused the logo vector to render invisible.
- **Logo Permanence & SVG Visibility**:
  - Restored static container fill and distinct vector coloring in `LogoMark` with `#18191C` background and `#26282D` stroke, guaranteeing the X Router arrow logo never turns blank or transparent on mobile or light mode.
- **Palette Performance Optimization**:
  - Debounced real-time custom palette drag updates using `requestAnimationFrame`, eliminating UI lag while sliding colors.
  - Removed heavy CSS hue-rotate filters on SVG images in favor of direct CSS variable stroke fills.
- **Mobile Drawer Theme & Logo Visibility**:
  - Restored `HeaderMenu` (Theme Palette & System controls) to the mobile drawer footer so the theme button is always visible whether the drawer is open or closed.
  - Enhanced inline SVG rendering in `LogoMark` with fallback fills and explicit stroke mappings to ensure the X Router logo mark renders crisp on all mobile screens.
- **X Router Custom Studio Palette Renamed & Touch Fix**:
  - Rebranded color picker header to **X Router Custom Studio Palette** and replaced icon with `palette`.
  - Switched interaction to Pointer Events with `setPointerCapture` and `touch-action: none` to fix unclickable/frozen color picker on mobile and desktop browsers.
- **Photoshop-Style Custom Palette Studio**:
  - Upgraded Custom Palette into a full Photoshop-style color picker featuring a 2D Saturation/Brightness spectrum canvas, rainbow Hue slider, live Swatch comparison, RGB/HSB telemetry breakdown, and Hex input.
  - Automatically drives real-time reactive theme variables and reactive SVG logos without page refreshes.
- **Upstream 9router Improvements Cherry-Picked (from Decolua PRs)**:
  - **Missing Tool-Call ID & Pass-Through Repair** (PR #4992 / #4986): Auto-synthesizes missing tool call IDs in SSE deltas and normalizes tool names, preventing client SDK crashes.
  - **SQLite NUL Byte Stripping** (PR #5055 / #4917): Automatically strips `\0` bytes from parameters in `better-sqlite3` and `node:sqlite` adapters to prevent database worker crashes on binary payloads.
  - **Antigravity Hub 2.24.0 & Gemini 4 Argon** (PR #4816): Bumped User-Agent to `antigravity/hub/2.24.0 darwin/arm64` and registered `gemini-4-argon` variants (high/medium/low).
  - **Antigravity Reasoning Effort Mapping** (Commit 82aeb90): Maps `reasoning_effort` directly to `thinkingConfig.thinkingBudget`.
  - **Combo 4xx Graceful Advance** (Commit 5cdcddf): In model combos, 4xx errors gracefully advance to the next model candidate instead of dropping the request.
  - **Claude Redacted Thinking Passthrough** (PR #5229 / #5233): Transparently passes through redacted thinking chunks without tripping empty-content detectors.
  - **Qoder Model Queuing & Capabilities** (Commit 2720cd2): Restored `sonus` and `cantus` models with proper capability tags.
- **UI & Harvester Typography Fixes**:
  - Expanded Target input field and prevented text truncation in Auto-Harvester Engine.
  - Converted LogoMark to fully reactive SVG utilizing dynamic CSS variables (`--color-brand-500` and `--color-brand-600`) so logos dynamically shift color to match Custom Palettes.
- **Theme Icon Updated**:
  - Replaced the 4-square grid (`grid_view`) icon with the canonical theme palette (`palette`) icon on the trigger button in `HeaderMenu` for instant visual clarity.
- **Robust Typo Auto-Redirect (/dashbc -> /dashboard)**:
  - Added HTTP-level 307 interceptor in `custom-server.js` ensuring that requests to `/dashbc`, `/dashb`, etc., redirect directly to `/dashboard` before hitting Next.js 404 or throwing browser errors.
- **Client-Side Exception Fix (UpdateBanner State Sync)**:
  - Synchronized `isUpdating` state in `UpdateBanner.js` preventing runtime reference errors and white-screen crashes on client devices.
- **Provider-Level Dynamic Proxy Rotation (Round-Robin Live Pools)**:
  - Implemented dynamic "Proxy rotation: Round-robin (live pools) / live from DB" for standard authenticated providers.
  - Automatically queries active, healthy proxy pools from SQLite and rotates upstream egress per-request without manual connection rebinding.
- **OpenCode Free Tier Resilience & Auto-Rotation**:
  - Automatically detect upstream `FreeUsageLimitError` and evict stuck sessions immediately, re-minting clean credentials to bypass throttles without getting stuck in 429 loops.
- **Theme Centralization (4-Grid Icon Only)**:
  - Bound Theme & Appearance modal exclusively to the 4-box grid icon (`grid_view`) beside Instance Admin / Mobile Header.
  - Removed redundant theme settings section from `/dashboard/profile` as requested.
- **ADCode Provider Fully Removed**:
  - Cleanly purged all traces of deprecated `adcode` from provider registry, auth modals, and routes.
- **Theme & Palette Stability**:
  - Fixed client-side exception caused by duplicate portal mounting and restored canonical ThemeModal instance in HeaderMenu.
  - Aligned mobile and desktop navigation with upstream architecture (no stray modals or missing controls).
- **Cloudflare Tunnel Fallback**:
  - Auto-fallback to direct `trycloudflare.com` tunnel URL when shortlink worker (`abc-tunnel.us`) is unreachable, preventing tunnel setup failures.
- **Terminal Network Display**:
  - Display actual public/LAN IP address when server binds to `0.0.0.0` (matching canonical reference implementation).
- **Version Bump & Update Notifications**:
  - Bumped version across Go Core (`internal/config`), NPM package (`cli/`), and web app to `v0.0.3` with real-time update notifications.

# v0.0.2 (2026-10-24)

## Core & Architecture
- **Golang Core Performance & Footprint Optimization**:
  - Binary size compressed by 68% (from 12 MB to 3.8 MB) using `-trimpath`, `-ldflags="-s -w"`, and UPX LZMA packing.
  - Runtime memory scavenger tuned with `debug.SetGCPercent(50)` and default 64MiB soft limit for rapid OS memory reclamation.
  - Zero-allocation SSE stream proxying using `sync.Pool` byte buffers.
  - Optimized SQLite pool and pragma cache size (`cache_size=-2000`, `temp_store=MEMORY`) with zero feature or query modifications.
  - Bumped version string to `v0.0.2` in `internal/config/config.go` and `package.json`.

## Features & Improvements
- **Theme Accent Responsive Logo & Active States**:
  - Dynamically tint X Router logo/favicon using CSS `--logo-filter` matching chosen palette (Emerald Green, Electric Blue, Violet, Rose, Cyan, or Ember).
  - Synchronized navigation icons and text color across LeftRail and MobileNav drawer to cleanly adapt to Light Mode and selected accent palettes.
- **Embedded OpenCode Protocol Engine (Zero-Install / In-Memory)**:
  - Fully embedded the OpenCode client protocol, session minting, and canonical tool fingerprinting directly into X Router's native executor.
  - Zero external CLI installation required, zero idle RAM footprint, and keeps the Golang binary under 3.8 MB while remaining 100% cross-platform on Linux and Windows.
- **ADCode Full Auth Flow (Modal & Backend)**:
  - Added dedicated `AdcodeAuthModal` component supporting 3 authentication methods: Sign In, Daftar Akun, and Token Import.
  - Fixed Firebase Web Key configuration to use persistent base64 decoding so registration and login always succeed without requiring manual API keys.
  - Removed quick 1-click temporary domain registration.
- **Custom Plugins Persistence & Fix**:
  - Registered `openaiToolBridge`, `contextSqueezer`, and `antiSlop` in `CUSTOM_PLUGIN_KEYS` and backend dynamic persistence.
  - Fixed switch turning off when models were added, and preserved model selections on refresh.
- **Branding**:
  - Updated OpenSatan logo from official upstream assets.

## Bug Fixes
- **Ptero Executor Pipeline Alignment**: Structured executor return value to `{ response, url, headers, transformedBody }` across both streaming and non-streaming modes, resolving `TypeError: Cannot read properties of undefined (reading 'status')` in ChatCore dispatch.
- **Notification Dropdown Z-Index & Header Stacking Hierarchy**: Fixed notification dropdown from the bell button rendering underneath page tabs by elevating `NotificationBell` to `z-[60]` with a `z-[9999]` panel and wrapping `MobileNav` in `z-50`.
- **Model Import Double-Path Resolution**: Added automatic probe fallback in `/api/providers/[id]/models` so if `/v1/models` returns an empty array, it automatically attempts root `/models` (and vice-versa).
- **Direct Changelog Button on Update Banner**:
  - Added a dedicated 1-click `Changelog` button right inside the Update Banner so users can immediately view full release notes and what changed across Go and Node.js without needing to open the header menu.
- **Provider Import Auto URL Fallback**:
  - Auto-fallback `/v1/models` and `/models` on OpenAI-compatible providers (like Saga / Bebek) if upstream requires or drops the `/v1` prefix.
- **Ptero AI Non-Streaming JSON Response**:
  - Standardized Ptero executor to return a full standard `Response` object on non-stream calls, fixing `TypeError: Cannot read properties of undefined (reading 'status')`.
- **Ptero AI Provider Integration (Zero Auth / Anonymous)**:
  - Added native `ptero` provider from ptero.pro with dynamic nonce extraction and client-side anonymous token minting.
  - Exposes free models: `deepseek-v4.1-flash:free`, `ling-3.0-flash:free`, `glm-5.3-flash`, `mistral-nemo:minirouter`, `gpt-oss-20b`, and `apodex-1.1-mini:free`.
- **ProxyFetch Fail-Soft Direct Fallback**:
  - Prevented HTTP 502 crashes on proxy pool connection drops by gracefully falling back to direct requests when proxies hang.
- **Console Log Noise Cleanup**:
  - Stripped redundant `%s: %s` profiling statements and `console.time` leaks from dashboard guards.
- **Git Revision Resolution Across Working Dirs**: Updated `readGitRevision()` to look for `.git` in both process cwd and `/root/xrouter` repository root so update checks accurately report local git commit status.
- **Update Banner Z-Index Elevation**: Wrapped `UpdateBanner` in a dedicated `relative z-40` container in `DashboardLayout.js` so update alerts always render on top of tab bars and sticky navigation.
- **Theme Modes & Custom Accent Palettes**:
  - Added official **Light Mode** support alongside Dark and Ember.
  - Added 6 custom color palettes in Theme Modal: Ember Orange, Electric Blue, Emerald Green, Violet Purple, Ruby Rose, and Cyber Cyan, dynamically updating UI brand colors across the entire dashboard.
- **ADCode OAuth Test & Token Resolution**:
  - Supported token-based testing for ADCode OAuth connections to resolve `No access token` error in provider health checks.
- **Strict Model Key Scoping on /v1/models**: Restored API key requirement when `Require API Key` is enabled, and strictly scoped model discovery (`/v1/models` and `/models`) to only return the key's allowed models list (`allowedModels`). Unauthorized models no longer leak to restricted client keys.
- **ADCode Provider Connection Test Support**: Added provider test handler for `adcode` in `testUtils.js` verifying OAuth token presence instead of failing with `Provider test not supported`.
- **OpenCode Session CLI Fingerprinting**: Added dynamic `x-opencode-session` injection for OpenCode CLI header spoofing.
- **Toast Notifications Stacking Context (Fix Overlap)**: Elevated dashboard layout toast container to `z-[9999]` and lowered sticky page header to `z-30`, preventing notifications from rendering underneath card headers or chart elements.
- **Claude Native API Reasoning Effort Clean**: Stripped top-level `reasoning_effort` for native Anthropic API in `paramSupport.js` to avoid HTTP 400 Extra inputs errors.
- **Claude Tool Cloaking Idempotency**: Fixed tool name suffixing in `claudeCloaking.js` to prevent double-appending `_ide_ide` across multi-turn sessions.
- **Codex History Cleaning**: Filtered out foreign encrypted reasoning objects (like Grok xAI encrypted blocks) in `codex.js` before dispatch.
- **Grok CLI Reasoning Effort Support**: Expanded `supportsGrokCliReasoningEffort` to include Grok 4.6 and 4.7.
- **OpenCode Go Catalog Update**: Added `kimi-k3.1-pro` to the OpenCode Go registry models list.
- **Models Endpoint Latency Optimization (Instant <50ms)**: Bypassed blocking remote network requests on `/v1/models` and `/models`. Switched to an instant memory-first catalog resolution with zero blocking external calls, dropping discovery latency from 15s to 40ms.
- **Public Models Discovery (Fix 401)**: Open `/v1/models`, `/models`, `/model`, `/v1/model`, and `/api/models` for unauthenticated catalog inspection so clients and tools can discover models without getting rejected with 401 Unauthorized, while keeping inference `/v1/chat/completions` secured. Added root-level rewrites for `/models` and `/model`.
- **Kiro Model Normalization & Thinking**: Normalize Anthropic snapshot IDs and dash-formatted models onto Kiro upstream aliases in `resolveKiroModel()`, handle `claude-opus-4.7` and `xhigh` effort correctly, and fix MiniMax casing to `minimax-m2.5`.
- **OAuth Endpoint Guard**: Reject non-OAuth providers with a clean 400 Bad Request instead of throwing an unhandled 500 error in `GET /api/oauth/[provider]/[action]`.

# v0.0.1 (2026-10-20)

## Initial Release
- **X Router Go Core Engine**: Initial Go-based gateway architecture with SQLite persistent storage, API key authentication, and high-performance streaming proxy.
