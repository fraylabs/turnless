import { expect, it } from "vite-plus/test";
import { queueMutation, taskKey, validateWorkSnapshot } from "./work-model";
import { workSnapshot } from "./work.test-fixtures";
it("validates complete scope and preserves cross-project owner order with held dependencies", () => {
  expect(validateWorkSnapshot(workSnapshot)).toBe(workSnapshot);
  const queue = workSnapshot.queues[0]!;
  const members = queue.tasks.map(taskKey);
  const mutation = queueMutation(queue, members[2]!, members[0]!, members)!;
  expect(mutation.target).toBe(queue.target);
  expect(mutation.orderedTasks).toEqual([queue.tasks[2], queue.tasks[0], queue.tasks[1]]);
  expect(workSnapshot.tasks[2]!.dependencies[0]).toMatchObject({ state: "failed" });
});
it("refuses cross-owner/outside drop, hidden members and unsupported reorder", () => {
  const queue = workSnapshot.queues[0]!,
    keys = queue.tasks.map(taskKey);
  expect(queueMutation(queue, keys[0]!, "different-owner", keys)).toBeNull();
  expect(queueMutation(queue, keys[0]!, keys[2]!, [keys[0]!, keys[2]!])).toBeNull();
  expect(queueMutation({ ...queue, canReorder: false }, keys[0]!, keys[2]!, keys)).toBeNull();
});
it("rejects unauthorized scope, stale targets, foreign owners and incomplete queues", () => {
  const queue = workSnapshot.queues[0]!;
  expect(() =>
    validateWorkSnapshot({
      ...workSnapshot,
      tasks: [
        {
          ...workSnapshot.tasks[0]!,
          target: { ...workSnapshot.tasks[0]!.target, projectId: "private-other-project" },
        },
      ],
    }),
  ).toThrow();
  expect(() =>
    validateWorkSnapshot({
      ...workSnapshot,
      queues: [
        { ...queue, tasks: [{ ...queue.tasks[0]!, revision: "old" }, ...queue.tasks.slice(1)] },
      ],
    }),
  ).toThrow();
  expect(() =>
    validateWorkSnapshot({
      ...workSnapshot,
      queues: [{ ...queue, owner: { ...queue.owner, id: "other-agent" } }],
    }),
  ).toThrow();
  expect(() =>
    validateWorkSnapshot({ ...workSnapshot, queues: [{ ...queue, tasks: queue.tasks.slice(1) }] }),
  ).toThrow();
});
