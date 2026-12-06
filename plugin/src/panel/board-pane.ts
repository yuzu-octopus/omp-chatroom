import { replaceTabs, spaces, truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { safeRoomText } from "../onboarding/escape";
import type { ClaimRow } from "../store/schema";
import { fitWidth } from "./chrome";

/** One table cell. Styling is applied after alignment so padding shares the cell style. */
export interface TableCell {
  readonly text: string;
  readonly style?: (text: string) => string;
}

/**
 * Explicit sizing and overflow policy for a table column. Overflow `truncate`
 * shrinks and cuts it with an ellipsis; lower-priority columns shrink first.
 */
export interface TableColumn {
  readonly width: number;
  readonly minWidth?: number;
  readonly align: "left" | "right";
  readonly overflow: "allow" | "truncate" | "wrap";
  readonly priority?: number;
  readonly style?: (text: string) => string;
}

/** A windowed layout renderer: visible slice at `(width, height)`. */
export type LayoutRenderer = (width: number, height?: number) => readonly string[];

export type BoardRow = ClaimRow & { state: "held" | "expired" | "released" }; // [invented] — §6.4 dimming

/**
 * The resource cell's natural width, measured for a ONE-cell arrow: "build/parser ⟵ build/schema"
 * is 27 cells, 30 with the "+N" count of the dependencies that did not fit.
 *
 * The arrow is the theme's own `nav.back`, so the cell's real width follows the user's symbol set
 * (the ascii set paints "<-", two cells) — see `boardColumns`.
 */
const RESOURCE_WIDTH = 30;

/**
 * The holder cell's desired width: 17 cells. A real holder id ("AdverseLocust", 12 cells) plus its
 * count ("+2 ", 3) is 15, and the cell is the first content column to shrink (priority 1), so a
 * little slack costs nothing while a wider id still gets its own cells at a wide pane.
 */
const HOLDER_WIDTH = 17;

/**
 * The holder cell's FLOOR: EIGHT cells — the waiter COUNT plus a readable stub of the holder
 * ("+2 Adve…").
 *
 * The count now LEADS the cell, so the host's tail truncation cannot take it: it is the part a
 * reader acts on (who is waiting), and the old trailing form ("AdverseLocust +2 waiting") lost it
 * at the ten-cell floor, which is where this column sits at every real pane width. The two cells
 * the floor gave up are the countdown's — see `COUNTDOWN_FLOOR`.
 */
const HOLDER_FLOOR = 8;

/**
 * The countdown cell's FLOOR: SIX cells — the widest string the host's own `formatDuration`
 * (`@oh-my-pi/pi-utils`, `pi-utils/src/format.ts:10`) emits for a lease the room can hold. The
 * host's wait card formats its remaining lease the same way.
 *
 * A lease is capped at one day (`CLAIM_TTL_MAX_MS`, `tools/room.ts:182`), so the remaining time is
 * at most "23h59m" — six cells; "59m59s" is the other six-cell case. The old raw-seconds form in a
 * four-cell floor rendered 1800 s as "180…" and 86400 s as "8640…": a long lease read about ten
 * times too small, which is exactly the misread the floor exists to prevent.
 *
 * The two cells the floor grew by come out of the holder cell's floor (10 → 8), whose count now
 * leads and so no longer needs the width that kept a tail count on screen.
 *
 * Where the ascii set's extra cells come from: the cursor column is two cells wide under ascii
 * ("->" against "➤") and the resource arrow is two cells wide too ("<-" against "⟵"). The arrow's
 * extra cell is already paid for — the resource column's natural width scales with it — and the
 * cursor's extra cell is paid for by the RESOURCE column, which is the last content column to
 * shrink (priority 3) and is already being cut at these widths.
 */
const COUNTDOWN_FLOOR = 6;

// --- local table model (the host's `components/table.ts` fit, inlined) --------

function singleLine(text: string): string {
  return replaceTabs(text).replace(/[\r\n]+/g, " ");
}

function finiteWidth(width: number, fallback = 0): number {
  return Number.isFinite(width) ? Math.max(0, Math.trunc(width)) : fallback;
}

/**
 * Fit column widths into `maxWidth`. Lower priorities give way first; within
 * one priority, `wrap` columns shrink before `truncate` columns, which shrink
 * rightmost first.
 */
function fitWidths(columns: readonly TableColumn[], maxWidth: number, gapWidth: number): number[] {
  const widths = columns.map((column) => finiteWidth(column.width));
  let overflow =
    widths.reduce((sum, width) => sum + width, 0) +
    Math.max(0, columns.length - 1) * gapWidth -
    maxWidth;
  if (overflow <= 0) return widths;

  const minimums = columns.map((column, index) =>
    Math.min(widths[index]!, finiteWidth(column.minWidth ?? 1)),
  );
  const priorities = [...new Set(columns.map((column) => column.priority ?? 0))].sort(
    (a, b) => a - b,
  );
  for (const priority of priorities) {
    if (overflow <= 0) break;
    const ranked = columns.flatMap((column, index) =>
      (column.priority ?? 0) === priority ? [index] : [],
    );
    const wrapping = ranked.filter((index) => columns[index]!.overflow === "wrap");
    overflow = shrinkEvenly(widths, minimums, wrapping, overflow);
    for (const index of ranked
      .filter((index) => columns[index]!.overflow === "truncate")
      .reverse()) {
      if (overflow <= 0) break;
      const shrink = Math.min(overflow, widths[index]! - minimums[index]!);
      widths[index] = widths[index]! - shrink;
      overflow -= shrink;
    }
  }
  return widths;
}

/** Shrink the widest of `indices` first, level by level. Returns the overflow left over. */
function shrinkEvenly(
  widths: number[],
  minimums: readonly number[],
  indices: readonly number[],
  overflow: number,
): number {
  while (overflow > 0) {
    const open = indices.filter((index) => widths[index]! > minimums[index]!);
    if (open.length === 0) break;
    const top = Math.max(...open.map((index) => widths[index]!));
    const widest = open.filter((index) => widths[index] === top);
    const level = Math.max(
      ...open.map((index) => widths[index]!).filter((width) => width < top),
      ...widest.map((index) => minimums[index]!),
    );
    const step = Math.min(top - level, Math.ceil(overflow / widest.length));
    for (const index of widest.reverse()) {
      const cut = Math.min(step, overflow);
      widths[index] = widths[index]! - cut;
      overflow -= cut;
      if (overflow <= 0) break;
    }
  }
  return overflow;
}

/** One line of `cell` padded to `width`; text wider than a non-`allow` column is truncated. */
function alignCell(text: string, cell: TableCell, column: TableColumn, width: number): string {
  const visible = visibleWidth(text);
  const fitted = visible > width && column.overflow !== "allow" ? truncate(text, width) : text;
  const fittedWidth = visibleWidth(fitted);
  const padding = spaces(Math.max(0, width - fittedWidth));
  const aligned = column.align === "right" ? `${padding}${fitted}` : `${fitted}${padding}`;
  const style = cell.style ?? column.style;
  return style ? style(aligned) : aligned;
}

/** Render one ANSI-aware fixed-column row. */
export function renderTableRow(
  cells: readonly TableCell[],
  columns: readonly TableColumn[],
  maxWidth?: number,
): string {
  const count = Math.min(cells.length, columns.length);
  if (count === 0) return singleLine("");
  const active = columns.slice(0, count);
  const gap = " ";
  const gapWidth = visibleWidth(gap);
  const widthBudget = maxWidth === undefined ? Number.MAX_SAFE_INTEGER : finiteWidth(maxWidth);
  const widths = fitWidths(active, widthBudget, gapWidth);
  return cells
    .slice(0, count)
    .map((cell, index) => alignCell(singleLine(cell.text), cell, active[index]!, widths[index]!))
    .join(gap);
}

/** A viewport over variable-height items. */
export interface MenuWindow {
  startIndex: number;
  endIndex: number;
  rowOffset: number;
  totalRows: number;
}

/**
 * Pick a contiguous window over variable-height items whose visual rows fit
 * `rowBudget`, centered around `selectedIndex`. A selected item taller than
 * the budget is retained and clipped by the renderer.
 */
export function getMenuWindow(
  rowCounts: readonly number[],
  selectedIndex: number,
  rowBudget: number,
): MenuWindow {
  let totalRows = 0;
  for (const count of rowCounts) totalRows += Math.max(0, count);
  if (rowCounts.length === 0) return { startIndex: 0, endIndex: 0, rowOffset: 0, totalRows };

  const budget = Math.max(1, Math.trunc(rowBudget));
  const selected = Math.max(0, Math.min(Math.trunc(selectedIndex), rowCounts.length - 1));
  const selectedRows = Math.max(0, rowCounts[selected] ?? 0);

  const targetRowsBeforeSelection = Math.floor(
    Math.max(0, budget - Math.min(selectedRows, budget)) / 2,
  );
  let startIndex = selected;
  let rowsBeforeSelection = 0;
  while (startIndex > 0) {
    const cost = Math.max(0, rowCounts[startIndex - 1] ?? 0);
    if (rowsBeforeSelection + cost > targetRowsBeforeSelection) break;
    startIndex--;
    rowsBeforeSelection += cost;
  }
  let used = rowsBeforeSelection + selectedRows;

  let endIndex = selected + 1;
  while (endIndex < rowCounts.length) {
    const cost = Math.max(0, rowCounts[endIndex] ?? 0);
    if (used + cost > budget) break;
    used += cost;
    endIndex++;
  }
  while (startIndex > 0) {
    const cost = Math.max(0, rowCounts[startIndex - 1] ?? 0);
    if (used + cost > budget) break;
    startIndex--;
    used += cost;
  }

  let rowOffset = 0;
  for (let index = 0; index < startIndex; index++) rowOffset += Math.max(0, rowCounts[index] ?? 0);
  return { startIndex, endIndex, rowOffset, totalRows };
}

/**
 * §6.4 — `cursor · resource · holder · TTL · state`, for a THEME: the widths follow the GLYPHS the
 * theme paints.
 *
 * The table model treats a declared `width` as the column's DESIRED width and shrinks columns in
 * `priority` order — lowest priority number first — down to `minWidth`, never growing them.
 *
 * The selection cursor gets its OWN column. Its WIDTH cannot be a constant: the cursor glyph is
 * the theme's own `nav.selected`, and the user's symbol set decides how wide that is (unicode
 * "▸" is one cell, ascii "->" is two). A fixed one-cell column made the host truncate the ascii
 * marker to its own ellipsis ("…"). The column is as wide as the glyph, measured with
 * `visibleWidth`.
 *
 * The RESOURCE column follows the theme's arrow for the same reason.
 */
export function boardColumns(theme: Theme): readonly TableColumn[] {
  const cursorWidth = Math.max(1, visibleWidth(theme.symbols.symbol("nav.selected")));
  // The arrow's extra cells are the resource cell's extra cells: the content grew by exactly that
  // much, and a narrower resource column would push the "+N" count off the end.
  const resourceWidth =
    RESOURCE_WIDTH + Math.max(0, visibleWidth(theme.symbols.symbol("nav.back")) - 1);
  return [
    { width: cursorWidth, minWidth: cursorWidth, align: "left", overflow: "truncate", priority: 4 },
    // The resource cell carries the resource AND what it waits on (R9). It shrinks LAST of the
    // content columns (priority 3): the dependency is the first thing a reader looks for, and it
    // is the newest thing on the board.
    { width: resourceWidth, minWidth: 12, align: "left", overflow: "truncate", priority: 3 },
    // The holder cell carries the waiter count and the holder. The count LEADS, so the floor keeps
    // it plus a stub of the name; a trailing count would be the first thing truncation ate.
    {
      width: HOLDER_WIDTH,
      minWidth: HOLDER_FLOOR,
      align: "left",
      overflow: "truncate",
      priority: 1,
    },
    // The countdown goes first (priority 0) — but it stops at six cells, the widest string the
    // host's duration formatter emits for a lease the room can hold ("23h59m"/"59m59s"). Below
    // that the TONE carries the urgency (warning under 25% remaining, error once expired), and the
    // number would be a lie rather than a loss.
    { width: 6, minWidth: COUNTDOWN_FLOOR, align: "right", overflow: "truncate", priority: 0 },
    // The state word is never chopped: "expired" is 7 cells, "released" is 8.
    { width: 8, minWidth: 8, align: "left", overflow: "truncate", priority: 2 },
  ];
}

/** §6.4 — "expired/released rows move to the bottom dimmed rather than vanishing mid-frame". */
const STATE_RANK: Record<BoardRow["state"], number> = { held: 0, expired: 1, released: 2 };

const STATE_TONE: Record<BoardRow["state"], "success" | "warning" | "muted"> = {
  held: "success",
  expired: "warning",
  released: "muted",
};

function ttlCell(
  row: BoardRow,
  now: number,
  theme: Theme,
): { text: string; tone: "muted" | "warning" | "error" } {
  // The "no countdown" placeholder is the theme's own dash, not a hardcoded em
  // dash: on an ASCII terminal the em dash is a glyph the user's symbol set does not carry.
  // An ended claim has no countdown.
  if (row.state !== "held") return { text: theme.symbols.symbol("format.dash"), tone: "muted" };
  const leftMs = row.expiresAt - now;
  if (leftMs <= 0) return { text: theme.symbols.symbol("format.dash"), tone: "error" };
  const remaining = leftMs / Math.max(1, row.ttlMs);
  return {
    // The host's own duration formatter. Raw seconds rendered 1800 s as "180…" and 86400 s as
    // "8640…" — the ten-times-too-small misread the floor prevents.
    text: formatDuration(leftMs),
    tone: remaining < 0.25 ? "warning" : "muted", // §6.4 — escalate under 25% remaining
  };
}

/**
 * The holder cell: the waiter COUNT leads, so the host's tail truncation cannot take it.
 *
 * The old form put the count at the end ("AdverseLocust +2 waiting"), and this column sits at its
 * floor at every real pane width, so a real agent name lost the "+2".
 */
function holderText(row: BoardRow): string {
  return row.waiting.length > 0 ? `+${row.waiting.length} ${row.holder}` : row.holder;
}

/**
 * R9 — what the claim is waiting on, in the resource cell: `build/parser ⟵ build/schema`.
 *
 * The arrow is the theme's own `nav.back`. Only the first dependency fits the column; the rest
 * are counted.
 */
function resourceText(row: BoardRow, theme: Theme): string {
  const name = safeRoomText(row.resource);
  if (row.dependsOn.length === 0) return name;
  const first = safeRoomText(row.dependsOn[0]!);
  const more = row.dependsOn.length > 1 ? ` +${row.dependsOn.length - 1}` : "";
  return `${name} ${theme.symbols.symbol("nav.back")} ${first}${more}`;
}

/**
 * §6.4 — the display order: `held` first, finished rows last.
 *
 * Exported because the panel's ACTIONS must address the row the user SEES.
 */
export function sortBoardRows(rows: readonly BoardRow[]): BoardRow[] {
  return [...rows].sort((a, b) => STATE_RANK[a.state] - STATE_RANK[b.state]);
}

/**
 * §6.4 — the pure projection: claim rows → exactly `width`-cell strings, one per row, `held` first
 * and finished rows last. No TUI required.
 *
 * `selected` marks the row the panel's actions will act on (the visible cursor).
 */
export function projectClaims(
  rows: readonly BoardRow[],
  width: number,
  theme: Theme,
  now = Date.now(),
  selected = -1,
): string[] {
  if (rows.length === 0) return [fitWidth(theme.fg("dim", "no claims"), width)];
  const ordered = sortBoardRows(rows);
  // The columns are computed ONCE per projection: the cursor column's width depends on the
  // theme's glyph, and rebuilding the array per row would cost an allocation per claim per frame.
  const columns = boardColumns(theme);
  const out: string[] = [];
  for (const [index, row] of ordered.entries()) {
    const dim = row.state !== "held";
    const ttl = ttlCell(row, now, theme);
    const marked = index === selected;
    const cells: TableCell[] = [
      {
        // The cursor marker: the row `r`/`o` will act on is the row the user can see. The glyph is
        // the THEME's own "selected" symbol — the house rule is that every row element comes from
        // the theme. It has its own column so its accent tone is not overwritten by dimming.
        text: marked ? theme.symbols.symbol("nav.selected") : "",
        style: (text) => theme.fg("accent", text),
      },
      {
        text: resourceText(row, theme),
        style: dim ? (text) => theme.fg("muted", text) : undefined,
      },
      {
        text: safeRoomText(holderText(row)),
        style: (text) =>
          theme.fg(row.waiting.length > 0 ? "warning" : dim ? "muted" : "text", text),
      },
      { text: ttl.text, style: (text) => theme.fg(ttl.tone, text) },
      { text: row.state, style: (text) => theme.fg(STATE_TONE[row.state], text) },
    ];
    out.push(fitWidth(renderTableRow(cells, columns, width), width));
  }
  return out;
}

/**
 * §6.4 — a windowed layout renderer: only the visible slice is rendered, never all rows.
 *
 * The window CONTAINS the selected item. The board used to render every row and cut the slice
 * from the top, so `j` could move the cursor below the fold and the marker vanished.
 */
export function createBoardPane(
  getRows: () => readonly BoardRow[],
  width: number,
  theme: Theme,
  getSelected: () => number = () => -1,
): LayoutRenderer {
  return (paneWidth: number, height?: number): readonly string[] => {
    const rows = getRows();
    const size = Math.max(0, height ?? rows.length);
    if (size === 0) return [];
    const ordered = sortBoardRows(rows);
    const selected = getSelected();
    const viewport = getMenuWindow(
      ordered.map(() => 1),
      Math.max(0, selected),
      size,
    );
    const slice = ordered.slice(viewport.startIndex, viewport.endIndex);
    return projectClaims(
      slice,
      paneWidth > 0 ? paneWidth : width,
      theme,
      Date.now(),
      selected - viewport.startIndex,
    );
  };
}
