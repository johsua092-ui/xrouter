import { NextResponse } from "next/server";
import {
  getProviderConnections,
  createProviderConnection,
  getProviderNodeById,
  getProviderNodes,
  getProxyPoolById,
} from "@/models";
import { getSettings } from "@/lib/localDb";
import { normalizeDisabledProviders } from "@/shared/utils/providerAvailability";
import {
  getExistingConnectionNames,
  getProviderConnectionsPage,
  getProviderConnectionSummary,
} from "@/lib/db/repos/connectionsRepo.js";
import { APIKEY_PROVIDERS } from "@/shared/constants/config";
import { AI_PROVIDERS, FREE_TIER_PROVIDERS, WEB_COOKIE_PROVIDERS, resolveProviderId, isOpenAICompatibleProvider, isAnthropicCompatibleProvider, isCustomEmbeddingProvider } from "@/shared/constants/providers";
import { normalizeProviderId, normalizeProviderSpecificData, sanitizeConnectionResponse } from "@/lib/providerNormalization";

export const dynamic = "force-dynamic";

function normalizeProxyConfig(body = {}) {
  const enabled = body?.connectionProxyEnabled === true;
  const url = typeof body?.connectionProxyUrl === "string" ? body.connectionProxyUrl.trim() : "";
  const noProxy = typeof body?.connectionNoProxy === "string" ? body.connectionNoProxy.trim() : "";

  if (enabled && !url) {
    return { error: "Connection proxy URL is required when connection proxy is enabled" };
  }

  return {
    connectionProxyEnabled: enabled,
    connectionProxyUrl: url,
    connectionNoProxy: noProxy,
  };
}

async function normalizeProxyPoolId(proxyPoolId) {
  if (proxyPoolId === undefined || proxyPoolId === null || proxyPoolId === "" || proxyPoolId === "__none__") {
    return { proxyPoolId: null };
  }

  const normalizedId = String(proxyPoolId).trim();
  if (!normalizedId) {
    return { proxyPoolId: null };
  }

  const proxyPool = await getProxyPoolById(normalizedId);
  if (!proxyPool) {
    return { error: "Proxy pool not found" };
  }

  return { proxyPoolId: normalizedId };
}

// GET /api/providers - List connections (supports ?summary=1, ?provider=X&page=1&limit=50, ?namesOnly=1)
export async function GET(request) {
  try {
    const searchParams = request ? new URL(request.url).searchParams : null;
    const summaryMode = searchParams?.get("summary") === "1";
    const namesOnly = searchParams?.get("namesOnly") === "1";
    const rawProvider = searchParams?.get("provider")?.trim() || "";

    if (summaryMode) {
      const [summary, settings] = await Promise.all([
        getProviderConnectionSummary(),
        typeof getSettings === "function" ? getSettings().catch(() => ({})) : Promise.resolve({}),
      ]);
      const disabledProviders = normalizeDisabledProviders(settings?.disabledProviders);
      return NextResponse.json({ summary, disabledProviders });
    }

    const providerList = rawProvider
      ? [...new Set([rawProvider, resolveProviderId(rawProvider)].filter(Boolean))]
      : [];

    if (namesOnly && providerList.length > 0) {
      const names = await getExistingConnectionNames(providerList);
      return NextResponse.json({ names });
    }

    const hasPageParam = searchParams?.has("page") || searchParams?.has("limit") || searchParams?.get("paginated") === "1";
    if (providerList.length > 0 && hasPageParam) {
      const page = Number(searchParams.get("page") || 1);
      const limit = Number(searchParams.get("limit") || 50);
      const search = searchParams.get("search") || "";
      const status = searchParams.get("status") || "all";
      const skipStats = searchParams.get("skipStats") === "1";
      const cursorId = searchParams.get("cursorId") || "";
      const cursorCreatedAt = searchParams.get("cursorCreatedAt");
      const cursorPriority = searchParams.get("cursorPriority");
      const cursor =
        cursorId && cursorCreatedAt != null
          ? {
              priority: cursorPriority != null ? Number(cursorPriority) : 999999,
              createdAt: cursorCreatedAt,
              id: cursorId,
            }
          : null;

      let nodeName = null;
      if (isOpenAICompatibleProvider(rawProvider) || isAnthropicCompatibleProvider(rawProvider)) {
        try {
          const node = await getProviderNodeById(rawProvider);
          if (node?.name) nodeName = node.name;
        } catch {}
      }

      const pageResult = await getProviderConnectionsPage({
        providers: providerList,
        search,
        status,
        page,
        limit,
        skipStats,
        cursor,
      });

      const safeConnections = pageResult.connections.map((c) => {
        const isCompatible = isOpenAICompatibleProvider(c.provider) || isAnthropicCompatibleProvider(c.provider);
        const name = isCompatible
          ? (c.name || nodeName || c.providerSpecificData?.nodeName || c.provider)
          : c.name;
        return sanitizeConnectionResponse(c, { name });
      });

      return NextResponse.json({
        connections: safeConnections,
        hasMore: pageResult.hasMore,
        nextCursor: pageResult.nextCursor,
        limit: pageResult.limit,
        ...(pageResult.total !== undefined ? { total: pageResult.total } : {}),
        ...(pageResult.matchingTotal !== undefined ? { matchingTotal: pageResult.matchingTotal } : {}),
        ...(pageResult.page !== undefined ? { page: pageResult.page } : {}),
        ...(pageResult.totalPages !== undefined ? { totalPages: pageResult.totalPages } : {}),
        ...(pageResult.stats !== undefined ? { stats: pageResult.stats } : {}),
      });
    }

    const connections =
      providerList.length === 1
        ? await getProviderConnections({ provider: providerList[0] })
        : await getProviderConnections();

    // Build nodeNameMap for compatible providers (id → name)
    let nodeNameMap = {};
    try {
      const nodes = await getProviderNodes();
      for (const node of nodes) {
        if (node.id && node.name) nodeNameMap[node.id] = node.name;
      }
    } catch { }

    // Hide sensitive fields, enrich name for compatible providers
    const safeConnections = connections.map(c => {
      const isCompatible = isOpenAICompatibleProvider(c.provider) || isAnthropicCompatibleProvider(c.provider);
      const name = isCompatible
        ? (c.name || nodeNameMap[c.provider] || c.providerSpecificData?.nodeName || c.provider)
        : c.name;
      return sanitizeConnectionResponse(c, { name });
    });

    let disabledProviders = [];
    try {
      const settings = typeof getSettings === "function" ? await getSettings() : {};
      disabledProviders = normalizeDisabledProviders(settings?.disabledProviders);
    } catch {}

    return NextResponse.json({ connections: safeConnections, disabledProviders });
  } catch (error) {
    console.log("Error fetching providers:", error);
    return NextResponse.json({ error: "Failed to fetch providers" }, { status: 500 });
  }
}

// POST /api/providers - Create new connection (API Key only, OAuth via separate flow)
export async function POST(request) {
  try {
    const body = await request.json();
    const provider = resolveProviderId(normalizeProviderId(body.provider));
    let { apiKey, name, displayName, priority, globalPriority, defaultModel, testStatus } = body;
    let autoSpecificData = {};

    const proxyConfig = normalizeProxyConfig(body);
    if (proxyConfig.error) {
      return NextResponse.json({ error: proxyConfig.error }, { status: 400 });
    }

    const proxyPoolResult = await normalizeProxyPoolId(body.proxyPoolId);
    if (proxyPoolResult.error) {
      return NextResponse.json({ error: proxyPoolResult.error }, { status: 400 });
    }
    const proxyPoolId = proxyPoolResult.proxyPoolId;

    // Validation
    const isWebCookieProvider = !!WEB_COOKIE_PROVIDERS[provider];
    // Dual-auth providers (e.g. codebuddy-cn, xai) live under category "oauth" but also
    // accept an API key via authModes — they aren't in APIKEY_PROVIDERS, so allow them here.
    const supportsApiKeyMode =
      !!AI_PROVIDERS[provider]?.authModes?.includes("apikey") ||
      AI_PROVIDERS[provider]?.authType === "apikey";
    const isValidProvider = APIKEY_PROVIDERS[provider] ||
      FREE_TIER_PROVIDERS[provider] ||
      supportsApiKeyMode ||
      isWebCookieProvider ||
      isOpenAICompatibleProvider(provider) ||
      isAnthropicCompatibleProvider(provider) ||
      isCustomEmbeddingProvider(provider);

    if (!provider || !isValidProvider) {
      return NextResponse.json({ error: "Invalid provider" }, { status: 400 });
    }
    if (!apiKey && provider !== "ollama-local") {
      return NextResponse.json({ error: `${isWebCookieProvider ? "Cookie value" : "API Key"} is required` }, { status: 400 });
    }
    const connectionName = name || displayName || AI_PROVIDERS[provider]?.name;
    if (!connectionName) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    let providerSpecificData = normalizeProviderSpecificData(provider, body, body.providerSpecificData);

    // Compatible LLM nodes support multiple API-key connections (key pool); runtime
    // rotates/fails over via getProviderCredentials. Embedding nodes stay single-connection.
    if (isOpenAICompatibleProvider(provider)) {
      const node = await getProviderNodeById(provider);
      if (!node) {
        return NextResponse.json({ error: "OpenAI Compatible node not found" }, { status: 404 });
      }
      providerSpecificData = {
        ...(providerSpecificData || {}),
        prefix: node.prefix,
        apiType: node.apiType,
        baseUrl: node.baseUrl,
        nodeName: node.name,
      };
    } else if (isAnthropicCompatibleProvider(provider)) {
      const node = await getProviderNodeById(provider);
      if (!node) {
        return NextResponse.json({ error: "Anthropic Compatible node not found" }, { status: 404 });
      }
      providerSpecificData = {
        ...(providerSpecificData || {}),
        prefix: node.prefix,
        baseUrl: node.baseUrl,
        nodeName: node.name,
      };
    } else if (isCustomEmbeddingProvider(provider)) {
      const node = await getProviderNodeById(provider);
      if (!node) {
        return NextResponse.json({ error: "Custom Embedding node not found" }, { status: 404 });
      }
      providerSpecificData = {
        ...(providerSpecificData || {}),
        prefix: node.prefix,
        baseUrl: node.baseUrl,
        nodeName: node.name,
      };
    }

    const mergedProviderSpecificData = {
      ...autoSpecificData,
      ...(providerSpecificData || {}),
      connectionProxyEnabled: proxyConfig.connectionProxyEnabled,
      connectionProxyUrl: proxyConfig.connectionProxyUrl,
      connectionNoProxy: proxyConfig.connectionNoProxy,
    };

    if (proxyPoolId !== null) {
      mergedProviderSpecificData.proxyPoolId = proxyPoolId;
    }

    const newConnection = await createProviderConnection({
      provider,
      authType: isWebCookieProvider ? "cookie" : "apikey",
      name: connectionName,
      apiKey: apiKey || "",
      priority: priority || 1,
      globalPriority: globalPriority || null,
      defaultModel: defaultModel || null,
      providerSpecificData: mergedProviderSpecificData,
      isActive: true,
      testStatus: testStatus || "unknown",
      // POST with an id is an explicit edit of that connection; without one, a
      // name collision is refused rather than silently overwriting a key. #4311
      allowOverwrite: body.id ? true : (body.allowOverwrite === true || body.overwrite === true),
      rejectDuplicateKey: body.rejectDuplicateKey === true,
    });

    // Hide sensitive fields
    const result = sanitizeConnectionResponse(newConnection);

    return NextResponse.json({ connection: result }, { status: 201 });
  } catch (error) {
    if (error?.code === "PROVIDER_NAME_CONFLICT" || error?.code === "PROVIDER_KEY_DUPLICATE") {
      return NextResponse.json(
        { error: error.message, code: error.code, existingId: error.existingId, existingName: error.existingName },
        { status: 409 }
      );
    }
    console.log("Error creating provider:", error);
    return NextResponse.json({ error: "Failed to create provider" }, { status: 500 });
  }
}
