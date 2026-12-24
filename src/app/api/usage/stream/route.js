import { getUsageStats, statsEmitter, getActiveRequests } from "@/lib/usageDb";
import { getSessionContext } from "@/lib/auth/dashboardPermissions";

export const dynamic = "force-dynamic";

export async function GET(request) {
  const signal = request?.signal;
  const encoder = new TextEncoder();
  const { searchParams } = new URL(request.url);
  const period = searchParams.get("period") || "today";
  const skipInitial = searchParams.get("skipInitial") === "1";

  const ctx = await getSessionContext();
  const apiKeyFilter = ctx.apiKeyFilter;
  const allowedModels = ctx.allowedModels || "*";

  const state = { closed: false, keepalive: null, onAbort: null, send: null, sendPending: null, cachedStats: null };
  const cleanup = () => {
    if (state.closed) return;
    state.closed = true;
    if (state.onAbort) signal?.removeEventListener("abort", state.onAbort);
    if (state.send) statsEmitter.off("update", state.send);
    if (state.sendPending) statsEmitter.off("pending", state.sendPending);
    clearInterval(state.keepalive);
  };

  const stream = new ReadableStream({
    async start(controller) {
      // Next.js can signal a disconnect without calling the stream's cancel().
      state.onAbort = () => {
        if (state.closed) return;
        cleanup();
        try { controller.close(); } catch {}
      };
      if (signal?.aborted) return state.onAbort();
      signal?.addEventListener("abort", state.onAbort, { once: true });

      state.send = async () => {
        if (state.closed) return;
        try {
          if (state.cachedStats) {
            const { activeRequests, recentRequests, errorProvider } = await getActiveRequests(apiKeyFilter, allowedModels);
            if (state.closed) return;
            const quickStats = { ...state.cachedStats, activeRequests, recentRequests, errorProvider, _type: "pending" };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(quickStats)}\n\n`));
          }
          // allowedModels is not optional here: this stream is the second source the
          // Usage page merges in, and omitting it silently widens the scope to every
          // model, which is what let unrelated providers show up under an API-key login.
          const stats = await getUsageStats(period, apiKeyFilter, allowedModels);
          if (state.closed) return;
          state.cachedStats = stats;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ ...stats, _type: "full" })}\n\n`));
        } catch {
          cleanup();
        }
      };

      state.sendPending = async () => {
        if (state.closed || (!skipInitial && !state.cachedStats)) return;
        try {
          const { activeRequests, recentRequests, errorProvider } = await getActiveRequests(apiKeyFilter, allowedModels);
          if (state.closed) return;
          const stats = state.cachedStats
            ? { ...state.cachedStats, activeRequests, recentRequests, errorProvider, _type: "pending" }
            : { activeRequests, recentRequests, errorProvider, _type: "pending" };
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(stats)}\n\n`));
        } catch {
          cleanup();
        }
      };

      if (skipInitial) {
        await state.sendPending();
      } else {
        await state.send();
      }
      if (state.closed) return;

      statsEmitter.on("update", state.send);
      statsEmitter.on("pending", state.sendPending);

      state.keepalive = setInterval(() => {
        if (state.closed) { cleanup(); return; }
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          cleanup();
        }
      }, 25000);
    },

    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
