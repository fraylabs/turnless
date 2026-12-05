// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { EnvironmentId, TurnlessIssueListResult } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { AppState } from "react-native";

import { useAtomCommand } from "../../state/use-atom-command";
import { issuesView, type IssuesView, type IssueState } from "./issuesModel";
import { turnlessHumanEnvironment } from "./useTurnlessHuman";

type Ready = Extract<TurnlessIssueListResult, { status: "ready" }>;

export type IssuesRead =
  | { readonly status: "loading" }
  | { readonly status: "unavailable" }
  | ({
      readonly status: "ready";
      readonly projectByIssue: ReadonlyMap<string, string>;
    } & IssuesView);

const POLL_MS = 30_000;

/**
 * The company's issues for one tab, read the way the desktop's Issues page reads them
 * (`turnless.issue.list` per project of the company, merged); refreshed every 30 seconds, when the
 * app returns to the front, and on request.
 */
export function useTurnlessIssues(
  environmentId: EnvironmentId | null,
  projectIds: ReadonlyArray<string>,
  state: IssueState,
  search: string,
) {
  const read = useAtomCommand(turnlessHumanEnvironment.issueList, { reportFailure: false });
  const [revision, setRevision] = useState(0);
  const projectKey = JSON.stringify(projectIds);
  const [result, setResult] = useState<{ projectKey: string; view: IssuesRead }>({
    projectKey,
    view: { status: "loading" },
  });
  if (result.projectKey !== projectKey) setResult({ projectKey, view: { status: "loading" } });

  useEffect(() => {
    const ids = JSON.parse(projectKey) as string[];
    if (!environmentId) return;
    const setView = (view: IssuesRead) => setResult({ projectKey, view });
    if (ids.length === 0) {
      setView({ status: "ready", projectByIssue: new Map(), ...issuesView([], state, search) });
      return;
    }
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const results = await Promise.all(
        ids.map((projectId) =>
          read({
            environmentId,
            input: { projectId, state, ...(search.trim() ? { search: search.trim() } : {}) },
          }),
        ),
      );
      if (!live) return;
      const projectByIssue = new Map<string, string>();
      const ready: Ready[] = results.flatMap((result, index) => {
        if (result._tag !== "Success" || result.value.status !== "ready") return [];
        const projectId = ids[index]!;
        for (const issue of result.value.issues)
          if (!projectByIssue.has(issue.id)) projectByIssue.set(issue.id, projectId);
        return [result.value];
      });
      setView(
        ready.length !== results.length
          ? { status: "unavailable" }
          : { status: "ready", projectByIssue, ...issuesView(ready, state, search) },
      );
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
    // revision is the explicit refresh counter.
    // eslint-disable-next-line react/exhaustive-effect-dependencies
  }, [environmentId, projectKey, read, state, search, revision]);

  return { view: result.view, refresh: () => setRevision((n) => n + 1) } as const;
}
