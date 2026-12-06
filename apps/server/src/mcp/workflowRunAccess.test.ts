import { describe, expect, it } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import * as McpInvocationContext from "./McpInvocationContext.ts";
import {
  agentRunWorkflow,
  agentRunWorkflowSeat,
  clearAgentRunSeat,
  currentAgentRun,
  currentRunHolds,
  liveWorkflowRuns,
  onWorkflowRunsChanged,
  runWorkflowOf,
  setAgentRunSeat,
  setAgentRunWorkflow,
  withRunHolds,
  workflowRunSeatToolsRefusal,
  workflowSeatId,
} from "./agentRunSeats.ts";
import {
  clearMcpProviderSession,
  readActAsVaultFill,
  readSeatActAsVault,
  setActAsVaultFill,
  setMcpProviderSession,
  type McpProviderSessionConfig,
} from "./McpProviderSession.ts";
import { computerUseHandlers } from "./toolkits/board/computerUseHandlers.ts";
import { nativeActAsRoster } from "./toolkits/board/actasConnect.ts";
import { DatabaseSync } from "node:sqlite";
import { agentBrowserHandlers } from "./toolkits/board/agentBrowserHandlers.ts";
import { agentDesktopHandlers } from "./toolkits/board/agentDesktopHandlers.ts";
import { computerUseSafeGuardDetail } from "./toolkits/board/computerUseErrors.ts";
import { toolsForMcpScope } from "./McpHttpServer.ts";

const seat = ThreadId.make("seat-workflow-access");
const run = ThreadId.make("agent-run-workflow-access");
const plainRun = ThreadId.make("agent-run-plain-access");
const made = "2026-12-05T00:00:00.000Z";

const session = (threadId: ThreadId, token: string, seatThreadId?: ThreadId): McpProviderSessionConfig => ({
  environmentId: EnvironmentId.make("env-test"),
  threadId,
  providerSessionId: `session-${threadId}`,
  providerInstanceId: ProviderInstanceId.make("claude"),
  endpoint: "http://127.0.0.1:1/mcp",
  authorizationHeader: "Bearer test",
  actasVault: { url: "http://127.0.0.1:1/vault", token },
  ...(seatThreadId ? { seatThreadId } : {}),
});

describe("workflow runs carry the workflow's access, never the seat's", () => {
  it("names the workflow a run belongs to", () => {
    expect(runWorkflowOf("wf-mac-release", null)).toBe("wf-mac-release");
    expect(runWorkflowOf("build-candidate", { staged: { skill: "wf-mac-release" } })).toBe("wf-mac-release");
    expect(runWorkflowOf("build-candidate", { staged: { skill: "make-film" } })).toBeUndefined();
    expect(runWorkflowOf("build-candidate", null)).toBeUndefined();
  });

  it("gives each workflow a fixed UUID seat that ActAs accepts", () => {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const names = ["wf-mac-release", "wf-draft-post-actas", "wf-a", "wf-" + "x".repeat(150)];
    for (const name of names) {
      expect(workflowSeatId(name, made)).toMatch(uuid);
      expect(workflowSeatId(name, made)).toBe(workflowSeatId(name, made));
    }
    expect(new Set(names.map((name) => workflowSeatId(name, made))).size).toBe(names.length);
    // Deleted and made again under the same name, a workflow is a new seat: no grant carries over.
    expect(workflowSeatId("wf-mac-release", "2026-12-06T00:00:00.000Z")).not.toBe(workflowSeatId("wf-mac-release", made));
  });

  it("enrolls each applied workflow in the ActAs roster as its UUID seat, never its name", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE turnless_skills (name TEXT PRIMARY KEY, created_at TEXT)");
    for (const name of ["wf-mac-release", "write-post", "wf-bad name"]) db.prepare("INSERT INTO turnless_skills VALUES (?, ?)").run(name, made);
    const member = "c0d414df-0000-4000-8000-00000000000a";
    const roster = nativeActAsRoster({ db } as never, [member]);
    expect(roster.activeThreadIds).toEqual([member, workflowSeatId("wf-mac-release", made)].sort());
    expect(roster.activeThreadIds.every((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))).toBe(true);
    db.close();
  });

  it("lists live workflow runs and tells listeners when one starts or ends", () => {
    let changes = 0;
    const stop = onWorkflowRunsChanged(() => changes++);
    try {
      setAgentRunSeat(run, seat);
      setAgentRunWorkflow(run, "wf-mac-release", made);
      setAgentRunWorkflow(run, "wf-mac-release", made);
      expect(changes).toBe(1);
      expect(agentRunWorkflowSeat(run)).toBe(workflowSeatId("wf-mac-release", made));
      expect(agentRunWorkflow(run)).toBe("wf-mac-release");
      expect(liveWorkflowRuns()).toMatchObject({ [run]: workflowSeatId("wf-mac-release", made) });
      clearAgentRunSeat(run);
      expect(changes).toBe(2);
      expect(agentRunWorkflow(run)).toBeUndefined();
      expect(liveWorkflowRuns()[run]).toBeUndefined();
    } finally {
      stop();
      clearAgentRunSeat(run);
    }
  });

  it("carries the run and its holds to the vault chokepoint", () => {
    expect(withRunHolds(undefined, () => currentAgentRun())).toBeUndefined();
    expect(withRunHolds(undefined, () => currentAgentRun(), run)).toBe(run);
    expect(withRunHolds({ sites: ["x"] }, () => currentRunHolds(), run)).toEqual({ sites: ["x"] });
    expect(withRunHolds({ sites: ["x"] }, () => currentAgentRun())).toBeUndefined();
  });

  it("gives a workflow run only its own capability, and never lends it to the seat", () => {
    setAgentRunSeat(run, seat);
    setAgentRunWorkflow(run, "wf-mac-release", made);
    setAgentRunSeat(plainRun, seat);
    try {
      // A seat with no session of its own: a plain run lends its capability, a workflow run never does.
      setMcpProviderSession(session(run, "workflow-run-token", seat));
      expect(readSeatActAsVault(seat)).toBeUndefined();
      setActAsVaultFill(run, { url: "http://127.0.0.1:1/vault", token: "workflow-run-fill" });
      expect(readActAsVaultFill(seat)).toBeUndefined();
      setMcpProviderSession(session(plainRun, "plain-run-token", seat));
      expect(readSeatActAsVault(seat)?.token).toBe("plain-run-token");

      // Inside the workflow run's call: its own capability, even though the seat has one.
      setMcpProviderSession(session(seat, "seat-token"));
      setActAsVaultFill(seat, { url: "http://127.0.0.1:1/vault", token: "seat-fill" });
      expect(readSeatActAsVault(seat)?.token).toBe("seat-token");
      expect(withRunHolds(undefined, () => readSeatActAsVault(seat), run)?.token).toBe("workflow-run-token");
      expect(withRunHolds(undefined, () => readActAsVaultFill(seat), run)?.token).toBe("workflow-run-fill");
      // A plain run in scope still uses the seat's.
      expect(withRunHolds(undefined, () => readSeatActAsVault(seat), plainRun)?.token).toBe("seat-token");

      // A workflow run with no session left falls back to nothing, not to the seat.
      clearMcpProviderSession(run);
      expect(withRunHolds(undefined, () => readSeatActAsVault(seat), run)).toBeUndefined();
      expect(withRunHolds(undefined, () => readActAsVaultFill(seat), run)).toBeUndefined();
    } finally {
      for (const id of [run, plainRun, seat]) {
        clearMcpProviderSession(id);
        clearAgentRunSeat(id);
      }
    }
  });

  it("refuses the computer, the agent browser and desktop tools to a workflow run", async () => {
    setAgentRunSeat(run, seat);
    setAgentRunWorkflow(run, "wf-mac-release", made);
    const refused = async (effect: unknown) =>
      (await Effect.runPromise(
        (effect as Effect.Effect<never, { readonly detail?: string; readonly message?: string; readonly code?: string }, McpInvocationContext.McpInvocationContext>).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env-test"),
            threadId: seat,
            agentRunThreadId: run,
            providerSessionId: "session",
            providerInstanceId: ProviderInstanceId.make("claude"),
            capabilities: new Set<never>(),
            issuedAt: 1,
          }),
          Effect.flip,
        ),
      ));
    try {
      for (const effect of [
        computerUseHandlers.computer_chrome_secret_create({ siteId: "example", kind: "password", url: "https://example.test" } as never),
        computerUseHandlers.computer_click({ x: 1, y: 1 } as never),
        computerUseHandlers.computer_screenshot({} as never),
      ]) {
        const failure = await refused(effect);
        expect(failure.detail).toBe(workflowRunSeatToolsRefusal);
        expect(computerUseSafeGuardDetail(failure.detail)).toBe(workflowRunSeatToolsRefusal);
      }
      for (const effect of [
        agentBrowserHandlers.browser_open({ site: "example", url: "https://example.test" } as never),
        agentBrowserHandlers.browser_secret_fill({ handle: "h" } as never),
        agentDesktopHandlers.desktop_apps(),
      ]) {
        const failure = await refused(effect);
        expect(failure).toMatchObject({ code: "workflow_run_refused", message: workflowRunSeatToolsRefusal });
      }
      // The preview browser keeps the seat's sign-ins too: no preview capability for a workflow run.
      const preview = await Effect.runPromise(
        McpInvocationContext.requireMcpCapability("preview").pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("env-test"), threadId: seat, agentRunThreadId: run,
            providerSessionId: "session", providerInstanceId: ProviderInstanceId.make("claude"),
            capabilities: new Set(["preview" as const]), issuedAt: 1,
          }),
          Effect.flip,
        ),
      );
      expect(preview._tag).toBe("PreviewAutomationUnavailableError");
      expect(toolsForMcpScope([{ name: "preview_open" }, { name: "turnless" }], {
        environmentId: EnvironmentId.make("env-test"), threadId: seat, agentRunThreadId: run,
        providerSessionId: "session", providerInstanceId: ProviderInstanceId.make("claude"),
        capabilities: new Set(["preview" as const]), issuedAt: 1,
      })).toEqual([{ name: "turnless" }]);
    } finally {
      clearAgentRunSeat(run);
    }
  });
});
