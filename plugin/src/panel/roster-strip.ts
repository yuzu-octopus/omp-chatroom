import type { AgentRef } from "@oh-my-pi/pi-coding-agent";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";

export interface StatusCounts {
  running: number;
  idle: number;
  parked: number;
  aborted: number;
}

/** §6.5 — presence counts over the live registry (the same shape agent-hub keeps internally). */
export function statusCounts(refs: readonly AgentRef[]): StatusCounts {
  const counts: StatusCounts = { running: 0, idle: 0, parked: 0, aborted: 0 };
  for (const ref of refs) counts[ref.status] += 1;
  return counts;
}

/**
 * §6.5 — the one-line presence strip rendered into the frame header. Reuses the hub's own
 * glyph/colour vocabulary so the panel speaks the same language.
 */
/** Tone per host roster conventions (`agent-hub-renderer.ts` STATUS_TONE). */
const STATUS_TONE = {
  running: "accent",
  idle: "success",
  parked: "muted",
  aborted: "error",
} as const satisfies Record<string, string>;

/**
 * Roster status → the theme status GLYPH key. The two differ for `idle`/`parked`: the theme names
 * them `enabled` and `shadowed`.
 */
const STATUS_KEY = {
  running: "status.running",
  idle: "status.enabled",
  parked: "status.shadowed",
  aborted: "status.aborted",
} as const satisfies Record<string, string>;

/** The strip's group order — the host's own roster order (`agent-hub-renderer.ts`, STATUS_TONE). */
const GROUP_ORDER = ["running", "idle", "parked", "aborted"] as const;
type GroupStatus = (typeof GROUP_ORDER)[number];

/**
 * §6.5 — the one-line presence strip.
 *
 * `maxWidth` is the room the strip actually has. The strip lives in the frame TITLE, and the
 * host truncates a border title to its segment, so a strip that is wider than the title's
 * segment loses its TAIL. So the strip DROPS WHOLE GROUPS instead of being cut mid-word, and
 * reports what it dropped with the host's own "+N more" convention. A count that does not fit
 * is worth less than a count that is honest about what it left out.
 *
 * The budget is MEASURED, not assumed: every candidate strip is measured with `visibleWidth`
 * before it is returned. That matters because the status glyph's cell width belongs to the
 * user's active symbol set — so a wider glyph costs a group, never a half-painted one.
 */
export function renderRosterStrip(
  refs: readonly AgentRef[],
  theme: Theme,
  maxWidth = Number.POSITIVE_INFINITY,
): string {
  const counts = statusCounts(refs);
  const groups = GROUP_ORDER.filter((status) => counts[status] > 0);
  if (maxWidth <= 0) return "";
  if (groups.length === 0) {
    const empty = theme.fg("dim", "no agents");
    return visibleWidth(empty) <= maxWidth ? empty : "";
  }
  const dot = theme.symbols.symbol("sep.dot");
  const render = (kept: readonly GroupStatus[], tail?: string): string => {
    const parts = kept.map((status) => {
      const symbol = theme.symbols.symbol(STATUS_KEY[status]);
      const tone = STATUS_TONE[status];
      return `${theme.fg(tone, symbol)} ${theme.fg(tone, `${counts[status]} ${status}`)}`;
    });
    if (tail !== undefined) parts.push(theme.fg("dim", tail));
    return parts.join(dot);
  };
  // Keep as many WHOLE groups as fit. Each candidate is rendered with the tail that reports what
  // it left out, so the reader is never told a partial count. The tail loses its word before the
  // strip loses a group ("+3 more" is the host's shape, "+3" is what fits when it does not).
  for (let keep = groups.length; keep >= 1; keep--) {
    const candidate = groups.slice(0, keep);
    const lost = groups.slice(keep).reduce((sum, status) => sum + counts[status], 0);
    const tails: (string | undefined)[] = lost > 0 ? [`+${lost} more`, `+${lost}`] : [undefined];
    for (const tail of tails) {
      const strip = render(candidate, tail);
      if (visibleWidth(strip) <= maxWidth) return strip;
    }
  }
  // Even one group does not fit: the presence strip is dropped rather than cut mid-group.
  const single = render(groups.slice(0, 1), undefined);
  return visibleWidth(single) <= maxWidth ? single : "";
}
