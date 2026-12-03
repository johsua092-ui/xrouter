"use client";

/**
 * Motion (motion/react) presets derived from the Ember theme.
 *
 * These are the ONLY sanctioned spring/ease/duration values for motion
 * animations in the app. Rationale:
 *
 *  - The easing curve `emberEase` is exactly the cubic-bezier already used by
 *    the CSS animations in globals.css (`.slide-in-right`, `.modal-in`), so a
 *    JS-entrance and a CSS-transition feel identically "warm and light".
 *  - Springs are tuned slightly over-damped (low damping) for a soft settle —
 *    nothing bouncy-overshoot, which would fight the warm-neutral status
 *    palette and the restrained dashboard rhythm.
 *  - Durations sit in the 0.3–0.5s band so nothing animates longer than a
 *    deliberate choreography (the landing flow diagram is the exception and
 *    sets its own values).
 *
 * Consumers: `import { emberEase, emberSpring } from "@/shared/motion/presets"`.
 *
 * Reduced motion: use `useEmberReducedMotion()` (below) and render the final
 * state without motion. NOTE: it is deliberately NOT motion/react's
 * `useReducedMotion` — in motion 14.14.0 that hook registers
 * `window.matchMedia("(prefers-reduced-motion)")`, which is a syntactically
 * INVALID media query (missing `: reduce`), so it can never report true and
 * reduced-motion users would silently keep receiving animations. Our local
 * hook listens to the correct query.
 *
 * SSR/hydration contract: `useEmberReducedMotion()` returns `false` on the
 * very first client render (identical to the SSR output, which always uses
 * the hidden initial state) and flips to the real value one commit after
 * mount. Consumers must therefore branch between a plain element (reduced)
 * and the motion element (normal), never between motion prop sets.
 */

import { useEffect, useState } from "react";

/** Exact bezier of the existing CSS entrance animations (globals.css). */
export const emberEase = [0.22, 1, 0.36, 1];

/** Short, snappy entrance — toasts, small panels. */
export const emberFast = { duration: 0.28, ease: emberEase };

/** Standard entrance/exit — cards, modal body rows. */
export const emberStandard = { duration: 0.4, ease: emberEase };

/** Soft spring for interactive elements (hover settle, panel pop).
    slightly over-damped: no visible overshoot. */
export const emberSpring = { type: "spring", stiffness: 320, damping: 30, mass: 0.9 };

/** Gentler spring, bigger travel — landing hero, flow-diagram nodes. */
export const emberSpringSoft = { type: "spring", stiffness: 220, damping: 26, mass: 1 };

/** Stagger offsets tuned to ~0.08–0.12s between siblings (landing & lists). */
export const emberStagger = (i, per = 0.1) => Math.min(per * i, 0.6);

/**
 * Hook: does the user prefer reduced motion? Live-updating, SSR-safe.
 *
 * Returns `false` on the server and on the first client render (so the
 * hydrated output matches the SSR HTML), then flips to the real
 * `matchMedia("(prefers-reduced-motion: reduce)").matches` value one commit
 * after mount — and keeps updating if the OS setting changes live.
 *
 * Corrected vs motion/react's `useReducedMotion` in v14.14.0, whose listener
 * subscribes to the invalid query `"(prefers-reduced-motion)"` (no
 * `: reduce` value) and therefore always reads `matches === false`.
 */
export function useEmberReducedMotion() {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(mq.matches);
    update();
    // Both APIs exist depending on browser generation; guard each.
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", update);
      return () => mq.removeEventListener("change", update);
    }
    if (typeof mq.addListener === "function") {
      mq.addListener(update);
      return () => mq.removeListener(update);
    }
  }, []);
  return reduced;
}

/**
 * Convenience wrap of the hook for consumers that only need the final-state
 * signal: `{ reduced, props }` where `props` disables the motion initial
 * state when reduced. Spread it onto a <motion.*> wrapper:
 *
 *   const rm = useEmberMotion();
 *   <motion.div {...rm.props} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={emberStandard}>
 */
export function useEmberMotion() {
  const reduced = useEmberReducedMotion();
  return {
    reduced,
    // Spread onto the wrapper motion component: disables the initial render
    // state so "reduced" users get an instant, fully-shown UI.
    props: reduced ? { initial: false, animate: undefined } : {},
  };
}

/** Shared viewport config for in-view entrances. */
export const inViewOnce = { once: true, margin: "-8% 0px -8% 0px" };

/**
 * Constrain a spring/hover scale so `transform` on an ANCESTOR of a
 * `position: fixed` child never happens. Use on leaf elements only —
 * the DashboardLayout stacking-context comments make this load-bearing:
 * a transformed ancestor traps every fixed overlay that lives below it.
 */
export const EMBER_SCALE_REMINDER =
  "ember: this motion component must stay a leaf (no fixed-position descendants).";