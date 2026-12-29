"use client";

import { useEffect, useMemo, useRef, useState } from "react";

const ESTIMATED_ROW_HEIGHT = 68;
const VIEWPORT_MAX_HEIGHT = 540;
const OVERSCAN_ROWS = 6;
const VIRTUALIZE_THRESHOLD = 100;

function findStartIndex(scrollTop, offsets, totalCount) {
  let lo = 0;
  let hi = totalCount - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= scrollTop) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

function VirtualRow({ index, top, isLoaded, onMeasure, children }) {
  const rowRef = useRef(null);

  useEffect(() => {
    const el = rowRef.current;
    if (!el || !isLoaded) return;

    const measure = () => {
      const h = el.offsetHeight;
      if (h > 0) onMeasure(index, h);
    };

    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [index, isLoaded, onMeasure]);

  return (
    <div
      ref={rowRef}
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        transform: `translateY(${top}px)`,
      }}
      className="border-b border-black/[0.03] dark:border-white/[0.03]"
    >
      {children}
    </div>
  );
}

/**
 * Sparse windowed virtualized list for large API key pools (thousands to tens of thousands).
 * Renders only ~15-20 DOM rows visible in the viewport while providing a single
 * continuous scrollbar across all matching rows without pagination or Load More buttons.
 */
export default function VirtualizedConnectionsList({
  totalCount,
  getRow,
  slotVersion,
  ensureRange,
  renderRow,
  renderPlaceholder,
  resetKey,
}) {
  const containerRef = useRef(null);
  const heightsRef = useRef(new Float32Array(0));
  const rafMeasureRef = useRef(null);
  const fetchDebounceRef = useRef(null);

  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(VIEWPORT_MAX_HEIGHT);
  const [layoutTick, setLayoutTick] = useState(0);

  // Reset scroll position and measured heights when search/filter/provider changes.
  useEffect(() => {
    heightsRef.current = new Float32Array(totalCount);
    heightsRef.current.fill(ESTIMATED_ROW_HEIGHT);
    setScrollTop(0);
    setLayoutTick((t) => t + 1);
    if (containerRef.current) {
      containerRef.current.scrollTop = 0;
    }
  }, [resetKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Resize height array cleanly when totalCount changes without losing measurements.
  useEffect(() => {
    const prev = heightsRef.current;
    if (prev.length === totalCount) return;
    const next = new Float32Array(totalCount);
    next.fill(ESTIMATED_ROW_HEIGHT);
    const copyLen = Math.min(prev.length, totalCount);
    for (let i = 0; i < copyLen; i++) next[i] = prev[i];
    heightsRef.current = next;
    setLayoutTick((t) => t + 1);
  }, [totalCount]);

  // Keep viewportHeight accurate if container resizes.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [totalCount]);

  const handleMeasure = useMemo(() => {
    return (index, measuredHeight) => {
      const arr = heightsRef.current;
      if (index < 0 || index >= arr.length) return;
      if (Math.abs(arr[index] - measuredHeight) < 1) return;
      arr[index] = measuredHeight;
      if (rafMeasureRef.current == null && typeof requestAnimationFrame !== "undefined") {
        rafMeasureRef.current = requestAnimationFrame(() => {
          rafMeasureRef.current = null;
          setLayoutTick((t) => t + 1);
        });
      }
    };
  }, []);

  useEffect(() => {
    return () => {
      if (rafMeasureRef.current != null && typeof cancelAnimationFrame !== "undefined") {
        cancelAnimationFrame(rafMeasureRef.current);
      }
      if (fetchDebounceRef.current) clearTimeout(fetchDebounceRef.current);
    };
  }, []);

  const offsets = useMemo(() => {
    const arr = heightsRef.current;
    const len = totalCount;
    const out = new Float64Array(len + 1);
    for (let i = 0; i < len; i++) {
      const h = i < arr.length ? arr[i] : ESTIMATED_ROW_HEIGHT;
      out[i + 1] = out[i] + (h > 0 ? h : ESTIMATED_ROW_HEIGHT);
    }
    return out;
  }, [totalCount, layoutTick]);

  const totalHeight = offsets[totalCount] || 0;

  let startIdx = 0;
  let endIdx = -1;
  if (totalCount > 0) {
    const firstVisible = findStartIndex(scrollTop, offsets, totalCount);
    const maxBottom = scrollTop + viewportHeight;
    let lastVisible = firstVisible;
    while (lastVisible + 1 < totalCount && offsets[lastVisible + 1] < maxBottom) {
      lastVisible += 1;
    }
    startIdx = Math.max(0, firstVisible - OVERSCAN_ROWS);
    endIdx = Math.min(totalCount - 1, lastVisible + OVERSCAN_ROWS);
  }

  // Trigger sparse page fetch covering visible rows + lookahead.
  useEffect(() => {
    if (totalCount <= 0 || endIdx < startIdx) return;
    if (fetchDebounceRef.current) clearTimeout(fetchDebounceRef.current);

    let allLoaded = true;
    for (let i = startIdx; i <= endIdx; i++) {
      if (!getRow(i)) {
        allLoaded = false;
        break;
      }
    }

    if (allLoaded) {
      // Prefetch slightly ahead silently while scrolling
      ensureRange(startIdx, Math.min(totalCount - 1, endIdx + 60));
      return;
    }

    // Small debounce when dragging scrollbar rapidly across thousands of rows
    fetchDebounceRef.current = setTimeout(() => {
      ensureRange(startIdx, endIdx);
    }, 35);
  }, [startIdx, endIdx, totalCount, slotVersion, getRow, ensureRange]);

  // Small pools render natively without absolute positioning overhead.
  if (totalCount <= VIRTUALIZE_THRESHOLD) {
    const rows = [];
    for (let i = 0; i < totalCount; i++) {
      const conn = getRow(i);
      rows.push(
        <div key={conn?.id || `slot-${i}`} className="border-b border-black/[0.03] last:border-b-0 dark:border-white/[0.03]">
          {conn ? renderRow(conn, i) : renderPlaceholder(i)}
        </div>
      );
    }
    return (
      <div
        ref={containerRef}
        className="flex min-w-0 flex-col max-h-[540px] overflow-y-auto pr-1"
      >
        {rows}
      </div>
    );
  }

  const visibleItems = [];
  for (let i = startIdx; i <= endIdx; i++) {
    const conn = getRow(i);
    visibleItems.push(
      <VirtualRow
        key={conn?.id || `slot-${i}`}
        index={i}
        top={offsets[i]}
        isLoaded={Boolean(conn)}
        onMeasure={handleMeasure}
      >
        {conn ? renderRow(conn, i) : renderPlaceholder(i)}
      </VirtualRow>
    );
  }

  return (
    <div
      ref={containerRef}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
      className="min-w-0 max-h-[540px] overflow-y-auto pr-1"
    >
      <div style={{ height: `${totalHeight}px`, position: "relative" }}>
        {visibleItems}
      </div>
    </div>
  );
}
