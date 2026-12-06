/**
 * The version pin in version.ts is a dev-time cross-check, and nothing in production calls it — the
 * plugin is version-independent by design and runs against whatever host loads it.
 *
 * What actually breaks across a host bump is not the version string but host SEMANTICS — 19.2.0
 * deleted the whole pi-tui component world (an extension importing it fails to load) and changed
 * tool renderers to return nodes-or-rows. Only exercising the real thing catches that.
 *
 * This suite therefore asserts the CONTRACT with the installed host rather than its version string.
 * It is the version-independence gate.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createAgentSession, SessionManager } from "@oh-my-pi/pi-coding-agent";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { hostSchema } from "../src/host-schema";
import roomExtension from "../src/index";

test("the installed host carries the deep specifiers the plugin imports, with exports", async () => {
  // These are wildcard-only subpath imports (not public API); the plugin's runtime dependency on
  // them is the reason a pin exists at all. Each must resolve AND provide its named member. The
  // list here is the gate: a host bump that moves one of these subpaths fails HERE, naming the
  // specifier, rather than at first use inside a panel.
  const specs: ReadonlyArray<readonly [spec: string, member: string | null]> = [
    ["@oh-my-pi/pi-coding-agent/internal-urls/local-protocol", "resolveLocalRoot"],
    ["@oh-my-pi/pi-coding-agent/registry/agent-lifecycle", "AgentLifecycleManager"],
    ["@oh-my-pi/pi-coding-agent/registry/agent-registry", "AgentRegistry"],
    ["@oh-my-pi/pi-coding-agent/session/harness-tags", "escapeHarnessTags"],
    ["@oh-my-pi/pi-coding-agent/utils/event-bus", "EventBus"],
    ["@oh-my-pi/pi-ai", "streamSimple"],
    // Type-only imports: they have no runtime members, so they only have to RESOLVE.
    ["@oh-my-pi/pi-coding-agent/irc/irc-types", null], // IrcMessage
    ["@oh-my-pi/pi-tui/theme/contract", null], // Theme
    // Sanctioned runtime surface (the migration doc's own replacements).
    ["@oh-my-pi/pi-tui/text/width", "truncate"],
    ["@oh-my-pi/pi-tui/theme/runtime", "currentTheme"],
    ["@oh-my-pi/pi-utils", "formatAge"],
    ["@oh-my-pi/pi-utils", "sanitizeText"],
  ];
  for (const [spec, member] of specs) {
    const mod: Record<string, unknown> = await import(spec);
    if (member === null) continue; // resolved is the whole contract for a type-only module
    expect(typeof mod[member], `${spec} must export ${member}`).toBe("function");
  }
});

test("the host theme exposes a working fg and string-valued symbols", () => {
  // Straight from the 18.8.7 breakage (a Theme whose `fg` was undefined killed the panel
  // outright). `resolveTheme` can paper over a broken theme, but the panel renders colourless
  // if it has to, so the shape is worth asserting here where a failure names it. Headless, the
  // active theme is the default resolved theme — good enough for the shape contract.
  const theme = currentTheme();
  expect(typeof theme.fg).toBe("function");
  expect(typeof theme.fg("dim", "text")).toBe("string");
  // Consumers INTERPOLATE these, so a function or undefined here would render source text or
  // "undefined" into the panel.
  expect(typeof theme.symbols.symbol("sep.dot")).toBe("string");
  expect(typeof theme.symbols.symbol("nav.back")).toBe("string");
  expect(typeof theme.symbols.box.horizontal).toBe("string");
});

// A real session against the installed host takes ~5 s on its own, which is exactly bun's
// default per-test budget — so this test only failed when another file was loading the machine.
// The budget is widened to the repo's own convention for tests that touch the real host.
const HOST_CONTRACT_TIMEOUT_MS = 30_000;

test(
  "the plugin loads against the installed host with no extension errors",
  async () => {
    // The one that would have caught theme.fg from outside the TUI: a real session, no model, no UI.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "room-host-contract-"));
    const { session, extensionsResult } = await createAgentSession({
      agentId: "HostContract",
      sessionManager: SessionManager.inMemory(root),
      localProtocolOptions: { getArtifactsDir: () => root, getSessionId: () => "HostContract" },
      extensions: [roomExtension],
      disableExtensionDiscovery: true,
      enableMCP: false,
      enableLsp: false,
      hasUI: false,
    });
    try {
      expect(extensionsResult?.errors ?? []).toEqual([]);
      for (const name of ["room", "wait_for_claim", "wait_for_agent", "wait_for_message"]) {
        expect(session.getToolByName(name), `${name} must register`).toBeDefined();
      }
    } finally {
      await session.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  HOST_CONTRACT_TIMEOUT_MS,
);

test("hostSchema hands the host the SAME schema object the plugin built (no copy, no wrap)", () => {
  // The cast is load-bearing for `bun check` (64 false errors without it) and invisible at
  // runtime — which is exactly why it needs a test: a future "simplification" that wraps or
  // clones the schema (e.g. `{ ...schema }`) would strip the real zod prototype the host
  // validates through, breaking every tool at first use in production.
  const built = { __schemaSentinel: true };
  expect(hostSchema(built)).toBe(built);
});
