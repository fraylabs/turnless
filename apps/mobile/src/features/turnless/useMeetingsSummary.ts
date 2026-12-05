// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { EnvironmentId, TurnlessMeetingListResult } from "@t3tools/contracts";
import { useEffect, useMemo, useState } from "react";
import { AppState } from "react-native";

import { useAtomCommand } from "../../state/use-atom-command";
import { meetingsSummary, type MeetingsSummary } from "./turnlessShell";
import { turnlessHumanEnvironment, useTurnlessHuman } from "./useTurnlessHuman";

type ReadyList = Extract<TurnlessMeetingListResult, { status: "ready" }>;

const POLL_MS = 30_000;

/**
 * Meetings across the company's projects (`turnless.meeting.list`, as the Meetings screen reads
 * them): the unread count for the company page and the running ones for the Chats tab.
 */
export function useMeetingsSummary(
  environmentId: EnvironmentId,
  projectIds: ReadonlyArray<string>,
): MeetingsSummary {
  const read = useAtomCommand(turnlessHumanEnvironment.meetingList, { reportFailure: false });
  const [view, setView] = useState<{ scope: string; lists: ReadonlyArray<ReadyList> }>();
  const { snapshot } = useTurnlessHuman(environmentId, "summary");
  const key = JSON.stringify(
    snapshot?.status === "ready"
      ? snapshot.projects
          .filter(({ projectId }) => projectIds.includes(projectId))
          .map(({ projectId }) => projectId)
      : [],
  );
  const scope = JSON.stringify([environmentId, key]);
  useEffect(() => {
    const ids = JSON.parse(key) as string[];
    if (ids.length === 0) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const results = await Promise.all(
        ids.map((projectId) => read({ environmentId, input: { projectId } })),
      );
      if (!live) return;
      setView({
        scope,
        lists: results.flatMap((result) =>
          result._tag === "Success" && result.value.status === "ready" ? [result.value] : [],
        ),
      });
      timer = setTimeout(() => void load(), POLL_MS);
    };
    void load();
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") {
        clearTimeout(timer);
        void load();
      }
    });
    return () => {
      live = false;
      clearTimeout(timer);
      subscription.remove();
    };
  }, [environmentId, key, read, scope]);
  return useMemo(
    () => meetingsSummary(view?.scope === scope ? view.lists.flatMap((list) => list.meetings) : []),
    [scope, view],
  );
}
