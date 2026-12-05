// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import {
  ProviderCapacityBlockerKind,
  ProviderCapacityWaitReason,
  TurnlessToolReadinessCode,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  describeCapacityWait,
  describeCapacityWaitPayload,
  describeDeliveryProblem,
  describeProblem,
  isProblemActivityKind,
  type ProblemSource,
} from "./humanProblem.ts";

const READINESS_CODES = TurnlessToolReadinessCode.literals;
const REFUSAL_REASONS = [
  "busy",
  "unknown",
  "archived",
  "project-changed",
  "snapshot-changed",
  "inbox-source-changed",
  "inbox-executor-unavailable",
  "provider-not-allowed",
] as const;
const SOURCES: ReadonlyArray<ProblemSource> = [
  "provider.turn.start.failed",
  "provider.turn.interrupt.failed",
  "provider.approval.respond.failed",
  "provider.user-input.respond.failed",
  "provider.session.stop.failed",
  "checkpoint.capture.failed",
  "checkpoint.revert.failed",
  "session",
];

const at = (frame: string) => `    at ${frame}`;
// Live shape: a Cause.pretty stack stored as the failure detail (23 lines, up to 3,796 chars).
const PROCESS_STACK = [
  "ProviderAdapterProcessError: Provider adapter process error (claudeAgent) for thread 3f2b9c1e-5a4d-4e8f-9b7a-1c2d3e4f5a6b: Claude Code process exited with code 1",
  ...Array.from({ length: 22 }, (_, index) =>
    at(
      `Object.next (file:///Applications/Turnless.app/Contents/Resources/app.asar/apps/server/dist/index.mjs:${4100 + index}:17)`,
    ),
  ),
].join("\n");
const VALIDATION_STACK = [
  "ProviderValidationError: Provider validation failed in ProviderService.startSession: Thread '3f2b9c1e-5a4d-4e8f-9b7a-1c2d3e4f5a6b' still has active work on its previous provider instance.",
  ...Array.from({ length: 10 }, (_, index) => at(`file:///app/index.mjs:${900 + index}:11`)),
].join("\n");
const LIVE: ReadonlyArray<{ source: ProblemSource; detail: string; safeToRetry?: boolean }> = [
  {
    source: "provider.turn.start.failed",
    detail: "turnless-server-unavailable",
    safeToRetry: true,
  },
  {
    source: "provider.turn.start.failed",
    detail: "session-tool-inventory-unavailable",
    safeToRetry: true,
  },
  {
    source: "provider.turn.start.failed",
    detail: "turnless-tool-not-registered",
    safeToRetry: true,
  },
  { source: "provider.turn.start.failed", detail: PROCESS_STACK },
  { source: "provider.turn.start.failed", detail: VALIDATION_STACK },
  {
    source: "provider.turn.start.failed",
    detail: "Provider instance 'codex_work' is not allowed for this project.",
    safeToRetry: true,
  },
  {
    source: "provider.turn.start.failed",
    detail:
      "Provider validation failed in ProviderService.startSession: Provider instance 'claude_home' is disabled in T3 Code settings.",
  },
  {
    source: "provider.turn.start.failed",
    detail:
      "User message '7c1d0e2f-3a4b-4c5d-8e9f-0a1b2c3d4e5f' was not found for turn start request.",
  },
  {
    source: "provider.turn.start.failed",
    detail: "The app quit before this turn started",
    safeToRetry: true,
  },
  {
    source: "checkpoint.capture.failed",
    detail:
      "VCS process failed in GitVcsDriver.checkpoints.captureCheckpoint: git (/Users/fixture/coding/project) exited with code 128: fatal: Unable to create '/Users/fixture/coding/project/.git/index.lock': File exists.",
  },
  // A runtime error becomes the conversation's last error.
  { source: "session", detail: "Claude runtime stream failed." },
  { source: "session", detail: "Failed to process Claude runtime event." },
  {
    source: "session",
    detail: "No conversation found with session ID: 9e8d7c6b-5a49-4382-9716-0a1b2c3d4e5f",
  },
  {
    source: "provider.turn.interrupt.failed",
    detail: "No active provider session is bound to this thread.",
  },
  {
    source: "provider.approval.respond.failed",
    detail:
      "Stale pending approval request: 5f1e2d3c-4b5a-4697-8877-665544332211. Provider callback state does not survive app restarts or recovered sessions. Restart the turn to continue.",
  },
  {
    source: "provider.user-input.respond.failed",
    detail: "Unknown pending user-input request: 5f1e2d3c-4b5a-4697-8877-665544332211",
  },
  {
    source: "checkpoint.revert.failed",
    detail: "Checkpoints are unavailable because this project is not a git repository.",
  },
  { source: "session", detail: "" },
];
// Delivery causes 0.0.131 wrote around a raw reason (Board and delivery health).
const LEGACY_CAUSES = [
  "The app refused the turn: busy",
  "The app refused the turn: unknown",
  "The app refused the turn: inbox-source-changed",
  "Turnless tool unavailable: session-tool-inventory-unavailable",
  "The agent's Turnless tool is unavailable: turnless-server-unavailable",
  "Northwind Owner's session couldn't start: tool list unavailable",
  "Infrastructure cannot receive work: current-session-tool-unverified",
  "Northwind Owner has work waiting but the app keeps refusing its turn (inbox-source-changed)",
  '"Publish the launch thread" is blocked: Turnless tool unavailable: current-session-tool-unverified',
  "turnless-server-unavailable",
];
/** What a delivery problem must never say: it shows once Turnless has stopped handling it. */
const PROMISES_A_RETRY = /automatic|resend|tries again|starts when/i;

/** A sentence for a person: none of the raw shapes the server records. */
function expectPlainSentence(sentence: string) {
  expect(sentence.length).toBeGreaterThan(0);
  expect(sentence.length).toBeLessThanOrEqual(160);
  expect(sentence).not.toMatch(/\n/);
  expect(sentence).not.toMatch(/\b[a-z0-9]+(?:-[a-z0-9]+){2,}\b/);
  for (const code of [...READINESS_CODES, ...REFUSAL_REASONS])
    if (code.includes("-")) expect(sentence).not.toContain(code);
  expect(sentence).not.toMatch(/^\s*at\s/m);
  expect(sentence).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i);
  expect(sentence).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  expect(sentence).not.toMatch(/Error:|\w+Error\b/);
  expect(sentence).not.toMatch(/\b(?:provider|session|thread|instance)\b/i);
  expect(sentence).toMatch(/^[A-Z]/);
}

describe("describeProblem", () => {
  it.each(READINESS_CODES)("says %s as a sentence, named or not", (code) => {
    for (const agent of [undefined, "Northwind Claude Chief of Staff"]) {
      const byCode = describeProblem({
        source: "provider.turn.start.failed",
        code,
        detail: code,
        agent,
      });
      // Rows written before codes existed carry the code as their detail only.
      const legacy = describeProblem({ source: "provider.turn.start.failed", detail: code, agent });
      expect(legacy).toEqual(byCode);
      expectPlainSentence(byCode.sentence);
      expect(byCode.raw).toBe(code);
    }
  });

  it.each(SOURCES)("falls back to a %s sentence and keeps unknown text raw", (source) => {
    const problem = describeProblem({
      source,
      detail: PROCESS_STACK.replace("ProviderAdapterProcessError", "SomeNewError"),
    });
    expectPlainSentence(problem.sentence);
    expect(problem.raw).toContain("SomeNewError");
    expect(problem.raw).toContain("\n    at ");
  });

  it.each(LIVE)("turns the live $source text into a sentence: $detail", (row) => {
    const problem = describeProblem(row);
    expectPlainSentence(problem.sentence);
    if (row.detail) expect(problem.raw).toBe(row.detail);
  });

  it("shows the 69 old red turnless-server-unavailable rows as an automatic retry", () => {
    const problem = describeProblem({
      source: "provider.turn.start.failed",
      detail: "turnless-server-unavailable",
      agent: "Example Owner",
      safeToRetry: true,
    });
    expect(problem).toEqual({
      sentence:
        "Example Owner's link to Turnless wasn't ready, so the work wasn't sent. Turnless restarts Example Owner and resends it.",
      tone: "warning",
      raw: "turnless-server-unavailable",
    });
  });

  it("reads a stack trace by its error, not its frames", () => {
    expect(
      describeProblem({ source: "provider.turn.start.failed", detail: PROCESS_STACK }),
    ).toEqual({
      sentence:
        "The agent's Claude or Codex program failed, so this turn didn't run. Restart the agent and try again.",
      tone: "error",
      raw: PROCESS_STACK,
    });
    expect(
      describeProblem({
        source: "provider.turn.start.failed",
        code: "ProviderAdapterProcessError",
        detail: "Provider adapter process error (codex) for thread t-1: spawn codex ENOENT",
      }).sentence,
    ).toBe(
      "The agent's Claude or Codex program failed, so this turn didn't run. Restart the agent and try again.",
    );
  });

  it("keeps a provider's message over several lines, but never a stack", () => {
    const lines =
      "Request failed.\nThe service returned an unexpected response.\nRetry after checking the connection.";
    expect(describeProblem({ source: "session", detail: lines }).sentence).toBe(lines);
    expect(describeProblem({ source: "session", detail: VALIDATION_STACK }).raw).toBe(
      VALIDATION_STACK,
    );
  });

  it("keeps text that already reads as a sentence, where the source allows it", () => {
    const usage = "Claude usage limit reached. Your limit resets at 3pm.";
    expect(describeProblem({ source: "session", detail: usage })).toEqual({
      sentence: usage,
      tone: "error",
      raw: null,
    });
    expect(
      describeProblem({
        source: "provider.turn.start.failed",
        detail: "Wait for context compaction to finish before sending another message.",
      }).sentence,
    ).toBe("Wait for context compaction to finish before sending another message.");
    // A failed approval says what failed, whatever the provider replied.
    expect(
      describeProblem({ source: "provider.approval.respond.failed", detail: "Request expired." })
        .sentence,
    ).toBe("Turnless couldn't send your approval to the agent. Try again.");
  });

  it("never shows a safe failure as worse than a warning", () => {
    const quit = {
      source: "provider.turn.start.failed",
      detail: "The app quit before this turn started",
    } as const;
    expect(describeProblem(quit).tone).toBe("error");
    expect(describeProblem({ ...quit, safeToRetry: true }).tone).toBe("warning");
    expect(
      describeProblem({
        source: "provider.turn.interrupt.failed",
        detail: "No active provider session is bound to this thread.",
      }).tone,
    ).toBe("info");
  });

  it("points account problems at account settings", () => {
    for (const code of ["provider-instance-disabled", "provider-instance-unavailable"])
      expect(describeProblem({ source: "provider.turn.start.failed", code }).action).toBe(
        "open-accounts",
      );
    expect(
      describeProblem({
        source: "provider.turn.start.failed",
        detail: "Provider instance 'codex_work' is not allowed for this project.",
      }).action,
    ).toBe("open-accounts");
    expect(
      describeProblem({ source: "provider.turn.start.failed", code: "turnless-server-connecting" })
        .action,
    ).toBeUndefined();
  });

  it("tells a person whose request expired to send a message, not to try again", () => {
    // The request card closes on this text, so there is nothing left to retry.
    for (const [source, detail] of [
      [
        "provider.approval.respond.failed",
        "Stale pending approval request: req-1. Provider callback state does not survive app restarts or recovered sessions. Restart the turn to continue.",
      ],
      ["provider.approval.respond.failed", "Unknown pending permission request: req-1"],
      ["provider.user-input.respond.failed", "Unknown pending Codex user input request: req-1"],
      [
        "provider.user-input.respond.failed",
        "ProviderAdapterRequestError: Provider adapter request failed (claudeAgent): Unknown pending user-input request: req-1",
      ],
    ] as const)
      expect(describeProblem({ source, detail })).toMatchObject({
        sentence:
          "This request expired when the agent stopped or restarted. Send a message to continue.",
        tone: "warning",
        raw: detail,
      });
  });

  it("says undo can't work in a project that isn't a git repository", () => {
    expect(
      describeProblem({
        source: "checkpoint.revert.failed",
        detail: "Checkpoints are unavailable because this project is not a git repository.",
      }).sentence,
    ).toBe("Undo isn't available because this project isn't a git repository.");
  });

  it("recognizes only failure activity kinds as problem rows", () => {
    expect(isProblemActivityKind("provider.turn.start.failed")).toBe(true);
    expect(isProblemActivityKind("checkpoint.capture.failed")).toBe(true);
    // A provider's runtime error is its own words, shown as written.
    expect(isProblemActivityKind("runtime.error")).toBe(false);
    expect(isProblemActivityKind("session")).toBe(false);
    expect(isProblemActivityKind("tool.completed")).toBe(false);
  });
});

describe("describeDeliveryProblem", () => {
  it("shows a cause written for people as written, with its code and detail behind it", () => {
    const cause = "Example Owner hasn't received a message since 09:00 (2 attempts).";
    expect(
      describeDeliveryProblem(
        { cause, code: "turnless-server-connecting", detail: "turnless-server-connecting" },
        "Example Owner",
      ),
    ).toEqual({ sentence: cause, raw: "turnless-server-connecting" });
    expect(describeDeliveryProblem({ cause: "Delivery paused" })).toEqual({
      sentence: "Delivery paused",
      raw: null,
    });
  });

  it("keeps a cause that names hyphenated work or runs long", () => {
    for (const cause of [
      "Example Owner hasn't received fixture-announcement since 00:53 (3 attempts).",
      "\"Run the end-to-end checks\" is blocked: The agent's Turnless tool isn't ready",
      `Can't deliver work for Example: ${"the Board database is locked by another writer, ".repeat(4)}`.trim(),
    ])
      expect(describeDeliveryProblem({ cause, code: "inbox-source-changed" }).sentence).toBe(cause);
  });

  it.each(LEGACY_CAUSES)("says the reason in an older cause plainly: %s", (cause) => {
    const problem = describeDeliveryProblem({ cause }, "Northwind Owner");
    expectPlainSentence(problem.sentence.replace(/^"[^"]*" is blocked: /, ""));
    expect(problem.sentence).not.toMatch(PROMISES_A_RETRY);
    expect(problem.raw).toBe(cause);
  });

  it.each([...READINESS_CODES, ...REFUSAL_REASONS])(
    "never promises a retry for %s, by bare code or older cause",
    (reason) => {
      const bare = describeDeliveryProblem({ cause: reason }, "Northwind Owner").sentence;
      expectPlainSentence(bare);
      expect(bare).not.toMatch(PROMISES_A_RETRY);
      expect(
        describeDeliveryProblem({ cause: `Northwind Owner cannot receive work: ${reason}` }),
      ).toEqual({ sentence: bare, raw: `Northwind Owner cannot receive work: ${reason}` });
    },
  );

  it("keeps a blocked task's title and says only the saved reason plainly", () => {
    expect(
      describeDeliveryProblem({
        cause:
          '"Publish the launch thread" is blocked: Turnless tool unavailable: current-session-tool-unverified',
      }).sentence,
    ).toBe(
      '"Publish the launch thread" is blocked: The agent restarted while Turnless was checking it, so the work wasn\'t sent.',
    );
  });

  it("names the agent an older readiness incident is about, with no promise to restart it", () => {
    expect(
      describeDeliveryProblem(
        { cause: "Example Owner cannot receive work: turnless-server-unavailable" },
        "Example Owner",
      ),
    ).toEqual({
      sentence: "Example Owner's link to Turnless wasn't ready, so the work wasn't sent.",
      raw: "Example Owner cannot receive work: turnless-server-unavailable",
    });
  });

  it("says when a held turn's quota resets, in the reader's local time", () => {
    const resetAt = "2026-10-09T15:30:00.000Z";
    const local = new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(Date.parse(resetAt));
    expect(
      describeDeliveryProblem({ cause: "Builder: Waiting for subscription quota", resetAt }),
    ).toEqual({
      sentence: `Builder: Waiting for subscription quota — resets at ${local}.`,
      raw: null,
    });
    expect(describeDeliveryProblem({ cause: "Builder is waiting.", resetAt }).sentence).toBe(
      `Builder is waiting — resets at ${local}.`,
    );
    expect(
      describeDeliveryProblem({ cause: "Builder: Waiting", resetAt: "not a time" }).sentence,
    ).toBe("Builder: Waiting");
  });

  it("keeps what an older refusal incident says and moves its reason to Details", () => {
    expect(
      describeDeliveryProblem({
        cause:
          "Northwind Owner has work waiting but the app keeps refusing its turn (inbox-source-changed)",
      }),
    ).toEqual({
      sentence: "Northwind Owner has work waiting but the app keeps refusing its turn.",
      raw: "Northwind Owner has work waiting but the app keeps refusing its turn (inbox-source-changed)",
    });
  });
});

describe("describeCapacityWait", () => {
  it.each(ProviderCapacityWaitReason.literals)("says the %s wait with every blocker", (reason) => {
    expectPlainSentence(describeCapacityWait({ reason }).sentence);
    for (const kind of ProviderCapacityBlockerKind.literals) {
      const wait = describeCapacityWait({
        reason,
        blocker: { kind, detail: "workspace routing discovery failed" },
        resetsAt: "10/9/2026, 3:00:00 PM",
      });
      expectPlainSentence(wait.sentence);
      expect(wait.raw).toBe("workspace routing discovery failed");
    }
  });

  it("says when quota resets and sends sign in problems to accounts", () => {
    expect(
      describeCapacityWait({ reason: "waiting-for-subscription-quota", resetsAt: "3:00 PM" })
        .sentence,
    ).toBe("Waiting for subscription quota — resets at 3:00 PM. Work is queued.");
    const signedOut = describeCapacityWait({
      reason: "no-compatible-account",
      blocker: { kind: "signed-out" },
    });
    expect(signedOut).toEqual({
      sentence:
        "Waiting for a compatible account. An account that could run it is signed out.",
      tone: "warning",
      action: "open-accounts",
      raw: null,
    });
  });

  it("reads a waiting activity's payload, and nothing else", () => {
    const blocker = { kind: "probe-failed", detail: "workspace routing discovery failed" } as const;
    expect(
      describeCapacityWaitPayload({
        eventId: "event-1",
        requestId: "message-1",
        reason: "capacity-unknown",
        nextCheckAt: null,
        blocker,
      }),
    ).toEqual(describeCapacityWait({ reason: "capacity-unknown", blocker }));
    const problem = describeCapacityWaitPayload({
      reason: "capacity-unknown",
      blocker,
      nextCheckAt: null,
    });
    expect(problem?.sentence).toContain("Retries continue");
    expect(problem?.sentence).toContain("internet");
    expect(describeCapacityWaitPayload({ reason: "capacity-unknown" })).toBeNull();
    expect(describeCapacityWaitPayload(null)).toBeNull();
  });
});
