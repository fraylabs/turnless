import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";

import {
  AgentDesktopError,
  agentDesktopSetup,
  desktopAct,
  desktopApps,
  desktopCli,
  desktopRead,
  type DesktopTrace,
  type SeatDesktop,
  turnlessBug,
} from "../../../agentDesktop/agentDesktop.ts";
import { ServerConfig } from "../../../config.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { agentRunWorkflow, withRunHolds, workflowRunSeatToolsRefusal } from "../../agentRunSeats.ts";
import { AgentDesktopToolkit } from "./agentDesktopTool.ts";
import { computerChromeDesktopWindow } from "./computerUseChromeSecret.ts";

/** A refusal carrying only a fixed code and Turnless's own sentence. */
export class AgentDesktopToolError extends Data.TaggedError("AgentDesktopToolError")<{
  readonly code: string;
  readonly message: string;
}> {}

/** A Turnless bug, logged and refused by its class and top frame, never its message. */
export const turnlessBugRefusal = (cause: unknown) => {
  const bug = turnlessBug(cause);
  return Effect.logError("agent desktop bug", bug).pipe(
    Effect.as(
      new AgentDesktopToolError({
        code: "desktop_failed",
        message: `Turnless bug: ${bug.name} ${bug.frame}.`,
      }),
    ),
  );
};

/** Whatever the CLI step threw, kept whole until it is sorted into a refusal or a Turnless bug. */
class DesktopStepFailure extends Data.TaggedError("DesktopStepFailure")<{
  readonly cause: unknown;
}> {}

const toolError = ({ cause }: DesktopStepFailure) =>
  cause instanceof AgentDesktopError
    ? Effect.fail(new AgentDesktopToolError({ code: cause.code, message: cause.message }))
    : Effect.flatMap(turnlessBugRefusal(cause), Effect.fail);

/** The calling seat on this Mac, or a refusal when this build bundles no agent-desktop. A cancelled call kills its CLI child and the seat's command host. */
const step = <A>(work: (desktop: SeatDesktop) => Promise<A>) =>
  Effect.gen(function* () {
    const invocation = yield* McpInvocationContext.McpInvocationContext;
    if (agentRunWorkflow(invocation.agentRunThreadId) !== undefined)
      return yield* new AgentDesktopToolError({ code: "workflow_run_refused", message: workflowRunSeatToolsRefusal });
    const config = yield* ServerConfig;
    const setup = agentDesktopSetup(config, yield* HostProcessPlatform);
    if (!setup)
      return yield* new AgentDesktopToolError({
        code: "desktop_unavailable",
        message: "This Turnless build has no desktop tools.",
      });
    const { executable, ownBundleId } = setup;
    // Command, app and counts only: app text never reaches the log.
    const traces: DesktopTrace[] = [];
    const desktop = (signal: AbortSignal): SeatDesktop => ({
      cli: desktopCli(executable, config.stateDir, signal, invocation.threadId),
      seat: invocation.threadId,
      trace: (event) => traces.push(event),
      confirmedChromeWindow: async () => {
        try { return await computerChromeDesktopWindow(invocation.threadId); }
        catch { traces.push({ command: "chrome_window_verify", code: "unavailable" }); return null; }
      },
      ownBundleId,
    });
    return yield* Effect.tryPromise({
      // The Chrome window check uses the vault route: a workflow run's, never its seat's.
      try: (signal) => withRunHolds(undefined, () => work(desktop(signal)), invocation.agentRunThreadId),
      catch: (cause) => new DesktopStepFailure({ cause }),
    }).pipe(
      Effect.catchTag("DesktopStepFailure", toolError),
      Effect.ensuring(
        Effect.suspend(() =>
          Effect.forEach(traces, (event) => Effect.logInfo("agent desktop", event)),
        ),
      ),
    );
  });

export const agentDesktopHandlers = {
  desktop_apps: () => step((desktop) => desktopApps(desktop)),
  desktop_read: (input) => step((desktop) => desktopRead(desktop, input)),
  desktop_act: (input) => step((desktop) => desktopAct(desktop, input)),
} satisfies Parameters<typeof AgentDesktopToolkit.toLayer>[0];

export const AgentDesktopToolkitHandlersLive = AgentDesktopToolkit.toLayer(agentDesktopHandlers);
