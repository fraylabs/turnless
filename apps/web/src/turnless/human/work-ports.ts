import type { HumanScope, HumanTarget, HumanTaskRef, HumanMutationReceipt } from "./ports";

export interface WorkOwner extends HumanScope {
  readonly id: string;
  readonly name: string;
}
export type WorkDependency =
  | {
      readonly kind: "task";
      readonly scope: HumanScope & { readonly id: string };
      readonly title: string;
      readonly ownerName: string;
      readonly state: "unfinished" | "done" | "failed" | "cancelled";
    }
  | { readonly kind: "unavailable"; readonly reason: string };
export interface WorkTask {
  readonly target: HumanTarget;
  readonly title: string;
  readonly projectName: string;
  readonly owner: WorkOwner;
  readonly state: HumanTaskRef["state"];
  readonly dependencies: ReadonlyArray<WorkDependency>;
  readonly waitReason: string | null;
  /** Who a waiting task waits on: "you", another agent's name, or null. */
  readonly waitingOn?: string | null;
  readonly summary?: string | null;
  /** Board task update time; when waiting, this is the start of its current wait. */
  readonly updatedAt?: string;
  readonly result: string | null;
  readonly answerSummary?: string;
  readonly threadId: string | null;
}
/** A complete queued order for one owner, including tasks held by dependencies. */
export interface WorkQueue {
  readonly target: HumanTarget;
  readonly owner: WorkOwner;
  readonly tasks: ReadonlyArray<HumanTarget>;
  readonly canReorder: boolean;
}
export interface WorkSnapshot {
  readonly capturedAt: string;
  readonly freshness: "current" | "stale";
  readonly coverage: "complete" | "partial";
  readonly projects: ReadonlyArray<
    HumanScope & {
      readonly name: string;
      readonly latestSummary?: {
        readonly taskId: string;
        readonly text: string;
        readonly updatedAt: string;
      } | null;
    }
  >;
  readonly tasks: ReadonlyArray<WorkTask>;
  readonly queues: ReadonlyArray<WorkQueue>;
}
export type WorkReadState =
  | { readonly status: "loading" }
  | { readonly status: "unavailable"; readonly reason: string; readonly previous?: WorkSnapshot }
  | { readonly status: "ready"; readonly snapshot: WorkSnapshot };
export interface WorkPorts {
  read(signal: AbortSignal): Promise<WorkSnapshot>;
  subscribe(onChanged: () => void): () => void;
  /** Engine updates actual rank atomically after checking complete membership and targets. */
  reorder(
    mutationId: string,
    target: HumanTarget,
    orderedTasks: ReadonlyArray<HumanTarget>,
  ): Promise<HumanMutationReceipt>;
  receipt(mutationId: string, signal: AbortSignal): Promise<HumanMutationReceipt>;
}
export const unavailableWorkPorts: WorkPorts = {
  async read() {
    throw new Error("Work is not connected yet.");
  },
  subscribe() {
    return () => {};
  },
  async reorder() {
    throw new Error("Changing priority is not available yet.");
  },
  async receipt() {
    throw new Error("Couldn’t check priority changes.");
  },
};
