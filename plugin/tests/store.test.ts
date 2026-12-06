import { afterAll, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { AgentRegistry, type ExtensionAPI, type ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { resolveLocalRoot } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { classify } from "../src/attention/tiers";
import { logPathFor, newMessageId, resourceKey, roomIdFor } from "../src/ids";
import {
  DIGEST_STATS_ENV,
  DIGEST_STATS_PATH_ENV,
  recordDigestTurn,
} from "../src/onboarding/digest";
import { registerHooks } from "../src/onboarding/hook";
import { enqueueWaiter, grant, release, renew } from "../src/store/claims";
import { __compactTest, withWriteMutex } from "../src/store/compactor";
import {
  configPath,
  DEFAULT_ROOM_CONFIG,
  loadRoomConfig,
  registerRoomFlags,
  resolveRoomConfig,
  resolveRoomId,
  saveRoomConfig,
} from "../src/store/config";
import {
  bumpCursor,
  cursorFor,
  deliveredT0s,
  initCursor,
  JOIN_BACKLOG,
  lagFor,
  markDeliveredT0,
  persistOwnCursor,
  restoreOwnCursor,
} from "../src/store/cursors";
import {
  acquireRoomLock,
  appendLine,
  CLAIM_TTL_MAX_MS,
  CLAIM_TTL_MIN_MS,
  closeRoomLog,
  LOCK_MID_CREATE_MS,
  lockPathFor,
  openRoomLog,
  releaseRoomLock,
  replay,
  roomLogFd,
  SNAPSHOT_INTERVAL,
  SNAPSHOT_MAX_BYTES,
  SNAPSHOT_MAX_ENTRIES,
  stateOf,
  validateRecord,
} from "../src/store/log";
import {
  disposeRoomSession,
  enforceRetention,
  idemIndexKey,
  REPLAY_TAIL_MARGIN,
  type RoomStore,
  registerSweepNotifier,
  resetRoomStores,
  roomStoreFor,
  roomTimers,
  storeFor,
  viewerFor,
} from "../src/store/room-store";
import type { RoomRecord } from "../src/store/schema";
import { openTreeStore } from "../src/store/tree-store";
import { findWaitCycle, setWaitEdges } from "../src/store/wait-graph";
import { notifyRecipients, registerRoomTool } from "../src/tools/room";
import { zodStub } from "./zod-stub";

// --- fixtures -------------------------------------------------------------

const TMP: string[] = [];

/** A unique on-disk local:// root per test — never the fixed /tmp path the scaffold used. */
function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "room-store-"));
  TMP.push(dir);
  return resolveLocalRoot({ getArtifactsDir: () => dir, getSessionId: () => "sess-x" });
}

afterAll(() => {
  for (const dir of TMP) fs.rmSync(dir, { recursive: true, force: true });
});

function msg(seq: number, from = "A", topic = "t", body = "b"): RoomRecord {
  return { v: 1, seq, ts: 1000 + seq, kind: "msg", id: `id-${seq}`, from, topic, body };
}

/** Minimal structural RoomStore: cursors.ts touches only `seq` and `cursors`. */
function cursorStore(seq: number): RoomStore {
  return { seq, cursors: new Map<string, number>() } as unknown as RoomStore;
}

function readLines(p: string): string[] {
  return fs
    .readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.length > 0);
}

// --- 1. concurrent writers ------------------------------------------------

test("two writers on one fd produce N interleaved parseable lines, zero torn", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const p = logPathFor(root, roomId);
  const fd = roomLogFd(root, roomId);

  const N = 200;
  for (let i = 0; i < N; i++) {
    appendLine(fd, `${JSON.stringify(msg(i * 2 + 1, "A"))}\n`);
    appendLine(fd, `${JSON.stringify(msg(i * 2 + 2, "B"))}\n`);
  }

  const lines = readLines(p);
  expect(lines.length).toBe(2 * N);
  // JSON.parse throws on a torn line — this is the zero-torn assertion.
  const parsed = lines.map((l) => JSON.parse(l) as RoomRecord);
  expect(parsed.map((r) => r.seq)).toEqual(Array.from({ length: 2 * N }, (_, i) => i + 1));
  expect(new Set(parsed.map((r) => r.from))).toEqual(new Set(["A", "B"]));
  closeRoomLog(root, roomId);
});

// --- 2. torn-line tolerance (round-2 C1 regression) -----------------------

test("torn-line tolerance: 100 valid + 1 torn + 100 valid → all 200 valid records survive", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId);

  for (let i = 1; i <= 100; i++) appendLine(fd, `${JSON.stringify(msg(i))}\n`);
  // A torn line: partial JSON, newline-terminated. Must not drop anything after it.
  fs.writeSync(fd, '{"v":1,"seq":101,"kind":"ms\n');
  for (let i = 101; i <= 200; i++) appendLine(fd, `${JSON.stringify(msg(i))}\n`);

  const { records, skipped } = replay(fd);
  const msgs = records.filter((r) => r.kind === "msg");
  expect(msgs.map((r) => r.seq)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
  expect(skipped).toBe(1);
  const gaps = records.filter((r) => r.kind === "gap");
  expect(gaps.length).toBe(1);
  expect(gaps[0].skipped).toBe(1);
  closeRoomLog(root, roomId);
});

// --- 3. replay rebuilds identical state -----------------------------------

test("replay rebuilds identical state from the log", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId);

  const written: RoomRecord[] = [
    msg(1, "A", "build"),
    msg(2, "B", "build"),
    {
      v: 1,
      seq: 3,
      ts: 1003,
      kind: "claim",
      id: "c3",
      from: "A",
      resource: "build/api",
      ttlMs: 5000,
    },
    {
      v: 1,
      seq: 4,
      ts: 1004,
      kind: "release",
      id: "r4",
      from: "A",
      resource: "build/api",
      reason: "released",
      prevHolder: "A",
    },
    { v: 1, seq: 5, ts: 1005, kind: "member", id: "m5", from: "C", action: "join" },
  ];
  for (const r of written) appendLine(fd, `${JSON.stringify(r)}\n`);

  const { records, skipped } = replay(fd);
  expect(skipped).toBe(0);
  expect(records).toEqual(written);
  closeRoomLog(root, roomId);
});

// --- 4. malformed mid-file record does not shift seq ----------------------

test("a malformed mid-file record is skipped and does not shift later seq values", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId);

  appendLine(fd, `${JSON.stringify(msg(1))}\n`);
  appendLine(fd, `${JSON.stringify(msg(2))}\n`);
  fs.writeSync(fd, '{"v":1,"seq":3,"kind":"ms\n'); // corrupt (unparseable)
  appendLine(fd, `${JSON.stringify(msg(4))}\n`);
  // parseable but shape-invalid (unknown kind) — quarantined as "invalid", not "corrupt".
  appendLine(fd, `${JSON.stringify({ v: 1, seq: 5, ts: 1, kind: "bogus", id: "x", from: "A" })}\n`);
  appendLine(fd, `${JSON.stringify(msg(6))}\n`);

  const { records, skipped } = replay(fd);
  expect(skipped).toBe(2);
  expect(records.filter((r) => r.kind === "msg").map((r) => r.seq)).toEqual([1, 2, 4, 6]);
  closeRoomLog(root, roomId);
});

test("a record with a malformed status ledger is quarantined as invalid", () => {
  // Lines 292-297: a msg whose status is not five {reason, answer} string
  // pairs fails validation — replay skips it without shifting later seqs.
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId);
  appendLine(fd, `${JSON.stringify(msg(1))}\n`);
  const badStatus = {
    is_request_satisfied: { reason: "r", answer: "a" },
    is_in_loop: { reason: "r", answer: "a" },
    is_progress_being_made: { reason: "r", answer: "a" },
    next_speaker: { reason: "r", answer: "a" },
    instruction_or_question: { reason: 42, answer: "a" },
  };
  appendLine(fd, `${JSON.stringify({ ...msg(2), status: badStatus })}\n`);
  appendLine(fd, `${JSON.stringify(msg(3))}\n`);
  const { records, skipped } = replay(fd);
  expect(skipped).toBe(1);
  expect(records.filter((r) => r.kind === "msg").map((r) => r.seq)).toEqual([1, 3]);
  expect(records.filter((r) => r.kind === "gap").length).toBe(1);
  closeRoomLog(root, roomId);
});

// --- 5. roomIdFor is a pure function of the root --------------------------

test("roomIdFor is a pure function of the root, never derived from a session id", () => {
  const a = "/home/u/.omp/artifacts/tree1/local";
  const b = "/home/u/.omp/artifacts/tree2/local";

  expect(roomIdFor(a)).toBe(roomIdFor(a));
  expect(roomIdFor(a)).not.toBe(roomIdFor(b));
  expect(roomIdFor(a)).toMatch(/^r[0-9a-f]{16}$/);
  expect(roomIdFor(a)).not.toBe("local");

  // Same artifacts dir, two different session ids → same root → same room id.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "room-store-"));
  TMP.push(dir);
  const root1 = resolveLocalRoot({ getArtifactsDir: () => dir, getSessionId: () => "sess-1" });
  const root2 = resolveLocalRoot({ getArtifactsDir: () => dir, getSessionId: () => "sess-2" });
  expect(root1).toBe(root2);
  expect(roomIdFor(root1)).toBe(roomIdFor(root2));
  expect(roomIdFor(root1)).not.toContain("sess-1");
  expect(roomIdFor(root1)).not.toContain("sess-2");
});

test("per-kind field violations are quarantined without shifting later seqs", () => {
  // Lines 329-351: each kind's extra shape check. One bad line per arm,
  // all skipped as invalid; the good records keep their seqs.
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId);
  const badPerformative = { ...msg(1), performative: "shout" };
  const badTtl = {
    v: 1,
    seq: 2,
    ts: 1002,
    kind: "claim",
    id: "c2",
    from: "A",
    resource: "t/k",
    ttlMs: NaN,
  };
  const badAction = {
    v: 1,
    seq: 3,
    ts: 1003,
    kind: "member",
    id: "m3",
    from: "A",
    action: "explode",
  };
  const badReason = {
    v: 1,
    seq: 4,
    ts: 1004,
    kind: "release",
    id: "r4",
    from: "A",
    resource: "t/k",
    reason: "vanished",
    prevHolder: "A",
  };
  const badGap = {
    v: 1,
    seq: 5,
    ts: 1005,
    kind: "gap",
    id: "g5",
    from: "system",
    skipped: 1.5,
    reason: "retention",
  };
  for (const bad of [badPerformative, badTtl, badAction, badReason, badGap]) {
    appendLine(fd, `${JSON.stringify(bad)}\n`);
  }
  appendLine(fd, `${JSON.stringify(msg(6))}\n`);
  const { records, skipped } = replay(fd);
  expect(skipped).toBe(5);
  expect(records.filter((r) => r.kind === "msg").map((r) => r.seq)).toEqual([6]);
  closeRoomLog(root, roomId);
});

// --- 6. logPathFor is stable and single-convention ------------------------

test("logPathFor is stable and single-convention, and is the file the store writes", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);

  expect(logPathFor(root, roomId)).toBe(logPathFor(root, roomId));
  expect(logPathFor(root, roomId)).toBe(path.join(root, "room", `${roomId}.jsonl`));

  const fd = roomLogFd(root, roomId);
  appendLine(fd, `${JSON.stringify(msg(1))}\n`);
  expect(fs.existsSync(logPathFor(root, roomId))).toBe(true);

  const files = fs.readdirSync(path.join(root, "room")).filter((f) => f.endsWith(".jsonl"));
  expect(files).toEqual([`${roomId}.jsonl`]);
  closeRoomLog(root, roomId);
});

// --- ids: resourceKey / newMessageId --------------------------------------

test("resourceKey is '<topic>/<key>' and newMessageId is a unique UUID v4", () => {
  expect(resourceKey("build", "api.ts")).toBe("build/api.ts");
  const a = newMessageId();
  const b = newMessageId();
  expect(a).not.toBe(b);
  expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
});

test("validateRecord accepts every kind and rejects missing or wrong-typed fields", () => {
  expect(validateRecord(msg(1))).not.toBeNull();
  expect(
    validateRecord({ v: 1, seq: 1, ts: 1, kind: "msg", id: "x", from: "A", topic: "t" }),
  ).toBeNull();
  expect(validateRecord({ v: 1, seq: 1, ts: 1, kind: "bogus", id: "x", from: "A" })).toBeNull();
  expect(
    validateRecord({ v: 2, seq: 1, ts: 1, kind: "msg", id: "x", from: "A", topic: "t", body: "b" }),
  ).toBeNull();
  expect(
    validateRecord({
      v: 1,
      seq: 1,
      ts: 1,
      kind: "release",
      id: "x",
      from: "A",
      resource: "t/k",
      reason: "nope",
      prevHolder: "A",
    }),
  ).toBeNull();
  expect(validateRecord(null)).toBeNull();
  expect(validateRecord("nope")).toBeNull();
  expect(validateRecord([])).toBeNull();
});

test("validateRecord applies the write path's lease bounds and seq/ts sanity", () => {
  // A lease is minted only through the tool's clamp to [CLAIM_TTL_MIN_MS, CLAIM_TTL_MAX_MS],
  // and seq through `store.seq + 1`; replay is the boundary for on-disk input and must not
  // admit a wider shape than the write path can produce.
  const claim = (over: Record<string, unknown> = {}): unknown => ({
    v: 1,
    seq: 1,
    ts: 1,
    kind: "claim",
    id: "c1",
    from: "A",
    resource: "t/k",
    ttlMs: CLAIM_TTL_MIN_MS,
    ...over,
  });
  expect(validateRecord(claim())).not.toBeNull();
  expect(validateRecord(claim({ ttlMs: CLAIM_TTL_MAX_MS }))).not.toBeNull();
  expect(validateRecord(claim({ ttlMs: CLAIM_TTL_MIN_MS - 1 }))).toBeNull();
  expect(validateRecord(claim({ ttlMs: CLAIM_TTL_MAX_MS + 1 }))).toBeNull();
  expect(validateRecord(claim({ ttlMs: 1e18 }))).toBeNull();
  expect(validateRecord(claim({ seq: 0 }))).toBeNull();
  expect(validateRecord(claim({ ts: Number.POSITIVE_INFINITY }))).toBeNull();
});

test("replay quarantines an out-of-range lease, so it never pins the resource", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  fs.mkdirSync(path.join(root, "room"), { recursive: true });
  const written = [
    msg(1),
    {
      v: 1,
      seq: 2,
      ts: 2000,
      kind: "claim",
      id: "c2",
      from: "Ghost",
      resource: "build/dead",
      // The write path clamps to one day; this never expires and its holder is not registered,
      // so hydrating it would deny every real claimant for the life of the room.
      ttlMs: 1e18,
    },
    msg(3),
  ];
  fs.writeFileSync(
    logPathFor(root, roomId),
    written.map((record) => `${JSON.stringify(record)}\n`).join(""),
  );
  const store = storeFor(root, roomId);
  try {
    expect(store.claims.has("build/dead")).toBe(false);
    expect(store.records.filter((r) => r.kind === "gap" && r.reason === "invalid").length).toBe(1);
    // A later claimant gets the resource: the poisoned line never became a claim.
    expect(grant(store, "build/dead", "Later", CLAIM_TTL_MIN_MS).ok).toBe(true);
    expect(store.claims.get("build/dead")?.holder).toBe("Later");
  } finally {
    store.dispose();
  }
});

test("replay quarantines a seq that goes backwards instead of projecting it", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId);
  appendLine(fd, `${JSON.stringify(msg(5))}\n`);
  appendLine(fd, `${JSON.stringify(msg(3))}\n`);
  const { records, skipped } = replay(fd);
  expect(skipped).toBe(1);
  expect(records.filter((r) => r.kind === "msg").map((r) => r.seq)).toEqual([5]);
  closeRoomLog(root, roomId);
});

test("openRoomLog returns ok for a fresh root and maps a bad path without throwing", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const ok = openRoomLog(root, roomId);
  expect(ok.ok).toBe(true);
  closeRoomLog(root, roomId);

  // A file where the room/ directory must go → mkdir fails (ENOTDIR).
  const badRoot = tempRoot();
  fs.mkdirSync(badRoot, { recursive: true });
  fs.writeFileSync(path.join(badRoot, "room"), "not a dir");
  const bad = openRoomLog(badRoot, roomIdFor(badRoot));
  expect(bad.ok).toBe(false);
  if (!bad.ok)
    expect(["room file not found", "room file unwritable", "room file corrupt"]).toContain(
      bad.error,
    );
});

test("closeRoomLog drops the registry entry and a later roomLogFd reopens the same file", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd1 = roomLogFd(root, roomId);
  appendLine(fd1, `${JSON.stringify(msg(1))}\n`);
  closeRoomLog(root, roomId);
  expect(() => fs.fstatSync(fd1)).toThrow();

  const fd2 = roomLogFd(root, roomId);
  appendLine(fd2, `${JSON.stringify(msg(2))}\n`);
  expect(replay(fd2).records.map((r) => r.seq)).toEqual([1, 2]);
  closeRoomLog(root, roomId);
});

// --- cursors: per-agent, advance on delivery only -------------------------

test("cursors are per-agent, start at logEnd - JOIN_BACKLOG, advance monotonically, lag = logEnd - cursor", () => {
  const store = cursorStore(200);
  expect(initCursor(store, "A")).toBe(200 - JOIN_BACKLOG);
  expect(initCursor(store, "B")).toBe(200 - JOIN_BACKLOG);
  expect(cursorFor(store, "A")).toBe(150);

  bumpCursor(store, "A", 175); // delivery
  expect(cursorFor(store, "A")).toBe(175);
  expect(cursorFor(store, "B")).toBe(150); // per-agent, unaffected
  expect(lagFor(store, "A")).toBe(25);
  expect(lagFor(store, "B")).toBe(50);

  bumpCursor(store, "A", 160); // never rewinds
  expect(cursorFor(store, "A")).toBe(175);

  expect(initCursor(store, "A")).toBe(175); // a rejoin resumes the stored cursor
});

test("lagFor clamps a cursor past logEnd to zero — lag is never negative", () => {
  // cursors.ts lagFor 28-31: cursor ahead of seq (a prune raced a read)
  // reports 0, not a negative lag that would confuse the board math.
  const store = cursorStore(100);
  initCursor(store, "A");
  bumpCursor(store, "A", 150);
  store.seq = 120; // prune moved logEnd below the cursor
  expect(lagFor(store, "A")).toBe(0);
});

test("initCursor clamps to 0 on a short log and cursorFor never mutates (read ≠ advance)", () => {
  const store = cursorStore(10);
  expect(initCursor(store, "A")).toBe(0);

  const fresh = cursorStore(100);
  expect(cursorFor(fresh, "ghost")).toBe(0);
  expect(fresh.cursors.has("ghost")).toBe(false);
});

test("persistOwnCursor / restoreOwnCursor round-trip through appendEntry('chatroom:cursor')", () => {
  const entries: Array<{ type: string; customType: string; data?: unknown }> = [];
  const pi = {
    appendEntry: (customType: string, data?: unknown) => {
      entries.push({ type: "custom", customType, data });
    },
  } as unknown as ExtensionAPI;
  const ctx = {
    sessionManager: { getEntries: () => entries },
  } as unknown as ExtensionContext;

  persistOwnCursor(pi, "r123", 42);
  expect(entries[0].customType).toBe("chatroom:cursor");
  expect(restoreOwnCursor(ctx, "r123")).toBe(42);
  expect(restoreOwnCursor(ctx, "other-room")).toBe(null);
  // Newest-valid-wins: a later corrupt entry on top never shadows the
  // older valid one, and a later valid entry replaces it.
  entries.push({
    type: "custom",
    customType: "chatroom:cursor",
    data: { roomId: "r123", seq: 43 },
  });
  entries.push({ type: "custom", customType: "chatroom:cursor", data: "garbage" });
  expect(restoreOwnCursor(ctx, "r123")).toBe(43);
});

test("restoreOwnCursor skips corrupt cursor entries and non-custom types", () => {
  // cursors.ts isCursorData 80-89 + entry-type filter: entries whose data
  // is not a { roomId, seq } — or whose type is not custom at all — are
  // skipped newest-first, so neither shadows the older valid one.
  const entries: Array<{ type: string; customType: string; data?: unknown }> = [
    { type: "custom", customType: "chatroom:cursor", data: { roomId: "r123", seq: 7 } },
    {
      type: "custom",
      customType: "chatroom:cursor",
      data: { roomId: "r123", seq: "not-a-number" },
    },
    { type: "custom", customType: "chatroom:cursor", data: null },
    { type: "non-custom", customType: "chatroom:cursor", data: { roomId: "r123", seq: 99 } },
  ];
  const ctx = {
    sessionManager: { getEntries: () => entries },
  } as unknown as ExtensionContext;
  expect(restoreOwnCursor(ctx, "r123")).toBe(7);
});
test("restoreOwnCursor ignores hostile cursor seqs (NaN, negative, non-integer)", () => {
  // isCursorData admits only finite non-negative integers: NaN, negatives, and fractional seqs
  // are corruption, never a position — the newest-first walk skips them for the older valid one.
  const entries: Array<{ type: string; customType: string; data?: unknown }> = [
    { type: "custom", customType: "chatroom:cursor", data: { roomId: "r123", seq: 7 } },
    { type: "custom", customType: "chatroom:cursor", data: { roomId: "r123", seq: Number.NaN } },
    { type: "custom", customType: "chatroom:cursor", data: { roomId: "r123", seq: -5 } },
    { type: "custom", customType: "chatroom:cursor", data: { roomId: "r123", seq: 4.5 } },
  ];
  const ctx = {
    sessionManager: { getEntries: () => entries },
  } as unknown as ExtensionContext;
  expect(restoreOwnCursor(ctx, "r123")).toBe(7);
  // … and when nothing valid remains, there is no cursor to resume from.
  const hostileOnly = {
    sessionManager: { getEntries: () => entries.slice(1) },
  } as unknown as ExtensionContext;
  expect(restoreOwnCursor(hostileOnly, "r123")).toBe(null);
});

// --- config: local://room/config.json + flags -----------------------------

test("config: defaults when absent, save/load round-trip, and resolveRoomId persists once", () => {
  const root = tempRoot();
  expect(configPath(root)).toBe(path.join(root, "room", "config.json"));
  expect(loadRoomConfig(root)).toEqual(DEFAULT_ROOM_CONFIG);

  const cfg = { ...DEFAULT_ROOM_CONFIG, claimTtlMs: 1000, maxBodyBytes: 256 };
  saveRoomConfig(root, cfg);
  expect(loadRoomConfig(root)).toEqual(cfg);

  const id = resolveRoomId(root);
  expect(id).toBe(roomIdFor(root));
  expect(loadRoomConfig(root).roomId).toBe(id);
  expect(resolveRoomId(root)).toBe(id); // idempotent — persisted value wins

  saveRoomConfig(root, { ...cfg, roomId: "custom-room" });
  expect(resolveRoomId(root)).toBe("custom-room");
});

test("registerRoomFlags registers the panel shortcut flag; resolveRoomConfig honors the save", () => {
  const flags = new Map<string, { type: string; default?: unknown }>();
  const pi = {
    registerFlag: (
      name: string,
      options: { type: "boolean" | "string"; default?: boolean | string },
    ) => {
      flags.set(name, options);
    },
    getFlag: () => undefined,
  } as unknown as ExtensionAPI;

  registerRoomFlags(pi);
  expect([...flags.keys()].sort()).toEqual(["room-panel-key"]);
  expect(flags.get("room-panel-key")?.type).toBe("string");
  expect(flags.get("room-panel-key")?.default).toBe("");

  const root = tempRoot();
  saveRoomConfig(root, { ...DEFAULT_ROOM_CONFIG, claimTtlMs: 120_000 });
  expect(resolveRoomConfig(pi, root).claimTtlMs).toBe(120_000);
});

test("enforceRetention prunes to the config's logMaxRecords, not the default 5000", () => {
  const root = tempRoot();
  const storeRoot = path.join(root, ".omp-room");
  saveRoomConfig(storeRoot, { ...DEFAULT_ROOM_CONFIG, logMaxRecords: 5 });
  const ctx = {
    cwd: root,
    agent: { id: "A", kind: "main" },
    localProtocolOptions: { root: storeRoot },
    setInterval: () => 0,
    clearInterval: () => {},
  } as unknown as ExtensionContext;
  const store = roomStoreFor(ctx);

  for (let i = 0; i < 10; i++) {
    store.append({ kind: "msg", from: "A", topic: "t", body: "b" });
  }
  expect(store.records.length).toBe(10);

  enforceRetention(store, Date.now());
  // The appended gap occupies one budgeted slot: 4 real records + 1 gap = logMaxRecords.
  expect(store.records.filter((r) => r.kind !== "gap").length).toBe(4);
  expect(store.records.length).toBe(5);
});

test("enforceRetention keeps the idempotency key as a tombstone for its pruned post", () => {
  // R7 — the key's promise ("this post happened once") outlives the record: the key survives
  // the prune pointing at a gone record, so a retry is refused instead of double-posting.
  const root = tempRoot();
  const storeRoot = path.join(root, ".omp-room");
  saveRoomConfig(storeRoot, { ...DEFAULT_ROOM_CONFIG, logMaxRecords: 3 });
  const ctx = {
    cwd: root,
    agent: { id: "A", kind: "main" },
    localProtocolOptions: { root: storeRoot },
    setInterval: () => 0,
    clearInterval: () => {},
  } as unknown as ExtensionContext;
  const store = roomStoreFor(ctx);
  const keyed = store.append({ kind: "msg", from: "A", topic: "t", body: "keyed", idemKey: "k1" });
  for (let i = 0; i < 5; i++) store.append({ kind: "msg", from: "A", topic: "t", body: `f${i}` });
  expect(store.idemKeys.size).toBe(1);
  enforceRetention(store, Date.now());
  // The record is gone from the projection …
  expect(store.byId.has(keyed.id)).toBe(false);
  // … but the key stays, pointing at it (the tool's dangle arm refuses a retry with it).
  expect(store.idemKeys.size).toBe(1);
});

test("enforceRetention at scale drops exactly one prefix behind one gap (mutation: wrong count or over-clear fails)", () => {
  // Mutation target: dropping one short, clearing one extra, or emitting more than one gap
  // changes `skipped`, the first surviving seq, or the byId/idem projection checked below.
  const root = tempRoot();
  const storeRoot = path.join(root, ".omp-room");
  saveRoomConfig(storeRoot, { ...DEFAULT_ROOM_CONFIG, logMaxRecords: 50, logMaxAgeMs: 600_000 });
  const ctx = {
    cwd: root,
    agent: { id: "A", kind: "main" },
    localProtocolOptions: { root: storeRoot },
    setInterval: () => 0,
    clearInterval: () => {},
  } as unknown as ExtensionContext;
  const store = roomStoreFor(ctx);
  const droppedIds: string[] = [];
  for (let i = 0; i < 500; i++) {
    const draft = {
      kind: "msg",
      from: "A",
      topic: "t",
      body: `b${i}`,
      ...(i < 450 ? { idemKey: `k${i}` } : {}),
    } as const;
    const record = store.append(draft as Parameters<RoomStore["append"]>[0]);
    if (i < 450) droppedIds.push(record.id);
  }
  const firstSurvivor = store.records[451].id;
  const gap = enforceRetention(store, Date.now());
  expect(gap).not.toBeNull();
  if (gap === null || gap.kind !== "gap") throw new Error("expected one retention gap");
  expect(gap.skipped).toBe(451);
  expect(store.records.filter((r) => r.kind === "gap").length).toBe(1);
  expect(store.records.filter((r) => r.kind !== "gap").length).toBe(49);
  expect(store.records.at(-1)!.id).toBe(gap.id);
  expect(store.records[0].id).toBe(firstSurvivor);
  for (const id of droppedIds) expect(store.byId.has(id)).toBe(false);
  expect(store.byId.size).toBe(store.records.length);
  // The 450 pruned keys survive as tombstones (refused on retry); only live records resolve.
  expect(store.idemKeys.size).toBe(450);
});

// --- F1: room tool registers card renderers ---

test("room tool registers renderCall/renderResult (nodes-or-rows, no describe backend)", () => {
  // 19.2.0 — tools return pi-tui nodes or a rows object from renderCall/renderResult;
  // `describeCall`/`describeResult` are gone, so the room registers only the pair that loads.
  let tool: Record<string, unknown> | undefined;
  const pi = {
    zod: zodStub,
    registerTool: (def: Record<string, unknown>) => {
      if (def.name === "room") tool = def;
    },
  } as unknown as ExtensionAPI;
  registerRoomTool(pi);
  expect(tool).toBeDefined();
  expect(typeof tool!.renderCall).toBe("function");
  expect(typeof tool!.renderResult).toBe("function");
  expect("describeCall" in tool!).toBe(false);
  expect("describeResult" in tool!).toBe(false);
});

// --- F3: restoreOwnCursor is called by before_agent_start ---

test("before_agent_start restores a persisted cursor when it is higher", async () => {
  const root = tempRoot();
  const storeRoot = path.join(root, ".omp-room");
  const roomId = roomIdFor(storeRoot);

  const entries: Array<{ type: string; customType: string; data?: unknown }> = [
    { type: "custom", customType: "chatroom:cursor", data: { roomId, seq: 80 } },
  ];

  const ctx = {
    cwd: root,
    agent: { id: "A", kind: "main" },
    localProtocolOptions: { root: storeRoot },
    sessionManager: { getEntries: () => entries },
    setInterval: () => 0 as unknown as Timer,
    clearTimer: () => {},
  } as unknown as ExtensionContext;

  const store = roomStoreFor(ctx);
  for (let i = 0; i < 100; i++) {
    store.append({ kind: "msg", from: "A", topic: "t", body: "b" });
  }

  initCursor(store, "A");
  expect(cursorFor(store, "A")).toBe(50);

  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const pi = {
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    appendEntry() {},
    getFlag() {
      return undefined;
    },
    registerFlag() {},
  } as unknown as ExtensionAPI;

  registerHooks(pi);

  let result: unknown;
  for (const handler of handlers.get("before_agent_start") ?? []) {
    result = await handler(
      { type: "before_agent_start", prompt: "hi", systemPrompt: ["BASE"] },
      ctx,
    );
  }

  expect((result as { systemPrompt?: string[] })?.systemPrompt).toBeDefined();
  expect(cursorFor(store, "A")).toBe(80);
});
test("before_agent_start caps a far-future persisted cursor at the log head", async () => {
  // A hostile 1e15 passes validation (a non-negative integer) but must never pin the cursor
  // past every record — the resume bumps to store.seq instead, so later records still arrive.
  const root = tempRoot();
  const storeRoot = path.join(root, ".omp-room");
  const roomId = roomIdFor(storeRoot);

  const entries: Array<{ type: string; customType: string; data?: unknown }> = [
    { type: "custom", customType: "chatroom:cursor", data: { roomId, seq: 1e15 } },
  ];

  const ctx = {
    cwd: root,
    agent: { id: "A", kind: "main" },
    localProtocolOptions: { root: storeRoot },
    sessionManager: { getEntries: () => entries },
    setInterval: () => 0 as unknown as Timer,
    clearTimer: () => {},
  } as unknown as ExtensionContext;

  const store = roomStoreFor(ctx);
  for (let i = 0; i < 100; i++) {
    store.append({ kind: "msg", from: "A", topic: "t", body: "b" });
  }

  initCursor(store, "A");
  expect(cursorFor(store, "A")).toBe(50);

  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const pi = {
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    appendEntry() {},
    getFlag() {
      return undefined;
    },
    registerFlag() {},
  } as unknown as ExtensionAPI;

  registerHooks(pi);

  for (const handler of handlers.get("before_agent_start") ?? []) {
    await handler({ type: "before_agent_start", prompt: "hi", systemPrompt: ["BASE"] }, ctx);
  }

  expect(cursorFor(store, "A")).toBe(store.seq);
  expect(cursorFor(store, "A")).toBe(100);
});

// --- F4: enforceRetention appends the gap via noteGap ---

test("enforceRetention appends a gap record via noteGap", () => {
  const root = tempRoot();
  const storeRoot = path.join(root, ".omp-room");
  saveRoomConfig(storeRoot, { ...DEFAULT_ROOM_CONFIG, logMaxRecords: 5 });
  const ctx = {
    cwd: root,
    agent: { id: "A", kind: "main" },
    localProtocolOptions: { root: storeRoot },
    setInterval: () => 0 as unknown as Timer,
    clearTimer: () => {},
  } as unknown as ExtensionContext;
  const store = roomStoreFor(ctx);

  for (let i = 0; i < 10; i++) {
    store.append({ kind: "msg", from: "A", topic: "t", body: "b" });
  }
  expect(store.records.length).toBe(10);

  const gap = enforceRetention(store, Date.now());
  expect(gap).not.toBeNull();
  expect(gap!.kind).toBe("gap");
  if (gap!.kind !== "gap") throw new Error("expected gap record");
  expect(gap!.skipped).toBe(6);
  expect(gap!.reason).toBe("retention");
  expect(store.records.length).toBe(5); // 4 remaining + 1 gap
});

// --- F5: claim adds topic to heldTopics; classify returns T1 ---

test("claim adds topic to heldTopics and classify returns T1 for that topic", async () => {
  const root = tempRoot();
  const storeRoot = path.join(root, ".omp-room");
  const ctx = {
    cwd: root,
    agent: { id: "A", kind: "main" },
    localProtocolOptions: { root: storeRoot },
    setInterval: () => 0 as unknown as Timer,
    clearTimer: () => {},
  } as unknown as ExtensionContext;
  const store = roomStoreFor(ctx);

  let tool:
    | {
        execute: (
          id: string,
          params: Record<string, unknown>,
          signal: AbortSignal,
          onUpdate: (u: unknown) => void,
          ctx: ExtensionContext,
        ) => Promise<{
          content: Array<{ type: string; text?: string }>;
          details?: Record<string, unknown>;
        }>;
      }
    | undefined;
  const pi = {
    zod: zodStub,
    registerTool: (def: {
      name: string;
      execute: typeof tool extends infer T ? (T extends { execute: infer E } ? E : never) : never;
    }) => {
      if (def.name === "room") tool = def as typeof tool;
    },
  } as unknown as ExtensionAPI;
  registerRoomTool(pi);

  const result = await tool!.execute(
    "test-call",
    { op: "claim", topic: "build", key: "api", ttl: 5000 },
    new AbortController().signal,
    () => {},
    ctx,
  );
  expect(result.details).toMatchObject({ ok: true, op: "claim" });

  const viewer = store.members.get("A")!;
  expect(viewer.heldTopics.has("build")).toBe(true);

  const msg = {
    v: 1,
    seq: 999,
    ts: 1000,
    kind: "msg",
    id: "x",
    from: "B",
    topic: "build",
    body: "b",
  } as RoomRecord;
  expect(classify(msg, viewer)).toBe("T1");
});

// --- F6: post truncates oversized body with read handle ---

test("post truncates an oversized body and appends the read handle", async () => {
  const root = tempRoot();
  const storeRoot = path.join(root, ".omp-room");
  saveRoomConfig(storeRoot, { ...DEFAULT_ROOM_CONFIG, maxBodyBytes: 100_000 });
  const ctx = {
    cwd: root,
    agent: { id: "A", kind: "main" },
    localProtocolOptions: { root: storeRoot },
    setInterval: () => 0 as unknown as Timer,
    clearTimer: () => {},
  } as unknown as ExtensionContext;
  const store = roomStoreFor(ctx);

  let tool:
    | {
        execute: (
          id: string,
          params: Record<string, unknown>,
          signal: AbortSignal,
          onUpdate: (u: unknown) => void,
          ctx: ExtensionContext,
        ) => Promise<{
          content: Array<{ type: string; text?: string }>;
          details?: Record<string, unknown>;
        }>;
      }
    | undefined;
  const pi = {
    zod: zodStub,
    registerTool: (def: {
      name: string;
      execute: typeof tool extends infer T ? (T extends { execute: infer E } ? E : never) : never;
    }) => {
      if (def.name === "room") tool = def as typeof tool;
    },
  } as unknown as ExtensionAPI;
  registerRoomTool(pi);

  // 9000 chars = 2250 tokens > 2048 token budget
  const bigBody = "x".repeat(9000);
  const result = await tool!.execute(
    "test-call",
    { op: "post", topic: "t", body: bigBody },
    new AbortController().signal,
    () => {},
    ctx,
  );
  expect(result.details).toMatchObject({ ok: true, op: "post" });

  const record = store.records[store.records.length - 1]!;
  expect(record.kind).toBe("msg");
  const body = (record as { body: string }).body;
  expect(body.length).toBeLessThan(bigBody.length);
  expect(body).toContain("…");
  expect(body).toContain('room{op:"read"}');
});

// --- F12: appendLine flushes each write (spec §1 "flush each write") -------

test("appendLine fsyncs the fd, so a crash cannot lose the last write", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId);
  const spy = spyOn(fs, "fsyncSync");
  try {
    appendLine(fd, `${JSON.stringify(msg(1))}\n`);
    // I5 says appends are synchronous AND durable; fsync is what makes durability true.
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]).toBe(fd);
  } finally {
    spy.mockRestore();
    closeRoomLog(root, roomId);
  }
});

// --- roomTimers: managed-timer hygiene (plan 001) ---------------------------

test("roomTimers.stop clears through the captured host clearTimer, not the bare global", () => {
  const root = tempRoot();
  const store = storeFor(root, roomIdFor(root));
  const cleared: unknown[] = [];
  let next = 1;
  const ctx = {
    setInterval: () => next++ as unknown as Timer,
    clearTimer: (handle: unknown) => {
      cleared.push(handle);
    },
  } as unknown as ExtensionContext;
  try {
    roomTimers.start(root, ctx);
    roomTimers.stop(root);
    // prune + sweep: exactly the two scheduled handles, via the host clearer.
    expect(cleared).toEqual([1, 2]);
  } finally {
    roomTimers.stop(root); // safe no-op: stop() deletes before clearing
    store.dispose();
  }
});

test("roomTimers.start with no timer API schedules nothing and never throws", () => {
  const root = tempRoot();
  const store = storeFor(root, roomIdFor(root));
  const ctx = {} as unknown as ExtensionContext;
  expect(() => roomTimers.start(root, ctx)).not.toThrow();
  // No entry, so stop is a no-op and no raw timer was ever scheduled.
  expect(() => roomTimers.stop(root)).not.toThrow();
  store.dispose();
});

test("roomTimers prune tick runs enforceRetention on the store", () => {
  // The retention gap occupies a projection slot: with cap 3 and five seeded records, the
  // prune drops three and appends its gap, leaving two real records with the gap inside the cap.
  const root = tempRoot();
  const store = storeFor(root, roomIdFor(root));
  store.config.logMaxRecords = 3;
  const callbacks: Array<() => void> = [];
  const ctx = {
    setInterval: (fn: () => void) => {
      callbacks.push(fn);
      return callbacks.length as unknown as Timer;
    },
    clearTimer: () => {},
  } as unknown as ExtensionContext;
  for (let i = 0; i < 5; i++) store.append({ kind: "msg", from: "A", topic: "t", body: `m${i}` });
  roomTimers.start(root, ctx);
  try {
    expect(callbacks.length).toBe(2);
    callbacks[0]();
    expect(store.records.filter((r) => r.kind !== "gap").length).toBe(2);
    expect(store.records.some((r) => r.kind === "gap")).toBe(true);
  } finally {
    roomTimers.stop(root);
    store.dispose();
  }
});

// --- cross-process single-writer lock (plan 017 followup) --------------------

test("acquire/release round-trips: the lock file appears and disappears", () => {
  const root = tempRoot();
  acquireRoomLock(root);
  expect(fs.existsSync(lockPathFor(root))).toBe(true);
  expect(fs.readFileSync(lockPathFor(root), "utf-8")).toBe(String(process.pid));
  releaseRoomLock(root);
  expect(fs.existsSync(lockPathFor(root))).toBe(false);
});

test("an unreadable lock entry is treated as stale and reaped, not fatal", () => {
  // Lines 56-57: a lock path that cannot be read (here a directory, so
  // readFileSync throws EISDIR) degrades to owner 0 — stale — and the
  // acquire proceeds instead of failing loudly on garbage.
  const root = tempRoot();
  const lockPath = lockPathFor(root);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.mkdirSync(lockPath);
  acquireRoomLock(root);
  expect(fs.readFileSync(lockPath, "utf-8")).toBe(String(process.pid));
  releaseRoomLock(root);
  expect(fs.existsSync(lockPath)).toBe(false);
});

test("a second live holder fails loudly; openRoomLog reports the locked variant", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId); // first opener takes the lock
  try {
    // Simulate a second process: drop the in-process fd entry so roomLogFd re-opens.
    closeRoomLog(root, roomId); // releases fd AND lock — re-acquire to hold it
    acquireRoomLock(root);
    // Same process re-opening hits its OWN live lock: still loud (pid check is honest).
    expect(() => acquireRoomLock(root)).toThrow(/room file locked by pid/);
    const second = openRoomLog(root, roomId);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error).toBe("room file locked by another session");
  } finally {
    releaseRoomLock(root);
    void fd;
  }
});

test("a stale lock from a dead pid is reaped, not fatal", () => {
  const root = tempRoot();
  fs.mkdirSync(`${root}/room`, { recursive: true });
  fs.writeFileSync(lockPathFor(root), "999999999"); // no such pid
  expect(() => acquireRoomLock(root)).not.toThrow();
  expect(fs.readFileSync(lockPathFor(root), "utf-8")).toBe(String(process.pid));
  releaseRoomLock(root);
});

test("a fresh EMPTY lock is another writer mid-create: refused, never unlinked", () => {
  // The create-then-write race in one place: a lock file with no pid used to parse as NaN,
  // count as stale and be unlinked — then the first writer's pid landed on the unlinked inode
  // and BOTH writers believed they owned the room. A young empty file is mid-create, not stale.
  const root = tempRoot();
  const lockPath = lockPathFor(root);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, "");
  let message = "";
  try {
    acquireRoomLock(root);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toContain("being created");
  // The assertion that fails if the old `rmSync` + recreate path comes back: the file survives,
  // still empty, and the second writer did NOT get the room.
  expect(fs.existsSync(lockPath)).toBe(true);
  expect(fs.readFileSync(lockPath, "utf-8")).toBe("");
});

test("an EMPTY lock older than the freshness window is reaped: dead-writer recovery survives", () => {
  const root = tempRoot();
  const lockPath = lockPathFor(root);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, ""); // a create that crashed before it could publish a pid
  const stale = new Date(Date.now() - LOCK_MID_CREATE_MS - 1_000);
  fs.utimesSync(lockPath, stale, stale);
  expect(() => acquireRoomLock(root)).not.toThrow();
  expect(fs.readFileSync(lockPath, "utf-8")).toBe(String(process.pid));
  releaseRoomLock(root);
});

test("two acquirers race from one start: exactly one wins the lock", async () => {
  // A REAL second thread: `link(2)` publishes the lock with its pid in one step, so the loser
  // sees the winner's file (same process pid) instead of an empty window it could reap.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "room-lock-race-"));
  TMP.push(dir);
  const root = path.join(dir, "root");
  fs.mkdirSync(path.join(root, "room"), { recursive: true });
  const logModule = new URL("../src/store/log.ts", import.meta.url).pathname;
  const entry = path.join(dir, "race.ts");
  fs.writeFileSync(
    entry,
    `
    import { parentPort, workerData } from "node:worker_threads";
    import { acquireRoomLock, releaseRoomLock } from ${JSON.stringify(logModule)};
    const start = new Int32Array(workerData.barrier);
    const release = new Int32Array(workerData.barrier, 4, 1);
    parentPort?.postMessage({ ready: true });
    Atomics.wait(start, 0, 0);
    let ok = false;
    let message = "";
    try {
      acquireRoomLock(workerData.root);
      ok = true;
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    parentPort?.postMessage({ done: true, ok, message });
    // Hold the lock until the parent has attempted too: releasing early would let the parent
    // win afterwards and make the "exactly one" assertion flaky for the wrong reason.
    if (ok) {
      Atomics.wait(release, 0, 0);
      releaseRoomLock(workerData.root);
    }
    `,
  );
  const barrier = new SharedArrayBuffer(8);
  const startSignal = new Int32Array(barrier, 0, 1);
  const releaseSignal = new Int32Array(barrier, 4, 1);
  const worker = new Worker(entry, { workerData: { root, barrier } });
  try {
    const ready = Promise.withResolvers<void>();
    worker.once("message", () => ready.resolve());
    worker.once("error", ready.reject);
    await ready.promise;
    const finished = Promise.withResolvers<{ ok: boolean; message: string }>();
    worker.on("message", (payload: unknown) => {
      if (typeof payload !== "object" || payload === null || !("done" in payload)) return;
      const ok = "ok" in payload && payload.ok === true;
      const message =
        "message" in payload && typeof payload.message === "string" ? payload.message : "";
      finished.resolve({ ok, message });
    });
    worker.on("error", finished.reject);
    Atomics.store(startSignal, 0, 1);
    Atomics.notify(startSignal, 0);
    let mainOk = false;
    let mainMessage = "";
    try {
      acquireRoomLock(root);
      mainOk = true;
    } catch (error) {
      mainMessage = error instanceof Error ? error.message : String(error);
    }
    const raced = await finished.promise;
    // The loser names the topology (the winner's pid is this same process), not a phantom path.
    expect([mainOk, raced.ok].filter(Boolean).length).toBe(1);
    expect(mainOk ? raced.message : mainMessage).toContain("another thread of this process");
  } finally {
    Atomics.store(releaseSignal, 0, 1);
    Atomics.notify(releaseSignal, 0);
    releaseRoomLock(root);
    await worker.terminate();
  }
}, 30_000);

test("a lock carrying our OWN pid is named a thread, not another session", () => {
  // 18.17.0 — worker-thread subagents share the process pid, so a lock file that still carries it
  // while THIS thread holds no lock means another thread owns the room. Saying "locked by pid N"
  // there points the agent at itself; the message must name the topology and the setting that
  // fixes it (or the agent retries forever against a room it can never join).
  const root = tempRoot();
  fs.mkdirSync(`${root}/room`, { recursive: true });
  fs.writeFileSync(lockPathFor(root), String(process.pid)); // "another thread" holds it
  let message = "";
  try {
    acquireRoomLock(root);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toContain("another thread of this process");
  expect(message).toContain("task.workerThreads: 0");
  expect(message).not.toMatch(/locked by pid/);
});

test("a real worker thread is detected and refused with the fixing setting", async () => {
  // The probe is the runtime's own `isMainThread`, and the refusal is what a worker-thread agent
  // actually sees. Both are checked inside a REAL worker: a seam would prove nothing about a
  // module graph that Bun builds, and the room depends on exactly that boundary.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "room-worker-"));
  const logModule = new URL("../src/store/log.ts", import.meta.url).pathname;
  const storeModule = new URL("../src/store/room-store.ts", import.meta.url).pathname;
  const entry = path.join(dir, "probe.ts");
  fs.writeFileSync(
    entry,
    `
    import { parentPort } from "node:worker_threads";
    import { isWorkerThread, WORKER_THREAD_REFUSAL } from ${JSON.stringify(logModule)};
    import { roomStoreFor } from ${JSON.stringify(storeModule)};
    let refusal = "";
    try {
      roomStoreFor({
        cwd: ${JSON.stringify(dir)},
        agent: { id: "WorkerA", kind: "sub" },
        getArtifactsDir: () => ${JSON.stringify(dir)},
        getSessionId: () => "worker-a",
      } as never);
    } catch (error) {
      refusal = (error as Error).message;
    }
    parentPort?.postMessage({ worker: isWorkerThread(), refusal, expected: WORKER_THREAD_REFUSAL });
    `,
  );
  const { Worker } = await import("node:worker_threads");
  const result = await new Promise<{ worker: boolean; refusal: string; expected: string }>(
    (resolve) => {
      const worker = new Worker(entry);
      worker.on("message", (message: unknown) =>
        resolve(message as { worker: boolean; refusal: string; expected: string }),
      );
      worker.on("error", (error: Error) =>
        resolve({ worker: false, refusal: `worker error: ${error.message}`, expected: "" }),
      );
    },
  );
  expect(result.worker).toBe(true);
  expect(result.refusal).toBe(result.expected);
}, 30_000); // a real worker boots its own module graph; the 5s default is not enough under a full-suite run

test("releaseRoomLock never unlinks another owner's lock", () => {
  const root = tempRoot();
  fs.mkdirSync(`${root}/room`, { recursive: true });
  fs.writeFileSync(lockPathFor(root), "999999999");
  releaseRoomLock(root); // not our pid → must not unlink
  expect(fs.existsSync(lockPathFor(root))).toBe(true);
});

// --- wait-edge eviction on dispose (the graph is per-root global state) -------

test("disposeRoomSession evicts the room's wait edges with its other per-root state", () => {
  // forgetWaitEdges was dead code: nothing called it, so a disposed room's
  // wait graph lived in the global map for the life of the process. A stale
  // edge makes a LATER room on the same root see a phantom cycle.
  const root = tempRoot();
  const ctx = {
    cwd: root,
    agent: { id: "A", kind: "main" },
    localProtocolOptions: { root },
    setInterval: () => 0,
    clearInterval: () => {},
  } as unknown as ExtensionContext;
  const store = roomStoreFor(ctx);
  // A waits B, B waits A: a real cycle while both edges are live.
  setWaitEdges(store.root, "A", [{ kind: "agent", agentId: "B" }]);
  setWaitEdges(store.root, "B", [{ kind: "agent", agentId: "A" }]);
  expect(
    findWaitCycle(store.root, "A", [{ kind: "agent", agentId: "B" }], () => undefined),
  ).not.toBeNull();
  disposeRoomSession(ctx);
  // After dispose the graph is gone: the same query finds no cycle.
  expect(
    findWaitCycle(store.root, "A", [{ kind: "agent", agentId: "B" }], () => undefined),
  ).toBeNull();
});

test("findWaitCycle detects a first-waiter self-cycle with no prior edges", () => {
  // No setWaitEdges call: the root has no edge map at all. A wait for a message from oneself
  // still closes a cycle (only the waiter could satisfy it, and it is blocked).
  const root = tempRoot();
  expect(findWaitCycle(root, "A", [{ kind: "message", from: "A" }], () => undefined)).toEqual([
    "A",
    "A",
  ]);
  // … while an unsatisfiable-by-anyone wait with no self-reference stays clean.
  expect(findWaitCycle(root, "B", [{ kind: "message", from: "C" }], () => undefined)).toBeNull();
});

test("findWaitCycle follows a filterless message wait to any other blocked agent", () => {
  // A filterless-waits (any sender satisfies it); B waits for a message from R; R waits for a
  // message from A. R's walk: R → A (named sender) → B (A's wait is satisfiable by the blocked
  // B) → R (B's named sender) — a three-agent cycle through the filterless wait.
  const root = tempRoot();
  setWaitEdges(root, "A", [{ kind: "message" }]);
  setWaitEdges(root, "B", [{ kind: "message", from: "R" }]);
  expect(findWaitCycle(root, "R", [{ kind: "message", from: "A" }], () => undefined)).toEqual([
    "R",
    "A",
    "B",
    "R",
  ]);
  // … while an outsider whose wait resolves via an unblocked agent stays clean.
  expect(findWaitCycle(root, "C", [{ kind: "message", from: "D" }], () => undefined)).toBeNull();
});
test("disposeRoomSession forgets delivered-T0 marks, so a later room re-sends owed steers", () => {
  const root = tempRoot();
  const ctx = {
    cwd: root,
    agent: { id: "A", kind: "main" },
    localProtocolOptions: { root },
    setInterval: () => 0,
    clearInterval: () => {},
  } as unknown as ExtensionContext;
  const store = roomStoreFor(ctx);
  markDeliveredT0(store.root, "B", 7);
  expect(deliveredT0s(store.root, "B").has(7)).toBe(true);
  disposeRoomSession(ctx);
  // Forgotten with the rest of the per-root state: a later room on the
  // same root must not inherit already-told steers.
  expect(deliveredT0s(store.root, "B").size).toBe(0);
});

test("records with non-string array fields are quarantined as invalid", () => {
  // Lines 287-288 via 320/323: mention/dependsOn must be string arrays —
  // a number inside (or a bare string) fails validation and the line is skipped.
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId);
  appendLine(fd, `${JSON.stringify({ ...msg(1), mention: ["A", 42] })}\n`);
  appendLine(fd, `${JSON.stringify({ ...msg(2), dependsOn: "build/step" })}\n`);
  appendLine(fd, `${JSON.stringify(msg(3))}\n`);
  const { records, skipped } = replay(fd);
  expect(skipped).toBe(2);
  expect(records.filter((r) => r.kind === "msg").map((r) => r.seq)).toEqual([3]);
  closeRoomLog(root, roomId);
});

test("replay admits a valid status ledger but quarantines bad wait/delivered shapes", () => {
  // Lines 299 + 341-351: a msg whose status is five valid {reason, answer}
  // pairs passes (isStatusObject true); a wait with a bad outcome and a
  // delivered with a non-integer seq do not.
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId);
  const goodStatus = {
    is_request_satisfied: { reason: "r", answer: "a" },
    is_in_loop: { reason: "r", answer: "a" },
    is_progress_being_made: { reason: "r", answer: "a" },
    next_speaker: { reason: "r", answer: "a" },
    instruction_or_question: { reason: "r", answer: "a" },
  };
  appendLine(fd, `${JSON.stringify({ ...msg(1), status: goodStatus })}\n`);
  appendLine(
    fd,
    `${JSON.stringify({ v: 1, seq: 2, ts: 1002, kind: "wait", id: "w2", from: "A", waited: "claim", target: "t/k", outcome: "bogus", enqueuedAt: 1 })}\n`,
  );
  appendLine(
    fd,
    `${JSON.stringify({ v: 1, seq: 3, ts: 1003, kind: "delivered", id: "d3", from: "A", deliveredSeq: 1.5, tier: "T1" })}\n`,
  );
  appendLine(fd, `${JSON.stringify(msg(4))}\n`);
  const { records, skipped } = replay(fd);
  expect(skipped).toBe(2);
  expect(records.filter((r) => r.kind === "msg").map((r) => r.seq)).toEqual([1, 4]);
  closeRoomLog(root, roomId);
});

test("a wait record with a non-finite enqueue time is quarantined as invalid", () => {
  // Line 343: enqueuedAt must be finite — NaN serialises to null, which fails.
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId);
  appendLine(
    fd,
    `${JSON.stringify({ v: 1, seq: 1, ts: 1001, kind: "wait", id: "w1", from: "A", waited: "claim", target: "t/k", outcome: "timeout", enqueuedAt: "soon" })}\n`,
  );
  appendLine(fd, `${JSON.stringify(msg(2))}\n`);
  const { records, skipped } = replay(fd);
  expect(skipped).toBe(1);
  expect(records.filter((r) => r.kind === "msg").map((r) => r.seq)).toEqual([2]);
  closeRoomLog(root, roomId);
});

test("openRoomLog on an unwritable location reports unwritable, never throws", () => {
  // Line 404: EACCES/EPERM/EROFS maps to "room file unwritable".
  const dir = tempRoot();
  const ro = path.join(dir, "ro");
  fs.mkdirSync(ro, { recursive: true });
  fs.chmodSync(ro, 0o555);
  try {
    const res = openRoomLog(path.join(ro, "sub"), "r1234567890abcdef");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("room file unwritable");
  } finally {
    fs.chmodSync(ro, 0o755);
  }
});

// --- P1: the sweep carries EVERY record it appends ------------------------
//
// A claim sweep appends a `release{reason:"expired"}` and, when someone is queued on the resource,
// `resolveWaiters` appends the promoted `claim` — both INSIDE the `claimSweepMs` tick, i.e. outside
// any op's batch. The notifier used to be handed the expiry batch only, so the promoted claim was
// carried to NO delivery pass: it is T1 for the topic's followers and reached none of them, and it
// sat in their pending set pinning `cursorCap` at its `seq - 1` (T2 advancement frozen, the
// coalesced "N new message(s)" line re-emitted on every later pass). The retention `gap` record
// already rides the next pass (I13); this is its sibling producer.

test("the claim sweep hands the notifier every record it appended, not just the release", async () => {
  const root = tempRoot();
  const storeRoot = path.join(root, ".omp-room");
  const ctx = {
    cwd: root,
    agent: { id: "Main", kind: "main" },
    localProtocolOptions: { root: storeRoot },
    setInterval: () => 0 as unknown as Timer,
    clearTimer: () => {},
  } as unknown as ExtensionContext;
  const store = roomStoreFor(ctx);
  // Two followers of the topic the lease belongs to, and a third agent queued on the lease.
  for (const id of ["Follower1", "Follower2"]) {
    store.members.set(id, {
      agentId: id,
      joinedAtSeq: 0,
      topics: new Set(["build"]),
      muted: new Set(),
      threadRoots: new Set(),
      heldTopics: new Set(),
    });
  }
  // A TTL of zero is already past: the very first tick expires it.
  store.append({ kind: "claim", from: "Holder", resource: "build/step", ttlMs: 0 });
  enqueueWaiter(store, "build/step", "Waiter");

  const handed: Array<{ expiries: number; appended: readonly RoomRecord[] }> = [];
  registerSweepNotifier(store.root, (expired, appended) => {
    handed.push({ expiries: expired.length, appended });
  });

  // The sweep is the second interval the store schedules; drive that body directly.
  const intervals: Array<() => unknown> = [];
  roomTimers.stop(store.root);
  roomTimers.start(store.root, {
    ...ctx,
    setInterval: (cb: () => unknown) => {
      intervals.push(cb);
      return 0 as unknown as Timer;
    },
  } as unknown as ExtensionContext);
  expect(intervals.length).toBe(2);
  await intervals[1]!();

  expect(handed.length).toBe(1);
  expect(handed[0]!.expiries).toBe(1);
  const carried: readonly RoomRecord[] = handed[0]?.appended ?? [];
  // MUTATION-SENSITIVE: while the notifier was handed `expired` alone, this list was empty —
  // the promoted `claim` was appended to the log and carried to no pass at all.
  expect(carried.map((r) => r.kind)).toEqual(["release", "claim"]);
  const promoted = carried.find((r) => r.kind === "claim");
  if (promoted?.kind !== "claim") throw new Error("expected the promoted claim");
  expect(promoted.from).toBe("Waiter");
  expect(store.claims.get("build/step")?.holder).toBe("Waiter");
});

test("the sweep's promoted claim is delivered to the topic's followers", async () => {
  // The consumer side of the same fix: the notifier `before_agent_start` registers runs a delivery
  // pass over every record the sweep appended. Before it, nothing carried the promoted claim, so a
  // follower's cursor stopped one seq BELOW it (the release's T2 bump is capped at the owed floor)
  // and no message was ever sent.
  const root = tempRoot();
  const storeRoot = path.join(root, ".omp-room");
  const sent: RoomRecord[] = [];
  const session = {
    sendCustomMessage: async (payload: { details?: RoomRecord }) => {
      if (payload?.details !== undefined) sent.push(payload.details);
      return true;
    },
  };
  const ctx = {
    cwd: root,
    agent: { id: "Main", kind: "main" },
    localProtocolOptions: { root: storeRoot },
    sessionManager: { getEntries: () => [] },
    setInterval: () => 0 as unknown as Timer,
    // `sendBounded` needs a deadline timer, or the send is issued and never counted.
    setTimeout: () => 0 as unknown as Timer,
    clearTimer: () => {},
  } as unknown as ExtensionContext;
  const store = roomStoreFor(ctx);
  const followers = ["Follower1", "Follower2"];
  try {
    for (const id of followers) {
      // A live session: `deliver` skips a target with no session, so the fake is what makes a T1
      // observable.
      AgentRegistry.global().register({
        id,
        displayName: id,
        kind: "sub",
        status: "idle",
        session: session as never,
      });
      store.members.set(id, {
        agentId: id,
        joinedAtSeq: 0,
        topics: new Set(["build"]),
        muted: new Set(),
        threadRoots: new Set(),
        heldTopics: new Set(),
      });
    }
    store.append({ kind: "claim", from: "Holder", resource: "build/step", ttlMs: 0 });
    // The followers are up to date through the grant: the sweep's records are the only pending.
    for (const id of followers) bumpCursor(store, id, store.seq);

    const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
    const pi = {
      on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      appendEntry() {},
      getFlag() {
        return undefined;
      },
      registerFlag() {},
      logger: { warn() {} },
      sendMessage() {},
    } as unknown as ExtensionAPI;
    registerHooks(pi);
    for (const handler of handlers.get("before_agent_start") ?? []) {
      await handler({ type: "before_agent_start", prompt: "hi", systemPrompt: ["BASE"] }, ctx);
    }
    enqueueWaiter(store, "build/step", "Waiter");

    const intervals: Array<() => unknown> = [];
    roomTimers.stop(store.root);
    roomTimers.start(store.root, {
      ...ctx,
      setInterval: (cb: () => unknown) => {
        intervals.push(cb);
        return 0 as unknown as Timer;
      },
    } as unknown as ExtensionContext);
    expect(intervals.length).toBe(2);
    await intervals[1]!();

    const promoted = store.records.find((r) => r.kind === "claim" && r.from === "Waiter");
    if (promoted === undefined) throw new Error("expected the promoted claim");
    // MUTATION-SENSITIVE: with only the expiry batch handed to the notifier, `sent` stayed EMPTY
    // and each follower's cursor stopped at the seq just below the promoted claim.
    expect(sent.map((r) => r.kind)).toEqual(["claim", "claim"]);
    expect(sent.every((r) => r.kind === "claim" && r.from === "Waiter")).toBe(true);
    for (const id of followers) expect(cursorFor(store, id)).toBe(promoted.seq);
  } finally {
    AgentRegistry.resetGlobalForTests();
  }
});

// --- plan 023: single replay projection, release pruning, reset() leaks --------
//
// Opening a room used to project claim/release records twice — once through
// `project()` in the replay loop and again through `hydrateClaims()` — so a
// replayed ownership change bumped the generation a second time. These tests
// reopen the root (evict + storeFor) and compare the reopened generations,
// heldTopics, and idempotency state against the live store.

/** Evict the cached store and reopen the root from the on-disk log. */
function reopenStore(root: string): RoomStore {
  // `storeFor` bumps the root refcount per call and `dispose()` drops one
  // ref, so eviction needs one dispose per outstanding storeFor: the
  // creation call plus this helper's own lookup call.
  const before = storeFor(root, roomIdFor(root));
  before.dispose();
  before.dispose();
  return storeFor(root, roomIdFor(root));
}

test("reopen after claim → renew → renew keeps the generation (no double projection)", () => {
  // Live: A grants (gen 1), renews twice (same holder — stays 1). A reopen
  // must reproduce gen 1: the old second pass re-applied the R1 rule
  // against final state and bumped once per extra claim record.
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const s = storeFor(root, roomId);
  expect(grant(s, "build/step", "A", 60_000).ok).toBe(true);
  expect(renew(s, "build/step", "A", 60_000).ok).toBe(true);
  expect(renew(s, "build/step", "A", 60_000).ok).toBe(true);
  const liveGen = s.claims.get("build/step")?.gen;
  expect(liveGen).toBe(1);

  const r = reopenStore(root);
  try {
    expect(r.claims.get("build/step")?.holder).toBe("A");
    expect(r.claims.get("build/step")?.gen).toBe(liveGen);
  } finally {
    r.dispose();
  }
});

test("reopen after a reclaim chain matches live generations exactly", () => {
  // MUTATION-SENSITIVE: the discriminating case. Live, A → release →
  // promote B lands on gen 2. The old second pass replayed the stale
  // `claim A` record against final state (holder B) and bumped again, so
  // the reopen diverged to a higher generation and the R1 fence refused
  // the current holder.
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const s = storeFor(root, roomId);
  expect(grant(s, "build/step", "A", 60_000).ok).toBe(true);
  enqueueWaiter(s, "build/step", "B");
  expect(release(s, "build/step", "A", "released")).toBe(true); // promotes B
  const liveGen = s.claims.get("build/step")?.gen;
  expect(s.claims.get("build/step")?.holder).toBe("B");

  const r = reopenStore(root);
  try {
    expect(r.claims.get("build/step")?.holder).toBe("B");
    expect(r.claims.get("build/step")?.gen).toBe(liveGen);
  } finally {
    r.dispose();
  }
});

test("reopen after release prunes heldTopics (no held topic without a live claim)", () => {
  // A claims build/api, releases it, then claims build/other under the same
  // topic: the release prune must drop "build" only when NO live claim of
  // A remains under it. After the reopen the holder's heldTopics must be
  // empty and a msg on the topic must classify T2, not T1.
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const s = storeFor(root, roomId);
  s.members.set("A", {
    agentId: "A",
    joinedAtSeq: 0,
    topics: new Set(),
    muted: new Set(),
    threadRoots: new Set(),
    heldTopics: new Set(),
  });
  expect(grant(s, "build/api", "A", 60_000).ok).toBe(true);
  expect(s.members.get("A")?.heldTopics.has("build")).toBe(true);
  expect(release(s, "build/api", "A", "released")).toBe(true);
  expect(s.members.get("A")?.heldTopics.has("build")).toBe(false);

  const r = reopenStore(root);
  try {
    // Membership is session state, but the prune is observable through the
    // reopened member entry: no live claim under "build" may leave it held.
    const member = r.members.get("A");
    if (member !== undefined) expect(member.heldTopics.has("build")).toBe(false);
    expect(r.claims.has("build/api")).toBe(false);
    // And a claim that survives the reopen keeps its topics mirror.
    r.members.set("B", {
      agentId: "B",
      joinedAtSeq: 0,
      topics: new Set(),
      muted: new Set(),
      threadRoots: new Set(),
      heldTopics: new Set(),
    });
    expect(grant(r, "build/api", "B", 60_000).ok).toBe(true);
    expect(r.members.get("B")?.heldTopics.has("build")).toBe(true);
  } finally {
    r.dispose();
  }
});

test("reset() restarts generations: a re-grant starts at 1", () => {
  // The zombie fence keys on generations surviving the release; `reset()`
  // wipes the log, so a reused generation would fence a FRESH holder.
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const s = storeFor(root, roomId);
  try {
    expect(grant(s, "build/step", "A", 60_000).ok).toBe(true);
    expect(release(s, "build/step", "A", "released")).toBe(true);
    expect(grant(s, "build/step", "B", 60_000).ok).toBe(true);
    expect(s.claims.get("build/step")?.gen).toBe(2);

    s.reset();
    expect(s.claimGens.size).toBe(0);
    expect(grant(s, "build/step", "C", 60_000).ok).toBe(true);
    expect(s.claims.get("build/step")?.gen).toBe(1);
  } finally {
    s.dispose();
  }
});

test("reset() drops the idempotency index: a retried key posts fresh", () => {
  // Without a reset the duplicate is still suppressed (the R7 promise);
  // after a reset the wiped log cannot produce the prior record, so the
  // key must post fresh instead of aliasing a ghost.
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const s = storeFor(root, roomId);
  try {
    const first = s.append({ kind: "msg", from: "A", topic: "t", body: "b", idemKey: "k1" });
    expect(s.idemKeys.size).toBe(1);
    // The pre-reset duplicate is suppressed at the index level: the key
    // still maps to the first record's id (025 changed the value from seq to id).
    expect(s.idemKeys.get(idemIndexKey("A", "k1"))).toBe(first.id);

    s.reset();
    expect(s.idemKeys.size).toBe(0);
    const second = s.append({ kind: "msg", from: "A", topic: "t", body: "b", idemKey: "k1" });
    expect(s.records).toHaveLength(1);
    expect(second.seq).toBe(1);
    expect(s.idemKeys.get(idemIndexKey("A", "k1"))).toBe(second.id);
  } finally {
    s.dispose();
  }
});
// --- plan 026: dispose scope + per-root registry eviction ----------------------

/** A session ctx on one shared cwd (→ one shared room root), differing only by agent id. */
function sessionOn(root: string, id: string): ExtensionContext {
  return {
    cwd: root,
    agent: { id, kind: "main" },
    localProtocolOptions: { root },
    setInterval: () => 0,
    clearInterval: () => {},
  } as unknown as ExtensionContext;
}

/** White-box leak probe: the per-root global maps are globalThis-anchored by design (I2/K9), so a test can ask whether a root still holds an entry without new production surface. */
function hasRegistryEntry(mapKey: string, entryKey: string): boolean {
  const map = (globalThis as Record<string, unknown>)[mapKey];
  return map instanceof Map ? map.has(entryKey) : false;
}

test("disposing one of two sessions keeps the survivor's delivered marks and wait edges", () => {
  // The first session to leave must not wipe per-ROOT state a still-live session depends on:
  // GIVEN marks (the next pass would re-send T0s as a wake+steer storm) or wait edges (blinding
  // cycle detection for still-waiting peers).
  const root = tempRoot();
  const ctxA = sessionOn(root, "A");
  const ctxB = sessionOn(root, "B");
  const store = roomStoreFor(ctxA);
  roomStoreFor(ctxB);
  markDeliveredT0(store.root, "B", 7);
  setWaitEdges(store.root, "A", [{ kind: "agent", agentId: "B" }]);
  setWaitEdges(store.root, "B", [{ kind: "agent", agentId: "A" }]);
  expect(
    findWaitCycle(store.root, "A", [{ kind: "agent", agentId: "B" }], () => undefined),
  ).not.toBeNull();

  disposeRoomSession(ctxA);
  // B still lives: its marks and the graph survive A's departure.
  expect(deliveredT0s(store.root, "B").has(7)).toBe(true);
  expect(
    findWaitCycle(store.root, "A", [{ kind: "agent", agentId: "B" }], () => undefined),
  ).not.toBeNull();

  disposeRoomSession(ctxB); // last session → evicted
  expect(deliveredT0s(store.root, "B").size).toBe(0);
  expect(
    findWaitCycle(store.root, "A", [{ kind: "agent", agentId: "B" }], () => undefined),
  ).toBeNull();
});

/** Seed every per-root global registry for the eviction tests below. */
async function seedRootRegistries(store: RoomStore, ctx: ExtensionContext): Promise<void> {
  AgentRegistry.resetGlobalForTests(); // no recipients: the delivery pass settles with no targets
  markDeliveredT0(store.root, "B", 7);
  setWaitEdges(store.root, "B", [{ kind: "agent", agentId: "A" }]);
  await notifyRecipients({} as ExtensionAPI, ctx, store, [], "A"); // DELIVERY_CHAIN
  __compactTest.setSpendToday(store.root, 5); // SPEND
  await withWriteMutex(store.root, async () => {}); // MUTEX
  openTreeStore(store.treePath, 0).ready(); // QUEUES (seed only — no disk writes)
  Bun.env[DIGEST_STATS_ENV] = "1";
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "room-digest-")), "stats.jsonl");
  TMP.push(path.dirname(out));
  Bun.env[DIGEST_STATS_PATH_ENV] = out;
  try {
    recordDigestTurn(store, "render"); // PREV_DIGESTS
  } finally {
    delete Bun.env[DIGEST_STATS_ENV];
    delete Bun.env[DIGEST_STATS_PATH_ENV];
  }
}

function expectRegistriesSeeded(root: string, treePath: string): void {
  expect(hasRegistryEntry("__roomDeliveredT0", root)).toBe(true);
  expect(hasRegistryEntry("__roomWaitEdges", root)).toBe(true);
  expect(hasRegistryEntry("__roomDeliveryChain", root)).toBe(true);
  expect(hasRegistryEntry("__roomCompactionSpend", root)).toBe(true);
  expect(hasRegistryEntry("__roomCompactionMutex", root)).toBe(true);
  expect(hasRegistryEntry("__roomTreeReady", treePath)).toBe(true);
  expect(hasRegistryEntry("__roomPrevDigests", root)).toBe(true);
}

function expectRegistriesEvicted(root: string, treePath: string): void {
  expect(hasRegistryEntry("__roomDeliveredT0", root)).toBe(false);
  expect(hasRegistryEntry("__roomWaitEdges", root)).toBe(false);
  expect(hasRegistryEntry("__roomDeliveryChain", root)).toBe(false);
  expect(hasRegistryEntry("__roomCompactionSpend", root)).toBe(false);
  expect(hasRegistryEntry("__roomCompactionMutex", root)).toBe(false);
  expect(hasRegistryEntry("__roomTreeReady", treePath)).toBe(false);
  expect(hasRegistryEntry("__roomPrevDigests", root)).toBe(false);
}

test("last-session dispose evicts every per-root global registry", async () => {
  // Five maps keyed by root leaked one entry per root for process life; the last dispose evicts all.
  const root = tempRoot();
  const ctx = sessionOn(root, "A");
  const store = roomStoreFor(ctx);
  await seedRootRegistries(store, ctx);
  expectRegistriesSeeded(store.root, store.treePath);

  disposeRoomSession(ctx);
  expectRegistriesEvicted(store.root, store.treePath);
});

test("resetRoomStores evicts every per-root global registry", async () => {
  // The test seam must evict everything dispose evicts, or tests leak state between files.
  const root = tempRoot();
  const ctx = sessionOn(root, "A");
  const store = roomStoreFor(ctx);
  await seedRootRegistries(store, ctx);
  expectRegistriesSeeded(store.root, store.treePath);

  resetRoomStores();
  expectRegistriesEvicted(store.root, store.treePath);
});
// --- Step 4: bounded replay without truncating history -----------------------

test("bounded replay holds the tail plus one gap and skips the whole-file read", () => {
  // A fixture log longer than the bound: the projection holds the tail + a leading
  // gap{reason:retention} marker, the JSONL keeps every line (K19), and the read is bounded
  // (asserted via an fstat-size-independent seam: spy on readSync's byte counts).
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId);
  const N = 60;
  for (let i = 1; i <= N; i++) appendLine(fd, `${JSON.stringify(msg(i))}\n`);
  const readSpy = spyOn(fs, "readSync");
  try {
    const bound = 10;
    const { records, skipped } = replay(fd, { maxRecords: bound, tailBytes: 4096 });
    // Tail + exactly one leading marker; the marker reuses the first kept seq (M-2).
    expect(records).toHaveLength(bound + 1);
    expect(records[0]!.kind).toBe("gap");
    if (records[0]!.kind !== "gap") throw new Error("expected a leading gap");
    expect(records[0]!.reason).toBe("retention");
    expect(records[0]!.skipped).toBe(N - bound);
    expect(records[0]!.seq).toBe(N - bound + 1);
    expect(records.slice(1).map((r) => r.seq)).toEqual(
      Array.from({ length: bound }, (_, i) => N - bound + 1 + i),
    );
    expect(skipped).toBe(N - bound);
    // Bounded: never asked for more than the tail window in one read. The typed tuple only
    // names the 3-arg form, so index through unknown for the (fd, buf, off, len, pos) shape.
    const maxAsked = Math.max(
      ...readSpy.mock.calls.map((c) => {
        const len = (c as unknown as ArrayLike<unknown>)[3];
        return typeof len === "number" ? len : 0;
      }),
    );
    expect(maxAsked).toBeLessThanOrEqual(4096);
  } finally {
    readSpy.mockRestore();
    closeRoomLog(root, roomId);
  }
  // K19: the file still holds every line.
  expect(readLines(logPathFor(root, roomId))).toHaveLength(N);
});

test("bounded replay falls back to full replay when the file is small", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId);
  for (let i = 1; i <= 5; i++) appendLine(fd, `${JSON.stringify(msg(i))}\n`);
  const { records, skipped } = replay(fd, { maxRecords: 100, tailBytes: 1_048_576 });
  expect(records.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5]);
  expect(records.some((r) => r.kind === "gap")).toBe(false);
  expect(skipped).toBe(0);
  closeRoomLog(root, roomId);
});

test("reopen past the bound replays the tail: seq survives, head is a gap", () => {
  // The retention interaction, end to end: open with a tiny cap, so the projection holds the
  // tail + gap; the next append still mints store.seq + 1 (no seq reuse), and retention agrees
  // about the head on the next prune. 200 records so the log exceeds the
  // logMaxRecords(5) + REPLAY_TAIL_MARGIN(100) bound and the head is actually cut.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "room-store-"));
  TMP.push(dir);
  const root = `${dir}/.omp-room`;
  saveRoomConfig(root, { ...DEFAULT_ROOM_CONFIG, logMaxRecords: 5 });
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId);
  const N = 200;
  for (let i = 1; i <= N; i++) appendLine(fd, `${JSON.stringify(msg(i))}\n`);
  closeRoomLog(root, roomId);
  resetRoomStores();
  const ctx = {
    cwd: dir,
    agent: { id: "A", kind: "main" },
  } as unknown as ExtensionContext;
  const store = roomStoreFor(ctx);
  try {
    expect(store.seq).toBe(N);
    expect(store.records[0]!.kind).toBe("gap");
    expect(store.records.at(-1)!.seq).toBe(N);
    const next = store.append({ kind: "msg", from: "A", topic: "t", body: "after" });
    expect(next.seq).toBe(N + 1);
    const gap = enforceRetention(store, Date.now());
    expect(gap).not.toBeNull();
  } finally {
    store.dispose();
  }
});

// --- bounded replay: compact state checkpoint -------------------------------

test("reopen past the replay bound recovers an old claim, idem key and cursor from a carried snapshot", () => {
  const dir = tempRoot();
  const root = `${dir}/.omp-room`;
  saveRoomConfig(root, { ...DEFAULT_ROOM_CONFIG, logMaxRecords: 5 });
  const roomId = roomIdFor(root);
  const s = storeFor(root, roomId);
  expect(grant(s, "build/step", "A", 60_000).ok).toBe(true);
  const keyed = s.append({
    kind: "msg",
    from: "A",
    topic: "t",
    body: "keyed",
    idemKey: "old-key",
  });
  bumpCursor(s, "A", 2);

  // Fill beyond logMaxRecords + margin: the original state records fall outside the replay
  // tail, while an interval checkpoint carries their projection forward.
  const bound = 5 + REPLAY_TAIL_MARGIN;
  const total = bound + SNAPSHOT_INTERVAL + 10;
  for (let seq = s.seq + 1; seq <= total; seq++) {
    s.append({ kind: "msg", from: "A", topic: "t", body: `fill-${seq}` });
  }
  const bounded = replay(roomLogFd(root, roomId), {
    maxRecords: bound,
    tailBytes: 4_194_304,
  });
  const firstKept = bounded.records.find((r) => r.kind !== "gap");
  expect(firstKept).toBeDefined();
  expect(firstKept!.seq).toBeGreaterThan(2);
  expect(bounded.records.some((r) => stateOf(r) !== null)).toBe(true);

  const r = reopenStore(root);
  try {
    expect(r.claims.get("build/step")?.holder).toBe("A");
    expect(r.claims.get("build/step")?.gen).toBe(1);
    expect(r.idemKeys.get(idemIndexKey("A", "old-key"))).toBe(keyed.id);
    expect(r.cursors.get("A")).toBe(2);
  } finally {
    r.dispose();
  }
});

test("a checkpoint past the entry cap stays bounded, is marked truncated, and replays recent state", () => {
  const dir = tempRoot();
  const root = `${dir}/.omp-room`;
  saveRoomConfig(root, { ...DEFAULT_ROOM_CONFIG, logMaxRecords: 5 });
  const roomId = roomIdFor(root);
  const s = storeFor(root, roomId);

  expect(grant(s, "build/step", "A", 60_000).ok).toBe(true);
  expect(release(s, "build/step", "A", "released")).toBe(true);
  expect(grant(s, "build/step", "B", 60_000).ok).toBe(true);
  expect(s.claimGens.get("build/step")).toBe(2);

  let recentId = "";
  for (let i = 0; i < SNAPSHOT_MAX_ENTRIES + 1; i++) {
    const record = s.append({
      kind: "msg",
      from: "A",
      topic: "t",
      body: `key-${i}`,
      idemKey: `k${i}`,
    });
    if (i === SNAPSHOT_MAX_ENTRIES) recentId = record.id;
  }

  const checkpointSeq = SNAPSHOT_INTERVAL * (Math.floor(s.seq / SNAPSHOT_INTERVAL) + 1);
  while (s.seq < checkpointSeq) {
    s.append({ kind: "msg", from: "A", topic: "t", body: "fill" });
  }
  const checkpoint = s.records.find((r) => r.seq === checkpointSeq);
  expect(checkpoint).toBeDefined();
  const snapshot = checkpoint === undefined ? null : stateOf(checkpoint);
  expect(snapshot).not.toBeNull();
  if (snapshot === null) throw new Error("expected a bounded checkpoint");
  expect(snapshot.truncated).toBe(true);
  expect(snapshot.idemKeys.length).toBe(SNAPSHOT_MAX_ENTRIES);
  expect(snapshot.idemKeys[0]?.[0]).not.toBe(idemIndexKey("A", "k0"));
  expect(snapshot.idemKeys.at(-1)).toEqual([
    idemIndexKey("A", `k${SNAPSHOT_MAX_ENTRIES}`),
    recentId,
  ]);

  // Put the checkpoint behind the replay tail: the original claim records are gone from view,
  // so the next open can only rebuild generation state from the checkpoint itself.
  const pastTail = checkpointSeq + SNAPSHOT_INTERVAL + REPLAY_TAIL_MARGIN + SNAPSHOT_INTERVAL;
  while (s.seq < pastTail) {
    s.append({ kind: "msg", from: "A", topic: "t", body: "tail" });
  }

  const r = reopenStore(root);
  try {
    expect(r.idemKeys.get(idemIndexKey("A", `k${SNAPSHOT_MAX_ENTRIES}`))).toBe(recentId);
    expect(r.idemKeys.get(idemIndexKey("A", "k0"))).toBeUndefined();
    expect(r.claimGens.get("build/step")).toBe(2);
    expect(r.claims.get("build/step")?.gen).toBe(2);
    expect(release(r, "build/step", "B", "released")).toBe(true);
    expect(grant(r, "build/step", "C", 60_000).ok).toBe(true);
    expect(r.claimGens.get("build/step")).toBe(3);
  } finally {
    r.dispose();
  }
});

test("byte-capped checkpoints drop whole cursors first and keep every retained string intact", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const s = storeFor(root, roomId);
  expect(grant(s, "build/step", "A", 60_000).ok).toBe(true);
  s.idemKeys.set(idemIndexKey("A", "tombstone"), "gone-id");

  const prefix = "c".repeat(500);
  const seeded = 1200;
  for (let i = 0; i < seeded; i++) {
    s.cursors.set(`${prefix}-${i.toString().padStart(3, "0")}`, 1);
  }
  while (s.seq < SNAPSHOT_INTERVAL - 1) {
    s.append({ kind: "msg", from: "A", topic: "t", body: "fill" });
  }
  const checkpoint = s.append({ kind: "msg", from: "A", topic: "t", body: "checkpoint" });
  expect(checkpoint.seq).toBe(SNAPSHOT_INTERVAL);
  const snapshot = stateOf(checkpoint);
  expect(snapshot).not.toBeNull();
  if (snapshot === null) throw new Error("expected a byte-bounded checkpoint");
  expect(snapshot.truncated).toBe(true);
  expect(JSON.stringify(snapshot).length).toBeLessThanOrEqual(SNAPSHOT_MAX_BYTES);
  expect(snapshot.cursors.length).toBeLessThan(seeded);
  const longCursors = snapshot.cursors.filter(([agentId]) => agentId.startsWith(prefix));
  expect(longCursors.length).toBeGreaterThan(0);
  // Seeded ids have a 3- or 4-digit suffix and keep their value; short fixture ids may survive too.
  expect(
    longCursors.every(
      ([agentId, seq]) =>
        agentId.startsWith(prefix) &&
        (agentId.length === prefix.length + 4 || agentId.length === prefix.length + 5) &&
        /^\d{3,4}$/.test(agentId.slice(prefix.length + 1)) &&
        seq === 1,
    ),
  ).toBe(true);
  expect(snapshot.claims.some((claim) => claim.resource === "build/step")).toBe(true);
  expect(snapshot.claimGens.some(([resource]) => resource === "build/step")).toBe(true);
  expect(snapshot.idemKeys.some(([key]) => key === idemIndexKey("A", "tombstone"))).toBe(true);
  // grant() appends a claim but mints no member row, so this fixture has no roster entry to trim.
});

test("a legacy checkpoint without a truncated marker still replays its retained entries", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId);
  const legacy = {
    ...msg(1),
    state: {
      v: 1,
      seq: 0,
      claimGens: [["build/legacy", 2]],
      claims: [],
      cursors: [],
      members: [],
      idemKeys: [["1:A", "legacy-id"]],
    },
  };
  expect(validateRecord(legacy)).not.toBeNull();
  appendLine(fd, `${JSON.stringify(legacy)}\n`);
  const { records, skipped } = replay(fd);
  expect(skipped).toBe(0);
  const state = stateOf(records[0]!);
  expect(state).not.toBeNull();
  expect(state?.truncated).toBeUndefined();
  closeRoomLog(root, roomId);
  resetRoomStores();
  const s = storeFor(root, roomId);
  try {
    expect(s.claimGens.get("build/legacy")).toBe(2);
    expect(s.idemKeys.get("1:A")).toBe("legacy-id");
  } finally {
    s.dispose();
  }
});

test("a non-boolean truncated marker quarantines its carried snapshot", () => {
  const bad = {
    ...msg(1),
    state: {
      v: 1,
      seq: 0,
      truncated: "yes",
      claimGens: [],
      claims: [],
      cursors: [],
      members: [],
      idemKeys: [],
    },
  };
  expect(validateRecord(bad)).toBeNull();
});

test("a live checkpoint append keeps the member object and its post-append mutations", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const s = storeFor(root, roomId);
  const member = viewerFor(s, "A");
  expect(grant(s, "build/step", "A", 60_000).ok).toBe(true);
  while (s.seq < SNAPSHOT_INTERVAL - 1) {
    s.append({ kind: "msg", from: "A", topic: "t", body: "fill" });
  }

  // State as it exists when the next append mints a checkpoint: every field is carried.
  member.topics.add("before");
  member.threadRoots.add("root-before");
  member.lastMessageId = "before-post";
  member.waitedResource = "build/step";

  const post = s.append({ kind: "msg", from: "A", topic: "before", body: "post" });
  expect(post.seq).toBe(SNAPSHOT_INTERVAL);
  expect(stateOf(post)).not.toBeNull();

  // mutatePost and wait_for_claim's finally mutate the viewer AFTER append returns. Applying the
  // checkpoint inside project() used to replace the map entry with a fresh object, orphaning all
  // four of these fields and leaving the caller writing to a detached member.
  member.topics.delete("before");
  member.topics.add("after");
  member.threadRoots.add("root-after");
  member.lastMessageId = post.id;
  delete member.waitedResource;

  expect(s.members.get("A")).toBe(member);
  expect(member.topics.has("after")).toBe(true);
  expect(member.threadRoots.has("root-after")).toBe(true);
  expect(member.lastMessageId).toBe(post.id);
  expect(member.waitedResource).toBeUndefined();

  // Carry the post-append state into replay via the next checkpoint, without further mutation.
  while (s.seq < SNAPSHOT_INTERVAL * 2 - 1) {
    s.append({ kind: "msg", from: "A", topic: "after", body: "fill" });
  }
  const later = s.append({ kind: "msg", from: "A", topic: "after", body: "post-2" });
  expect(later.seq).toBe(SNAPSHOT_INTERVAL * 2);
  expect(stateOf(later)).not.toBeNull();
  expect(s.members.get("A")).toBe(member);
  const snapshotMember = stateOf(later)?.members.find((m) => m.agentId === "A");
  expect(snapshotMember?.topics).toContain("after");
  expect(snapshotMember?.threadRoots).toContain("root-after");
  expect(snapshotMember?.lastMessageId).toBe(post.id);
  expect(snapshotMember?.waitedResource).toBeUndefined();

  // Replay still applies carried snapshots, so the reopened store reconstructs the same state.
  const r = reopenStore(root);
  try {
    const restored = r.members.get("A");
    expect(restored?.topics.has("after")).toBe(true);
    expect(restored?.threadRoots.has("root-after")).toBe(true);
    expect(restored?.lastMessageId).toBe(post.id);
    expect(restored?.waitedResource).toBeUndefined();
    expect(restored?.heldTopics.has("build")).toBe(true);
  } finally {
    r.dispose();
  }
});

test("a corrupt carried snapshot quarantines its whole record", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId);
  const bad = {
    ...msg(1, "A", "t", "b"),
    state: {
      v: 1,
      seq: 0,
      claimGens: [["build/step", "not-a-generation"]],
      claims: [],
      cursors: [],
      members: [],
      idemKeys: [],
    },
  };
  expect(validateRecord(bad)).toBeNull();
  appendLine(fd, `${JSON.stringify(bad)}\n`);
  const { records, skipped } = replay(fd);
  expect(skipped).toBe(1);
  expect(records).toHaveLength(1);
  expect(records[0]!.kind).toBe("gap");
  if (records[0]!.kind !== "gap") throw new Error("expected one quarantine gap");
  expect(records[0]!.reason).toBe("invalid");
  closeRoomLog(root, roomId);
});

test("a log with no carried snapshot still projects claims, keys and members unchanged", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId);
  const legacy: RoomRecord[] = [
    {
      v: 1,
      seq: 1,
      ts: 1001,
      kind: "claim",
      id: "c1",
      from: "A",
      resource: "build/step",
      ttlMs: 60_000,
    },
    {
      v: 1,
      seq: 2,
      ts: 1002,
      kind: "msg",
      id: "m2",
      from: "A",
      topic: "t",
      body: "b",
      idemKey: "k1",
    },
    { v: 1, seq: 3, ts: 1003, kind: "member", id: "j3", from: "A", action: "join" },
  ];
  for (const record of legacy) appendLine(fd, `${JSON.stringify(record)}\n`);
  closeRoomLog(root, roomId);
  resetRoomStores();
  const s = storeFor(root, roomId);
  try {
    expect(s.claims.get("build/step")?.gen).toBe(1);
    expect(s.idemKeys.get(idemIndexKey("A", "k1"))).toBe("m2");
    expect(s.members.get("A")?.joinedAtSeq).toBe(3);
  } finally {
    s.dispose();
  }
});

test("appendLine issues one full-line writeSync and refuses a short write", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const fd = roomLogFd(root, roomId);
  const line = `${JSON.stringify(msg(1))}\n`;
  const spy = spyOn(fs, "writeSync");
  try {
    appendLine(fd, line);
    expect(spy).toHaveBeenCalledTimes(1);
    const args = spy.mock.calls[0] as unknown as [number, Buffer];
    expect(args[0]).toBe(fd);
    expect(Buffer.from(args[1]).toString("utf8")).toBe(line);
  } finally {
    spy.mockRestore();
  }

  const short = spyOn(fs, "writeSync").mockImplementation((() => 1) as never);
  try {
    expect(() => appendLine(fd, line)).toThrow("Short write");
  } finally {
    short.mockRestore();
  }
  closeRoomLog(root, roomId);
});

test("renew carries dependsOn into the renewal record and across replay", () => {
  const root = tempRoot();
  const roomId = roomIdFor(root);
  const s = storeFor(root, roomId);
  expect(grant(s, "build/api", "A", 60_000, ["infra/db"]).ok).toBe(true);
  expect(renew(s, "build/api", "A", 60_000).ok).toBe(true);
  expect(s.claims.get("build/api")?.dependsOn).toEqual(["infra/db"]);
  const r = reopenStore(root);
  try {
    expect(r.claims.get("build/api")?.dependsOn).toEqual(["infra/db"]);
  } finally {
    r.dispose();
  }
});

test("enforceRetention budgets its gap so repeated ticks never prune merely to re-append one", () => {
  const root = tempRoot();
  const storeRoot = path.join(root, ".omp-room");
  saveRoomConfig(storeRoot, { ...DEFAULT_ROOM_CONFIG, logMaxRecords: 2 });
  const ctx = {
    cwd: root,
    agent: { id: "A", kind: "main" },
    localProtocolOptions: { root: storeRoot },
    setInterval: () => 0,
    clearInterval: () => {},
  } as unknown as ExtensionContext;
  const store = roomStoreFor(ctx);
  for (let i = 0; i < 4; i++) {
    store.append({ kind: "msg", from: "A", topic: "t", body: `b${i}` });
  }

  const first = enforceRetention(store, Date.now());
  expect(first?.kind).toBe("gap");
  if (first?.kind !== "gap") throw new Error("expected a first retention gap");
  // All four seeded records were real: this gap accounts for three of them, not a prior gap.
  expect(first.skipped).toBe(3);
  expect(store.records.length).toBeLessThanOrEqual(2);
  const older = store.records[0]!.id;
  const newer = store.append({ kind: "msg", from: "A", topic: "t", body: "new" });

  const second = enforceRetention(store, Date.now());
  expect(store.records.length).toBeLessThanOrEqual(2);
  expect(second).not.toBeNull();
  if (second?.kind !== "gap") throw new Error("expected a second retention gap");
  // Both entries dropped before this gap were real projection entries (the older message and
  // the first tick's gap) — not one live record spliced only to replace itself with a gap.
  expect(second.skipped).toBe(2);
  expect(store.byId.has(older)).toBe(false);
  expect(store.byId.has(first.id)).toBe(false);
  expect(store.byId.has(newer.id)).toBe(true);
  // K19 keeps both gaps in the log even though the second prune drops the first from the
  // projection: exactly two gap appends happened, each carrying a real drop behind it.
  const logged = readLines(store.logPath).map((line) => JSON.parse(line) as RoomRecord);
  expect(logged.filter((r) => r.kind === "gap").length).toBe(2);
});
