import { spaces, truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";

/**
 * Pad or truncate to exactly `width` visible cells. The frame helpers
 * under-fill a row when their inset budget collapses (a tiny terminal) and
 * over-fill it when the box glyphs alone exceed `width`, so every frame row
 * passes through here.
 */
export function fitWidth(text: string, width: number): string {
  if (width <= 0) return "";
  const visible = visibleWidth(text);
  if (visible === width) return text;
  if (visible < width) return text + spaces(width - visible);
  const cut = truncate(text, width);
  const cutWidth = visibleWidth(cut);
  return cutWidth < width ? cut + spaces(width - cutWidth) : cut;
}

/**
 * Width guard for a frame row. Above 4 cells the row goes through `fitWidth`
 * (pad short rows, truncate long ones); at 4 or fewer cells the row is
 * hard-truncated with no ellipsis — there is no room for one.
 */
function frameGuard(text: string, width: number): string {
  if (width <= 0) return "";
  if (width <= 4) return truncate(text, width, "");
  return fitWidth(text, width);
}

type FrameTheme = Theme & { bold?: (text: string) => string };

function boldOf(theme: FrameTheme, text: string): string {
  if (typeof theme.bold === "function") return theme.bold(text);
  return `\x1b[1m${text}\x1b[22m`;
}

function paint(theme: FrameTheme, text: string, color = "border"): string {
  return theme.fg(color, text);
}

function boxOf(theme: FrameTheme): Theme["symbols"]["box"] {
  const raw = theme.symbols.box as unknown as Partial<Record<string, unknown>>;
  const pick = (name: string, fallback: string): string =>
    typeof raw[name] === "string" ? (raw[name] as string) : fallback;
  return {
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
  };
}

/** Top border with an optional title inset into the rule. */
export function topBorder(width: number, title: string, theme: FrameTheme): string {
  const box = boxOf(theme);
  const inner = Math.max(0, width - 2);
  if (!title) return paint(theme, box.topLeft + box.horizontal.repeat(inner) + box.topRight);
  const shown = truncate(` ${title} `, Math.max(0, inner - 2));
  const fillWidth = Math.max(0, inner - 1 - visibleWidth(shown));
  return (
    paint(theme, box.topLeft + box.horizontal) +
    boldOf(theme, theme.fg("accent", shown)) +
    paint(theme, box.horizontal.repeat(fillWidth) + box.topRight)
  );
}

/** A horizontal rule with left/right tees, splitting overlay sections. */
export function divider(width: number, theme: FrameTheme): string {
  const box = boxOf(theme);
  return paint(theme, box.teeRight + box.horizontal.repeat(Math.max(0, width - 2)) + box.teeLeft);
}

export function bottomBorder(width: number, theme: FrameTheme): string {
  const box = boxOf(theme);
  return paint(
    theme,
    box.bottomLeft + box.horizontal.repeat(Math.max(0, width - 2)) + box.bottomRight,
  );
}

/** Wrap pre-styled content in vertical borders with single-column insets. */
export function row(content: string, width: number, theme: FrameTheme): string {
  const box = boxOf(theme);
  return `${paint(theme, box.vertical)} ${width > 4 ? fitWidth(content, width - 4) : ""} ${paint(theme, box.vertical)}`;
}

/**
 * Column index (0-based) of the inner divider for a two-column layout whose
 * sidebar content area is `sidebarWidth` columns wide. The layout is
 * `│ sidebar │ body │` with a single-column inset on every side, so the
 * divider vertical sits at `sidebarWidth + 3`.
 */
function splitDividerCol(sidebarWidth: number): number {
  return sidebarWidth + 3;
}

/** Top border carrying the title, split by a `┬` over the column divider. */
export function topBorderSplit(
  width: number,
  title: string,
  sidebarWidth: number,
  theme: FrameTheme,
): string {
  const box = boxOf(theme);
  const dividerCol = splitDividerCol(sidebarWidth);
  const leftLen = Math.max(0, dividerCol - 1);
  const rightLen = Math.max(0, width - 2 - dividerCol);
  let left: string;
  if (!title) {
    left = paint(theme, box.topLeft + box.horizontal.repeat(leftLen));
  } else {
    const shown = truncate(` ${title} `, Math.max(0, leftLen - 1));
    const fillWidth = Math.max(0, leftLen - 1 - visibleWidth(shown));
    left =
      paint(theme, box.topLeft + box.horizontal) +
      boldOf(theme, theme.fg("accent", shown)) +
      paint(theme, box.horizontal.repeat(fillWidth));
  }
  return left + paint(theme, box.teeDown + box.horizontal.repeat(rightLen) + box.topRight);
}

/** Section rule that closes the sidebar column with a `┴` over the divider. */
export function dividerSplit(width: number, sidebarWidth: number, theme: FrameTheme): string {
  const box = boxOf(theme);
  const dividerCol = splitDividerCol(sidebarWidth);
  const leftLen = Math.max(0, dividerCol - 1);
  const rightLen = Math.max(0, width - 2 - dividerCol);
  return paint(
    theme,
    box.teeRight +
      box.horizontal.repeat(leftLen) +
      box.teeUp +
      box.horizontal.repeat(rightLen) +
      box.teeLeft,
  );
}

/**
 * Frame top border. `chatWidth` is the chat pane's content width; the `┬`
 * sits over the split's divider (which is `chatWidth + 1` columns in, after
 * the leading `│`). A non-positive `chatWidth` means the split is collapsed,
 * so the title takes the whole rule (§6.2 narrow fallback).
 */
export function frameTopRow(
  width: number,
  title: string,
  chatWidth: number,
  theme: FrameTheme,
): string {
  return frameGuard(
    chatWidth > 2
      ? topBorderSplit(width, title, chatWidth - 2, theme)
      : topBorder(width, title, theme),
    width,
  );
}

/** Section rule closing the pane area; split under the divider, full-width when collapsed. */
export function frameDividerRow(width: number, chatWidth: number, theme: FrameTheme): string {
  return frameGuard(
    chatWidth > 2 ? dividerSplit(width, chatWidth - 2, theme) : divider(width, theme),
    width,
  );
}

export function frameBottomRow(width: number, theme: FrameTheme): string {
  return frameGuard(bottomBorder(width, theme), width);
}

/** One bordered hint row (`│ esc close · j/k move │`) carrying the key map (§6.6). */
export function frameHintRow(width: number, hints: readonly string[], theme: FrameTheme): string {
  return frameGuard(
    row(
      hints.map((hint) => theme.fg("dim", hint)).join(theme.symbols.symbol("sep.dot")),
      width,
      theme,
    ),
    width,
  );
}
