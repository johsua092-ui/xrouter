"use client";

import { memo, useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { FREE_PROVIDERS, AI_PROVIDERS } from "@/shared/constants/providers";
import { isProviderDisabled } from "@/shared/utils/providerAvailability";

// Keep providers without serviceKinds (default LLM) or with "llm" in serviceKinds
function isLLMProvider(id) {
  const p = AI_PROVIDERS[id];
  if (!p?.serviceKinds) return true;
  return p.serviceKinds.includes("llm");
}
import Badge from "./Badge";
import Card from "./Card";
import { Skeleton } from "./Loading";
import OverviewCardsBase from "@/app/(dashboard)/dashboard/usage/components/OverviewCards";
import { ActivityHeatmap, bucketTimestampsByDowHour } from "@/app/(dashboard)/dashboard/usage/components/UsageChartsBits";
import KeyQuotaCard from "@/app/(dashboard)/dashboard/usage/components/KeyQuotaCard";
import AvailableModelsCard from "@/app/(dashboard)/dashboard/usage/components/AvailableModelsCard";
import UsageTableBase, { fmt, fmtTime } from "@/app/(dashboard)/dashboard/usage/components/UsageTable";
import { buildUsageGroups } from "@/shared/utils/usageGrouping";
import dynamic from "next/dynamic";

const TOPOLOGY_SKELETON_NODES = [
  { left: "24%", top: "24%" },
  { left: "76%", top: "24%" },
  { left: "24%", top: "76%" },
  { left: "76%", top: "76%" },
];

function TopologySkeleton() {
  return (
    <div className="relative h-[320px] w-full min-w-0 overflow-hidden rounded-lg border border-border bg-bg-subtle/30 sm:h-[480px]">
      <Skeleton className="absolute left-1/2 top-1/2 h-11 w-28 -translate-x-1/2 -translate-y-1/2 rounded-xl" />
      {TOPOLOGY_SKELETON_NODES.map((pos, i) => (
        <Skeleton
          key={i}
          className="absolute h-8 w-28 -translate-x-1/2 -translate-y-1/2 rounded-lg"
          style={{ left: pos.left, top: pos.top }}
        />
      ))}
    </div>
  );
}

function ChartBarsSkeleton({ height = "h-[180px]", bars = 8 }) {
  const heights = [45, 72, 55, 88, 62, 78, 50, 68];
  return (
    <div className={`flex w-full items-end gap-2 px-2 pb-3 ${height}`}>
      {Array.from({ length: bars }, (_, i) => (
        <Skeleton
          key={i}
          className="flex-1 rounded-md"
          style={{ height: `${heights[i % heights.length]}%` }}
        />
      ))}
    </div>
  );
}

function UsageChartSkeleton() {
  return (
    <Card className="flex min-w-0 flex-col gap-3 p-3 sm:p-4">
      <Skeleton className="h-8 w-44 rounded-lg" />
      <ChartBarsSkeleton height="h-[220px]" bars={12} />
    </Card>
  );
}

function BreakdownChartSkeleton() {
  return (
    <Card className="flex min-w-0 flex-col gap-3 p-3 sm:p-4">
      <div className="flex items-center justify-between gap-2">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-7 w-24 rounded-lg" />
      </div>
      <ChartBarsSkeleton height="h-[180px]" bars={7} />
    </Card>
  );
}

function OverviewCardsSkeleton() {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5 sm:gap-4">
      {Array.from({ length: 5 }, (_, i) => (
        <Card key={i} className="flex min-w-0 flex-col items-center gap-2 px-3 py-4 text-center sm:px-4">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="h-6 w-20" />
        </Card>
      ))}
    </div>
  );
}

function RecentRequestsSkeleton() {
  return (
    <Card className="flex min-w-0 flex-col overflow-hidden" padding="sm" style={{ height: 480 }}>
      <div className="shrink-0 border-b border-border px-1 py-2">
        <Skeleton className="h-3 w-28" />
      </div>
      <div className="flex flex-1 flex-col gap-3 p-2">
        {Array.from({ length: 7 }, (_, i) => (
          <div key={i} className="flex items-center gap-2">
            <Skeleton className="size-2 rounded-full" />
            <Skeleton className="h-3 flex-1" />
            <Skeleton className="h-3 w-14" />
            <Skeleton className="h-3 w-10" />
          </div>
        ))}
      </div>
    </Card>
  );
}

function UsageTableSkeleton() {
  return (
    <Card className="overflow-hidden">
      <div className="border-b border-border px-4 py-3">
        <Skeleton className="h-4 w-44" />
      </div>
      <div className="px-4 py-3">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="flex items-center gap-3 border-b border-border-subtle py-2 last:border-0">
            <Skeleton className="size-5 rounded-full" />
            <Skeleton className="h-3 flex-1" />
            <Skeleton className="h-3 w-20" />
            <Skeleton className="h-3 w-14" />
            <Skeleton className="h-3 w-16" />
          </div>
        ))}
      </div>
    </Card>
  );
}

// Lazy-load: keeps @xyflow/react and recharts out of the initial bundle
const ProviderTopology = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/ProviderTopology"), {
  ssr: false,
  loading: () => <TopologySkeleton />,
});
const UsageChart = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/UsageChart"), {
  ssr: false,
  loading: () => <UsageChartSkeleton />,
});
const ProviderBarChart = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/ProviderBarChart"), {
  ssr: false,
  loading: () => <BreakdownChartSkeleton />,
});
const TopModelsChart = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/TopModelsChart"), {
  ssr: false,
  loading: () => <BreakdownChartSkeleton />,
});

const OverviewCards = memo(OverviewCardsBase);
const UsageTable = memo(UsageTableBase);
const MemoProviderTopology = memo(ProviderTopology);
const MemoUsageChart = memo(UsageChart);
const MemoProviderBarChart = memo(ProviderBarChart);
const MemoTopModelsChart = memo(TopModelsChart);

function timeAgo(timestamp) {
  const diff = Math.floor((Date.now() - new Date(timestamp)) / 1000);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

// Shared one-second clock for all relative timestamps (avoids per-row timers).
const clockSubscribers = new Set();
let clockTimer = null;

function subscribeClock(callback) {
  clockSubscribers.add(callback);
  if (!clockTimer) {
    clockTimer = setInterval(() => {
      clockSubscribers.forEach((fn) => fn());
    }, 1000);
  }
  return () => {
    clockSubscribers.delete(callback);
    if (clockSubscribers.size === 0 && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  };
}

// Auto-update time display every second without re-rendering parent
function TimeAgo({ timestamp }) {
  const [, setTick] = useState(0);

  useEffect(() => subscribeClock(() => setTick((t) => t + 1)), []);

  return <>{timeAgo(timestamp)}</>;
}

function TopologyUnavailableNote() {
  return (
    <div className="rounded-lg border border-border-subtle bg-surface/40 px-3 py-2.5">
      <span className="text-[11px] text-text-muted/70">
        The provider map is not available for this key. The usage numbers and the request list are.
      </span>
    </div>
  );
}

const RecentRequests = memo(function RecentRequests({ requests = [] }) {
  return (
    <Card className="flex min-w-0 flex-col overflow-hidden" padding="sm" style={{ height: 480 }}>
      {/* Header */}
      <div className="px-1 py-2 border-b border-border shrink-0">
        <span className="text-xs font-semibold text-text-muted uppercase tracking-wide">Recent Requests</span>
      </div>

      {!requests.length ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-2 px-4 text-center">
          <span className="text-text-muted text-sm">No requests yet.</span>
          <a
            href="/dashboard/endpoint"
            className="rounded-lg border border-border px-3 py-1.5 text-xs text-primary transition-colors hover:bg-surface-3"
          >
            Get an API key →
          </a>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto">
          <table className="w-full min-w-[300px] border-collapse text-xs">
            <thead className="sticky top-0 bg-bg z-10">
              <tr className="border-b border-border">
                <th className="py-1.5 text-left font-semibold text-text-muted w-2"></th>
                <th className="py-1.5 text-left font-semibold text-text-muted">Model</th>
                <th className="py-1.5 text-right font-semibold text-text-muted whitespace-nowrap">In / Out</th>
                <th className="py-1.5 text-right font-semibold text-text-muted">When</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {requests.map((r, i) => {
                const ok = !r.status || r.status === "ok" || r.status === "success";
                return (
                  <tr key={i} className="hover:bg-bg-subtle transition-colors">
                    <td className="py-1.5">
                      <span className={`block w-1.5 h-1.5 rounded-full ${ok ? "bg-success" : "bg-error"}`} />
                    </td>
                    <td className="py-1.5 font-mono truncate max-w-[120px]" title={r.model}>{r.model}</td>
                    <td className="py-1.5 text-right whitespace-nowrap">
                      <span className="text-primary">{fmt(r.promptTokens)}↑</span>
                      {" "}
                      <span className="text-success">{fmt(r.completionTokens)}↓</span>
                      {r.cachedTokens > 0 && (
                        <div>
                          <Badge variant="info" size="sm" icon="cached" className="mt-0.5" title={`${fmt(r.cachedTokens)} prompt tokens served from cache`}>CACHE {fmt(r.cachedTokens)}</Badge>
                        </div>
                      )}
                    </td>
                    <td className="py-1.5 text-right text-text-muted whitespace-nowrap"><TimeAgo timestamp={r.timestamp} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
});

const MODEL_COLUMNS = [
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last Used", align: "right" },
];

const ACCOUNT_COLUMNS = [
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "accountName", label: "Account" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last Used", align: "right" },
];

const API_KEY_COLUMNS = [
  { field: "keyName", label: "API Key Name" },
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last Used", align: "right" },
];

const ENDPOINT_COLUMNS = [
  { field: "endpoint", label: "Endpoint" },
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last Used", align: "right" },
];

const TABLE_OPTIONS = [
  { value: "model", label: "Usage by Model" },
  { value: "account", label: "Usage by Account" },
  { value: "apiKey", label: "Usage by API Key" },
  { value: "endpoint", label: "Usage by Endpoint" },
];

const PERIODS = [
  { value: "today", label: "Today" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7D" },
  { value: "30d", label: "30D" },
  { value: "60d", label: "60D" },
  { value: "all", label: "All" },
];

export default function UsageStats({ period: periodProp, setPeriod: setPeriodProp, hidePeriodSelector = false } = {}) {
  const router = useRouter();
  const searchParams = useSearchParams();

  const sortBy = searchParams.get("sortBy") || "rawModel";
  const sortOrder = searchParams.get("sortOrder") || "asc";

  const [stats, setStats] = useState(null);
  // Overview sparklines + activity heatmap. Trending on its own fetch so a
  // failure here degrades to plain cards instead of blocking the page.
  const [sparks, setSparks] = useState(null);
  const [loading, setLoading] = useState(true);
  const [fetching, setFetching] = useState(false);
  // null until /api/auth/status answers, then true for an API-key session. Both
  // this and the stats fetch are in flight together, and the charts only render
  // once `loading` is false, so waiting for it costs no visible flash.
  const [isApiKeyUser, setIsApiKeyUser] = useState(null);
  // The signing-in key's own token allowance, for the same session.
  const [keyQuota, setKeyQuota] = useState(null);
  const [tableView, setTableView] = useState("model");
  const [viewMode, setViewMode] = useState("costs");
  const [providers, setProviders] = useState([]);
  const [periodLocal, setPeriodLocal] = useState("today");
  const isInitialLoad = useRef(true);
  const hasLoadedStats = useRef(false);
  const period = periodProp ?? periodLocal;
  const setPeriod = setPeriodProp ?? setPeriodLocal;

  // Which kind of session is looking at this. A key-authenticated session gets the
  // provider map swapped for a note and its own quota shown; a failed lookup falls
  // back to the password view so an admin is never left without the page they expect.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/auth/status")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (!cancelled) setIsApiKeyUser(d?.role === "apikey"); })
      .catch(() => { if (!cancelled) setIsApiKeyUser(false); });
    return () => { cancelled = true; };
  }, []);

  // Fetch the provider list for the topology once: active connections,
  // deduplicated by provider type, plus free noAuth providers only when they
  // have recorded traffic of their own.
  useEffect(() => {
    // Providers feed the topology and nothing else. An API-key session never
    // renders it, so the two requests are not worth making.
    if (isApiKeyUser !== false) return undefined;
    const controller = new AbortController();
    Promise.all([
      fetch("/api/providers", { signal: controller.signal }).then((r) => r.ok ? r.json() : null),
      fetch("/api/provider-nodes", { signal: controller.signal }).then((r) => r.ok ? r.json() : null),
      // period=all so the set of "providers in use" is lifetime-stable and
      // does not change with the period selector.
      fetch("/api/usage/stats?period=all", { signal: controller.signal }).then((r) => r.ok ? r.json() : null),
    ])
      .then(([d, nodesData, allStats]) => {
        if (controller.signal.aborted) return;
        const availability = { disabledProviders: d?.disabledProviders || [] };
        const usedProviders = new Set(Object.keys(allStats?.byProvider || {}));
        // Build node name lookup for custom providers
        const nodeNameMap = {};
        const nodeLogoMap = {};
        for (const node of (nodesData?.nodes || [])) {
          nodeNameMap[node.id] = node.name;
          nodeLogoMap[node.id] = node.logo;
        }
        const seen = new Set();
        const unique = (d?.connections || []).filter((c) => {
          if (c.isActive === false) return false;
          if (!AI_PROVIDERS[c.provider] && !nodeNameMap[c.provider]) return false;
          if (!isLLMProvider(c.provider)) return false;
          if (isProviderDisabled(c.provider, availability)) return false;
          if (seen.has(c.provider)) return false;
          seen.add(c.provider);
          return true;
        }).map((c) => ({
          ...c,
          nodeName: nodeNameMap[c.provider] || null,
          nodeLogo: nodeLogoMap[c.provider] || null,
        }));
        // Only show providers that are connected or have real recorded
        // traffic. Listing every free noAuth provider by default made unused
        // ones (Devin CLI, …) read as live nodes in the map.
        const noAuthProviders = Object.values(FREE_PROVIDERS)
          .filter((p) => p.noAuth && !seen.has(p.id) && isLLMProvider(p.id) && usedProviders.has(p.id) && !isProviderDisabled(p.id, availability))
          .map((p) => ({ provider: p.id, name: p.name }));
        setProviders([...unique, ...noAuthProviders]);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [isApiKeyUser]);

  // The key's own quota. /api/usage/api-keys narrows to the session's key, so
  // this returns at most that one row and nothing about any other key.
  useEffect(() => {
    if (isApiKeyUser !== true) return undefined;
    let cancelled = false;
    const load = () => {
      fetch("/api/usage/api-keys", { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => { if (!cancelled) setKeyQuota(d?.keys?.[0] || null); })
        .catch(() => { if (!cancelled) setKeyQuota(null); });
    };
    load();
    // This page does not poll its own numbers either, and 30s is often enough
    // for someone watching a limit while they work.
    const timer = setInterval(load, 30000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [isApiKeyUser]);

  // Fetch filtered stats via REST when period changes
  useEffect(() => {
    const controller = new AbortController();
    // First load: show full spinner; subsequent: show subtle fetching indicator
    if (isInitialLoad.current) {
      isInitialLoad.current = false;
      setLoading(true);
    } else {
      setFetching(true);
    }

    fetch(`/api/usage/stats?period=${period}`, { signal: controller.signal })
      .then((r) => r.ok ? r.json() : null)
      .then((data) => {
        if (data && !controller.signal.aborted) {
          hasLoadedStats.current = true;
          setStats((prev) => ({ ...prev, ...data }));
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
          setFetching(false);
        }
      });
    return () => controller.abort();
  }, [period]);

  // Sparkline series + heatmap source. Separate fetch on purpose: when it
  // fails the overview still renders, just without the trend lines.
  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/usage/sparks?period=${period}`, { signal: controller.signal })
      .then((r) => r.ok ? r.json() : null)
      .then((data) => { if (data && !controller.signal.aborted) setSparks(data); })
      .catch(() => {});
    return () => controller.abort();
  }, [period]);

  const heat = useMemo(
    () => (sparks?.heatTimestamps?.length ? bucketTimestampsByDowHour(sparks.heatTimestamps) : null),
    [sparks],
  );

  // SSE connection - real-time updates synced to selected period.
  // skipInitial=1 avoids running a duplicate full getUsageStats(period) alongside the REST fetch above.
  const esRef = useRef(null);
  const [chartUpdateKey, setChartUpdateKey] = useState(0);
  // Separate live pending/recent/active state (declared after chartUpdateKey to preserve self-check hook order)
  const [liveStats, setLiveStats] = useState(null);

  useEffect(() => {
    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }
    setLiveStats(null);

    const es = new EventSource(`/api/usage/stream?period=${period}&skipInitial=1`);
    esRef.current = es;

    let frameId = 0;
    let queued = null;
    let lastActiveKey = null;
    let lastRecentKey = null;
    let lastErrorProvider = null;
    let lastPendingKey = null;

    const applyLive = () => {
      frameId = 0;
      const data = queued;
      queued = null;
      if (!data) return;

      const activeKey = JSON.stringify(data.activeRequests ?? []);
      const recentKey = Array.isArray(data.recentRequests) ? JSON.stringify(data.recentRequests) : null;
      const errorProvider = data.errorProvider ?? "";
      const pendingKey = JSON.stringify(data.pending ?? {});
      const patch = {};

      if (activeKey !== lastActiveKey) {
        lastActiveKey = activeKey;
        patch.activeRequests = data.activeRequests ?? [];
      }
      if (recentKey !== null && recentKey !== lastRecentKey) {
        lastRecentKey = recentKey;
        patch.recentRequests = data.recentRequests;
      }
      if (errorProvider !== lastErrorProvider) {
        lastErrorProvider = errorProvider;
        patch.errorProvider = errorProvider;
      }
      if (pendingKey !== lastPendingKey) {
        lastPendingKey = pendingKey;
        patch.pending = data.pending;
      }
      if (Object.keys(patch).length === 0) return;
      setLiveStats((prev) => ({ ...(prev || {}), ...patch }));
    };

    es.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data._type === "full") {
          setStats({ ...data });
          setChartUpdateKey((k) => k + 1);
        } else {
          queued = data;
          if (!frameId) frameId = requestAnimationFrame(applyLive);
        }
        if (hasLoadedStats.current) setLoading(false);
      } catch (err) {
        console.error("[SSE CLIENT] parse error:", err);
      }
    };

    es.onerror = () => setLoading(false);

    return () => {
      if (frameId) {
        cancelAnimationFrame(frameId);
        frameId = 0;
      }
      queued = null;
      es.close();
      if (esRef.current === es) esRef.current = null;
    };
  }, [period]);

  const toggleSort = useCallback((tableType, field) => {
    const params = new URLSearchParams(searchParams.toString());
    if (params.get("sortBy") === field) {
      params.set("sortOrder", params.get("sortOrder") === "asc" ? "desc" : "asc");
    } else {
      params.set("sortBy", field);
      params.set("sortOrder", "asc");
    }
    router.replace(`?${params.toString()}`, { scroll: false });
  }, [searchParams, router]);

  const activeRequests = liveStats?.activeRequests ?? stats?.activeRequests ?? [];
  const recentRequests = liveStats?.recentRequests ?? stats?.recentRequests ?? [];
  const errorProvider = liveStats?.errorProvider ?? stats?.errorProvider ?? "";
  const livePending = liveStats?.pending ?? stats?.pending;

  // Compute active table data
  const activeTableConfig = useMemo(() => {
    if (!stats) return null;
    switch (tableView) {
      case "model": {
        const pendingMap = livePending?.byModel || {};
        return {
          columns: MODEL_COLUMNS,
          groupedData: buildUsageGroups(stats.byModel, pendingMap, sortBy, sortOrder, "rawModel"),
          storageKey: "usage-stats:expanded-models",
          emptyMessage: "No usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-right">{fmt(group.summary.requests)}</td>
              <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td className={`px-6 py-3 font-medium transition-colors ${item.pending > 0 ? "text-primary" : ""}`}>
                {item.rawModel}
                {item.resolvedModel && item.resolvedModel !== item.rawModel && <div className="truncate text-xs text-text-muted" title={item.resolvedModel}>→ {item.resolvedModel}</div>}
              </td>
              <td className="px-6 py-3"><Badge variant={item.pending > 0 ? "primary" : "neutral"} size="sm">{item.provider}</Badge></td>
              <td className="px-6 py-3 text-right">{fmt(item.requests)}</td>
              <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
      case "account": {
        const pendingMap = {};
        if (livePending?.byAccount) {
          Object.entries(stats.byAccount || {}).forEach(([accountKey, data]) => {
            const connPending = livePending.byAccount[data.connectionId];
            if (connPending) {
              const modelKey = data.provider ? `${data.rawModel} (${data.provider})` : data.rawModel;
              pendingMap[accountKey] = connPending[modelKey] || 0;
            }
          });
        }
        return {
          columns: ACCOUNT_COLUMNS,
          groupedData: buildUsageGroups(stats.byAccount, pendingMap, sortBy, sortOrder, "accountName"),
          storageKey: "usage-stats:expanded-accounts",
          emptyMessage: "No account-specific usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-right">{fmt(group.summary.requests)}</td>
              <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td className={`px-6 py-3 font-medium transition-colors ${item.pending > 0 ? "text-primary" : ""}`}>{item.accountName || `Account ${item.connectionId?.slice(0, 8)}...`}</td>
              <td className={`px-6 py-3 font-medium transition-colors ${item.pending > 0 ? "text-primary" : ""}`}>
                {item.rawModel}
                {item.resolvedModel && item.resolvedModel !== item.rawModel && <div className="truncate text-xs text-text-muted" title={item.resolvedModel}>→ {item.resolvedModel}</div>}
              </td>
              <td className="px-6 py-3"><Badge variant={item.pending > 0 ? "primary" : "neutral"} size="sm">{item.provider}</Badge></td>
              <td className="px-6 py-3 text-right">{fmt(item.requests)}</td>
              <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
      case "apiKey": {
        return {
          columns: API_KEY_COLUMNS,
          groupedData: buildUsageGroups(stats.byApiKey, {}, sortBy, sortOrder, "keyName"),
          storageKey: "usage-stats:expanded-apikeys",
          emptyMessage: "No API key usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-right">{fmt(group.summary.requests)}</td>
              <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td className="px-6 py-3 font-medium font-mono text-xs">{item.apiKeyMasked || item.keyName}</td>
              <td className="px-6 py-3">
                {item.rawModel}
                {item.resolvedModel && item.resolvedModel !== item.rawModel && <div className="truncate text-xs text-text-muted" title={item.resolvedModel}>→ {item.resolvedModel}</div>}
              </td>
              <td className="px-6 py-3"><Badge variant="neutral" size="sm">{item.provider}</Badge></td>
              <td className="px-6 py-3 text-right">{fmt(item.requests)}</td>
              <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
      case "endpoint":
      default: {
        return {
          columns: ENDPOINT_COLUMNS,
          groupedData: buildUsageGroups(stats.byEndpoint, {}, sortBy, sortOrder, "endpoint"),
          storageKey: "usage-stats:expanded-endpoints",
          emptyMessage: "No endpoint usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-right">{fmt(group.summary.requests)}</td>
              <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td className="px-6 py-3 font-medium font-mono text-sm">{item.endpoint}</td>
              <td className="px-6 py-3">
                {item.rawModel}
                {item.resolvedModel && item.resolvedModel !== item.rawModel && <div className="truncate text-xs text-text-muted" title={item.resolvedModel}>→ {item.resolvedModel}</div>}
              </td>
              <td className="px-6 py-3"><Badge variant="neutral" size="sm">{item.provider}</Badge></td>
              <td className="px-6 py-3 text-right">{fmt(item.requests)}</td>
              <td className="px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
    }
  }, [stats, livePending, tableView, sortBy, sortOrder]);

  if (!stats && !loading) return <div className="text-text-muted">Failed to load usage statistics.</div>;

  return (
    <div className="flex min-w-0 flex-col gap-6">
      {/* Period selector (hidden when controlled by parent) */}
      {!hidePeriodSelector && (
        <div className="flex w-full items-center gap-2 sm:w-auto sm:self-end">
          <div className="grid flex-1 grid-cols-6 items-center gap-1 rounded-lg border border-border bg-bg-subtle p-1 sm:flex sm:flex-none">
            {PERIODS.map((p) => (
              <button
                key={p.value}
                onClick={() => setPeriod(p.value)}
                disabled={fetching}
                className={`rounded-md px-3 py-1 text-sm font-medium transition-colors ${period === p.value ? "bg-primary text-white shadow-[var(--shadow-elev)]" : "text-text-muted hover:bg-surface-3 hover:text-text"}`}
              >
                {p.label}
              </button>
            ))}
          </div>
          {fetching && (
            <span className="material-symbols-outlined text-[16px] text-text-muted animate-spin">progress_activity</span>
          )}
        </div>
      )}

      {/* The signing-in key's own allowance, for an API-key session. */}
      {!loading && isApiKeyUser && keyQuota && <KeyQuotaCard quota={keyQuota} />}

      {/* Models this key may call. Key sessions only: admins keep the page
          exactly as it was, with no card rendered for them. */}
      {!loading && isApiKeyUser && <AvailableModelsCard visible={isApiKeyUser === true} />}

      {/* Overview cards */}
      {loading ? <OverviewCardsSkeleton /> : <OverviewCards stats={stats} trends={sparks} />}

      {/* Provider map + Recent Requests. The map shows every provider wired into
          X Router, which is infrastructure rather than one key's usage, so an
          API-key session gets a quiet note in its place. The note drops the
          two-column grid too: RecentRequests is pinned to a fixed height, and
          a three-line note beside it would leave most of the row empty. */}
      {loading || isApiKeyUser === null ? (
        <div className="grid min-w-0 grid-cols-1 items-stretch gap-2 lg:grid-cols-[minmax(0,2fr)_minmax(280px,1fr)]">
          <TopologySkeleton />
          <RecentRequestsSkeleton />
        </div>
      ) : isApiKeyUser ? (
        <>
          <TopologyUnavailableNote />
          <RecentRequests requests={recentRequests} />
        </>
      ) : (
        <div className="grid min-w-0 grid-cols-1 items-stretch gap-2 lg:grid-cols-[minmax(0,2fr)_minmax(280px,1fr)]">
          <MemoProviderTopology
            providers={providers}
            activeRequests={activeRequests}
            lastProvider={recentRequests[0]?.provider || ""}
            errorProvider={errorProvider}
          />
          <RecentRequests requests={recentRequests} />
        </div>
      )}

      {/* Charts. Both chart endpoints are scoped to the session's allowed models,
          so a key-authenticated session sees its own numbers, not the global view. */}
      {loading ? (
        <>
          <UsageChartSkeleton />
          <div className="grid min-w-0 grid-cols-1 gap-2 lg:grid-cols-2">
            <BreakdownChartSkeleton />
            <BreakdownChartSkeleton />
          </div>
        </>
      ) : (
        <>
          <MemoUsageChart period={period} updateKey={chartUpdateKey} />

          {heat && heat.total > 0 && (
            <Card className="flex min-w-0 flex-col gap-3" padding="sm">
              <span className="text-xs font-semibold text-text-muted uppercase tracking-wide">Activity heatmap</span>
              <ActivityHeatmap grid={heat.grid} max={heat.max} />
              <span className="text-[11px] text-text-muted">
                Requests by weekday and hour in your local time · last {sparks.heatTimestamps.length} session requests
              </span>
            </Card>
          )}

          {(stats.byProvider || stats.byModel) && (
            <div className="grid min-w-0 grid-cols-1 gap-2 lg:grid-cols-2">
              <MemoProviderBarChart byProvider={stats.byProvider} />
              <MemoTopModelsChart byModel={stats.byModel} />
            </div>
          )}
        </>
      )}

      {/* Table with dropdown selector */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <select
            value={tableView}
            onChange={(e) => setTableView(e.target.value)}
            className="w-full rounded-lg border border-border bg-surface px-3 py-1.5 text-sm font-medium text-text-main focus:outline-none focus:ring-2 focus:ring-primary/50 sm:w-auto"
            style={{ colorScheme: 'auto' }}
          >
            {TABLE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <div className="grid grid-cols-2 items-center gap-1 rounded-lg border border-border bg-bg-subtle p-1 sm:flex">
            <button
              onClick={() => setViewMode("costs")}
              className={`px-3 py-1 rounded-md text-sm font-medium transition-colors ${viewMode === "costs" ? "bg-primary text-white shadow-[var(--shadow-elev)]" : "text-text-muted hover:text-text hover:bg-surface-3"}`}
            >
              Costs
            </button>
            <button
              onClick={() => setViewMode("tokens")}
              className={`px-3 py-1 rounded-md text-sm font-medium transition-colors ${viewMode === "tokens" ? "bg-primary text-white shadow-[var(--shadow-elev)]" : "text-text-muted hover:text-text hover:bg-surface-3"}`}
            >
              Tokens
            </button>
          </div>
        </div>
        {loading ? <UsageTableSkeleton /> : activeTableConfig && (
          <UsageTable
            title=""
            columns={activeTableConfig.columns}
            groupedData={activeTableConfig.groupedData}
            tableType={tableView}
            sortBy={sortBy}
            sortOrder={sortOrder}
            onToggleSort={toggleSort}
            viewMode={viewMode}
            storageKey={activeTableConfig.storageKey}
            renderSummaryCells={activeTableConfig.renderSummaryCells}
            renderDetailCells={activeTableConfig.renderDetailCells}
            emptyMessage={activeTableConfig.emptyMessage}
          />
        )}
      </div>
    </div>
  );
}