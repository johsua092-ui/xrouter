import { NextResponse } from "next/server";
import {
  bulkCreateProviderConnections,
  bulkUpdateProviderConnections,
} from "@/lib/db/repos/connectionsRepo.js";
import { resolveProviderId } from "@/shared/constants/providers";

export const dynamic = "force-dynamic";

/**
 * POST /api/providers/bulk
 * Bulk inserts provider API keys in a single atomic database transaction.
 * Body: { provider: string, keys: Array<{ name: string, apiKey: string, providerSpecificData?: object }> }
 */
export async function POST(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const rawProvider = String(body.provider || "").trim();
    const provider = resolveProviderId(rawProvider) || rawProvider;
    if (!provider) {
      return NextResponse.json({ error: "Provider is required" }, { status: 400 });
    }

    const keys = Array.isArray(body.keys) ? body.keys : [];
    if (!keys.length) {
      return NextResponse.json({ error: "No keys provided" }, { status: 400 });
    }

    const { created, failed, duplicates = [] } = await bulkCreateProviderConnections(provider, keys);

    return NextResponse.json({
      success: true,
      count: created.length,
      duplicates: duplicates.length,
      failed: failed.length,
      errors: [...duplicates, ...failed].slice(0, 5),
    });
  } catch (error) {
    console.error("Error bulk creating provider keys:", error);
    return NextResponse.json({ error: "Failed to bulk create provider keys: " + error.message }, { status: 500 });
  }
}

/**
 * PATCH /api/providers/bulk
 * Bulk updates (setActive, setProxyPool, applyOneToOnePools, delete) inside a single transaction.
 */
export async function PATCH(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const action = String(body.action || "").trim();
    if (!["setActive", "setProxyPool", "applyOneToOnePools", "delete"].includes(action)) {
      return NextResponse.json({ error: "Invalid bulk action" }, { status: 400 });
    }

    const rawProvider = String(body.provider || "").trim();
    const providers = rawProvider
      ? [...new Set([rawProvider, resolveProviderId(rawProvider)].filter(Boolean))]
      : [];
    const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : null;

    if ((!ids || ids.length === 0) && providers.length === 0) {
      return NextResponse.json({ error: "Either ids or provider is required" }, { status: 400 });
    }

    const { affected } = await bulkUpdateProviderConnections({
      ids,
      providers,
      authTypes: Array.isArray(body.authTypes) ? body.authTypes : null,
      search: body.search || "",
      status: body.status || "all",
      action,
      isActive: body.isActive !== false,
      proxyPoolId: body.proxyPoolId ?? null,
      proxyPoolIds: Array.isArray(body.proxyPoolIds) ? body.proxyPoolIds : [],
    });

    return NextResponse.json({ success: true, affected });
  } catch (error) {
    console.error("Error bulk updating provider connections:", error);
    return NextResponse.json({ error: "Failed to bulk update provider connections: " + error.message }, { status: 500 });
  }
}

/**
 * DELETE /api/providers/bulk
 * Bulk deletes provider connections by explicit IDs or matching provider filter inside 1 transaction.
 */
export async function DELETE(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
    const rawProvider = String(body.provider || "").trim();
    const providers = rawProvider
      ? [...new Set([rawProvider, resolveProviderId(rawProvider)].filter(Boolean))]
      : [];

    if (!ids.length && !(body.allMatching && providers.length > 0)) {
      return NextResponse.json({ error: "No connection IDs or matching scope provided" }, { status: 400 });
    }

    const { affected } = await bulkUpdateProviderConnections({
      ids: ids.length ? ids : null,
      providers,
      search: body.search || "",
      status: body.status || "all",
      action: "delete",
    });

    return NextResponse.json({
      success: true,
      deleted: affected,
      requested: ids.length || affected,
    });
  } catch (error) {
    console.error("Error bulk deleting provider connections:", error);
    return NextResponse.json({ error: "Failed to bulk delete provider connections: " + error.message }, { status: 500 });
  }
}
