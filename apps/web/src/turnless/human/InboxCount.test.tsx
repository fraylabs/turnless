// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vite-plus/test";

import { question, snapshot } from "./human.test-fixtures";
import { InboxNotifier } from "./InboxCount";
import type { HumanSnapshot } from "./ports";

const useHumanFeed = vi.hoisted(() => vi.fn());
vi.mock("./HumanFeed", () => ({ useHumanFeed }));

it("uses a generic desktop notification for a delivered secret", async () => {
  const notify = vi.fn();
  const taskId = "secret-sec_" + "a".repeat(24);
  const setSnapshot = (snapshot: HumanSnapshot) =>
    useHumanFeed.mockReturnValue({ connected: true, read: { status: "ready", snapshot } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { desktopBridge: { turnlessInbox: { notify } } });
  let renderer: ReactTestRenderer | undefined;
  try {
    setSnapshot(snapshot);
    await act(() => {
      renderer = create(<InboxNotifier />);
    });
    expect(notify).not.toHaveBeenCalled();
    setSnapshot({
      ...snapshot,
      inbox: [
        ...snapshot.inbox,
        {
          ...question,
          sourceId: taskId,
          taskId,
          title: "A secret is waiting: Fixture label",
          context: "Fixture delivery details",
        },
      ],
    });
    await act(() => renderer?.update(<InboxNotifier />));
    expect(notify).toHaveBeenCalledExactlyOnceWith({
      id: JSON.stringify([question.target.environmentId, question.target.projectId, taskId]),
      title: "A secret is waiting",
      body: "",
    });
  } finally {
    await act(() => renderer?.unmount());
    vi.unstubAllGlobals();
  }
});
