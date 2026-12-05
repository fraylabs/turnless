// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import {
  ProjectBoardFailure,
  ProjectBoardService,
  type ProjectBoardScope,
} from "../../ProjectBoardService.ts";
import {
  isDefinitiveWorkflowRejection,
  workflowGitHub,
} from "../../../pullRequest/WorkflowGitHub.ts";
import {
  installIssueSchema,
  openIssue,
} from "../../../../../../turnless/modules/coordination/issues.mjs";
import {
  beginWorkflowPublication,
  finishWorkflowPublication,
  observeWorkflowPulls,
  pendingWorkflowAction,
  rejectWorkflowAction,
  rejectWorkflowPublication,
  reserveWorkflowAction,
  settleWorkflowAction,
  workflowActionContext,
  workflowRequestReceipts,
  type WorkflowAction,
} from "../../../../../../turnless/modules/coordination/workflow-actions.mjs";

type Command =
  | { readonly command: "issue.publishDraft"; readonly draft: string }
  | { readonly command: `pr.${WorkflowAction}`; readonly issue: string | number };

const githubCall = <A>(action: () => Promise<A>) =>
  Effect.tryPromise({
    try: action,
    catch: (cause) =>
      new ProjectBoardFailure({
        code: "query_failed",
        detail: cause instanceof Error ? cause.message : "Could not verify this workflow action.",
      }),
  });

export const workflowCommand = Effect.fn("ProjectBoard.workflowCommand")(function* (
  scope: ProjectBoardScope,
  request: Command,
) {
  const board = yield* ProjectBoardService;
  if (request.command === "issue.publishDraft") {
    const snapshot = yield* board.roster(scope, (store, principal) => {
      installIssueSchema(store);
      return beginWorkflowPublication(store, principal, request.draft, false);
    });
    if ("receipt" in snapshot) return { result: snapshot.receipt };
    const github = yield* githubCall(() => workflowGitHub(snapshot.draft.payload.workflow.github));
    const destination = yield* githubCall(() =>
      github.verifyRepository(snapshot.draft.payload.repository),
    );
    const operation = yield* board.roster(scope, (store, principal) => {
      const latest = beginWorkflowPublication(store, principal, request.draft, false);
      if ("receipt" in latest) return latest;
      if (latest.draft.approval !== snapshot.draft.approval)
        throw Error("The approval changed. Retry using the current draft.");
      return beginWorkflowPublication(store, principal, request.draft);
    });
    if ("receipt" in operation) return { result: operation.receipt };
    const { draft, reconcile, at } = operation;
    const now = yield* Clock.currentTimeMillis;
    const receipt = yield* Effect.result(
      githubCall(async () => {
        try {
          return await github.publish(
            draft.payload.repository,
            destination,
            { id: draft.id, ...draft.payload },
            reconcile,
            at,
            now,
          );
        } catch (error) {
          if (!reconcile && isDefinitiveWorkflowRejection(error))
            return {
              refused: error instanceof Error ? error.message : "GitHub refused to post the issue.",
            };
          throw error;
        }
      }),
    );
    if (receipt._tag === "Failure") return yield* receipt.failure;
    if ("refused" in receipt.success) {
      yield* board.roster(scope, (store, principal) =>
        rejectWorkflowPublication(store, principal, draft.id, at),
      );
      return yield* new ProjectBoardFailure({
        code: "query_failed",
        detail: receipt.success.refused!,
      });
    }
    const publication = receipt.success;
    const result = yield* board.roster(
      scope,
      (store, principal) =>
        finishWorkflowPublication(store, principal, draft.id, publication, openIssue, at),
      undefined,
      { issuesConfig: true },
    );
    return { result };
  }

  const action = request.command.slice(3) as WorkflowAction;
  const context = yield* board.roster(scope, (store, principal) =>
    workflowActionContext(store, principal, request.issue, action),
  );
  const { state } = context;
  if (action === "merge" && state.mergeResult) return { result: state.mergeResult };
  const github = yield* githubCall(() => workflowGitHub(state.workflow.github));
  const now = yield* Clock.currentTimeMillis;
  if (action === "read") {
    const facts = yield* githubCall(() => github.discover(state, now));
    return {
      result: yield* board.roster(scope, (store, principal) =>
        observeWorkflowPulls(store, principal, context, facts),
      ),
    };
  }

  const reserve = board.roster(scope, (store, principal) =>
    reserveWorkflowAction(store, principal, context, action),
  );
  const settled = (operation: Effect.Success<typeof reserve>, receipt: object) =>
    board.roster(scope, (store, principal) =>
      settleWorkflowAction(store, principal, context, action, operation, receipt),
    );
  const release = (operation: Effect.Success<typeof reserve>, reason: string) =>
    board
      .roster(scope, (store, principal) =>
        rejectWorkflowAction(store, principal, context, action, operation, reason),
      )
      .pipe(Effect.andThen(new ProjectBoardFailure({ code: "query_failed", detail: reason })));

  const mutate = <A extends object>(
    operation: Effect.Success<typeof reserve>,
    send: () => Promise<A>,
  ) =>
    githubCall(async () => {
      try {
        const receipt = await send();
        if ("refused" in receipt && typeof receipt.refused === "string")
          return { refusal: receipt.refused } as const;
        return { receipt } as const;
      } catch (error) {
        if (!operation.reconcile && isDefinitiveWorkflowRejection(error))
          return {
            refusal: error instanceof Error ? error.message : "GitHub refused the action.",
          } as const;
        throw error;
      }
    }).pipe(
      Effect.flatMap((outcome) => {
        if ("receipt" in outcome && outcome.receipt) return settled(operation, outcome.receipt);
        return release(operation, outcome.refusal ?? "GitHub refused the action.");
      }),
    );
  if (action === "open" || action === "requestReviewer") {
    const { pending, appRequests } = yield* board.roster(scope, (store) => ({
      pending: pendingWorkflowAction(store, context, action),
      appRequests:
        action === "requestReviewer" && state.pull
          ? workflowRequestReceipts(store, context.issue, state.pull.number)
          : new Set<string>(),
    }));
    if (action === "open") {
      const binding = yield* githubCall(() => github.verifyOpen(state, pending !== null));
      const operation = pending ?? (yield* reserve);
      return {
        result: yield* mutate(operation, () =>
          github.create(state, binding, operation.reconcile, operation.at, now),
        ),
      };
    }
    const binding = yield* githubCall(() =>
      github.verifyRequest(state, pending !== null, now, appRequests),
    );
    const operation = pending ?? (yield* reserve);
    return {
      result: yield* mutate(operation, () =>
        github.request(binding, operation.at, operation.reconcile, now, appRequests),
      ),
    };
  }
  const operation = yield* reserve;
  const receipt = yield* githubCall(() =>
    github.merge(state, operation.reconcile, operation.at, now),
  );
  return { result: yield* settled(operation, receipt) };
});
