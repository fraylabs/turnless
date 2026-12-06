import * as Effect from "effect/Effect";
import { chromeRunHoldRefusal, type BrowserAccessHolds } from "@t3tools/shared/browserAccessHolds";
import { agentRunWorkflow, runHolds, workflowRunSeatToolsRefusal } from "../../agentRunSeats.ts";
import { ProjectBoardFailure } from "../../ProjectBoardService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { computerUse } from "./computerUse.ts";
import { ComputerUseToolkit } from "./computerUseTool.ts";
import { computerUseTarget, refusedComputerUseTarget } from "./computerUseHolds.ts";
import { ComputerChromePrivateInputError, computerChromeKeyCapture, computerChromeKeyCaptureArm, computerChromeSecretCreate, computerChromeSecretType, computerChromeWindowOpen, chromeWindowOpenDisabled, chromeWindowOpenDisabledMessage } from "./computerUseChromeSecret.ts";

const checked = <A, E, R>(
  target: ReturnType<typeof computerUseTarget>,
  run: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const context = yield* McpInvocationContext.McpInvocationContext;
    const refusal = yield* refusedComputerUseTarget(context.agentRunThreadId, target);
    if (refusal !== undefined)
      return yield* Effect.fail(new ComputerChromePrivateInputError({ message: refusal }));
    return yield* run;
  });

// The host owns the lease and arm. Pass the invocation's holds so it checks
// the recorded target before using either, without taking a site from the caller.
const checkedChromeUse = <A>(
  work: (threadId: McpInvocationContext.McpInvocationScope["threadId"], holds: BrowserAccessHolds | undefined) => Promise<A>,
) => Effect.gen(function* () {
  const { threadId, agentRunThreadId } = yield* McpInvocationContext.McpInvocationContext;
  const holds = runHolds(agentRunThreadId);
  if (agentRunThreadId !== undefined && holds === undefined)
    return yield* new ComputerChromePrivateInputError({ message: chromeRunHoldRefusal });
  const browserHolds = holds === undefined ? undefined : {
    ...(holds.sites === undefined ? {} : { sites: holds.sites }),
    ...(holds.vaultPaths === undefined ? {} : { vaultPaths: holds.vaultPaths }),
  };
  return yield* Effect.tryPromise({
    try: () => work(threadId, browserHolds),
    catch: (cause) => new ComputerChromePrivateInputError({
      message: cause instanceof Error && /^Private Chrome input (?:was refused|is unavailable)|^The host (?:could not|did not)/.test(cause.message)
        ? cause.message : "Private Chrome input could not be completed.",
    }),
  });
});

const computerUseToolHandlers = {
  computer_start: (input) => Effect.gen(function* () { return yield* computerUse.start(yield* McpInvocationContext.McpInvocationContext, input); }),
  computer_screenshot: (input) => Effect.gen(function* () { return yield* computerUse.screenshot(yield* McpInvocationContext.McpInvocationContext, input); }),
  computer_click: (input) => Effect.gen(function* () { return yield* computerUse.click(yield* McpInvocationContext.McpInvocationContext, input); }),
  computer_move: (input) => Effect.gen(function* () { return yield* computerUse.move(yield* McpInvocationContext.McpInvocationContext, input); }),
  computer_drag: (input) => Effect.gen(function* () { return yield* computerUse.drag(yield* McpInvocationContext.McpInvocationContext, input); }),
  computer_type: (input) => Effect.gen(function* () { return yield* computerUse.type(yield* McpInvocationContext.McpInvocationContext, input); }),
  computer_secret_create: (input) => Effect.gen(function* () { return yield* computerUse.secretCreate(yield* McpInvocationContext.McpInvocationContext, input); }),
  computer_secret_type: (input) => Effect.gen(function* () { return yield* computerUse.secretType(yield* McpInvocationContext.McpInvocationContext, input); }),
  computer_chrome_secret_create: (input) => Effect.gen(function* () {
    const context = yield* McpInvocationContext.McpInvocationContext;
    return yield* Effect.tryPromise({
      try: () => computerChromeSecretCreate({ threadId: context.threadId, ...input }),
      catch: (cause) => new ComputerChromePrivateInputError({
        message: cause instanceof Error && /^Private Chrome input (?:was refused|is unavailable)|^The host (?:could not|did not)/.test(cause.message)
          ? cause.message : "Private Chrome input could not be completed.",
      }),
    });
  }),
  computer_chrome_secret_type: (input) =>
    checkedChromeUse((threadId, holds) => computerChromeSecretType({ threadId, ...input, holds })),
  computer_chrome_window_open: (input) => Effect.gen(function* () {
    const context = yield* McpInvocationContext.McpInvocationContext;
    // Off until a fix is proven on a real call: on 0.0.457 it opened a new agent profile window instead of a tab.
    if (chromeWindowOpenDisabled)
      return yield* Effect.fail(new ComputerChromePrivateInputError({ message: chromeWindowOpenDisabledMessage }));
    return yield* Effect.tryPromise({
      try: () => computerChromeWindowOpen({ threadId: context.threadId, ...input }),
      catch: (cause) => new ComputerChromePrivateInputError({
        message: cause instanceof Error && /^Private Chrome input (?:was refused|is unavailable)|^The host (?:could not|did not)/.test(cause.message)
          ? cause.message : "Private Chrome input could not be completed.",
      }),
    });
  }),
  computer_chrome_key_capture_arm: (input) => Effect.gen(function* () {
    const context = yield* McpInvocationContext.McpInvocationContext;
    return yield* Effect.tryPromise({
      try: () => computerChromeKeyCaptureArm({ threadId: context.threadId, ...input }),
      catch: (cause) => new ComputerChromePrivateInputError({
        message: cause instanceof Error && /^Private Chrome input (?:was refused|is unavailable)|^The host (?:could not|did not)/.test(cause.message)
          ? cause.message : "Private Chrome input could not be completed.",
      }),
    });
  }),
  computer_chrome_key_capture: (input) =>
    checkedChromeUse((threadId, holds) => computerChromeKeyCapture({ threadId, ...input, holds })),
  computer_secret_submit: () => Effect.gen(function* () { return yield* computerUse.secretSubmit(yield* McpInvocationContext.McpInvocationContext); }),
  computer_secret_open_link: (input) => Effect.gen(function* () { return yield* computerUse.secretOpenLink(yield* McpInvocationContext.McpInvocationContext, input); }),
  computer_key: (input) => Effect.gen(function* () { return yield* computerUse.key(yield* McpInvocationContext.McpInvocationContext, input); }),
  computer_scroll: (input) => Effect.gen(function* () { return yield* computerUse.scroll(yield* McpInvocationContext.McpInvocationContext, input); }),
  computer_upload_file: (input) => Effect.gen(function* () { return yield* computerUse.uploadFile(yield* McpInvocationContext.McpInvocationContext, input); }),
  computer_upload_file_drop: (input) => Effect.gen(function* () { return yield* computerUse.uploadFileDrop(yield* McpInvocationContext.McpInvocationContext, input); }),
  computer_open_url: (input) => Effect.gen(function* () { return yield* computerUse.openUrl(yield* McpInvocationContext.McpInvocationContext, input); }),
  computer_upload: (input) => Effect.gen(function* () { return yield* computerUse.upload(yield* McpInvocationContext.McpInvocationContext, input); }),
  computer_stop: () => Effect.gen(function* () { return yield* computerUse.stop(yield* McpInvocationContext.McpInvocationContext); }),
} satisfies Parameters<typeof ComputerUseToolkit.toLayer>[0];

const targetCheckedHandlers = {
  ...computerUseToolHandlers,
  computer_start: (input) =>
    checked(computerUseTarget(input), computerUseToolHandlers.computer_start(input)),
  computer_chrome_secret_create: (input) =>
    checked({ kind: "site", id: input.siteId }, computerUseToolHandlers.computer_chrome_secret_create(input)),
  computer_chrome_window_open: (input) =>
    checked({ kind: "site", id: input.siteId }, computerUseToolHandlers.computer_chrome_window_open(input)),
  computer_chrome_key_capture_arm: (input) =>
    checked({ kind: "site", id: input.siteId }, computerUseToolHandlers.computer_chrome_key_capture_arm(input)),
} satisfies Parameters<typeof ComputerUseToolkit.toLayer>[0];

/** The handlers, each refused to a workflow run: they act with the seat's own sign-ins and windows. */
export const refusingWorkflowRuns = <H extends Record<string, (input: never) => Effect.Effect<unknown, unknown, unknown>>>(
  handlers: H,
): H =>
  Object.fromEntries(
    Object.entries(handlers).map(([name, handler]) => [
      name,
      (input: never) =>
        Effect.gen(function* () {
          const { agentRunThreadId } = yield* McpInvocationContext.McpInvocationContext;
          if (agentRunWorkflow(agentRunThreadId) !== undefined)
            return yield* new ProjectBoardFailure({ code: "permission_denied", detail: workflowRunSeatToolsRefusal });
          // The handler's own requirements and errors pass through unchanged (H keeps them typed).
          // @effect-diagnostics-next-line anyUnknownInErrorContext:off
          return yield* handler(input);
        }),
    ]),
  ) as H;

export const computerUseHandlers = refusingWorkflowRuns(targetCheckedHandlers);

export const ComputerUseToolkitHandlersLive = ComputerUseToolkit.toLayer(computerUseHandlers);
