import type { ExtensionRows } from "@oh-my-pi/pi-coding-agent";
import { spaces } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";

/**
 * Vendored copy of the old host's `pi-tui/src/render/status-line.ts`, kept byte-identical.
 * The host removed that module in 19.x, so the cards carry the exact behaviour: CR/LF runs in
 * caller-supplied header fragments flatten to one space (tabs are left alone — renderers that
 * need tab-safe text run `replaceTabs()` themselves); `iconOverride` wins verbatim over the
 * `icon` enum path; the title paints in `titleColor ?? "accent"`; the description appends as
 * `: muted(...)`; the badge wraps in the theme's own bracket pair; meta rows join on the
 * theme's dot and paint dim, dropping blank entries.
 */

export type StatusIcon =
  | "success"
  | "done"
  | "error"
  | "warning"
  | "info"
  | "pending"
  | "running"
  | "aborted";

export interface StatusLineOptions {
  icon?: StatusIcon;
  /** Pre-rendered glyph that replaces the status icon. Takes precedence over `icon`. */
  iconOverride?: string;
  spinnerFrame?: number;
  title: string;
  titleColor?: string;
  description?: string;
  badge?: { label: string; color: string };
  meta?: string[];
}

function flattenForHeader(text: string): string {
  return text.replace(/\r\n?|\n/g, " ");
}

export function formatStatusIcon(status: StatusIcon, theme: Theme, spinnerFrame?: number): string {
  switch (status) {
    case "success":
    case "done":
      return theme.fg("success", theme.symbols.symbol("status.success"));
    case "error":
      return theme.fg("error", theme.symbols.symbol("status.error"));
    case "warning":
      return theme.fg("warning", theme.symbols.symbol("status.warning"));
    case "info":
      return theme.fg("accent", theme.symbols.symbol("status.info"));
    case "pending":
      return theme.fg("muted", theme.symbols.symbol("status.pending"));
    case "running":
      if (spinnerFrame !== undefined) {
        const frames = theme.symbols.spinnerFrames;
        return frames[spinnerFrame % frames.length];
      }
      return theme.fg("accent", theme.symbols.symbol("status.running"));
    case "aborted":
      return theme.fg("error", theme.symbols.symbol("status.aborted"));
  }
}

export function renderStatusLine(options: StatusLineOptions, theme: Theme): string {
  const icon =
    options.iconOverride ??
    (options.icon ? formatStatusIcon(options.icon, theme, options.spinnerFrame) : "");
  const titleColor = options.titleColor ?? "accent";
  const title = theme.fg(titleColor, flattenForHeader(options.title));
  let line = icon ? `${icon} ${title}` : title;

  if (options.description) {
    line += `: ${theme.fg("muted", flattenForHeader(options.description))}`;
  }

  if (options.badge) {
    const { label, color } = options.badge;
    line += ` ${theme.fg(color, `${theme.symbols.symbol("format.bracketLeft")}${flattenForHeader(label)}${theme.symbols.symbol("format.bracketRight")}`)}`;
  }

  const meta = options.meta?.map(flattenForHeader).filter((value) => value.trim().length > 0) ?? [];
  if (meta.length > 0) {
    line += ` ${theme.fg("dim", meta.join(theme.symbols.symbol("sep.dot")))}`;
  }

  return line;
}

/**
 * Vendored copy of the old host's `createCachedComponent` cache semantics
 * (`pi-tui/src/render/render-utils.ts`): memo on (width, expanded); the compute callback
 * receives the inner width (`max(1, width - paddingX * 2)`); finished rows are padded with
 * `paddingX` spaces on each side. Returns an ExtensionRows object.
 */
export function cachedRows(
  getExpanded: () => boolean,
  compute: (width: number, expanded: boolean) => string[],
  paddingX = 0,
): ExtensionRows {
  let cached: { width: number; expanded: boolean; rows: readonly string[] } | undefined;
  return {
    render(width: number): readonly string[] {
      const expanded = getExpanded();
      if (cached !== undefined && cached.width === width && cached.expanded === expanded)
        return cached.rows;
      const innerWidth = Math.max(1, width - paddingX * 2);
      const lines = compute(innerWidth, expanded);
      const pad = paddingX === 0 ? "" : spaces(paddingX);
      const rows = paddingX === 0 ? lines : lines.map((line) => `${pad}${line}${pad}`);
      cached = { width, expanded, rows };
      return rows;
    },
  };
}
