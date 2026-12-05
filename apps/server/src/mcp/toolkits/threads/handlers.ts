import { type OrchestrationThreadShell } from "@t3tools/contracts";
import { isAgentRunThreadId } from "../../agentRunSeats.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import { boardMessageProjects } from "../../../board/CompanyBoardAccess.ts";
import { allBoardSeatFacts, kindOf } from "../../../board/ConversationKind.ts";
import { THREAD_RELAY_LIST_LIMIT, ThreadRelayError, ThreadRelayToolkit } from "./tools.ts";

function relayStatus(
  thread: OrchestrationThreadShell,
): "idle" | "working" | "monitoring" | "waiting" | "error" {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) return "waiting";
  if (thread.session?.status === "error") return "error";
  if (
    thread.session?.status === "starting" ||
    thread.session?.status === "running" ||
    thread.backgroundLiveness === "working"
  ) {
    return "working";
  }
  return thread.backgroundLiveness === "monitoring" ? "monitoring" : "idle";
}

const readActiveThread = Effect.fn("ThreadRelay.readActiveThread")(function* (
  query: ProjectionSnapshotQuery["Service"],
  threadId: OrchestrationThreadShell["id"],
) {
  const thread = yield* query.getThreadShellById(threadId).pipe(
    Effect.mapError(
      (cause) =>
        new ThreadRelayError({
          code: "query_failed",
          detail: "T3 could not read the current thread catalog.",
          cause,
        }),
    ),
  );
  return Option.filter(thread, ({ archivedAt }) => archivedAt === null);
});

const handlers = {
  thread_list: Effect.fn("ThreadRelay.threadList")(function* (input) {
    const invocation = yield* McpInvocationContext.McpInvocationContext;
    const query = yield* ProjectionSnapshotQuery;
    const environment = yield* HostProcessEnvironment;
    const source = yield* readActiveThread(query, invocation.threadId);
    if (Option.isNone(source)) {
      return yield* new ThreadRelayError({
        code: "source_unavailable",
        detail: "The invoking T3 thread is no longer active.",
      });
    }

    const snapshot = yield* query.getShellSnapshot().pipe(
      Effect.mapError(
        (cause) =>
          new ThreadRelayError({
            code: "query_failed",
            detail: "T3 could not read the current thread catalog.",
            cause,
          }),
      ),
    );
    const projects = boardMessageProjects(
      environment.TURNLESS_EXPERIMENT_ROOT,
      source.value.projectId,
    );
    const peers = snapshot.threads
      .filter(
        (thread) =>
          projects.has(thread.projectId) &&
          thread.id !== invocation.threadId &&
          !isAgentRunThreadId(thread.id) &&
          thread.archivedAt === null,
      )
      .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    // Each conversation's kind: chat, agent or character (see conversationKind).
    const seats = allBoardSeatFacts(environment.TURNLESS_EXPERIMENT_ROOT);
    const threads = peers.slice(0, input.limit ?? THREAD_RELAY_LIST_LIMIT).map((thread) => ({
      threadId: thread.id,
      projectId: thread.projectId,
      title: thread.title,
      kind: kindOf(thread.id, seats.get(thread.id)),
      status: relayStatus(thread),
      branch: thread.branch,
      workspace: thread.worktreePath === null ? ("shared" as const) : ("worktree" as const),
      updatedAt: thread.updatedAt,
    }));
    return {
      threads,
      truncated: peers.length > threads.length,
    };
  }),
} satisfies Parameters<typeof ThreadRelayToolkit.toLayer>[0];

export const ThreadRelayToolkitHandlersLive = ThreadRelayToolkit.toLayer(handlers);

export const __testing = {
  relayStatus,
};
