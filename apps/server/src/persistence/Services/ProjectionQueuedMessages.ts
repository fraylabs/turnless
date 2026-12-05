import { MessageId, OrchestrationQueuedMessage, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type { ProjectionRepositoryError } from "../Errors.ts";

export const ProjectionQueuedMessage = Schema.Struct({
  threadId: ThreadId,
  message: OrchestrationQueuedMessage,
});
export type ProjectionQueuedMessage = typeof ProjectionQueuedMessage.Type;

export const ProjectionQueuedMessageThreadInput = Schema.Struct({ threadId: ThreadId });
export type ProjectionQueuedMessageThreadInput = typeof ProjectionQueuedMessageThreadInput.Type;

export const ProjectionQueuedMessageKey = Schema.Struct({
  threadId: ThreadId,
  messageId: MessageId,
});
export type ProjectionQueuedMessageKey = typeof ProjectionQueuedMessageKey.Type;

export interface ProjectionQueuedMessageRepositoryShape {
  readonly upsert: (row: ProjectionQueuedMessage) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly updateText: (
    input: ProjectionQueuedMessageKey & { readonly text: string },
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly listByThreadId: (
    input: ProjectionQueuedMessageThreadInput,
  ) => Effect.Effect<ReadonlyArray<OrchestrationQueuedMessage>, ProjectionRepositoryError>;
  /** Every queued message in queue order, for hydrating the command read model. */
  readonly listAll: () => Effect.Effect<
    ReadonlyArray<ProjectionQueuedMessage>,
    ProjectionRepositoryError
  >;
  readonly deleteByMessageId: (
    input: ProjectionQueuedMessageKey,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
  readonly deleteByThreadId: (
    input: ProjectionQueuedMessageThreadInput,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}

export class ProjectionQueuedMessageRepository extends Context.Service<
  ProjectionQueuedMessageRepository,
  ProjectionQueuedMessageRepositoryShape
>()("t3/persistence/Services/ProjectionQueuedMessages/ProjectionQueuedMessageRepository") {}
