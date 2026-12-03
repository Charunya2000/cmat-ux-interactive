/**
 * AppleMotionPrimitives.js
 * Apple-inspired motion, vector iconography, radial rings, segmented controls,
 * spotlight bento cards, and Dynamic-Island reasoning receipt.
 */

import { useEffect, useId, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import {
  Archive,
  Check,
  ChevronDown,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Mail,
  Presentation,
  Sparkles,
} from "lucide-react";
import { reasoningParagraphs } from "./reasoningStream.js";

const LIVE_REASONING_TAIL_CHARS = 600;

function ReasoningText({ text, className = "" }) {
  const paragraphs = reasoningParagraphs(text);
  if (!paragraphs.length) return null;
  return (
    <div className={`apple-reasoning-text${className ? ` ${className}` : ""}`}>
      {paragraphs.map((segments, pIdx) => (
        <p key={pIdx}>
          {segments.map((seg, sIdx) =>
            seg.bold ? <strong key={sIdx}>{seg.text}</strong> : <span key={sIdx}>{seg.text}</span>
          )}
        </p>
      ))}
    </div>
  );
}

export const APPLE_SPRING = {
  type: "spring",
  stiffness: 400,
  damping: 35,
  mass: 0.82,
};

export const APPLE_GENTLE_SPRING = {
  type: "spring",
  stiffness: 270,
  damping: 30,
  mass: 0.9,
};

export const APPLE_BLUR_TRANSITION = {
  duration: 0.26,
  ease: [0.22, 1, 0.36, 1],
};

/**
 * Smoothly counts from 0 (or previous value) to `value` with cubic ease-out.
 */
export function AnimatedNumber({ value = 0, decimals = 0, suffix = "", prefix = "" }) {
  const numericTarget = Number.isFinite(Number(value)) ? Number(value) : 0;
  const [display, setDisplay] = useState(numericTarget);
  const prevRef = useRef(0);

  useEffect(() => {
    const startValue = prevRef.current;
    const delta = numericTarget - startValue;
    if (Math.abs(delta) < 0.01) {
      setDisplay(numericTarget);
      prevRef.current = numericTarget;
      return undefined;
    }

    let rafId = null;
    const duration = 620;
    const startTime = performance.now();

    const step = (now) => {
      const elapsed = Math.min(1, (now - startTime) / duration);
      const eased = 1 - Math.pow(1 - elapsed, 3);
      const current = startValue + delta * eased;
      setDisplay(current);
      if (elapsed < 1) {
        rafId = requestAnimationFrame(step);
      } else {
        prevRef.current = numericTarget;
      }
    };

    rafId = requestAnimationFrame(step);
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [numericTarget]);

  const formatted = decimals > 0 ? display.toFixed(decimals) : String(Math.round(display));
  return (
    <span className="apple-tabular">
      {prefix}
      {formatted}
      {suffix}
    </span>
  );
}

/**
 * Apple Health-style animated SVG radial score/capacity ring.
 */
export function RadialScoreRing({
  value = 0,
  max = 100,
  size = 88,
  strokeWidth = 7.5,
  label = "",
  sublabel = "",
  suffix = "%",
  tone = "auto",
}) {
  const gradId = useId();
  const safeMax = max > 0 ? max : 100;
  const clamped = Math.max(0, Math.min(safeMax, Number(value) || 0));
  const ratio = clamped / safeMax;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - ratio);

  const resolvedTone =
    tone !== "auto"
      ? tone
      : ratio >= 0.8
        ? "emerald"
        : ratio >= 0.6
          ? "blue"
          : ratio >= 0.45
            ? "amber"
            : "rose";

  const palette = {
    blue: ["#006BA6", "#2997FF"],
    emerald: ["#059669", "#34D399"],
    amber: ["#D97706", "#FBBF24"],
    rose: ["#E11D48", "#FB7185"],
    indigo: ["#4F46E5", "#818CF8"],
  }[resolvedTone] || ["#006BA6", "#2997FF"];

  return (
    <div
      className="apple-ring-wrap"
      style={{ width: size, height: size }}
      role="img"
      aria-label={`${label || "Score"} ${Math.round(clamped)}${suffix}`}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
        <defs>
          <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor={palette[0]} />
            <stop offset="100%" stopColor={palette[1]} />
          </linearGradient>
        </defs>
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="rgba(15, 23, 42, 0.07)"
          strokeWidth={strokeWidth}
        />
        <motion.circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={`url(#${gradId})`}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={circumference}
          initial={{ strokeDashoffset: circumference }}
          animate={{ strokeDashoffset: dashOffset }}
          transition={{ duration: 0.85, ease: [0.16, 1, 0.3, 1] }}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </svg>
      <div className="apple-ring-center">
        <div className="apple-ring-value" style={{ fontSize: size >= 96 ? 21 : size >= 72 ? 16 : 13 }}>
          <AnimatedNumber value={clamped} suffix={suffix} />
        </div>
        {sublabel ? <div className="apple-ring-sub">{sublabel}</div> : null}
      </div>
    </div>
  );
}

/**
 * macOS / iPadOS segmented control with shared-element sliding glass pill.
 */
export function SegmentedControl({ id, options = [], value, onChange, size = "md" }) {
  return (
    <div className={`apple-segmented apple-segmented-${size}`} role="tablist">
      {options.map((option) => {
        const active = option.value === value;
        const Icon = option.icon;
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={option.disabled}
            title={option.title || option.label}
            className={`apple-segmented-btn${active ? " active" : ""}${option.disabled ? " disabled" : ""}`}
            onClick={() => !option.disabled && onChange?.(option.value)}
          >
            {active && (
              <motion.span
                layoutId={`seg-pill-${id}`}
                className="apple-segmented-pill"
                transition={APPLE_SPRING}
              />
            )}
            <span className="apple-segmented-content">
              {Icon ? <Icon size={13.5} strokeWidth={1.9} /> : null}
              <span>{option.label}</span>
              {option.badge != null ? <span className="apple-segmented-badge">{option.badge}</span> : null}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * Tactile bento card with subtle cursor-tracking specular sheen.
 */
export function SpotlightCard({ children, className = "", onClick, disabled = false, style }) {
  const cardRef = useRef(null);

  const handleMouseMove = (e) => {
    const el = cardRef.current;
    if (!el || disabled) return;
    const rect = el.getBoundingClientRect();
    el.style.setProperty("--spot-x", `${e.clientX - rect.left}px`);
    el.style.setProperty("--spot-y", `${e.clientY - rect.top}px`);
  };

  const Tag = onClick ? motion.button : motion.div;
  return (
    <Tag
      ref={cardRef}
      type={onClick ? "button" : undefined}
      disabled={onClick ? disabled : undefined}
      onMouseMove={handleMouseMove}
      onClick={!disabled ? onClick : undefined}
      whileHover={disabled ? undefined : { y: -1.5 }}
      whileTap={onClick && !disabled ? { scale: 0.99 } : undefined}
      transition={APPLE_SPRING}
      className={`apple-spotlight-card${disabled ? " disabled" : ""} ${className}`.trim()}
      style={style}
    >
      {children}
    </Tag>
  );
}

/**
 * Crisp monochrome/tinted vector file icon replacing cartoon emojis.
 */
export function FileTypeBadge({ filename = "", size = 32 }) {
  const ext = String(filename || "").split(".").pop().toLowerCase();
  let Icon = FileText;
  let tint = "#006BA6";
  let bg = "rgba(0, 107, 166, 0.09)";

  if (ext === "pdf") {
    Icon = FileText;
    tint = "#DC2626";
    bg = "rgba(220, 38, 38, 0.09)";
  } else if (["xls", "xlsx", "xlsm", "csv"].includes(ext)) {
    Icon = FileSpreadsheet;
    tint = "#059669";
    bg = "rgba(5, 150, 105, 0.10)";
  } else if (["ppt", "pptx"].includes(ext)) {
    Icon = Presentation;
    tint = "#D97706";
    bg = "rgba(217, 119, 6, 0.10)";
  } else if (["msg", "eml"].includes(ext)) {
    Icon = Mail;
    tint = "#4F46E5";
    bg = "rgba(79, 70, 229, 0.10)";
  } else if (ext === "zip") {
    Icon = Archive;
    tint = "#475569";
    bg = "rgba(71, 85, 105, 0.10)";
  } else if (["png", "jpg", "jpeg", "webp", "gif", "tif", "tiff"].includes(ext)) {
    Icon = ImageIcon;
    tint = "#0284C7";
    bg = "rgba(2, 132, 199, 0.10)";
  }

  return (
    <span
      className="apple-file-badge"
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.28),
        background: bg,
        color: tint,
      }}
    >
      <Icon size={Math.round(size * 0.52)} strokeWidth={1.75} />
    </span>
  );
}

/**
 * Dynamic-Island style reasoning trace:
 * - Live state: animated orbital ring, millisecond counter, and smooth step progression.
 * - Completed state: quiet 1-line glass receipt that expands on click.
 */
export function ReasoningReceipt({
  steps = [],
  snippets = [],
  elapsedMs = 0,
  isLive = false,
  defaultOpen = false,
  reasoning = "",
}) {
  const [open, setOpen] = useState(defaultOpen);
  const liveReasoningRef = useRef(null);
  const reasoningText = typeof reasoning === "string" ? reasoning : "";
  const hasReasoning = Boolean(reasoningText.trim());
  const seconds = (Math.max(100, elapsedMs) / 1000).toFixed(1);
  const activeStep = steps[steps.length - 1] || "Analyzing proposal context";
  const liveTail = isLive && hasReasoning
    ? `${reasoningText.length > LIVE_REASONING_TAIL_CHARS ? "…" : ""}${reasoningText.slice(-LIVE_REASONING_TAIL_CHARS).replace(/\*\*/g, "")}`
    : "";

  useEffect(() => {
    const node = liveReasoningRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [liveTail]);

  if (!isLive && !steps.length && !snippets.length && !hasReasoning) return null;

  return (
    <motion.div
      layout
      transition={APPLE_GENTLE_SPRING}
      className={`apple-reasoning-capsule${isLive ? " is-live" : " is-done"}`}
    >
      <button
        type="button"
        className="apple-reasoning-header"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={isLive || open}
      >
        <span className="apple-reasoning-indicator">
          {isLive ? (
            <span className="apple-reasoning-orbit" />
          ) : (
            <span className="apple-reasoning-check">
              <Check size={11} strokeWidth={2.6} />
            </span>
          )}
        </span>
        <span className="apple-reasoning-label">
          {isLive ? (
            <AnimatePresence mode="wait">
              <motion.span
                key={activeStep}
                initial={{ opacity: 0, y: 4, filter: "blur(3px)" }}
                animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
                exit={{ opacity: 0, y: -4, filter: "blur(3px)" }}
                transition={{ duration: 0.18 }}
                className="apple-shimmer-text"
              >
                {activeStep}
              </motion.span>
            </AnimatePresence>
          ) : (
            <span>
              {hasReasoning ? "Thought process" : `Verified ${steps.length || 4} workflow checks`}
            </span>
          )}
        </span>
        <span className="apple-reasoning-meta apple-tabular">{seconds}s</span>
        <ChevronDown
          size={13}
          strokeWidth={1.9}
          className={`apple-reasoning-chevron${isLive || open ? " open" : ""}`}
        />
      </button>

      <AnimatePresence initial={false}>
        {(isLive || open) && (
          <motion.div
            key="trace-body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className="apple-reasoning-body-wrap"
          >
            <div className="apple-reasoning-body">
              {!isLive && hasReasoning ? (
                <ReasoningText text={reasoningText} className="is-full" />
              ) : null}
              {(isLive || !hasReasoning) && steps.map((step, idx) => {
                const isCurrent = isLive && idx === steps.length - 1;
                return (
                  <div key={`${step}-${idx}`} className={`apple-trace-step${isCurrent ? " current" : ""}`}>
                    <span className="apple-trace-node" />
                    <span>{step}</span>
                  </div>
                );
              })}
              {liveTail ? (
                <div className="apple-reasoning-live">
                  <span className="apple-reasoning-live-label">Thinking</span>
                  <span className="kp-sr-only" role="status">Thinking…</span>
                  <div className="apple-reasoning-live-scroll" ref={liveReasoningRef} aria-hidden="true">
                    <ReasoningText text={liveTail} />
                  </div>
                </div>
              ) : null}
              {(isLive || !hasReasoning) && snippets.length > 0 && (
                <div className="apple-trace-snippets">
                  {snippets.slice(-3).map((snip, idx) => (
                    <div key={`${snip}-${idx}`} className="apple-trace-snippet">
                      <Sparkles size={11} strokeWidth={1.8} />
                      <span>{snip}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}
