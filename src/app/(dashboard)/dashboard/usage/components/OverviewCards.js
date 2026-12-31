"use client";

import PropTypes from "prop-types";
import { cn } from "@/shared/utils/cn";
import Badge from "@/shared/components/Badge";
import { Sparkline } from "./UsageChartsBits.js";

const fmt = (n) => new Intl.NumberFormat().format(n || 0);
const fmtCost = (n) => `$${(n || 0).toFixed(2)}`;

/**
 * Industrial Telemetry Card. High-density, left-aligned, crisp typography,
 * and sparkline trend.
 */
function TrendCard({
  label,
  value,
  title = "",
  icon,
  tone = "text-text-main",
  footnote = null,
  trend = [],
  trendLabel = "",
  className,
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col justify-between rounded-xl border border-border bg-surface p-3.5 shadow-[var(--shadow-elev)] transition-all duration-150 hover:border-brand-500/50 hover:bg-surface-2 overflow-hidden",
        className
      )}
    >
      {/* Header: Icon + Monospace Label */}
      <div className="flex items-center justify-between gap-2 min-w-0">
        <span className="flex items-center gap-1.5 text-[10.5px] font-mono font-semibold uppercase tracking-wider text-text-muted truncate">
          {icon && <span className="material-symbols-outlined text-[15px] shrink-0 text-text-subtle">{icon}</span>}
          <span className="truncate">{label}</span>
        </span>
      </div>

      {/* Primary Metric Value */}
      <div className="my-2 min-w-0">
        <div
          className={cn("truncate text-xl sm:text-2xl xl:text-[26px] font-bold font-mono tracking-tight", tone)}
          title={title}
        >
          {value}
        </div>
      </div>

      {/* Footer / Footnote / Sparkline */}
      <div className="flex flex-col gap-1.5 min-h-[22px] justify-end">
        {footnote && (
          <div className="text-[10px] text-text-muted flex items-center min-w-0">
            {footnote}
          </div>
        )}
        {trend && trend.length >= 2 && (
          <div className={cn("w-full opacity-80", tone)}>
            <Sparkline values={trend} height={20} ariaLabel={trendLabel || `${label} trend`} />
          </div>
        )}
      </div>
    </div>
  );
}

TrendCard.propTypes = {
  label: PropTypes.string.isRequired,
  value: PropTypes.node.isRequired,
  title: PropTypes.string,
  icon: PropTypes.string,
  tone: PropTypes.string,
  footnote: PropTypes.node,
  trend: PropTypes.arrayOf(PropTypes.number),
  trendLabel: PropTypes.string,
  className: PropTypes.string,
};

export default function OverviewCards({ stats, trends = null }) {
  const cacheHitRate =
    stats.totalPromptTokens > 0
      ? ((stats.totalCachedTokens || 0) / stats.totalPromptTokens) * 100
      : 0;

  const t = trends?.totals || {};
  const days = trends?.days || 0;
  const isHourly = trends?.granularity === "hour";
  const windowLabel = isHourly
    ? `per hour over the last ${trends?.buckets || 24} hours`
    : `per day over the last ${days} days`;

  return (
    <div className="grid min-w-0 grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-2.5 sm:gap-3.5">
      <TrendCard
        label="Total Requests"
        value={fmt(stats.totalRequests)}
        title={fmt(stats.totalRequests)}
        icon="call_made"
        trend={t.requests}
        trendLabel={`Requests ${windowLabel}`}
      />

      <TrendCard
        label="Input Tokens"
        value={fmt(stats.totalPromptTokens)}
        title={fmt(stats.totalPromptTokens)}
        icon="arrow_downward"
        tone="text-primary"
        trend={t.input}
        trendLabel={`Input tokens ${windowLabel}`}
      />

      <TrendCard
        label="Cached Tokens"
        value={fmt(stats.totalCachedTokens)}
        title={fmt(stats.totalCachedTokens)}
        icon="cached"
        tone="text-info"
        footnote={
          cacheHitRate > 0 ? (
            <Badge variant="info" size="sm">
              {cacheHitRate.toFixed(1)}% cache hit
            </Badge>
          ) : (
            <span className="text-text-subtle font-mono">0% hit rate</span>
          )
        }
        trend={t.cached}
        trendLabel={`Cached tokens ${windowLabel}`}
      />

      <TrendCard
        label="Output Tokens"
        value={fmt(stats.totalCompletionTokens)}
        title={fmt(stats.totalCompletionTokens)}
        icon="arrow_upward"
        tone="text-success"
        trend={t.output}
        trendLabel={`Output tokens ${windowLabel}`}
      />

      <TrendCard
        label="Est. Cost"
        value={`~${fmtCost(stats.totalCost)}`}
        title={`~${fmtCost(stats.totalCost)}`}
        icon="payments"
        tone="text-warning"
        footnote={<span className="text-[10px] text-text-muted font-mono truncate">est. billing</span>}
        trend={t.cost}
        trendLabel={`Estimated cost ${windowLabel}`}
        className="col-span-2 sm:col-span-1"
      />
    </div>
  );
}

OverviewCards.propTypes = {
  stats: PropTypes.object.isRequired,
  trends: PropTypes.object,
};
