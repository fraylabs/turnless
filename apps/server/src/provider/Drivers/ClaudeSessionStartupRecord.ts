import * as Effect from "effect/Effect";
import type { ClaudeRepairSkip } from "./ClaudeSessionArtifacts.ts";

/** A bounded, counts-only record retained by the local trace policy. */
export const recordClaudeSessionStartup = (result: {
  readonly repaired: number;
  readonly skipped: number;
  readonly idle: boolean;
  readonly failed: boolean;
  readonly reason: "ready" | "inventory-unstable" | "workspace-unresolvable" | "native-claude-outside-server" | "started-before-server" | "orphan-under-root";
  readonly attempts: number;
  readonly blocker?: { readonly pid: number; readonly commandClass: "native-claude" | "node" | "bun"; readonly pathClass: "under-project-root" | "outside" | "unknown-cwd" };
  readonly skipCounts?: readonly ClaudeRepairSkip[];
}) => Effect.withSpan(Effect.void, "claude.session-directory.startup", {
  attributes: {
    repaired: result.repaired,
    skipped: result.skipped,
    unsafeInventory: result.idle ? 0 : 1,
    failed: result.failed ? 1 : 0,
    reason: result.reason,
    attempts: result.attempts,
    ...(result.blocker ? { pid: result.blocker.pid, commandClass: result.blocker.commandClass, pathClass: result.blocker.pathClass } : {}),
    ...Object.fromEntries((result.skipCounts ?? []).map(({ stage, code, count }) => [`skip.${stage}.${code}`, count])),
  },
});
