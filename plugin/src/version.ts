// X6 — the installed host is 19.4.5 (verified in @oh-my-pi/pi-coding-agent/package.json).
// The pin mirrors package.json `peerDependencies`; tests/drift.test.ts asserts the two agree.
export const HOST_VERSION_PIN = "19.4.5";

// Every deep specifier the plugin imports (`[deep]` in the host map) — source OR test. The
// drift test imports the store-critical four and asserts each resolves non-undefined; this list
// is the full set the plugin imports anywhere, kept in one place so a host bump has a single
// list to audit.
//
// 19.2.0 deleted the whole `@oh-my-pi/pi-tui` component world (`chat/messages`,
// `chrome/overlay-box`, `render/*`, `theme/active-symbols`, `tools/irc`, `tools/renderer`): any
// extension importing one fails to load. The panel draws its own frame from the theme it is
// handed now, and cards return plain-rows objects — nothing imports pi-tui components anymore.
//
// What remains, and why each is still here:
// - the store-critical four (drift-imported): `local-protocol` (room roots), `agent-registry`
//   (recipients), `harness-tags` (escaping), `event-bus` (test seam);
// - `registry/agent-lifecycle`: `AgentLifecycleManager.global().ensureLive` revives a parked peer
//   from its transcript before the capability-dispatched send. `irc/bus` would be the nicer call
//   but its module does not resolve under the extension loader (its `Snowflake` import fails
//   where every sibling deep import loads), so the revive-plus-send composes loader-safe pieces;
// - `irc/irc-types` (type-only, erased at runtime): the `IrcMessage` shape a worker-thread peer
//   session accepts — the delivery contract, not an incidental import;
// - `pi-tui/text/width`: the sanctioned text measuring/truncation (`truncate`, `visibleWidth`,
//   `replaceTabs`, `spaces`) — the migration doc's own replacement for the dead barrel helpers;
// - `pi-tui/theme/contract` (type-only, erased at runtime) and `pi-tui/theme/runtime`
//   (`currentTheme`, the resolved theme fallback): the migration doc's replacement for the dead
//   theme singleton and the active-symbols mirror.
export const DEEP_SPECIFIERS: readonly string[] = [
  "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol",
  "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle",
  "@oh-my-pi/pi-coding-agent/registry/agent-registry",
  "@oh-my-pi/pi-coding-agent/session/harness-tags",
  "@oh-my-pi/pi-coding-agent/utils/event-bus",
  "@oh-my-pi/pi-coding-agent/irc/irc-types",
  "@oh-my-pi/pi-tui/text/width",
  "@oh-my-pi/pi-tui/theme/contract",
  "@oh-my-pi/pi-tui/theme/runtime",
];

/**
 * Fail loudly when the host is not the version this plugin was written against.
 *
 * Every deep import in `DEEP_SPECIFIERS` is a wildcard-only path, not public API — a host bump can
 * move or remove one without a semver signal on the plugin side. Called from the drift test; also
 * safe to call at extension load if a future phase wants a runtime guard.
 *
 * @throws when `installed` is empty or differs from `HOST_VERSION_PIN`.
 */
export function assertHostVersion(installed: string): void {
  if (!installed) {
    throw new Error(
      `Host version unknown (got ${JSON.stringify(installed)}). Expected ${HOST_VERSION_PIN}.`,
    );
  }
  if (installed !== HOST_VERSION_PIN) {
    throw new Error(
      `Host version mismatch: installed ${installed}, expected ${HOST_VERSION_PIN}. ` +
        `The plugin imports ${DEEP_SPECIFIERS.length} wildcard-only subpaths; re-verify them ` +
        `before bumping HOST_VERSION_PIN (see AGENTS.md and PROBES.md).`,
    );
  }
}
