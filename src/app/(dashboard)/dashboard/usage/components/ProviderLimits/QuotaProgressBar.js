"use client";

import { cn } from "@/shared/utils/cn";
import { formatResetTime, getQuotaBarStyle } from "./utils";

// Format reset time display
const formatResetTimeDisplay = (resetTime) => {
  if (!resetTime) return null;
  
  try {
    const resetDate = new Date(resetTime);
    const now = new Date();
    const isToday = resetDate.toDateString() === now.toDateString();
    const isTomorrow = resetDate.toDateString() === new Date(now.getTime() + 86400000).toDateString();
    
    const timeStr = resetDate.toLocaleTimeString(undefined, {
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });
    
    if (isToday) return `Today, ${timeStr}`;
    if (isTomorrow) return `Tomorrow, ${timeStr}`;
    
    return resetDate.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });
  } catch {
    return null;
  }
};

export default function QuotaProgressBar({
  percentage = 0,
  label = "",
  used = 0,
  total = 0,
  unlimited = false,
  resetTime = null,
  recurring = true,
}) {
  const countdown = formatResetTime(resetTime);
  const resetDisplay = formatResetTimeDisplay(resetTime);

  // recurring defaults true. One-shot packs (e.g. CodeBuddy CN bonus packs)
  // set recurring:false: resetTime is a hard expiry, so word it as "expires".
  const resetWord = recurring ? "Reset" : "Expires";

  // percentage is already remaining percentage (from ProviderLimitCard)
  const remaining = percentage;
  const barStyle = getQuotaBarStyle(remaining, { unlimited });

  return (
    <div className="rounded-md border border-border-subtle bg-bg/40 p-3 transition-colors hover:border-brand-500/20">
      {/* Label and percentage */}
      <div className="flex items-center justify-between gap-3">
        <span className="flex items-center gap-1.5 min-w-0 text-sm font-semibold tracking-tight text-text-main">
          <span className={cn("size-1.5 rounded-full shrink-0", barStyle.dotClass)} />
          <span className="truncate">{label}</span>
        </span>
        <span
          className={cn(
            "shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold tabular-nums",
            barStyle.badgeClass
          )}
        >
          {unlimited ? "∞ Unlimited" : `${remaining}%`}
        </span>
      </div>

      {/* Progress bar (matching /dashboard/endpoint style) */}
      {unlimited ? (
        <div className={cn("mt-2", barStyle.trackClass)}>
          <div className={barStyle.fillClass} />
        </div>
      ) : (
        <div className={cn("mt-2", barStyle.trackClass)}>
          <div
            className={barStyle.fillClass}
            style={{ width: `${remaining > 0 ? Math.min(remaining, 100) : 0}%` }}
          />
        </div>
      )}

      {/* Usage details and countdown */}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-text-muted">
        <span className="tabular-nums">
          {unlimited ? `${used.toLocaleString()} used · Unlimited` : `${used.toLocaleString()} / ${total.toLocaleString()} requests`}
        </span>
        {countdown !== "-" && (
          <span className="font-medium text-text-main">
            {resetWord} in {countdown}
          </span>
        )}
      </div>

      {/* Reset time display */}
      {resetDisplay && (
        <div className="mt-1 text-[11px] text-text-muted/70">
          {resetWord} at {resetDisplay}
        </div>
      )}
    </div>
  );
}
