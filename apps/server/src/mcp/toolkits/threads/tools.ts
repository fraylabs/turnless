import { ConversationKind, ProjectId, ThreadId, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Crypto from "effect/Crypto";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/unstable/ai";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";

export const THREAD_RELAY_MESSAGE_MAX_CHARS = 8_000;
export const THREAD_RELAY_LIST_LIMIT = 50;

export class ThreadRelayError extends Schema.TaggedErrorClass<ThreadRelayError>()(
  "ThreadRelayError",
  {
    code: Schema.Literals([
      "source_unavailable",
      "target_not_found",
      "self_send",
      "cross_project",
      "target_busy",
      "query_failed",
      "dispatch_failed",
    ]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const ThreadRelayStatus = Schema.Literals(["idle", "working", "monitoring", "waiting", "error"]);

const ThreadRelayPeer = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  /** chat, agent or character. */
  kind: ConversationKind,
  status: ThreadRelayStatus,
  branch: Schema.NullOr(TrimmedNonEmptyString),
  workspace: Schema.Literals(["shared", "worktree"]),
  updatedAt: Schema.String,
});

const ThreadListResult = Schema.Struct({
  threads: Schema.Array(ThreadRelayPeer),
  truncated: Schema.Boolean,
});

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ProjectionSnapshotQuery,
  OrchestrationEngineService,
  ServerSettingsService,
  Crypto.Crypto,
];

export const ThreadListTool = Tool.make("thread_list", {
  description:
    "List active T3 threads in this project and in projects explicitly linked for agent messages. Returns stable T3 thread and project IDs plus runtime and workspace context. These are durable T3 threads, not provider process or conversation IDs.",
  // An empty Struct emits an object|array union, which is not a valid MCP
  // Tool.inputSchema root and causes Claude to discard the entire tool list.
  parameters: Schema.Struct({
    limit: Schema.optional(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: THREAD_RELAY_LIST_LIMIT })),
    ),
  }),
  success: ThreadListResult,
  failure: ThreadRelayError,
  dependencies,
})
  .annotate(Tool.Title, "List reachable threads")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true);

export const ThreadRelayToolkit = Toolkit.make(ThreadListTool);
