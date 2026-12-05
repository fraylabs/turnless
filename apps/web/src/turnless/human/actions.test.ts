import { expect, it, vi } from "vite-plus/test";
import {
  HumanActions,
  browserHumanActionStore,
  type HumanActionRecord,
  type HumanActionStore,
} from "./actions";
import { target } from "./human.test-fixtures";
import { unavailableHumanPorts, type HumanMutation, type HumanMutationReceipt } from "./ports";
const input: HumanMutation = { kind: "fix", target, actionId: "restart" };
const memory = (): HumanActionStore => {
  let records: ReadonlyArray<HumanActionRecord> = [];
  return {
    read: () => records,
    write: (next) => {
      records = next;
    },
  };
};
it("saves exact target and identity before dispatch", async () => {
  const store = memory();
  const mutate = vi.fn(async (mutationId: string, mutation: HumanMutation) => {
    expect(store.read()[0]).toMatchObject({ mutationId, input: mutation });
    return { mutationId, status: "accepted" as const, explanation: "Started" };
  });
  const actions = new HumanActions({ ...unavailableHumanPorts, mutate }, store, () => "one");
  await actions.submit(input);
  expect(mutate).toHaveBeenCalledWith("one", input);
});
it("a refused action can be explicitly submitted again with a new identity", async () => {
  let sequence = 0;
  const mutate = vi.fn(async (mutationId: string) => ({
    mutationId,
    status: "rejected" as const,
    explanation: "Not allowed",
  }));
  const actions = new HumanActions({ ...unavailableHumanPorts, mutate }, memory(), () =>
    String(++sequence),
  );
  expect((await actions.submit(input, "first")).status).toBe("rejected");
  expect((await actions.submit(input, "fresh")).mutationId).toBe("2");
  expect(mutate).toHaveBeenCalledTimes(2);
});
it("accepted and lost responses reconcile through the same receipt across remounts", async () => {
  const store = memory();
  const mutate = vi.fn(async () => {
    throw new Error("Lost response");
  });
  const receipt = vi.fn(async (mutationId: string) => ({
    mutationId,
    status: "resolved" as const,
    explanation: "Finished",
  }));
  const transport = { ...unavailableHumanPorts, mutate, receipt };
  const actions = new HumanActions(transport, store, () => "original");
  expect((await actions.submit(input)).status).toBe("unknown");
  const remounted = new HumanActions(transport, store, () => "must-not-send");
  expect((await remounted.submit(input)).status).toBe("resolved");
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(receipt).toHaveBeenCalledWith("original", expect.any(AbortSignal));
  await remounted.submit(input);
  expect(mutate).toHaveBeenCalledTimes(1);
});
it("a changed target revision cannot bypass an uncertain effect", async () => {
  const mutate = vi.fn(async (mutationId: string) => ({
    mutationId,
    status: "unknown" as const,
    explanation: "Check progress",
  }));
  const receipt = vi.fn(async (mutationId: string) => ({
    mutationId,
    status: "accepted" as const,
    explanation: "Still running",
  }));
  const actions = new HumanActions(
    { ...unavailableHumanPorts, mutate, receipt },
    memory(),
    () => "original",
  );
  await actions.submit(input);
  await actions.submit({ ...input, target: { ...target, revision: "2", fingerprint: "new" } });
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(receipt).toHaveBeenCalledWith("original", expect.any(AbortSignal));
});
it("concurrent clicks share one pending submission", async () => {
  let finish!: (receipt: HumanMutationReceipt) => void;
  const mutate = vi.fn(
    () =>
      new Promise<HumanMutationReceipt>((resolve) => {
        finish = resolve;
      }),
  );
  const actions = new HumanActions({ ...unavailableHumanPorts, mutate }, memory(), () => "one");
  const first = actions.submit(input);
  const second = actions.submit(input);
  await Promise.resolve();
  finish({ mutationId: "one", status: "resolved", explanation: "Finished" });
  expect(await first).toEqual(await second);
  expect(mutate).toHaveBeenCalledTimes(1);
});
it("storage failure stops dispatch and a wrong receipt never proves success", async () => {
  const mutate = vi.fn(async () => ({
    mutationId: "wrong",
    status: "resolved" as const,
    explanation: "Wrong result",
  }));
  const failed = new HumanActions(
    { ...unavailableHumanPorts, mutate },
    {
      read: () => [],
      write: () => {
        throw new Error("Disk full");
      },
    },
    () => "one",
  );
  expect(() => failed.submit(input)).toThrow("Disk full");
  expect(mutate).not.toHaveBeenCalled();
  const good = new HumanActions({ ...unavailableHumanPorts, mutate }, memory(), () => "one");
  expect((await good.submit(input)).status).toBe("unknown");
});
it("browser action storage is viewer-scoped and corrupt progress fails closed", () => {
  const saved = new Map<string, string>();
  const storage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => {
      saved.set(key, value);
    },
  };
  const first = browserHumanActionStore(storage, "one");
  first.write([{ key: "corrupt" } as HumanActionRecord]);
  expect(browserHumanActionStore(storage, "two").read()).toEqual([]);
  expect(() => new HumanActions(unavailableHumanPorts, first, () => "new")).toThrow();
});
it("can inspect a hanging submission and never overwrites its final receipt with late acceptance", async () => {
  let finish!: (receipt: HumanMutationReceipt) => void;
  const mutate = vi.fn(
    () =>
      new Promise<HumanMutationReceipt>((resolve) => {
        finish = resolve;
      }),
  );
  const receipt = vi.fn(async (mutationId: string) => ({
    mutationId,
    status: "resolved" as const,
    explanation: "Finished",
  }));
  const actions = new HumanActions(
    { ...unavailableHumanPorts, mutate, receipt },
    memory(),
    () => "original",
  );
  const submission = actions.submit(input);
  await Promise.resolve();
  expect((await actions.reconcile(input, new AbortController().signal)).status).toBe("resolved");
  finish({ mutationId: "original", status: "accepted", explanation: "Old response" });
  expect((await submission).status).toBe("resolved");
  expect(actions.get(input)?.receipt.status).toBe("resolved");
  expect(mutate).toHaveBeenCalledTimes(1);
});

it("persists a refused offer and blocks repeats after controller reload until a fresh offer", async () => {
  const store = memory();
  const mutate = vi.fn(async (mutationId: string) => ({
    mutationId,
    status: "rejected" as const,
    explanation: "Refused",
  }));
  const transport = { ...unavailableHumanPorts, mutate };
  const first = new HumanActions(transport, store, () => "first");
  await first.submit(input, "snapshot-one");
  expect(store.read()[0]?.offeredAt).toBe("snapshot-one");
  const reloaded = new HumanActions(transport, store, () => "next");
  await reloaded.submit(input, "snapshot-one");
  await reloaded.submit(input);
  expect(mutate).toHaveBeenCalledTimes(1);
  await reloaded.submit(input, "snapshot-two");
  expect(mutate).toHaveBeenCalledTimes(2);
});
it("does not guess rejection freshness for records saved before offeredAt was persisted", async () => {
  const store = memory();
  const mutate = vi.fn(async (mutationId: string) => ({
    mutationId,
    status: "rejected" as const,
    explanation: "Refused",
  }));
  const actions = new HumanActions({ ...unavailableHumanPorts, mutate }, store, () => "first");
  await actions.submit(input);
  await actions.submit(input, "later-snapshot");
  expect(mutate).toHaveBeenCalledTimes(1);
});
