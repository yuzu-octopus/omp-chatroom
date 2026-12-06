/**
 * Minimal theme support for the panel in the post-19.2 world.
 *
 * The factory hands us a real `ExtensionTheme`; when it is usable we paint
 * with it directly. Otherwise we fall back to the host's current theme via
 * `currentTheme()` (the sanctioned `theme/runtime` import), and last to a
 * small colour-less fallback that implements only what the panel calls:
 * `fg`, `bold`, and the `symbols` subset (`symbol`, `box`, `spinnerFrames`,
 * `ellipsis`).
 */
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

/** A theme with a working `fg` — the only member the panel requires. */
export function isUsableTheme(value: unknown): value is Theme {
  if (value === undefined || value === null || typeof value !== "object") return false;
  if (!("fg" in value)) return false;
  return typeof (value as { fg: unknown }).fg === "function";
}

function symbolsOf(theme: Theme): {
  symbol: (key: string) => string;
  box: {
    topLeft: string;
    topRight: string;
    bottomLeft: string;
    bottomRight: string;
    horizontal: string;
    vertical: string;
    teeDown: string;
    teeUp: string;
    teeLeft: string;
    teeRight: string;
    cross: string;
  };
  spinnerFrames: readonly string[];
  ellipsis: string;
} {
  const symbols = (theme as unknown as { symbols?: unknown }).symbols as
    | {
        symbol?: (key: string) => string;
        box?: Record<string, string>;
        spinnerFrames?: readonly string[];
        ellipsis?: string;
      }
    | undefined;
  const symbol = typeof symbols?.symbol === "function" ? symbols.symbol.bind(symbols) : () => "?";
  const box = symbols?.box;
  const pick = (name: string, fallback: string): string =>
    typeof box?.[name] === "string" ? (box[name] as string) : fallback;
  return {
    symbol,
    box: {
      topLeft: pick("topLeft", "+"),
      topRight: pick("topRight", "+"),
      bottomLeft: pick("bottomLeft", "+"),
      bottomRight: pick("bottomRight", "+"),
      horizontal: pick("horizontal", "-"),
      vertical: pick("vertical", "|"),
      teeDown: pick("teeDown", "+"),
      teeUp: pick("teeUp", "+"),
      teeLeft: pick("teeLeft", "+"),
      teeRight: pick("teeRight", "+"),
      cross: pick("cross", "+"),
    },
    spinnerFrames: Array.isArray(symbols?.spinnerFrames)
      ? symbols.spinnerFrames
      : ["|", "/", "-", "\\"],
    ellipsis: typeof symbols?.ellipsis === "string" ? (symbols.ellipsis as string) : "…",
  };
}

/**
 * A last-ditch theme implementing only what the panel calls. Colour-less by
 * design: every colour member answers with its text unchanged, and unknown
 * symbol keys resolve to `"?"` (never `undefined`, never a function source).
 */
export function uncolouredTheme(): Theme {
  const fg = (_color: string, text: string): string => text;
  const bold = (text: string): string => text;
  const box = {
    topLeft: "+",
    topRight: "+",
    bottomLeft: "+",
    bottomRight: "+",
    horizontal: "-",
    vertical: "|",
    teeDown: "+",
    teeUp: "+",
    teeLeft: "+",
    teeRight: "+",
    cross: "+",
  };
  const shim = {
    fg,
    bold,
    symbols: {
      preset: "ascii",
      box,
      sharp: { ...box },
      symbol: (_key: string): string => "?",
      icon: (_name: string): string => "",
      langIcon: (_lang: string | undefined): string => "",
      spinnerFrames: ["|", "/", "-", "\\"],
      activityFrames: ["-", "\\", "|", "/"],
      ellipsis: "…",
    },
  };
  return shim as unknown as Theme;
}

/** Symbol lookup that tolerates a half-built theme (never throws). */
export function themeSymbol(theme: Theme, key: string): string {
  try {
    return symbolsOf(theme).symbol(key) ?? "?";
  } catch {
    return "?";
  }
}

/**
 * The theme ladder, simplified: the injected theme when usable, else the
 * host's current theme when usable, else the colour-less fallback.
 */
export function resolveTheme(injected: unknown): Theme {
  if (isUsableTheme(injected)) return injected;
  try {
    const current = currentTheme();
    if (isUsableTheme(current)) return current;
  } catch {
    // A theme runtime that cannot answer degrades to the fallback below.
  }
  return uncolouredTheme();
}
