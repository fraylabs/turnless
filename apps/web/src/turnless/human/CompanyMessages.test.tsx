// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { CompanyMessages } from "./Memory";

const { search, directory } = vi.hoisted(() => ({
  search: vi.fn(),
  directory: {
    current: { id: "company-b" } as { id: string } | null,
    loading: false,
    error: null as string | null,
  },
}));
vi.mock("../../state/turnlessHuman", () => ({
  turnlessHumanEnvironment: { memorySearch: search },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("./CompanyScope", () => ({ useCompanyScope: () => directory }));
vi.mock("./InboxCard", () => ({ ChatIconLink: () => null }));
vi.mock("./TeamCharacter", () => ({ TeamCharacter: () => null }));
vi.mock("./HumanText", () => ({ HumanText: () => null }));

let renderer: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  search.mockReset();
  directory.current = { id: "company-b" };
  directory.loading = false;
  directory.error = null;
});
afterEach(async () => {
  await act(() => renderer?.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const messages = () => (
  <CompanyMessages environmentId={EnvironmentId.make("fixture-environment")} now={0} />
);
const mount = () =>
  act(async () => {
    renderer = create(messages());
  });
const rendered = () => JSON.stringify(renderer!.toJSON());

it("#240 R1-7 requests company messages specifically and refreshes the list", async () => {
  search.mockResolvedValue({ _tag: "Success", value: { results: [] } });
  await mount();
  expect(search).toHaveBeenCalledWith({
    environmentId: "fixture-environment",
    input: { companyId: "company-b", query: "", kind: "message" },
  });
  expect(JSON.stringify(renderer!.toJSON())).toContain("No messages yet");
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(search).toHaveBeenCalledTimes(2);
});

it("#240 R1-7 says when messages may be missing from a shortened list", async () => {
  search.mockResolvedValue({ _tag: "Success", value: { results: [], omitted: 1 } });
  await mount();
  expect(JSON.stringify(renderer!.toJSON())).toContain("More messages may be available");
});

it("#240 R1-7 sends readers to Search when the displayed messages are truncated", async () => {
  search.mockResolvedValue({
    _tag: "Success",
    value: {
      results: [{ kind: "message", id: "fixture-message", text: "Synthetic message", date: "" }],
      omitted: 1,
    },
  });
  await mount();
  const rendered = JSON.stringify(renderer!.toJSON());
  expect(rendered).toContain("Synthetic message");
  expect(rendered).toContain("Older messages are available in Search.");
});

it("#240 waits for the directory before reading Company Messages", async () => {
  directory.current = null;
  directory.loading = true;
  search.mockResolvedValue({ _tag: "Success", value: { results: [] } });
  await mount();
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(search).not.toHaveBeenCalled();

  directory.current = { id: "company-b" };
  directory.loading = false;
  await act(async () => renderer!.update(messages()));
  expect(search).toHaveBeenCalledExactlyOnceWith({
    environmentId: "fixture-environment",
    input: { companyId: "company-b", query: "", kind: "message" },
  });
});

it("#240 hides the previous company's messages during a scope switch", async () => {
  search.mockResolvedValueOnce({
    _tag: "Success",
    value: {
      results: [
        { kind: "message", id: "fixture-message", text: "Earlier company message", date: "" },
      ],
    },
  });
  await mount();
  expect(rendered()).toContain("Earlier company message");

  let finishRead!: (value: unknown) => void;
  search.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishRead = resolve;
      }),
  );
  directory.current = { id: "company-c" };
  await act(async () => renderer!.update(messages()));
  expect(rendered()).not.toContain("Earlier company message");
  await act(async () => finishRead({ _tag: "Success", value: { results: [] } }));
  expect(rendered()).toContain("No messages yet");
});

it("#240 reports an unreadable directory and skips unscoped Company Messages", async () => {
  directory.current = null;
  directory.error = "Your companies couldn't be read. Try again.";
  search.mockResolvedValue({ _tag: "Success", value: { results: [] } });
  await mount();
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(rendered()).toContain(directory.error);
  expect(search).not.toHaveBeenCalled();
});

it("#240 Q4 keeps existing Company Messages through a failed poll and recovery", async () => {
  search
    .mockResolvedValueOnce({
      _tag: "Success",
      value: {
        results: [{ kind: "message", id: "fixture-message", text: "Earlier message", date: "" }],
      },
    })
    .mockResolvedValueOnce({ _tag: "Failure" })
    .mockResolvedValueOnce({
      _tag: "Success",
      value: {
        results: [{ kind: "message", id: "fixture-message", text: "Updated message", date: "" }],
      },
    });
  await mount();
  expect(rendered()).toContain("Earlier message");

  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(rendered()).toContain("Earlier message");
  expect(rendered()).toContain("The messages couldn’t be read.");

  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(rendered()).toContain("Updated message");
  expect(rendered()).not.toContain("The messages couldn’t be read.");
});

it("#240 C v1 hides the old company's messages if the new company's first read fails", async () => {
  search
    .mockResolvedValueOnce({
      _tag: "Success",
      value: {
        results: [
          { kind: "message", id: "fixture-message", text: "Earlier company message", date: "" },
        ],
      },
    })
    .mockResolvedValueOnce({ _tag: "Failure" });
  await mount();
  expect(rendered()).toContain("Earlier company message");

  directory.current = { id: "company-c" };
  await act(async () => renderer!.update(messages()));
  expect(rendered()).not.toContain("Earlier company message");
});

it("#240 C v3 a failed poll of an empty list shows the failure without an empty state", async () => {
  search
    .mockResolvedValueOnce({ _tag: "Success", value: { results: [] } })
    .mockResolvedValueOnce({ _tag: "Failure" });
  await mount();
  expect(rendered()).toContain("No messages yet");

  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(rendered()).toContain("The messages couldn’t be read.");
  expect(rendered()).not.toContain("No messages yet");
});

it("#240 C v5 reports a failed first read without claiming the list is empty", async () => {
  search.mockResolvedValueOnce({ _tag: "Failure" });
  await mount();
  expect(rendered()).toContain("The messages couldn’t be read.");
  expect(rendered()).not.toContain("No messages yet");
});
