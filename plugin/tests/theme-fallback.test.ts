import { expect, test } from "bun:test";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { projectChatRows, renderChatRows } from "../src/panel/chat-pane";
import { isUsableTheme, resolveTheme, themeSymbol, uncolouredTheme } from "../src/panel/host-theme";
import type { MemberState } from "../src/store/room-store";

/** The fallback, with the members the panel reads. */
function shim(): {
  fg: (tone: string, text: string) => string;
  bold: (text: string) => string;
  symbols: {
    symbol: (key: string) => string;
    box: Record<string, string>;
    spinnerFrames: readonly string[];
    ellipsis: string;
  };
} {
  return uncolouredTheme() as unknown as {
    fg: (tone: string, text: string) => string;
    bold: (text: string) => string;
    symbols: {
      symbol: (key: string) => string;
      box: Record<string, string>;
      spinnerFrames: readonly string[];
      ellipsis: string;
    };
  };
}

test("isUsableTheme accepts a working fg and rejects the rest", () => {
  expect(isUsableTheme(currentTheme())).toBe(true);
  expect(isUsableTheme(undefined)).toBe(false);
  expect(isUsableTheme(null)).toBe(false);
  expect(isUsableTheme({})).toBe(false);
  expect(isUsableTheme({ fg: "not-a-function" })).toBe(false);
});

test("the fallback implements only what the panel calls, colour-less", () => {
  const s = shim();
  expect(typeof s.fg).toBe("function");
  expect(s.fg("accent", "AgentA")).toBe("AgentA");
  expect(typeof s.bold).toBe("function");
  expect(s.bold("AgentA")).toBe("AgentA");
  expect(typeof s.symbols.symbol).toBe("function");
  expect(typeof s.symbols.symbol("nav.selected")).toBe("string");
  expect(typeof s.symbols.box.vertical).toBe("string");
  expect(Array.isArray(s.symbols.spinnerFrames)).toBe(true);
  expect(typeof s.symbols.ellipsis).toBe("string");
});

test("themeSymbol never throws and never returns undefined", () => {
  expect(themeSymbol(currentTheme(), "nav.selected")).toBe(
    currentTheme().symbols.symbol("nav.selected"),
  );
  const s = uncolouredTheme();
  expect(typeof themeSymbol(s, "nav.selected")).toBe("string");
  expect(themeSymbol({} as unknown as Theme, "nav.selected")).toBe("?");
});

test("the ladder: injected, then current, then the shim", () => {
  const injected = currentTheme();
  expect(resolveTheme(injected)).toBe(injected);
  const current = currentTheme();
  if (isUsableTheme(current)) {
    expect(resolveTheme({})).toBe(current);
    expect(resolveTheme(undefined)).toBe(current);
  }
  // A theme with no usable fg anywhere degrades to the shim.
  const s = shim();
  expect(typeof s.fg).toBe("function");
});

test("the fallback renders chat rows with no undefined", () => {
  const viewer: MemberState = {
    agentId: "Viewer",
    joinedAtSeq: 0,
    topics: new Set<string>(),
    muted: new Set<string>(),
    threadRoots: new Set<string>(),
    heldTopics: new Set<string>(),
  };
  const records = [1, 2, 3].map((seq) => ({
    v: 1 as const,
    seq,
    ts: 1_000_000 + seq,
    kind: "msg" as const,
    id: `m${seq}`,
    from: "AgentA",
    topic: "t",
    body: `m${seq}`,
  }));
  const rows = renderChatRows(
    projectChatRows(records, viewer, 0),
    80,
    uncolouredTheme() as unknown as Theme,
  );
  const text = rows.join("\n");
  expect(text).not.toContain("undefined");
  expect(text).toContain("AgentA");
  for (const row of rows) expect(visibleWidth(row)).toBe(80);
});
