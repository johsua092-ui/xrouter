"use client";

import { useRef } from "react";
import { motion, useInView } from "motion/react";
import { emberStandard, emberStagger, useEmberReducedMotion } from "@/shared/motion/presets";

/**
 * In-view entrance for how-it-works step columns. Same pattern as the
 * FeatureCard: motion wrapper owns the entrance, children stay static.
 */
function StepReveal({ index, className = "", children }) {
  const ref = useRef(null);
  const inView = useInView(ref, { once: true, margin: "0px 0px -10% 0px" });
  const reduce = useEmberReducedMotion();

  // Reduced-motion: plain element at the final state (see HeroReveal for
  // why a motion.div with duration 0 can still stick a transform in place).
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
        delay: emberStagger(index, 0.14),
      }}
    >
      {children}
    </motion.div>
  );
}

export default function HowItWorks() {
  return (
    <section className="py-24 border-y border-[#3a2f27] bg-[#23180f]/30" id="how-it-works">
      <div className="max-w-7xl mx-auto px-6">
        <div className="mb-16">
          <h2 className="text-3xl md:text-4xl font-bold mb-4">How X Router Works</h2>
          <p className="text-muted max-w-xl text-lg">
            Data flows seamlessly from your application through our intelligent routing layer to the best provider for the job.
          </p>
        </div>
        
        <div className="grid grid-cols-1 md:grid-cols-3 gap-8 relative">
          {/* Connection line */}
          <div className="hidden md:block absolute top-12 left-[16%] right-[16%] h-[2px] bg-linear-to-r from-transparent via-[var(--color-brand-500)] to-transparent -z-10"></div>
          
          {/* Step 1: CLI & SDKs */}
          <StepReveal index={0} className="flex flex-col gap-6 relative group">
            <div className="w-24 h-24 rounded-md bg-[#181411] border border-[#3a2f27] flex items-center justify-center shadow-[var(--shadow-elev)] group-hover:border-border transition-colors z-10 mx-auto md:mx-0">
              <span className="material-symbols-outlined text-4xl text-muted">terminal</span>
            </div>
            <div>
              <h3 className="text-xl font-bold mb-2">1. CLI &amp; SDKs</h3>
              <p className="text-sm text-muted">
                Your requests start from your favorite tools or our unified SDK. Just change the base URL.
              </p>
            </div>
          </StepReveal>

          {/* Step 2: X Router Hub */}
          <StepReveal index={1} className="flex flex-col gap-6 relative group md:items-center md:text-center">
            <div className="w-24 h-24 rounded-md bg-[#181411] border-2 border-[var(--color-brand-500)] flex items-center justify-center shadow-[0_0_30px_rgba(249,120,21,0.2)] z-10 mx-auto">
              <span className="material-symbols-outlined text-4xl text-[var(--color-brand-500)] animate-pulse">hub</span>
            </div>
            <div>
              <h3 className="text-xl font-bold mb-2 text-[var(--color-brand-500)]">2. X Router Hub</h3>
              <p className="text-sm text-muted">
                Our engine analyzes the prompt, checks provider health, and routes for lowest latency or cost.
              </p>
            </div>
          </StepReveal>

          {/* Step 3: AI Providers */}
          <StepReveal index={2} className="flex flex-col gap-6 relative group md:items-end md:text-right">
            <div className="w-24 h-24 rounded-md bg-[#181411] border border-[#3a2f27] flex items-center justify-center shadow-[var(--shadow-elev)] group-hover:border-border transition-colors z-10 mx-auto md:mx-0">
              <div className="grid grid-cols-2 gap-2">
                <div className="w-6 h-6 rounded bg-surface-3"></div>
                <div className="w-6 h-6 rounded bg-surface-3"></div>
                <div className="w-6 h-6 rounded bg-surface-3"></div>
                <div className="w-6 h-6 rounded bg-surface-3"></div>
              </div>
            </div>
            <div>
              <h3 className="text-xl font-bold mb-2">3. AI Providers</h3>
              <p className="text-sm text-muted">
                The request is fulfilled by OpenAI, Anthropic, Gemini, or others instantly.
              </p>
            </div>
          </StepReveal>
        </div>
      </div>
    </section>
  );
}