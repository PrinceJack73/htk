"use client";
// Adapted from beui.dev/micro-interactions/copy-button for HTK's Obsidian & Signal tokens.

import { Copy } from "lucide-react";
import {
  AnimatePresence,
  type HTMLMotionProps,
  motion,
  useReducedMotion,
} from "motion/react";
import { useEffect, useRef, useState } from "react";
import { TextMorph } from "@/components/motion/text-morph";
import { Tooltip } from "@/components/motion/tooltip";
import { EASE_OUT, SPRING_LAYOUT, SPRING_PRESS, SPRING_SWAP } from "@/lib/ease";
import { cn } from "@/lib/utils";

export interface CopyButtonProps
  extends Omit<HTMLMotionProps<"button">, "children" | "value" | "onCopy" | "onError"> {
  /** Text to copy, or a function that returns it at click time. */
  value: string | (() => string | Promise<string>);
  /** Called with the copied text after it reaches the clipboard. */
  onCopy?: (value: string) => void;
  /** Called when reading or writing the clipboard fails. */
  onError?: (error: unknown) => void;
  /** How long the copied state holds, in milliseconds. */
  timeout?: number;
  /** Show the label next to the icon. Icon-only buttons expand to show Copied while confirming. */
  showLabel?: boolean;
  /** Idle label, also used as the accessible name/tooltip for icon-only buttons. */
  label?: string;
  /** Confirmation label. Default: "Copied" */
  copiedLabel?: string;
  /** Wrap icon-only buttons in a tooltip. Default: true */
  tooltip?: boolean;
  className?: string;
}

const EXIT = { duration: 0.12, ease: EASE_OUT } as const;
const FADE_IN = { duration: 0.12, ease: EASE_OUT } as const;
const DRAW = { duration: 0.28, ease: EASE_OUT, delay: 0.06 } as const;

const ICON_VARIANTS = {
  enter: (reduce: boolean) => ({
    opacity: 0,
    scale: reduce ? 1 : 0.5,
    filter: reduce ? "blur(0px)" : "blur(4px)",
  }),
  center: { opacity: 1, scale: 1, filter: "blur(0px)" },
  exit: (reduce: boolean) => ({
    opacity: 0,
    scale: reduce ? 1 : 0.5,
    filter: reduce ? "blur(0px)" : "blur(4px)",
    transition: EXIT,
  }),
};

/**
 * Copies text and confirms it on the button itself: the pill tints, the icon
 * blurs into a check that draws its stroke, and the label morphs to Copied.
 * Icon-only buttons expand to show "Copied" while confirming, then collapse.
 */
export function CopyButton({
  value,
  onCopy,
  onError,
  timeout = 1600,
  showLabel = false,
  label = "Copy",
  copiedLabel = "Copied",
  tooltip = true,
  className,
  onClick,
  disabled,
  ...rest
}: CopyButtonProps) {
  const reduce = Boolean(useReducedMotion());
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(
    () => () => {
      clearTimeout(timer.current);
    },
    [],
  );

  const button = (
    <motion.button
      type="button"
      layout
      layoutDependency={copied ? "copied" : "idle"}
      disabled={disabled}
      aria-label={showLabel ? undefined : copied ? copiedLabel : label}
      whileTap={reduce || disabled ? undefined : { scale: 0.95 }}
      transition={{ ...SPRING_PRESS, layout: reduce ? { duration: 0 } : SPRING_LAYOUT }}
      onClick={async (event) => {
        onClick?.(event);
        if (event.defaultPrevented) return;
        try {
          const text = typeof value === "function" ? await value() : value;
          await navigator.clipboard.writeText(text);
          setCopied(true);
          onCopy?.(text);
          clearTimeout(timer.current);
          timer.current = setTimeout(() => setCopied(false), timeout);
        } catch (error) {
          setCopied(false);
          onError?.(error);
        }
      }}
      className={cn(
        "inline-flex h-6 shrink-0 items-center justify-center overflow-hidden rounded-full border text-[11px] font-medium leading-none outline-none transition-colors duration-200",
        "focus-visible:ring-1 focus-visible:ring-[var(--htk-signal)] disabled:pointer-events-none disabled:opacity-40",
        copied
          ? "border-[color-mix(in_srgb,var(--htk-signal)_35%,transparent)] bg-[var(--htk-signal-dim)] text-[var(--htk-signal)]"
          : "border-[var(--htk-hairline)] bg-transparent text-[var(--htk-text-secondary)] hover:border-[var(--htk-border-strong)] hover:bg-[var(--htk-raised)] hover:text-[var(--htk-text-primary)]",
        showLabel || copied ? "gap-1 px-2" : "w-6 px-0",
        className,
      )}
      {...rest}
    >
      <span
        aria-hidden="true"
        className="relative inline-flex size-3 shrink-0 items-center justify-center"
      >
        <AnimatePresence initial={false} custom={reduce}>
          <motion.span
            key={copied ? "check" : "copy"}
            custom={reduce}
            variants={ICON_VARIANTS}
            initial="enter"
            animate="center"
            exit="exit"
            transition={{ ...SPRING_SWAP, opacity: FADE_IN }}
            className="absolute inset-0 inline-flex items-center justify-center"
          >
            {copied ? (
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2.5}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
                className="size-3"
              >
                <motion.path
                  d="M4.5 12.5l5 5L19.5 7"
                  initial={{ pathLength: reduce ? 1 : 0 }}
                  animate={{ pathLength: 1 }}
                  transition={reduce ? { duration: 0 } : DRAW}
                />
              </svg>
            ) : (
              <Copy className="size-3" />
            )}
          </motion.span>
        </AnimatePresence>
      </span>
      {showLabel ? (
        <span className="inline-flex min-w-0 items-center">
          <TextMorph>{copied ? copiedLabel : label}</TextMorph>
        </span>
      ) : copied ? (
        <motion.span
          layout="position"
          layoutDependency="copied-label"
          transition={reduce ? { duration: 0 } : SPRING_LAYOUT}
          className="inline-flex min-w-0 items-center"
        >
          <TextMorph>{copiedLabel}</TextMorph>
        </motion.span>
      ) : null}
    </motion.button>
  );

  const live = (
    <span aria-live="polite" className="sr-only">
      {copied ? copiedLabel : ""}
    </span>
  );

  if (showLabel || !tooltip) {
    return (
      <>
        {button}
        {live}
      </>
    );
  }

  return (
    <>
      <Tooltip content={copied ? copiedLabel : label} delay={350}>
        {button}
      </Tooltip>
      {live}
    </>
  );
}
