import { getKeyUsage } from "@/lib/usageDb";
import { getSessionContext } from "@/lib/auth/dashboardPermissions";
import { parseUsageQuery } from "../usageQuery";

export const dynamic = "force-dynamic";

export async function GET(request) {
  try {
    const { period, keyId, error } = parseUsageQuery(request);
    if (error) return Response.json({ error }, { status: 400 });

    let ctx = { apiKeyFilter: null, allowedModels: "*" };
    try {
      ctx = await getSessionContext();
    } catch {}

    const result = await getKeyUsage(period, keyId, ctx.apiKeyFilter);
    if (keyId !== null && !result.length) {
      return Response.json({ error: "Unknown keyId" }, { status: 404 });
    }
    return Response.json({ period, keys: result });
  } catch (error) {
    console.error("[API] Failed to get usage stats:", error);
    return Response.json({ error: "Failed to fetch usage stats" }, { status: 500 });
  }
}
