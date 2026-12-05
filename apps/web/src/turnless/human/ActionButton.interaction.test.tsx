import { act } from "react";
import { create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { Button } from "../../components/ui/button";
import { HumanActions, type HumanActionRecord } from "./actions";
import { ActionButton } from "./ActionButton";
import { target } from "./human.test-fixtures";
import { unavailableHumanPorts, type HumanMutation } from "./ports";

const textOf = (node: ReactTestInstance): string =>
  node.children.map((child) => (typeof child === "string" ? child : textOf(child))).join("");

const input: HumanMutation = { kind: "fix", target, actionId: "restart" };
let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  renderer = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const store = () => {
  let records: ReadonlyArray<HumanActionRecord> = [];
  return {
    read: () => records,
    write: (next: ReadonlyArray<HumanActionRecord>) => {
      records = next;
    },
  };
};
const main = () => renderer!.root.findAllByType(Button)[0]!;
it("re-enables a rejected fix after a fresh authoritative offer", async () => {
  const mutate = vi.fn(async (mutationId: string) => ({
    mutationId,
    status: "rejected" as const,
    explanation: "The action was refused.",
  }));
  let sequence = 0;
  const actions = new HumanActions({ ...unavailableHumanPorts, mutate }, store(), () =>
    String(++sequence),
  );
  const onRefresh = vi.fn();
  const render = (offeredAt: string) => (
    <ActionButton
      input={input}
      actions={actions}
      label="Restart"
      offeredAt={offeredAt}
      onRefresh={onRefresh}
    />
  );
  await act(() => {
    renderer = create(render("first"));
  });
  await act(async () => {
    main().props.onClick();
    await Promise.resolve();
  });
  expect(textOf(main())).toBe("Restart");
  expect(main().props.disabled).toBe(true);
  expect(onRefresh).toHaveBeenCalledTimes(1);
  await act(() => {
    renderer!.update(render("fresh"));
  });
  expect(main().props.disabled).toBe(false);
  await act(async () => {
    main().props.onClick();
    await Promise.resolve();
  });
  expect(mutate).toHaveBeenCalledTimes(2);
});
it.each(["accepted", "unknown", "throw"] as const)(
  "polls %s through the original receipt without another mutation",
  async (outcome) => {
    const mutate = vi.fn(async (mutationId: string) => {
      if (outcome === "throw") throw new Error("Lost response");
      return { mutationId, status: outcome, explanation: "Waiting" };
    });
    const receipt = vi.fn(async (mutationId: string) => ({
      mutationId,
      status: "resolved" as const,
      explanation: "Finished safely.",
    }));
    const actions = new HumanActions(
      { ...unavailableHumanPorts, mutate, receipt },
      store(),
      () => "original",
    );
    const onRefresh = vi.fn();
    await act(() => {
      renderer = create(
        <ActionButton input={input} actions={actions} label="Restart" onRefresh={onRefresh} />,
      );
    });
    await act(async () => {
      main().props.onClick();
      await Promise.resolve();
    });
    expect(main().props.disabled).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });
    expect(receipt).toHaveBeenCalledWith("original", expect.any(AbortSignal));
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(textOf(main())).toBe("Done");
    expect(onRefresh).toHaveBeenCalledTimes(1);
  },
);
