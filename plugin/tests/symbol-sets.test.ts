/**
 * The plugin paints the USER's glyphs, not its own.
 *
 * The host ships three symbol sets (`pi-tui/src/theme/symbols.ts`: `unicode`, `nerd`, `ascii`) and
 * the active theme publishes the one the user chose; `theme.symbols.symbol(key)` resolves it. The
 * plugin reads every glyph it paints from that theme — the cards' icons, the panel's tier badge,
 * the board's cursor and resource arrow — and its fallback theme never emits `undefined`.
 *
 * Until now the suite only ever ran under the unicode preset, so a regression that only shows
 * under ascii (the widest, most multi-cell set) would have shipped green. This file loads the
 * host's own theme under each preset with `loadThemeSync` and asserts that the plugin's rendering
 * follows it — against the HOST's values, never against a literal glyph, so the next symbol set
 * the host adds is covered by the same assertions. No process-global switch: each theme is a
 * value, so there is nothing to restore in `afterAll`.
 */
import { expect, test } from "bun:test";
import type { ToolRenderResultOptions } from "@oh-my-pi/pi-coding-agent";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { renderMessageCard } from "../src/cards/message-cards";
import { renderRoomCall, renderWaitCall } from "../src/cards/tool-cards";
import { type BoardRow, boardColumns, projectClaims } from "../src/panel/board-pane";
import { type ChatRow, renderChatRows } from "../src/panel/chat-pane";
import { uncolouredTheme } from "../src/panel/host-theme";
import type { RoomRecord } from "../src/store/schema";

// --- fixtures -------------------------------------------------------------

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI needs ESC
const ANSI = /\[[0-9;]*m/g;

/**
 * The host's own TRUNCATION marker — derived from the host's own truncation, never a literal: the
 * host paints this where a cell had to be cut, so a cursor cell that shows it was truncated.
 */
const HOST_ELLIPSIS = truncate("abcdefgh", 3).slice(-1);

/** A regex-safe literal for a theme glyph ("[!!]" is a character class, "->" a quantifier). */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The rendered rows, ANSI-free. */
function plain(rows: readonly string[]): string[] {
  return rows.map((row) => row.replace(ANSI, ""));
}

/** One chat row of the given tier. */
function chatRow(tier: ChatRow["tier"]): ChatRow {
  return {
    seq: 1,
    ts: 1_000_000,
    tier,
    author: "AgentA",
    topic: "build",
    body: "hi",
    mention: false,
    unread: false,
    threadDepth: 0,
  };
}

/** One board row, waiting on a dependency (so the resource arrow is painted). */
function boardRow(now: number): BoardRow {
  return {
    resource: "build/parser",
    holder: "AgentA",
    ttlMs: 60_000,
    expiresAt: now + 60_000,
    acquiredAt: now,
    waiting: [],
    dependsOn: ["build/schema"],
    state: "held",
  };
}

const MESSAGE_RECORD: RoomRecord = {
  v: 1,
  seq: 1,
  ts: 1_000_000,
  kind: "msg",
  id: "m1",
  from: "agent-1",
  topic: "build",
  body: "hi",
};

const MESSAGE = {
  role: "custom",
  customType: "room:message",
  content: "hi",
  display: true,
  details: MESSAGE_RECORD,
  timestamp: 1_000_000,
} as unknown as Parameters<typeof renderMessageCard>[0];

/**
 * The host's OWN values for a symbol preset.
 *
 * Every assertion below is made against these, never against a glyph literal: the set is the
 * user's choice, and a literal would make this file fail for the next set the host adds.
 */
interface HostGlyphs {
  theme: Theme;
  info: string;
  pending: string;
  error: string;
  warning: string;
  irc: string;
  selected: string;
  back: string;
}

type SymbolPresetName = "unicode" | "nerd" | "ascii";

/** The host's own theme under a symbol preset, and its values for it. */
function hostGlyphs(preset: SymbolPresetName): HostGlyphs {
  const theme = loadThemeSync("dark", { symbolPreset: preset });
  const symbol = theme.symbols.symbol.bind(theme.symbols);
  return {
    theme,
    info: symbol("status.info"),
    pending: symbol("status.pending"),
    error: symbol("status.error"),
    warning: symbol("status.warning"),
    irc: symbol("tool.irc"),
    selected: symbol("nav.selected"),
    back: symbol("nav.back"),
  };
}

// --- 1. the cards follow the host's set -----------------------------------

test("the tool cards' icons follow the host's active symbol set", () => {
  const unicode = hostGlyphs("unicode");
  const ascii = hostGlyphs("ascii");

  // The room card's icon is the host's `status.info`; the wait card's is `status.pending`.
  const options = {} as ToolRenderResultOptions;
  const room = plain(renderRoomCall({ op: "join" }, options, ascii.theme).render(80));
  const wait = plain(renderWaitCall({ timeout: 1000 }, options, ascii.theme).render(80));
  expect(room[0]).toStartWith(`${ascii.info} Room`);
  expect(wait[0]).toStartWith(`${ascii.pending} Wait`);

  // And they are the ASCII set's glyphs, not the unicode set's: the plugin follows the HOST's
  // choice, it does not carry its own.
  expect(ascii.info).not.toBe(unicode.info);
  expect(ascii.pending).not.toBe(unicode.pending);
  expect(room[0]).not.toContain(unicode.info);
  expect(wait[0]).not.toContain(unicode.pending);
});

test("the message card's envelope follows the host's active symbol set", () => {
  const unicode = hostGlyphs("unicode");
  const ascii = hostGlyphs("ascii");

  const rows = plain(renderMessageCard(MESSAGE, { expanded: false }, ascii.theme).render(120));
  expect(rows[0]).toContain(`${ascii.irc} room`);
  expect(ascii.irc).not.toBe(unicode.irc);
  expect(rows[0]).not.toContain(unicode.irc);
});

// --- 2. the panel follows the host's set ----------------------------------

test("the chat row's tier badge is the host's own status glyph", () => {
  const unicode = hostGlyphs("unicode");
  const ascii = hostGlyphs("ascii");

  // The badge sits directly in front of the row's clock, so the assertion is about the badge
  // ITSELF: an ascii `[!!]` CONTAINS an ascii `[!]`, so a containment check alone cannot tell the
  // two tiers apart.
  const t0 = plain(renderChatRows([chatRow("T0")], 80, ascii.theme))[0]!;
  const t1 = plain(renderChatRows([chatRow("T1")], 80, ascii.theme))[0]!;
  const t2 = plain(renderChatRows([chatRow("T2")], 80, ascii.theme))[0]!;

  expect(t0).toMatch(new RegExp(`${escapeRegExp(ascii.error)} \\d{2}:\\d{2}:\\d{2}`));
  expect(t1).toMatch(new RegExp(`${escapeRegExp(ascii.warning)} \\d{2}:\\d{2}:\\d{2}`));
  expect(t2).toMatch(new RegExp(`${escapeRegExp(ascii.info)} \\d{2}:\\d{2}:\\d{2}`));

  // The same row under the unicode set carries the unicode glyph — the badge is the theme's, not
  // a literal that happens to look right under one preset.
  const u0 = plain(renderChatRows([chatRow("T0")], 80, unicode.theme))[0]!;
  expect(u0).toMatch(new RegExp(`${escapeRegExp(unicode.error)} \\d{2}:\\d{2}:\\d{2}`));
  expect(u0).not.toMatch(new RegExp(`${escapeRegExp(ascii.error)} \\d{2}:\\d{2}:\\d{2}`));
});

test("the board's cursor is the host's own glyph, and is not truncated to an ellipsis", () => {
  const ascii = hostGlyphs("ascii");
  const now = Date.now();

  // The ascii set's cursor is TWO cells wide ("->"). A one-cell cursor column made the host cut
  // it to its own ellipsis, so the cursor became indistinguishable from a chopped cell.
  expect(visibleWidth(ascii.selected)).toBeGreaterThan(1);
  expect(boardColumns(ascii.theme)[0]!.width).toBe(visibleWidth(ascii.selected));
  expect(boardColumns(ascii.theme)[0]!.minWidth).toBe(visibleWidth(ascii.selected));

  const row = plain(projectClaims([boardRow(now)], 120, ascii.theme, now, 0))[0]!;
  expect(row).toStartWith(ascii.selected);
  expect(row).not.toContain(HOST_ELLIPSIS);
  expect(visibleWidth(row)).toBe(120);
});

test("the board's resource arrow is the host's own glyph", () => {
  const unicode = hostGlyphs("unicode");
  const ascii = hostGlyphs("ascii");
  const now = Date.now();

  const row = plain(projectClaims([boardRow(now)], 120, ascii.theme, now, 0))[0]!;
  expect(row).toContain(`build/parser ${ascii.back} build/schema`);
  expect(ascii.back).not.toBe(unicode.back);
  expect(row).not.toContain(unicode.back);
});

// --- 3. the fallback theme never breaks rendering --------------------------

test("the fallback theme's lookup never returns undefined and its frame is ascii", () => {
  // The fallback is colour-less by design: every colour member is a passthrough and every
  // unknown symbol key resolves to "?" — never undefined, never a function source. Its frame is
  // the plain ascii box, so a panel painted with it is always rectangular.
  const fallback = uncolouredTheme();
  const symbol = fallback.symbols.symbol.bind(fallback.symbols);
  for (const key of [
    "status.info",
    "status.pending",
    "status.error",
    "status.warning",
    "tool.irc",
    "nav.selected",
    "nav.back",
    "sep.dot",
    "md.quoteBorder",
    "format.bracketLeft",
    "no.such.key",
  ]) {
    expect(typeof symbol(key), `${key}`).toBe("string");
  }
  expect(fallback.symbols.box.vertical).toBe("|");
  expect(fallback.symbols.box.horizontal).toBe("-");
  expect(fallback.fg("accent", "AgentA")).toBe("AgentA");
});

// --- 4. the width budgets hold under every set ----------------------------

test("the panel's rows are exactly `width` cells under the nerd set's private-use glyphs", () => {
  const nerd = hostGlyphs("nerd");
  const now = Date.now();

  for (const row of renderChatRows([chatRow("T0")], 60, nerd.theme, 0)) {
    expect(visibleWidth(row)).toBe(60);
  }
  for (const row of projectClaims([boardRow(now)], 100, nerd.theme, now, 0)) {
    expect(visibleWidth(row)).toBe(100);
  }

  // The cursor column is still as wide as the cursor glyph, whatever that glyph is.
  expect(boardColumns(nerd.theme)[0]!.width).toBe(visibleWidth(nerd.selected));
});
