import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent";
import { recordFields } from "../attention/delivery";
import { globalMap } from "../globals";
import { cursorFor, lagFor } from "../store/cursors";
import type { MemberState, RoomStore } from "../store/room-store";
import type { RoomRecord } from "../store/schema";
import { safeRoomText } from "./escape";
export const DIGEST_BUDGET_TOKENS = 3_800; // K5/X3 — measured band max + margin; rule NOT counted
export const ROSTER_CAP = 32; // §5.4
export const DIGEST_CLAIMS_CAP = 10; // §5.4
export const RAW_TAIL_R = 50; // §5.4/§3.5 — the raw tail is the whole backlog item
const BACKLOG_BODY_CHARS = 240; // [invented] — one record must never eat the whole budget

// §3.3 — the claim TTL is rendered as a coarse bucket, never a per-second countdown: a countdown
// made every render of an unchanged room differ, so no turn's digest was a prefix of the next.
// The spec fixes no width; a whole minute is the coarsest bucket that still orders the truncation
// (§5.4 U8 drops the shortest remaining TTL first).
const TTL_BUCKET_MS = 60_000; // [invented]

// §5.4 — the untrusted-region marker every agent-derived digest string is rendered inside (K22).
export const UNTRUSTED_OPEN = '<room-authored untrusted="true">';
export const UNTRUSTED_CLOSE = "</room-authored>";

// K5 — the budget is enforced against a cheap estimate, not a real tokenizer: the host exposes no
// public counter, and 4 chars/token is the standard approximation the §5.4 band was measured with.
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

// K22/V1 — the digest reaches the SYSTEM PROMPT, so every room-authored string goes through the
// shared escaper (`./escape`). It also covers the `<room-authored>` marker itself, so room text can
// never close its own region.
const room = safeRoomText;

// K2 — the model-facing body of a record, derived per kind (not every kind carries `body`).
function recordLine(record: RoomRecord): string {
  // Fields through the shared switch (030 Step 2R); the backlog layout stays this surface's own.
  const f = recordFields(record);
  switch (record.kind) {
    case "msg":
      return `${f.from} → ${f.topic}: ${oneLine(f.body ?? "")}`;
    case "note":
      return `note ${f.from} → ${f.topic}: ${oneLine(f.body ?? "")}`;
    case "claim":
      return `claim ${f.from} → ${f.resource}`;
    case "release":
      return `release ${f.from} → ${f.resource} (${f.reason})`;
    case "member":
      return `member ${f.from} ${f.action}`;
    case "gap":
      return `gap ${f.from} skipped ${f.skipped} (${f.reason})`;
    case "contended":
      return `contended ${f.from} → ${f.resource} (held by ${f.holder})`;
    case "wait":
      return `wait ${f.from} → ${f.target} (${f.outcome})`;
    case "delivered":
      return `delivered ${f.from} ← seq ${f.deliveredSeq} (${f.tier})`;
  }
}

function oneLine(body: string): string {
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length > BACKLOG_BODY_CHARS ? `${flat.slice(0, BACKLOG_BODY_CHARS)}…` : flat;
}
// Step 2 — the per-turn watermark cache: an unchanged room re-renders byte-identically (the §3.3
// fixity tests pin this), so the second build is a map lookup. The key is every input the render
// reads: the room root + viewer (identity), the budget, the claims generation vector (any
// grant/release/renew/expiry changes a gen or the size), the store seq (any append bumps it), the
// census fingerprint (the registry is NOT projected — joins/leaves/status flips must invalidate),
// and the live cap values the footer prints (claimTtlMs, maxBodyBytes). Claim lines render a
// whole-minute TTL bucket, so a render stays valid only inside its bucket: a minute-boundary
// crossing changes the bucket and re-renders — the line content the new bucket produces is still
// byte-identical to a fresh build, so correctness never depends on the clock staying put.
// New digest inputs MUST join this key (maintenance note).
type DigestCacheEntry = { key: string; rendered: string };
const DIGEST_CACHE = globalMap<string, DigestCacheEntry>("__roomDigestCache");

/**
 * The census the roster renders from: every id, status, and session-liveness bit, in id order.
 * `list()` returns a fresh array per call, so this is a pure read with no retained reference.
 */
function censusFingerprint(): string {
  return [...AgentRegistry.global().list()]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((ref) => `${ref.id}:${ref.status}:${ref.session === null ? 0 : 1}`)
    .join(",");
}

function claimsFingerprint(store: RoomStore): string {
  return [...store.claims.values()]
    .sort((a, b) => (a.resource < b.resource ? -1 : a.resource > b.resource ? 1 : 0))
    .map(
      (claim) =>
        `${claim.resource}=${claim.holder}@${claim.acquiredAt}+${claim.ttlMs}#${claim.gen}`,
    )
    .join(",");
}

/** Test seam: how many full renders ran since the last reset. */
export let digestRenderCount = 0;

/** Test seam: clear the cache and the render counter. */
export function resetDigestCache(): void {
  DIGEST_CACHE.clear();
  digestRenderCount = 0;
}

// §5.4 items 1-6 ONLY. The routing rule is appended separately by the hook (K5), so the budget
// never truncates it. Every room-authored string entering the digest is escaped (K22).
export function buildDigest(
  store: RoomStore,
  viewer: MemberState,
  budgetTokens = DIGEST_BUDGET_TOKENS,
): string {
  // The watermark: the render below reads `now` only through the whole-minute TTL bucket (the
  // expiry clock is a fixed per-claim timestamp, so it never moves), the registry only through
  // the census, claims only through the sorted vector, and records only through the RAW_TAIL_R
  // tail. Everything the render reads is in the key; anything else changing re-renders. The tail
  // needs BOTH length and head seq: a retention prune splices the head without moving `seq`, so
  // neither alone invalidates — length misses a prune that appends its own gap record back to the
  // same length, and head-seq alone misses nothing here but guards the shape explicitly.
  const now = Date.now();
  const key = [
    budgetTokens,
    store.seq,
    store.records.length,
    store.records.length > 0 ? store.records[0]!.seq : -1,
    cursorFor(store, viewer.agentId),
    claimsFingerprint(store),
    censusFingerprint(),
    room(store.roomId),
    store.config.claimTtlMs,
    store.config.maxBodyBytes,
    Math.floor(now / TTL_BUCKET_MS),
  ].join("|");
  const cacheKey = `${store.root}::${viewer.agentId}`;
  const hit = DIGEST_CACHE.get(cacheKey);
  if (hit !== undefined && hit.key === key) return hit.rendered;
  digestRenderCount += 1;
  const rendered = renderDigest(store, viewer, budgetTokens, now);
  DIGEST_CACHE.set(cacheKey, { key, rendered });
  return rendered;
}

/**
 * The full render. Pure given its arguments: `now` is passed in so the cache computes the key
 * from the same instant the render uses.
 */
function renderDigest(
  store: RoomStore,
  viewer: MemberState,
  budgetTokens: number,
  now: number,
): string {
  const cursor = cursorFor(store, viewer.agentId);
  const lag = lagFor(store, viewer.agentId);

  // F10 — no uptime: it is wall-clock state that changes every second, pure noise that made the
  // digest different on every turn for no informational gain. (The digest no longer reaches the
  // system prompt at all, but the field was worthless wherever it lived.)

  // §3.3 — the digest is per-turn state, so it must render APPEND-ONLY: a turn's digest is a prefix
  // of the next turn's. The roster's render order is therefore keyed on the agent id alone, the one
  // thing that cannot change under an agent. Sorting idle agents last (as this did) put a status
  // in the order key, so a single running→idle transition moved that agent to the end of the list
  // and rewrote every line below it.
  //
  // §5.4 U8 survives: idle agents are still the first to be cut when ROSTER_CAP bites — but that is
  // a SELECTION pass, resolved before the render, so it decides who is dropped without reordering
  // who stays. (`list()` returns a fresh array, so both sorts are on a private copy.)
  const roster = [...AgentRegistry.global().list()]

    .sort(
      (a, b) =>
        (a.status === "idle" ? 1 : 0) - (b.status === "idle" ? 1 : 0) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .slice(0, ROSTER_CAP)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(
      (ref) =>
        `- ${room(ref.id)} [${ref.status}] · cursor=${cursorFor(store, ref.id)} · lag=${lagFor(store, ref.id)}`,
    );

  // ONE count: the population the roster below actually prints. `store.members` was tried here and
  // is a monotonic lifetime counter — every agent that ever sent member{join} is retained and
  // nothing prunes it (no kind:"leave" record is ever appended, and retention does not touch
  // members), so a live swarm read "200 joined · 32 live" and the 200 only grows. It answers no
  // question anyone has. The roster cap is the honest bound, so report exactly what is listed.
  // Derived counts need no `room()` escaping; `store.roomId` DOES come from
  // `local://room/config.json`, a file any agent can write, so it is room-authored and stays escaped.
  const header = [
    `Room ${room(store.roomId)} — ${roster.length} live · ${store.records.length} record(s)`,
  ];
  // Never truncated (§5.4 U8): the viewer's cursor + lag, and the active caps.
  const footer = [
    `Your cursor: ${cursor} · lag: ${lag}`,
    `Caps: roster=${ROSTER_CAP} claims=${DIGEST_CLAIMS_CAP} digestBudgetTokens=${budgetTokens}` +
      ` claimTtlMs=${store.config.claimTtlMs} maxBodyBytes=${store.config.maxBodyBytes}`,
  ];

  // Highest expiry first, so the claims truncation drops the shortest-TTL claim first (§5.4 U8).
  // The key is `acquiredAt + ttlMs` — a fixed value per claim — so the order never moves as the
  // clock advances (unlike a remaining-TTL countdown, which changes every second).
  //
  // §3.3 — what the line RENDERS is coarse: the remaining time is a whole-minute bucket, so it only
  // changes when it crosses a minute boundary, and the claim's absolute expiry (a fixed timestamp,
  // so it is byte-identical on every render) carries the rest. A per-second "Ns left" countdown
  // made every render of an unchanged room differ, so no turn's digest was a prefix of the next.
  const claims = [...store.claims.values()]
    .sort((a, b) => b.acquiredAt + b.ttlMs - (a.acquiredAt + a.ttlMs))
    .slice(0, DIGEST_CLAIMS_CAP)
    .map((claim) => {
      const expiresAt = claim.acquiredAt + claim.ttlMs;
      const remainingMs = expiresAt - now;
      const left = remainingMs <= 0 ? "expired" : `${Math.ceil(remainingMs / TTL_BUCKET_MS)}m left`;
      const at = new Date(expiresAt);
      const clock = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
      return `- ${room(claim.resource)} held by ${room(claim.holder)} · ${left} (expires ${clock})`;
    });

  // The raw tail is the whole backlog — there is no cold-tree item.
  //
  // §3.3 — this section is the digest's tail, so it must be append-only: each line is derived from
  // its own record alone, so a record that is still inside the window renders byte-identically on
  // every later turn, and new records only ever append at the end. Only log events can remove a
  // line from its front: the log outgrowing the R=50 window, and retention pruning the head (§3.6,
  // which appends its own `gap` record). Nothing here re-derives or re-orders a surviving line.
  const backlog = store.records.slice(-RAW_TAIL_R).map((r) => `[${r.seq}] ${room(recordLine(r))}`);

  // The section headers render only when their section is non-empty; the length math below
  // reuses these exact strings so the arithmetic can never drift from the render.
  const ROSTER_HEAD = "Roster:";
  const CLAIMS_HEAD = "Open claims:";
  const RECENT_HEAD = "Recent:";
  const render = (rosterCount: number, claimCount: number, backlogDropped: number): string => {
    const lines = [...header, UNTRUSTED_OPEN];
    if (rosterCount > 0) lines.push(ROSTER_HEAD, ...roster.slice(0, rosterCount));
    if (claimCount > 0) lines.push(CLAIMS_HEAD, ...claims.slice(0, claimCount));
    if (backlogDropped < backlog.length) lines.push(RECENT_HEAD, ...backlog.slice(backlogDropped));
    lines.push(UNTRUSTED_CLOSE, ...footer);
    return lines.join("\n");
  };

  // §5.4 U8 truncation order, linearized: the old loop re-rendered the whole digest per dropped
  // unit (up to ~90 full renders per turn). Each line is measured once; the drop point is found
  // with exact length arithmetic — chars plus the join newlines, so `Math.ceil(len / 4)` agrees
  // with the loop's whole-string `estimateTokens` check bit-for-bit — and the digest renders ONCE.
  // The search order is the loop's order (oldest backlog → shortest-TTL claims → roster tail),
  // so the surviving lines are identical, not just equivalent.
  const cum = (lens: readonly number[]): number[] => {
    const out = new Array<number>(lens.length + 1).fill(0);
    for (let i = 0; i < lens.length; i++) out[i + 1] = out[i]! + lens[i]!;
    return out;
  };
  const rosterCum = cum(roster.map((line) => line.length));
  const claimCum = cum(claims.map((line) => line.length));
  const backlogCum = cum(backlog.map((line) => line.length));
  const floorChars =
    header[0]!.length +
    UNTRUSTED_OPEN.length +
    UNTRUSTED_CLOSE.length +
    footer[0]!.length +
    footer[1]!.length;
  const lenFor = (rosterCount: number, claimCount: number, backlogDropped: number): number => {
    let chars = floorChars;
    let lines = 5; // header + open + close + the two footer lines; join adds lines - 1 newlines
    if (rosterCount > 0) {
      chars += ROSTER_HEAD.length + rosterCum[rosterCount]!;
      lines += 1 + rosterCount;
    }
    if (claimCount > 0) {
      chars += CLAIMS_HEAD.length + claimCum[claimCount]!;
      lines += 1 + claimCount;
    }
    const kept = backlog.length - backlogDropped;
    if (kept > 0) {
      chars += RECENT_HEAD.length + (backlogCum[backlog.length]! - backlogCum[backlogDropped]!);
      lines += 1 + kept;
    }
    return chars + (lines - 1);
  };
  const fits = (rosterCount: number, claimCount: number, backlogDropped: number): boolean =>
    Math.ceil(lenFor(rosterCount, claimCount, backlogDropped) / 4) <= budgetTokens;

  let rosterCount = roster.length;
  let claimCount = claims.length;
  let backlogDropped = 0;
  if (!fits(rosterCount, claimCount, backlogDropped)) {
    let bd = backlogDropped + 1;
    while (bd <= backlog.length && !fits(rosterCount, claimCount, bd)) bd += 1;
    backlogDropped = Math.min(bd, backlog.length);
    if (!fits(rosterCount, claimCount, backlogDropped)) {
      let cc = claimCount - 1;
      while (cc > 0 && !fits(rosterCount, cc, backlogDropped)) cc -= 1;
      claimCount = Math.max(cc, 0);
      if (!fits(rosterCount, claimCount, backlogDropped)) {
        let rc = rosterCount - 1;
        while (rc > 0 && !fits(rc, claimCount, backlogDropped)) rc -= 1;
        rosterCount = Math.max(rc, 0);
      }
    }
  }
  return render(rosterCount, claimCount, backlogDropped);
}

// F6 — the per-turn gauge that turns "digest cost at real cadence" into numbers: bytes and the
// estimate the budget is enforced against, the common prefix vs the previous render (the cacheable
// head, in bytes), its complement `changedBytes`, and whether this render omitted content.
// Shape is (store, prev, next) — the smallest honest one: truncation is undetectable from the
// string alone (a truncated render fits its budget by construction), so the gauge compares rendered
// section counts against what the store holds, capped the way buildDigest caps; cap-cuts and
// budget-cuts both read as truncated, and telling them apart would need a full-budget re-render —
// a second renderer, not an observer. The only non-argument read is the registry size, the same
// source buildDigest renders the roster from; no I/O, no timers, no mutation.
export type DigestStats = {
  /** Rendered size in UTF-16 code units (`string.length`). */
  bytes: number;
  /** The same estimate the budget is enforced against (chars/4). */
  estTokens: number;
  /** Bytes after the common prefix vs `prev` (`next.length - commonPrefix`). */
  changedBytes: number;
  /** Longest common leading-substring length vs `prev` (0 when there is no previous render). */
  commonPrefix: number;
  /** Whether any section rendered fewer lines than the store holds (within caps). */
  truncated: boolean;
};

export function digestStats(store: RoomStore, prev: string | null, next: string): DigestStats {
  let commonPrefix = 0;
  if (prev !== null) {
    const end = Math.min(prev.length, next.length);
    while (commonPrefix < end && prev[commonPrefix] === next[commonPrefix]) commonPrefix += 1;
  }
  // Line shapes mirror the render: roster/claim lines lead with "- ", backlog lines with "[seq]".
  // A room-authored body containing "held by" rides inside a "[seq] …" line, so the "- " lead
  // keeps it out of the claim count; the backlog count is section-sliced like `recentLines`.
  const lines = next.split("\n");
  const rosterLines = lines.filter(
    (line) => line.startsWith("- ") && line.includes("· cursor="),
  ).length;
  const claimLines = lines.filter(
    (line) => line.startsWith("- ") && line.includes("held by"),
  ).length;
  const recentAt = lines.indexOf("Recent:");
  const closeAt = lines.indexOf(UNTRUSTED_CLOSE);
  const backlogLines =
    recentAt < 0 ? 0 : lines.slice(recentAt + 1, closeAt < 0 ? lines.length : closeAt).length;
  const truncated =
    rosterLines < Math.min(AgentRegistry.global().list().length, ROSTER_CAP) ||
    claimLines < Math.min(store.claims.size, DIGEST_CLAIMS_CAP) ||
    backlogLines < Math.min(store.records.length, RAW_TAIL_R);
  return {
    bytes: next.length,
    estTokens: estimateTokens(next),
    changedBytes: next.length - commonPrefix,
    commonPrefix,
    truncated,
  };
}

// F6 — the per-turn cadence harness: hook-only emission. The tool path (`room{op:"join"}`)
// renders once per join, not per turn, so it carries no cadence signal; instrumenting only the
// per-turn hook keeps ONE emission site. Previous renders live in a globalThis map keyed by room
// root (I2: no session-scoped module state); when the flag is off nothing is recorded and the
// render path is untouched. Test seam: `resetDigestTurns` clears the map.
export const DIGEST_STATS_ENV = "OMP_ROOM_DIGEST_STATS";
export const DIGEST_STATS_PATH_ENV = "OMP_ROOM_DIGEST_STATS_PATH";
const PREV_DIGESTS = globalMap<string, string>("__roomPrevDigests");

export function resetDigestTurns(): void {
  PREV_DIGESTS.clear();
}

/** Forget one room's previous render (the room was disposed). */
export function forgetDigestTurn(root: string): void {
  PREV_DIGESTS.delete(root);
}

type DigestTurnLine = DigestStats & { room: string; seq: number; at: number };

/**
 * Record one turn's digest stats as a JSONL line. Returns the rendered content unchanged so the
 * call site stays a single expression with zero behavior change when the flag is off: the only
 * read before the flag check is `store.root` (a field), and `digestStats`/`appendFileSync` run
 * only when `OMP_ROOM_DIGEST_STATS=1`.
 */
export function recordDigestTurn(store: RoomStore, rendered: string): string {
  if (Bun.env[DIGEST_STATS_ENV] !== "1") return rendered;
  const prev = PREV_DIGESTS.get(store.root) ?? null;
  const stats = digestStats(store, prev, rendered);
  PREV_DIGESTS.set(store.root, rendered);
  const line: DigestTurnLine = { room: store.root, seq: store.seq, at: Date.now(), ...stats };
  const out =
    Bun.env[DIGEST_STATS_PATH_ENV] ?? path.join(os.tmpdir(), "omp-room-digest-stats.jsonl");
  try {
    fs.appendFileSync(out, `${JSON.stringify(line)}\n`);
  } catch {
    // The harness must never break a turn: a bad path degrades to no recording.
  }
  return rendered;
}
