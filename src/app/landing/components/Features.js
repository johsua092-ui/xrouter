"use client";

import { useRef } from "react";
import { motion, useInView } from "motion/react";
import { emberStandard, emberStagger, useEmberReducedMotion } from "@/shared/motion/presets";

/**
 * Staggered-in card for the landing feature grid. The inner div keeps all
 * existing group/hover classes (they stay CSS, unchanged); the motion wrapper
 * only handles the in-view entrance. No fixed-position descendants inside.
 */
function FeatureCard({ index, className = "", children }) {
  const ref = useRef(null);
  const inView = useInView(ref, { once: true, margin: "0px 0px -10% 0px" });
  const reduce = useEmberReducedMotion();

  // Reduced-motion users get a plain element at the final state — never a
  // `motion.div` whose interrupted spring could stick a transform mid-flight
  // (see HeroReveal's note on why duration:0 alone is not enough).
  if (reduce) {
    return (
      <div ref={ref}>
        <div className={className}>{children}</div>
      </div>
    );
  }

  return (
    <motion.div
      ref={ref}
      initial={{ opacity: 0, y: 20 }}
      animate={inView ? { opacity: 1, y: 0 } : undefined}
      transition={{
        duration: emberStandard.duration,
        ease: emberStandard.ease,
        delay: emberStagger(index, 0.08),
      }}
    >
      <div className={className}>{children}</div>
    </motion.div>
  );
}

const FEATURES = [
  { 
    icon: "link", 
    title: "Unified Endpoint", 
    desc: "Access all providers via a single standard API URL.", 
    colors: {
      border: "hover:border-brand-500/50",
      bg: "hover:bg-brand-500/5",
      iconBg: "bg-brand-500/10",
      iconText: "text-brand-500",
      titleHover: "group-hover:text-brand-400"
    }
  },
  { 
    icon: "bolt", 
    title: "Easy Setup", 
    desc: "Get up and running in minutes with npx command.", 
    colors: {
      border: "hover:border-brand-500/50",
      bg: "hover:bg-brand-500/5",
      iconBg: "bg-brand-500/10",
      iconText: "text-brand-500",
      titleHover: "group-hover:text-brand-400"
    }
  },
  { 
    icon: "shield_with_heart", 
    title: "Model Fallback", 
    desc: "Automatically switch providers on failure or high latency.", 
    colors: {
      border: "hover:border-brand-500/50",
      bg: "hover:bg-brand-500/5",
      iconBg: "bg-brand-500/10",
      iconText: "text-brand-500",
      titleHover: "group-hover:text-brand-400"
    }
  },
  { 
    icon: "monitoring", 
    title: "Usage Tracking", 
    desc: "Detailed analytics and cost monitoring across all models.", 
    colors: {
      border: "hover:border-brand-500/50",
      bg: "hover:bg-brand-500/5",
      iconBg: "bg-brand-500/10",
      iconText: "text-brand-500",
      titleHover: "group-hover:text-brand-400"
    }
  },
  { 
    icon: "key", 
    title: "OAuth & API Keys", 
    desc: "Securely manage credentials in one vault.", 
    colors: {
      border: "hover:border-brand-500/50",
      bg: "hover:bg-brand-500/5",
      iconBg: "bg-brand-500/10",
      iconText: "text-brand-500",
      titleHover: "group-hover:text-brand-400"
    }
  },
  { 
    icon: "cloud_sync", 
    title: "Cloud Sync", 
    desc: "Sync your configurations across devices instantly.", 
    colors: {
      border: "hover:border-brand-500/50",
      bg: "hover:bg-brand-500/5",
      iconBg: "bg-brand-500/10",
      iconText: "text-brand-500",
      titleHover: "group-hover:text-brand-400"
    }
  },
  { 
    icon: "terminal", 
    title: "CLI Support", 
    desc: "Works with Claude Code, Codex, Cline, Cursor, and more.", 
    colors: {
      border: "hover:border-brand-500/50",
      bg: "hover:bg-brand-500/5",
      iconBg: "bg-brand-500/10",
      iconText: "text-brand-500",
      titleHover: "group-hover:text-brand-400"
    }
  },
  { 
    icon: "dashboard", 
    title: "Dashboard", 
    desc: "Visual dashboard for real-time traffic analysis.", 
    colors: {
      border: "hover:border-brand-500/50",
      bg: "hover:bg-brand-500/5",
      iconBg: "bg-brand-500/10",
      iconText: "text-brand-500",
      titleHover: "group-hover:text-brand-400"
    }
  },
];

export default function Features() {
  return (
    <section className="py-24 px-6" id="features">
      <div className="max-w-7xl mx-auto">
        <div className="mb-16">
          <h2 className="text-3xl md:text-4xl font-bold mb-4">Powerful Features</h2>
          <p className="text-text-muted max-w-xl text-lg">
            Everything you need to manage your AI infrastructure in one place, built for scale.
          </p>
        </div>
        
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {FEATURES.map((feature, i) => (
            <FeatureCard key={feature.title} index={i}>
              <div
                className={`h-full p-6 rounded-md bg-[#23180f] border border-[#3a2f27] ${feature.colors.border} ${feature.colors.bg} transition-all duration-300 group`}
              >
                <div className={`w-10 h-10 rounded-lg ${feature.colors.iconBg} flex items-center justify-center mb-4 ${feature.colors.iconText} group-hover:scale-110 transition-transform duration-300`}>
                  <span className="material-symbols-outlined">{feature.icon}</span>
                </div>
                <h3 className={`text-lg font-bold mb-2 ${feature.colors.titleHover} transition-colors`}>
                  {feature.title}
                </h3>
                <p className="text-sm text-text-muted leading-relaxed">{feature.desc}</p>
              </div>
            </FeatureCard>
          ))}
        </div>
      </div>
    </section>
  );
}

