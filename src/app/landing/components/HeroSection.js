"use client";

import { useRef } from "react";
import { motion, useInView } from "motion/react";
import { emberStandard, emberStagger, useEmberReducedMotion } from "@/shared/motion/presets";

/**
 * One hero entrance item: fades + rises on first view, staggered by index.
 * Reduced-motion users get the element immediately, fully shown.
 *
 * Layout note: the wrapper is a flex-column child of the hero; it carries no
 * `position: fixed` descendants (text + buttons only), so its transform is
 * safe under the DashboardLayout transform/fixed rules.
 */
function HeroReveal({ index, className = "", children }) {
  const ref = useRef(null);
  const inView = useInView(ref, { once: true, margin: "0px 0px -10% 0px" });
  const reduce = useEmberReducedMotion();

  // Reduced-motion path: a plain element that is ALREADY in its final state.
  // It must not be `motion.div` + `duration: 0` — when the reduce flag lands
  // after the first in-view commit, the interrupted spring can leave
  // `transform: translateY(...)` stuck mid-flight (seen in QA: cards frozen
  // at 83% of their travel). A plain div cannot animate, so it cannot stick.
  // The first client commit still renders the motion.div below (the reduce
  // hooks report false until mounted), which matches the SSR HTML exactly;
  // only after mount does this branch swap in — a clean re-render, no
  // hydration mismatch.
  if (reduce) {
    return (
      <div ref={ref} className={className}>
        {children}
      </div>
    );
  }

  return (
    <motion.div
      ref={ref}
      className={className}
      initial={{ opacity: 0, y: 24 }}
      animate={inView ? { opacity: 1, y: 0 } : undefined}
      transition={{
        duration: emberStandard.duration,
        ease: emberStandard.ease,
        delay: emberStagger(index, 0.12),
      }}
    >
      {children}
    </motion.div>
  );
}

export default function HeroSection() {
  return (
    <section className="relative pt-32 pb-20 px-6 min-h-[90vh] flex flex-col items-center justify-center overflow-hidden">
      {/* Glow effect */}
      <div className="absolute inset-x-0 top-0 h-[420px] pointer-events-none" style={{ background: "radial-gradient(ellipse 65% 100% at 50% 0%, color-mix(in srgb, var(--color-primary) 14%, transparent), transparent 70%)" }}></div>
      
      <div className="relative z-10 max-w-4xl w-full text-center flex flex-col items-center gap-8">
        {/* Version badge */}
        <HeroReveal index={0} className="inline-flex items-center gap-2 rounded-full border border-[#3a2f27] bg-[#23180f]/50 px-3 py-1 text-xs font-medium text-[var(--color-brand-500)]">
          <span className="flex h-2 w-2 rounded-full bg-[var(--color-brand-500)] animate-pulse"></span>
          v1.0 is now live
        </HeroReveal>

        {/* Main heading */}
        <HeroReveal index={1}>
          <h1 className="text-5xl md:text-7xl font-black leading-[1.1] tracking-tight">
            One Endpoint for <br/>
            <span className="text-[var(--color-brand-500)]">All AI Providers</span>
          </h1>
        </HeroReveal>

        {/* Description */}
        <HeroReveal index={2} className="w-full flex justify-center">
          <p className="text-lg md:text-xl text-muted max-w-2xl mx-auto font-light">
            AI endpoint proxy with web dashboard - A JavaScript port of CLIProxyAPI. Works seamlessly with Claude Code, OpenAI Codex, Cline, RooCode, and other CLI tools.
          </p>
        </HeroReveal>

        {/* CTA Buttons */}
        <HeroReveal index={3} className="flex flex-wrap items-center justify-center gap-4 w-full">
          <motion.button
            whileHover={{ scale: 1.02 }}
            whileTap={{ scale: 0.98 }}
            transition={{ type: "spring", stiffness: 420, damping: 30 }}
            className="h-12 px-8 rounded-lg bg-[var(--color-brand-500)] hover:bg-[#e0650a] text-[#181411] text-base font-bold transition-all shadow-[0_0_15px_rgba(249,120,21,0.4)] flex items-center gap-2"
          >
            <span className="material-symbols-outlined">rocket_launch</span>
            Get Started
          </motion.button>
          <motion.a
            href="https://github.com/johsua092-ui/x-router"
            target="_blank"
            rel="noopener noreferrer"
            whileHover={{ scale: 1.02 }}
            whileTap={{ scale: 0.98 }}
            transition={{ type: "spring", stiffness: 420, damping: 30 }}
            className="h-12 px-8 rounded-lg border border-[#3a2f27] bg-[#23180f] hover:bg-[#3a2f27] text-white text-base font-bold transition-all flex items-center gap-2"
          >
            <span className="material-symbols-outlined">code</span>
            View on GitHub
          </motion.a>
        </HeroReveal>
      </div>
    </section>
  );
}