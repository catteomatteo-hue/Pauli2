/**
 * Pure Word-style hex color sanitization and inline wrapping helpers for
 * Markdown (`<span style="color:#rrggbb">...</span>`) and LaTeX
 * (`\textcolor{#rrggbb}{...}`).
 *
 * Pure: no DOM, no Obsidian.
 */

import type { PrimarySourceKind } from "./document";

export const DEFAULT_FLOW_TEXT_COLORS: readonly string[] = [
  "#1a1a1a",
  "#4b5563",
  "#1d4ed8",
  "#0369a1",
  "#047857",
  "#b45309",
  "#dc2626",
  "#7c3aed",
];

const NAMED_FLOW_COLORS: Record<string, string> = {
  black: "#111827",
  gray: "#6b7280",
  grey: "#6b7280",
  red: "#dc2626",
  crimson: "#b91c1c",
  blue: "#2563eb",
  navy: "#1e3a8a",
  green: "#16a34a",
  emerald: "#047857",
  teal: "#0f766e",
  orange: "#ea580c",
  amber: "#b45309",
  purple: "#7c3aed",
  violet: "#7c3aed",
  magenta: "#db2777",
  pink: "#db2777",
  brown: "#92400e",
  white: "#ffffff",
};

/** Normalize `#rgb`, `#rrggbb`, or safe basic named color to `#rrggbb`, or `null`. */
export function sanitizeFlowColor(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed;
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(trimmed);
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`;
  return NAMED_FLOW_COLORS[trimmed] ?? null;
}

/**
 * Wrap `[start, end)` in `source` with inline color syntax for Markdown or
 * LaTeX. When `start === end` (collapsed caret), inserts an empty span/command
 * with selection placed inside so newly typed characters keep the chosen color.
 */
export function applyColorToFlowSource(
  kind: PrimarySourceKind,
  source: string,
  start: number,
  end: number,
  rawColor: string,
): { nextSource: string; nextStart: number; nextEnd: number } | null {
  const color = sanitizeFlowColor(rawColor);
  if (!color) return null;
  const lo = Math.max(0, Math.min(source.length, Math.min(start, end)));
  const hi = Math.max(lo, Math.min(source.length, Math.max(start, end)));
  const selected = source.slice(lo, hi);
  const open = kind === "latex" ? `\\textcolor{${color}}{` : `<span style="color:${color}">`;
  const close = kind === "latex" ? "}" : "</span>";
  const nextSource = source.slice(0, lo) + open + selected + close + source.slice(hi);
  const nextStart = lo + open.length;
  const nextEnd = nextStart + selected.length;
  return { nextSource, nextStart, nextEnd };
}
