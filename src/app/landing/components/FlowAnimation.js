"use client";
import { useEffect, useRef, useState } from "react";
import { motion, useInView } from "motion/react";
import ProviderIcon from "@/shared/components/ProviderIcon";
import {
  emberEase,
  emberSpring,
  emberStandard,
  emberStagger,
  useEmberReducedMotion,
} from "@/shared/motion/presets";

const CLI_TOOLS = [
  { id: "claude", name: "Claude Code", image: "/providers/claude.png" },
  { id: "codex", name: "OpenAI Codex", image: "/providers/codex.png" },
  { id: "cline", name: "Cline", image: "/providers/cline.png" },
  { id: "cursor", name: "Cursor", image: "/providers/cursor.png" },
];

const PROVIDERS = [
  {
    id: "openai",
    name: "OpenAI",
    color: "bg-success-solid",
    textColor: "text-text-main",
  },
  {
    id: "anthropic",
    name: "Anthropic",
    color: "bg-warning-solid",
    textColor: "text-text-main",
  },
  {
    id: "gemini",
    name: "Gemini",
    color: "bg-info-solid",
    textColor: "text-text-main",
  },
  {
    id: "github",
    name: "GitHub Copilot",
    color: "bg-surface-2",
    textColor: "text-text-main",
  },
];

/**
 * Flow diagram: CLI tools -> X Router hub -> AI providers.
 *
 * Animation split (hybrid, per project conventions):
 *  - Motion: entrance stagger, active-provider pulse (scale + glowing ring),
 *    hover settle. The active-state ring is an animated JS box-shadow instead
 *    of an instant class toggle, so "flow arrived" reads as a pulse.
 *  - CSS: the dashed request lines keep their `dash` keyframe loop (infinite
 *    cheap loops stay CSS), and the hub icon keeps animate-pulse.
 *
 * Reduced motion: every node renders as a PLAIN element at its final state —
 * no motion props to stick mid-flight — while the active-provider highlight
 * still cycles, swapping instantly via inline style (it is a state readout,
 * not motion).
 *
 * Layout: the wrapper carries the entrance transform; none of its children
 * use `position: fixed`, so the transform is safe.
 */

/** SVG lines CLI -> hub. The dash loop is a CSS keyframe and runs in both
    modes; under reduced motion it is visually moot (dashed but static-ish is
    still the documented CSS loop, acceptable — it is not a transform). */
const LinesCliIn = () => (
  <svg
    className="absolute inset-0 w-full h-full z-10 pointer-events-none stroke-warning"
    xmlns="http://www.w3.org/2000/svg"
  >
    {["M 60 50 C 250 70, 250 180, 360 180", "M 60 140 C 250 140, 250 180, 360 180", "M 60 210 C 250 210, 250 180, 360 180", "M 60 300 C 250 280, 250 180, 360 180"].map(
      (d) => (
        <path
          key={d}
          className="animate-[dash_2s_linear_infinite]"
          d={d}
          fill="none"
          strokeDasharray="5,5"
          strokeWidth="2"
        ></path>
      ),
    )}
  </svg>
);

const LinesOut = ({ activeFlow }) => (
  <svg
    className="absolute inset-0 w-full h-full z-10 pointer-events-none"
    xmlns="http://www.w3.org/2000/svg"
  >
    {["M 440 180 C 550 180, 550 50, 740 50", "M 440 180 C 550 180, 550 130, 740 130", "M 440 180 C 550 180, 550 230, 740 230", "M 440 180 C 550 180, 550 310, 740 310"].map(
      (d, idx) => (
        <path
          key={d}
          d={d}
          fill="none"
          stroke={activeFlow === idx ? "var(--color-brand-500)" : "rgb(75, 85, 99)"}
          strokeWidth={activeFlow === idx ? "3" : "2"}
          className={activeFlow === idx ? "animate-pulse" : ""}
        ></path>
      ),
    )}
  </svg>
);

export default function FlowAnimation() {
  const [activeFlow, setActiveFlow] = useState(0);
  const wrapRef = useRef(null);
  const inView = useInView(wrapRef, { once: true, margin: "0px 0px -10% 0px" });
  const reduce = useEmberReducedMotion();

  useEffect(() => {
    const interval = setInterval(() => {
      setActiveFlow((prev) => (prev + 1) % PROVIDERS.length);
    }, 2000);
    return () => clearInterval(interval);
  }, []);

  // Shared entrance transition per node index.
  const enter = (i, per = 0.12) => ({
    duration: emberStandard.duration,
    ease: emberEase,
    delay: emberStagger(i, per),
  });

  // Reduced-motion branch: identical markup, zero motion props. The active
  // provider still highlights (state, instant) — no scale/boxShadow springs,
  // no transforms anywhere.
  if (reduce) {
    return (
      <div
        ref={wrapRef}
        className="mt-16 w-full max-w-4xl relative h-[360px] hidden md:flex items-center justify-center"
      >
        <div className="absolute inset-0 flex items-center justify-center">
          {/* X Router Hub - Center */}
          <div className="relative z-20 w-32 h-32 rounded-full bg-[var(--color-surface-2)] border-2 border-[var(--color-brand-500)] shadow-[0_0_40px_rgba(249,120,21,0.3)] flex flex-col items-center justify-center gap-1 cursor-pointer">
            <span className="material-symbols-outlined text-4xl text-[var(--color-brand-500)]">
              hub
            </span>
            <span className="text-xs font-bold text-text-main tracking-widest uppercase">
              X Router
            </span>
          </div>

          {/* CLI Tools - Left side */}
          <div className="absolute left-0 top-1/2 -translate-y-1/2 flex flex-col gap-7" style={{ opacity: 0.7 }}>
            {CLI_TOOLS.map((tool) => (
              <div key={tool.id} className="flex items-center gap-3 group">
                <div className="w-16 h-16 rounded-md bg-[var(--color-surface-2)] border border-[var(--color-border)] flex items-center justify-center overflow-hidden p-2 hover:border-[var(--color-brand-500)]/50 transition-colors">
                  <ProviderIcon
                    src={tool.image}
                    alt={tool.name}
                    size={48}
                    className="object-contain rounded-md max-w-[48px] max-h-[48px]"
                    fallbackText={tool.name.slice(0, 2).toUpperCase()}
                  />
                </div>
              </div>
            ))}
          </div>

          <LinesCliIn />
          <LinesOut activeFlow={activeFlow} />

          {/* AI Providers - Right side */}
          <div className="absolute right-0 top-0 bottom-0 flex flex-col justify-between py-6">
            {PROVIDERS.map((provider, idx) => (
              <div
                key={provider.id}
                style={
                  activeFlow === idx
                    ? { boxShadow: "0 0 0 4px color-mix(in srgb, var(--color-brand-500) 0.45, transparent)" }
                    : undefined
                }
                className={`px-4 py-2 rounded-lg ${provider.color} ${provider.textColor} flex items-center justify-center font-bold text-xs shadow-[var(--shadow-elev)] cursor-help min-w-[140px]`}
                title={provider.name}
              >
                {provider.name}
              </div>
            ))}
          </div>
        </div>

        {/* Mobile fallback */}
        <div className="md:hidden mt-8 w-full p-4 rounded-lg bg-[var(--color-surface-2)] border border-[var(--color-border)]">
          <p className="text-sm text-center text-muted">
            Interactive diagram visible on desktop
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={wrapRef}
      className="mt-16 w-full max-w-4xl relative h-[360px] hidden md:flex items-center justify-center"
    >
      <motion.div
        className="absolute inset-0 flex items-center justify-center"
        initial={{ opacity: 0, scale: 0.96 }}
        animate={inView ? { opacity: 1, scale: 1 } : undefined}
        transition={enter(0)}
      >
        {/* X Router Hub - Center */}
        <motion.div
          initial={{ opacity: 0, scale: 0.7 }}
          animate={inView ? { opacity: 1, scale: 1 } : undefined}
          transition={{ ...emberSpring, delay: 0.1 }}
          whileHover={{ scale: 1.06 }}
          className="relative z-20 w-32 h-32 rounded-full bg-[var(--color-surface-2)] border-2 border-[var(--color-brand-500)] shadow-[0_0_40px_rgba(249,120,21,0.3)] flex flex-col items-center justify-center gap-1 group cursor-pointer"
        >
          <span className="material-symbols-outlined text-4xl text-[var(--color-brand-500)]">
            hub
          </span>
          <span className="text-xs font-bold text-text-main tracking-widest uppercase">
            X Router
          </span>
        </motion.div>

        {/* CLI Tools - Left side */}
        <div className="absolute left-0 top-1/2 -translate-y-1/2 flex flex-col gap-7">
          {CLI_TOOLS.map((tool, i) => (
            <motion.div
              key={tool.id}
              initial={{ opacity: 0, x: -24 }}
              animate={inView ? { opacity: 0.7, x: 0 } : undefined}
              whileHover={{ opacity: 1, scale: 1.05 }}
              transition={enter(1 + i)}
              className="flex items-center gap-3 group"
            >
              <div className="w-16 h-16 rounded-md bg-[var(--color-surface-2)] border border-[var(--color-border)] flex items-center justify-center overflow-hidden p-2 hover:border-[var(--color-brand-500)]/50 transition-colors">
                <ProviderIcon
                  src={tool.image}
                  alt={tool.name}
                  size={48}
                  className="object-contain rounded-md max-w-[48px] max-h-[48px]"
                  fallbackText={tool.name.slice(0, 2).toUpperCase()}
                />
              </div>
            </motion.div>
          ))}
        </div>

        <LinesCliIn />
        <LinesOut activeFlow={activeFlow} />

        {/* AI Providers - Right side */}
        <div className="absolute right-0 top-0 bottom-0 flex flex-col justify-between py-6">
          {PROVIDERS.map((provider, idx) => (
            <motion.div
              key={provider.id}
              initial={{ opacity: 0, x: 24 }}
              animate={
                inView
                  ? {
                      opacity: 1,
                      scale: activeFlow === idx ? 1.08 : 1,
                      x: 0,
                      boxShadow:
                        activeFlow === idx
                          ? "0 0 0 4px color-mix(in srgb, var(--color-brand-500) 0.45, transparent)"
                          : "0 0 0 0 transparent",
                    }
                  : undefined
              }
              whileHover={{ scale: 1.05 }}
              transition={{
                opacity: enter(1 + idx),
                x: enter(1 + idx),
                scale: emberSpring,
                boxShadow: emberSpring,
              }}
              className={`px-4 py-2 rounded-lg ${provider.color} ${provider.textColor} flex items-center justify-center font-bold text-xs shadow-[var(--shadow-elev)] cursor-help min-w-[140px]`}
              title={provider.name}
            >
              {provider.name}
            </motion.div>
          ))}
        </div>
      </motion.div>

      {/* Mobile fallback */}
      <div className="md:hidden mt-8 w-full p-4 rounded-lg bg-[var(--color-surface-2)] border border-[var(--color-border)]">
        <p className="text-sm text-center text-muted">
          Interactive diagram visible on desktop
        </p>
      </div>
    </div>
  );
}