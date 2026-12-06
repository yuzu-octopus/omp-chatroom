import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { classify, type Tier } from "../attention/tiers";
import { safeRoomText } from "../onboarding/escape";
import type { MemberState } from "../store/room-store";
import type { RoomRecord, StatusObject } from "../store/schema";
import { fitWidth } from "./chrome";

/** A windowed layout renderer: visible slice at `(width, height)`. */
export type LayoutRenderer = (width: number, height?: number) => readonly string[];

export interface ChatRow {
  // [invented]
  seq: number;
  ts: number;
  tier: Tier;
  author: string;
  topic: string;
  body: string;
  mention: boolean;
  unread: boolean;
  threadDepth: number;
  /** R6 — the topic's status ledger, when the message carries one. */
  status?: StatusObject;
}

// §6.3 — the per-row tier badge: error T0, warning T1, muted T2. (`info` is a status GLYPH in the
// theme, not a foreground colour; the plan's "info/muted T2" resolves to `muted`.)
const TIER_TONE: Record<Tier, "error" | "warning" | "muted"> = {
  T0: "error",
  T1: "warning",
  T2: "muted",
};

// The status glyph per tier. `status.muted` does not exist, so T2 borrows `info` and keeps the
// muted tone above. The glyph's CELL WIDTH is the user's choice, not ours: the unicode set paints
// a one-cell glyph, the ascii set paints "[!!]" (four cells), and the row's budget is measured, so
// a wider glyph costs the body cells rather than the row.
const TIER_GLYPH: Record<Tier, "error" | "warning" | "info"> = {
  T0: "error",
  T1: "warning",
  T2: "info",
};

/** Bold via the theme when it offers it, else the same SGR 1/22 the host paints. */
function boldOf(theme: Theme, text: string): string {
  const maybe = (theme as unknown as { bold?: unknown }).bold;
  if (typeof maybe === "function") {
    return (maybe as (text: string) => string).call(theme, text);
  }
  return `\x1b[1m${text}\x1b[22m`;
}

type MsgRecord = Extract<RoomRecord, { kind: "msg" }>;

/**
 * The row's clock, in LOCAL time.
 *
 * The row used to slice `toISOString()`, which is UTC — so the panel's clock disagreed with the
 * host's own transcript. A reader comparing the panel with the transcript saw two different times
 * for the same message.
 */
function clockOf(ts: number): string {
  const date = new Date(ts);
  const pad2 = (value: number): string => String(value).padStart(2, "0");
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/** Reply chain depth, bounded at 8 so a cyclic log cannot spin. `byId` is the parent index. */
function threadDepthOf(record: MsgRecord, byId: ReadonlyMap<string, MsgRecord>): number {
  let depth = 0;
  let parent = record.replyTo;
  const seen = new Set<string>();
  while (parent !== undefined && depth < 8 && !seen.has(parent)) {
    seen.add(parent);
    const record_ = byId.get(parent);
    if (record_ === undefined) break;
    depth += 1;
    parent = record_.replyTo;
  }
  return depth;
}

/** The parent index: message id → record, for the reply-chain depth. */
type MessageIndex = Map<string, MsgRecord>;

function messageIndexOf(records: readonly RoomRecord[]): MessageIndex {
  const byId: MessageIndex = new Map<string, MsgRecord>();
  for (const record of records) if (record.kind === "msg") byId.set(record.id, record);
  return byId;
}

/**
 * One chat row, or `undefined` for a record the chat does not show (claims, members, wait
 * bookkeeping). `byId` holds the records projected SO FAR, so the reply chain resolves to whatever
 * depth the log had when the row was built.
 */
function chatRowOf(
  record: RoomRecord,
  viewer: MemberState,
  cursor: number,
  byId: ReadonlyMap<string, MsgRecord>,
): ChatRow | undefined {
  if (record.kind !== "msg" && record.kind !== "note") return undefined;
  return {
    seq: record.seq,
    ts: record.ts,
    tier: classify(record, viewer),
    author: record.from,
    topic: record.topic,
    body: safeRoomText(record.body),
    mention: record.kind === "msg" && (record.mention?.includes(viewer.agentId) ?? false),
    unread: record.seq > cursor,
    threadDepth: record.kind === "msg" ? threadDepthOf(record, byId) : 0,
    ...(record.kind === "msg" && record.status !== undefined ? { status: record.status } : {}),
  };
}

/**
 * §6.3 — records → chat rows. `cursor` is the viewer's position: rows after it are unread. Room text
 * is ANSI-sanitized here (S2), before any styling. Linear in the record count (the parent index is
 * built once), so a 5000-record room projects without a per-row scan.
 */
export function projectChatRows(
  records: readonly RoomRecord[],
  viewer: MemberState,
  cursor: number,
): ChatRow[] {
  const byId = messageIndexOf(records);
  const rows: ChatRow[] = [];
  for (const record of records) {
    const row = chatRowOf(record, viewer, cursor, byId);
    if (row !== undefined) rows.push(row);
  }
  return rows;
}

/**
 * §6.8 — the state an INCREMENTAL chat projection carries between refreshes: the rows already
 * built, the record watermark they cover, the parent index, and what they were built FOR.
 */
export interface ChatProjection {
  rows: ChatRow[];
  /** How many records `rows` covers (`records.length` at the last projection). */
  watermark: number;
  /**
   * The seq of `records[watermark - 1]` (0 when empty). Retention SHIFTS the array from the front
   * without notifying, so a prune followed by an append can leave `records.length` unchanged while
   * the covered prefix moved — the watermark alone would then miss the appended record and keep
   * the pruned one. A changed tail seq means the prefix is no longer the one projected.
   */
  tailSeq: number;
  /** The message index, extended per append so `threadDepth` needs no rescan. */
  byId: MessageIndex;
  /** The viewer state the rows were classified for (see `viewerKeyOf`). */
  viewerKey: string;
  /** The cursor the `unread` flags were computed against. */
  cursor: number;
  /**
   * The first row that MAY be unread: every row before it is read. The boundary only moves forward
   * while the cursor does, so a refresh touches only the rows that just became read.
   */
  unreadFrom: number;
}

/**
 * Everything `classify` and the row's `mention` flag read off the viewer.
 *
 * A projection is only reusable while this key is unchanged: a topic the viewer starts following
 * turns its T2 rows into T1, and the rows already built cannot be re-tiered without re-classifying.
 */
export function viewerKeyOf(viewer: MemberState): string {
  const setKey = (set: ReadonlySet<string>): string => [...set].sort().join("\u0001");
  return [
    viewer.agentId,
    viewer.lastMessageId ?? "",
    viewer.waitedResource ?? "",
    setKey(viewer.topics),
    setKey(viewer.muted),
    setKey(viewer.heldTopics),
    setKey(viewer.threadRoots),
  ].join("\u0000");
}

/** The first row that may be unread. `seq` is monotonic in the log (the store mints it). */
function unreadStartOf(rows: readonly ChatRow[], cursor: number): number {
  let index = 0;
  while (index < rows.length && rows[index]!.seq <= cursor) index += 1;
  return index;
}

/** Flip the rows the cursor has now reached; returns the new first-maybe-unread index. */
function advanceUnread(rows: ChatRow[], from: number, cursor: number): number {
  let index = from;
  while (index < rows.length && rows[index]!.seq <= cursor) {
    rows[index]!.unread = false;
    index += 1;
  }
  return index;
}

/**
 * Test-only seam: how many times the chat projection rebuilt every row. A refresh after one
 * append must not move it.
 */
export const __chatPaneTest: { fullProjections: number } = { fullProjections: 0 };

/**
 * §6.8 — the incremental projection: append the rows `records.slice(watermark)` produce, flip only
 * the `unread` flags the cursor has moved past, and keep the parent index.
 */
export function projectChatRowsIncremental(
  records: readonly RoomRecord[],
  viewer: MemberState,
  cursor: number,
  previous?: ChatProjection,
): ChatProjection {
  const viewerKey = viewerKeyOf(viewer);
  // The rows are reusable only while `records` still STARTS with the records they were built from:
  // retention shifts the front of the array without notifying, so the length alone can stay equal
  // across a prune+append and hide both the dropped row and the appended one.
  const prefixIntact =
    previous === undefined ||
    previous.watermark === 0 ||
    records[previous.watermark - 1]?.seq === previous.tailSeq;
  if (
    previous === undefined ||
    records.length < previous.watermark ||
    !prefixIntact ||
    previous.viewerKey !== viewerKey ||
    cursor < previous.cursor
  ) {
    __chatPaneTest.fullProjections += 1;
    const byId = messageIndexOf(records);
    const rows: ChatRow[] = [];
    for (const record of records) {
      const row = chatRowOf(record, viewer, cursor, byId);
      if (row !== undefined) rows.push(row);
    }
    return {
      rows,
      watermark: records.length,
      tailSeq: records.at(-1)?.seq ?? 0,
      byId,
      viewerKey,
      cursor,
      unreadFrom: unreadStartOf(rows, cursor),
    };
  }
  const rows = previous.rows;
  // The cursor is monotonic here (a rewind rebuilt above), so this walks only the rows that just
  // became read; every other row keeps its object, and the pane keeps its identity.
  const unreadFrom = advanceUnread(rows, previous.unreadFrom, cursor);
  const byId = previous.byId;
  for (let index = previous.watermark; index < records.length; index += 1) {
    const record = records[index]!;
    if (record.kind === "msg") byId.set(record.id, record);
    const row = chatRowOf(record, viewer, cursor, byId);
    if (row !== undefined) rows.push(row);
  }
  // A record can arrive already delivered (the cursor was bumped before this refresh), so the
  // boundary is re-derived after the append instead of being assumed to be the old row count.
  return {
    rows,
    watermark: records.length,
    tailSeq: records.at(-1)?.seq ?? 0,
    byId,
    viewerKey,
    cursor,
    unreadFrom: advanceUnread(rows, unreadFrom, cursor),
  };
}

/**
 * §6.3 — one styled row per message: `[unread][tier][time] author › topic · body`, body truncated to
 * the pane. Every line is exactly `width` cells (the caller has already sliced the window).
 *
 * The width is BUDGETED, not guessed: the head is rendered first and measured, and the body takes
 * what is left.
 */
export function renderChatRows(
  rows: readonly ChatRow[],
  width: number,
  theme: Theme,
  selected = -1,
): string[] {
  return rows.map((row, index) => {
    const unread = row.unread ? theme.fg("accent", theme.symbols.symbol("nav.cursor")) : " ";
    // D3: the theme owns the status glyph per severity. There is no `status.muted` key, so T2 uses
    // glyph `status.info` with the muted tone. The glyph's cell width is the USER's active set, so
    // the head is measured with `visibleWidth` — a wider glyph costs the body, never the row.
    const badge = theme.fg(
      TIER_TONE[row.tier],
      theme.symbols.symbol(`status.${TIER_GLYPH[row.tier]}`),
    );
    const time = theme.fg("dim", clockOf(row.ts));
    const author = row.mention
      ? boldOf(theme, theme.fg("accent", safeRoomText(row.author)))
      : boldOf(theme, safeRoomText(row.author));
    const indent =
      row.threadDepth > 0
        ? theme.symbols.symbol("tree.vertical").repeat(row.threadDepth) +
          theme.symbols.symbol("tree.branch")
        : "";
    // The visible cursor: the row the panel's actions address is the row the user can see.
    const marker =
      index === selected ? theme.fg("accent", theme.symbols.symbol("nav.selected")) : " ";
    // D2: one space between the unread cursor and the badge. D1: `sep.dot` already carries its own
    // flanks, so it must not be wrapped in more spaces. D7: the separator between author and topic
    // is `nav.selected`, not a hardcoded "›".
    const dot = theme.symbols.symbol("sep.dot");
    const selectedGlyph = theme.symbols.symbol("nav.selected");
    const headText =
      `${marker}${unread}${badge} ${time} ${indent}${author}${dot}` +
      `${theme.fg("muted", safeRoomText(row.topic))}${selectedGlyph}`;
    // R6 — the topic's status ledger.
    const status = row.status === undefined ? "" : statusLine(row.status, theme);
    const statusWidth = visibleWidth(status);
    // The head is BOUNDED before it is measured. The author and the topic are room-authored and
    // unbounded, and a head wider than the row made `free` zero: the body got nothing and the row
    // was then truncated from the tail — taking the ledger with it. Cutting the head to the row
    // minus the ledger's cells keeps the ledger reserved no matter how long the topic is.
    const head = truncate(headText, Math.max(0, width - statusWidth));
    // The body takes what the head and the ledger leave.
    const bodyWidth = Math.max(0, width - visibleWidth(head) - statusWidth);
    const body = bodyWidth === 0 ? "" : truncate(row.body.replace(/[\r\n]+/g, " "), bodyWidth);
    return fitWidth(head + body + status, width);
  });
}

/**
 * R6 — the ledger in one line: `looping · next AgentB · publish it`.
 *
 * Each part is styled on its OWN: `theme.fg` ends every string with a reset, so wrapping
 * already-styled parts in one outer `fg` would reset the outer tone for everything after the
 * first part.
 */
function statusLine(status: StatusObject, theme: Theme): string {
  const parts: string[] = [];
  if (status.is_in_loop.answer.toLowerCase() === "yes") {
    parts.push(theme.fg("error", "looping"));
  }
  const next = safeRoomText(status.next_speaker.answer.trim());
  if (next !== "") parts.push(theme.fg("muted", `next ${next}`));
  const instruction = safeRoomText(status.instruction_or_question.answer.trim());
  if (instruction !== "") parts.push(theme.fg("muted", instruction));
  if (parts.length === 0) return "";
  return ` ${parts.join(theme.symbols.symbol("sep.dot"))}`;
}

/**
 * §6.2/§6.3 — a WINDOWED chat renderer: it renders only the tail of the row list that fits the pane
 * (`followTail`), never one component per message (§6.2 perf rule).
 *
 * `getSelected` is the index into the FULL row list (the panel's selection), so the marker lands
 * on the row the user is on even when the pane shows only the tail.
 */
export function createChatPane(
  getRows: () => readonly ChatRow[],
  height: number,
  theme: Theme,
  getSelected: () => number = () => -1,
  followsTail: () => boolean = () => false,
): LayoutRenderer {
  return (width: number, paneHeight?: number): readonly string[] => {
    const size = Math.max(0, paneHeight ?? height);
    const rows = getRows();
    const selected = getSelected();
    let start = Math.max(0, rows.length - size);
    if (!followsTail() && selected >= 0 && selected < start) start = selected;
    const windowed = rows.slice(start, start + size);
    return renderChatRows(windowed, width, theme, selected - start);
  };
}
