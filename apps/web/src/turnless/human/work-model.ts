import { scopeKey } from "./model";
import type { HumanMutation, HumanTarget } from "./ports";
import type {
  WorkOwner,
  WorkPorts,
  WorkQueue,
  WorkReadState,
  WorkSnapshot,
  WorkTask,
} from "./work-ports";

export const taskKey = (target: HumanTarget): string =>
  JSON.stringify([target.environmentId, target.projectId, target.id]);
export const ownerKey = (owner: WorkOwner): string =>
  JSON.stringify([owner.environmentId, owner.projectId, owner.id]);
export const sameTarget = (a: HumanTarget, b: HumanTarget): boolean =>
  taskKey(a) === taskKey(b) && a.revision === b.revision && a.fingerprint === b.fingerprint;
/** Queued · In progress · Waiting · Done ("Queued", so it never reads as the Inbox's To-dos). */
export const workColumns = ["Queued", "In progress", "Waiting", "Done"] as const;
export function workColumn(task: WorkTask): (typeof workColumns)[number] {
  return task.state === "to-do"
    ? "Queued"
    : task.state === "in-progress"
      ? "In progress"
      : task.state === "waiting"
        ? "Waiting"
        : "Done";
}
export function validateWorkSnapshot(snapshot: WorkSnapshot): WorkSnapshot {
  if (
    !["current", "stale"].includes(snapshot.freshness) ||
    !["complete", "partial"].includes(snapshot.coverage) ||
    !Number.isFinite(Date.parse(snapshot.capturedAt))
  )
    throw new Error("Invalid Work update.");
  const projects = new Set(snapshot.projects.map(scopeKey));
  const target = (ref: HumanTarget | WorkOwner) => {
    if (!ref.id || !ref.environmentId || !ref.projectId || !projects.has(scopeKey(ref)))
      throw new Error("Unavailable project.");
    if ("revision" in ref && (!ref.revision || !ref.fingerprint))
      throw new Error("Missing current details.");
  };
  const tasks = new Map<string, WorkTask>();
  for (const task of snapshot.tasks) {
    target(task.target);
    target(task.owner);
    if (
      !task.title.trim() ||
      !task.owner.name.trim() ||
      (task.summary !== undefined && task.summary !== null && !task.summary.trim()) ||
      (task.updatedAt !== undefined && !Number.isFinite(Date.parse(task.updatedAt))) ||
      !["to-do", "in-progress", "waiting", "done", "failed", "cancelled"].includes(task.state) ||
      tasks.has(taskKey(task.target))
    )
      throw new Error("Invalid task.");
    tasks.set(taskKey(task.target), task);
    for (const dependency of task.dependencies) {
      if (dependency.kind === "task") {
        if (
          !projects.has(scopeKey(dependency.scope)) ||
          !dependency.scope.id ||
          !dependency.title.trim() ||
          !["unfinished", "done", "failed", "cancelled"].includes(dependency.state)
        )
          throw new Error("Invalid dependency.");
      } else if (dependency.kind !== "unavailable" || !dependency.reason.trim())
        throw new Error("Invalid dependency.");
    }
  }
  const owners = new Set<string>(),
    queues = new Set<string>();
  for (const queue of snapshot.queues) {
    target(queue.target);
    target(queue.owner);
    if (
      owners.has(ownerKey(queue.owner)) ||
      queues.has(taskKey(queue.target)) ||
      typeof queue.canReorder !== "boolean"
    )
      throw new Error("Repeated queue.");
    owners.add(ownerKey(queue.owner));
    queues.add(taskKey(queue.target));
    const seen = new Set<string>();
    for (const ref of queue.tasks) {
      target(ref);
      const task = tasks.get(taskKey(ref));
      if (
        !task ||
        task.state !== "to-do" ||
        ownerKey(task.owner) !== ownerKey(queue.owner) ||
        !sameTarget(ref, task.target) ||
        seen.has(taskKey(ref))
      )
        throw new Error("Invalid queued order.");
      seen.add(taskKey(ref));
    }
    if (
      queue.canReorder &&
      snapshot.tasks.some(
        (task) =>
          task.state === "to-do" &&
          ownerKey(task.owner) === ownerKey(queue.owner) &&
          !seen.has(taskKey(task.target)),
      )
    )
      throw new Error("Incomplete queued order.");
  }
  return snapshot;
}
/** Reorder preserves every exact member, owner and dependency; a filter cannot omit members. */
export function queueMutation(
  queue: WorkQueue,
  active: string,
  over: string,
  visibleKeys: ReadonlyArray<string>,
): Extract<HumanMutation, { kind: "reorder-queue" }> | null {
  const members = queue.tasks.map(taskKey);
  if (
    !queue.canReorder ||
    active === over ||
    visibleKeys.length !== members.length ||
    members.some((key) => !visibleKeys.includes(key))
  )
    return null;
  const from = members.indexOf(active),
    to = members.indexOf(over);
  if (from < 0 || to < 0) return null;
  const orderedTasks = [...queue.tasks];
  const [moved] = orderedTasks.splice(from, 1);
  orderedTasks.splice(to, 0, moved!);
  return { kind: "reorder-queue", target: queue.target, orderedTasks };
}
export async function readWorkState(
  ports: WorkPorts,
  signal: AbortSignal,
  previous?: WorkSnapshot,
): Promise<WorkReadState> {
  try {
    return { status: "ready", snapshot: validateWorkSnapshot(await ports.read(signal)) };
  } catch {
    return {
      status: "unavailable",
      reason: "Couldn’t load Work. Try Refresh to reconnect.",
      ...(previous ? { previous } : {}),
    };
  }
}
