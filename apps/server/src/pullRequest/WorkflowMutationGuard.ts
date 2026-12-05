// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { openExistingBoardStore } from "@turnless/board-engine";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import { resolveProjectBoardCatalog } from "../board/BoardViewService.ts";
import type { WorkflowContext } from "../../../../turnless/modules/coordination/workflow-actions.mjs";
import type { ProviderChangeRequestHead } from "./PullRequestProvider.ts";
import { workflowGitHub } from "./WorkflowGitHub.ts";
import {
  activeWorkflowIssues,
  workflowGate,
} from "../../../../turnless/modules/coordination/workflow-steps.mjs";

type Change =
  | { repository: string | null; action: "open"; branch: string }
  | { repository: string; action: "merge" | "requestReviewer" | "update"; number: number };

function workflowRefusal(change: Change, { issue, state }: WorkflowContext) {
  const destination = `issue #${issue}`;
  const gate = workflowGate(state);
  const executor = `GitHub seat ${state.workflow.github.login}`;
  if (change.action === "open")
    return gate === "open"
      ? state.approval
        ? `Step 4: ${executor} opens the approved revision with pr.open on ${destination}.`
        : `Step 4: approve this revision on the “Ok this PR?” card. ${executor} opens it with pr.open on ${destination}.`
      : `Step 4: the PR opens after the company owner oks it. Use ${destination}.`;
  if (change.action === "requestReviewer")
    return gate === "requestReviewer"
      ? state.readiness
        ? `Step 5: ${executor} requests review with pr.requestReviewer on ${destination}.`
        : `Step 5: once checks pass and review-bot comments are resolved, ${executor} requests review with pr.requestReviewer on ${destination}.`
      : `Step 5: request review after the checks pass and review-bot comments are resolved. Use ${destination}.`;
  if (change.action === "merge") {
    if (state.externalMerge || state.mergeResult)
      return `Step 7: the workflow recorded a merge outcome. See ${destination}.`;
    if (gate === "merge")
      return state.mergeGrant
        ? `Step 7: ${executor} merges this revision with pr.merge on ${destination}.`
        : `Step 7: approve this revision on the Merge card. ${executor} merges it with pr.merge on ${destination}.`;
    return `Step 7: merge after the company owner approves this revision. Use ${destination}.`;
  }
  return `Step ${state.index}: the workflow controls changes to this pull request. See ${destination}.`;
}

/** Other app routes do not carry an authenticated named seat and operation grant. */
export const guardWorkflowMutation = Effect.fn("Turnless.guardWorkflowMutation")(function* (
  change: Change,
  readCallerHead?: Effect.Effect<ProviderChangeRequestHead | null>,
) {
  const root = (yield* HostProcessEnvironment).TURNLESS_EXPERIMENT_ROOT;
  if (!root) return;
  const catalog = yield* resolveProjectBoardCatalog(root).pipe(
    Effect.provide(NodeServices.layer),
    Effect.catch((failure) =>
      failure.reason === "not_configured" ? Effect.succeed(null) : Effect.fail(failure),
    ),
    Effect.mapError(() => "Could not check the Board for a workflow controlling this action."),
  );
  if (!catalog) return;
  const { legacyDatabase, projects } = catalog;
  if (
    (legacyDatabase !== undefined && typeof legacyDatabase !== "string") ||
    projects.some((project) => "error" in project)
  )
    return yield* Effect.fail("Could not check the Board for a workflow controlling this action.");
  const databases = new Set([
    ...(typeof legacyDatabase === "string" ? [legacyDatabase] : []),
    ...projects.flatMap((project) => ("database" in project ? [project.database] : [])),
  ]);
  const bindings = yield* Effect.try({
    try: () =>
      [...databases].flatMap((database) => {
        const store = openExistingBoardStore({ path: database, readOnly: true });
        try {
          return activeWorkflowIssues(store.db).filter(({ state }) => workflowGate(state));
        } finally {
          store.close();
        }
      }),
    catch: () => "Could not check the Board for a workflow controlling this action.",
  });
  const callerHead = readCallerHead ? yield* Effect.cached(readCallerHead) : Effect.succeed(null);
  for (const active of bindings) {
    const binding = active.state;
    // For create, an unqualified branch may name a fork's tracking branch.
    if (
      change.action === "open" &&
      change.branch.slice(change.branch.lastIndexOf(":") + 1) !== binding.headRef
    )
      continue;
    const sameSlug = change.repository?.toLowerCase() === binding.repository.slug.toLowerCase();
    if (change.action === "open" && (sameSlug || change.repository === null))
      return yield* Effect.fail(workflowRefusal(change, active));
    if (!sameSlug) continue;
    if (change.action === "open") continue;
    if (binding.pull?.number === change.number)
      return yield* Effect.fail(workflowRefusal(change, active));

    const belongs = yield* Effect.tryPromise({
      try: async () => {
        const github = await workflowGitHub(binding.workflow.github);
        return github.matchesPull(
          binding.repository,
          binding.headRepository,
          binding.headRef,
          change.number,
        );
      },
      catch: () => `Could not check whether this pull request belongs to issue #${active.issue}.`,
    }).pipe(
      Effect.catch((failure) =>
        Effect.flatMap(callerHead, (head) => {
          // Only the provider's read of this request can rule out a match. A missing
          // fork identity with the same ref is ambiguous, as is an unreadable pull.
          if (!head || head.repositoryId !== binding.repository.id) return Effect.fail(failure);
          if (head.ref !== binding.headRef) return Effect.succeed(false);
          return head.headRepositoryId === null
            ? Effect.fail(failure)
            : Effect.succeed(head.headRepositoryId === binding.headRepository.id);
        }),
      ),
    );
    if (belongs) return yield* Effect.fail(workflowRefusal(change, active));
  }
});
