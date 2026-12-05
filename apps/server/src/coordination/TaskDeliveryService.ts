import { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { DeliveryProblem } from "./DeliveryProblems.ts";

export interface TaskDeliveryStatus {
  readonly state: "delivering" | "problem" | "off";
  readonly problems: ReadonlyArray<DeliveryProblem>;
  readonly heartbeat: number;
}

export interface TaskDeliveryShape {
  /** Before commands are accepted: schema, one-pass cleanup and restart requeue. */
  readonly prepare: Effect.Effect<void>;
  /** The delivery loop; the caller forks it for the server's lifetime. */
  readonly start: Effect.Effect<void>;
  readonly getStatus: Effect.Effect<TaskDeliveryStatus>;
  readonly fix: (id: string) => Effect.Effect<{ readonly fixed: boolean; readonly message: string }>;
  /** Immediately try queued work for one idle seat; true only when its turn-start command was accepted. */
  readonly wakeThread: (threadId: ThreadId) => Effect.Effect<{ readonly started: boolean }>;
}

export class TaskDelivery extends Context.Service<TaskDelivery, TaskDeliveryShape>()(
  "t3/coordination/TaskDeliveryService/TaskDelivery",
) {}
