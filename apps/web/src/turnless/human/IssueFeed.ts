import type { TurnlessIssueRow } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";
import { useCompanyScope } from "./CompanyScope";
import { HUMAN_LIST_POLL_MS, pollPaused } from "./pollPaused";
import { mergeIssueLists, type IssueGroup } from "./issue-model";

export type IssueState = "open" | "closed";
export type IssueListRead = {
  status: "loading" | "ready" | "unavailable";
  issues: readonly TurnlessIssueRow[];
  open: number;
  closed: number;
  /** The issues grouped by outcome; absent until the first read. */
  groups?: readonly IssueGroup[];
};

/** Company issues for one tab, merged across the company's projects; refreshes every 30 s. */
export function useIssueList(
  state: IssueState,
  search = "",
): IssueListRead & { refresh: () => void } {
  const environmentId = usePrimaryEnvironmentId();
  const company = useCompanyScope();
  const projectKey = JSON.stringify(company?.current?.projectIds ?? []);
  const read = useAtomCommand(turnlessHumanEnvironment.issueList, { reportFailure: false });
  const [view, setView] = useState<IssueListRead>({
    status: "loading",
    issues: [],
    open: 0,
    closed: 0,
  });
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const projectIds = JSON.parse(projectKey) as string[];
    if (!environmentId || projectIds.length === 0) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      // A hidden window reads nothing; the next visible tick refreshes it.
      if (pollPaused()) {
        timer = setTimeout(() => void load(), HUMAN_LIST_POLL_MS);
        return;
      }
      const results = await Promise.all(
        projectIds.map((projectId) =>
          read({
            environmentId,
            input: { projectId, state, ...(search.trim() ? { search: search.trim() } : {}) },
          }),
        ),
      );
      if (!live) return;
      const ready = results.flatMap((result) =>
        result._tag === "Success" && result.value.status === "ready" ? [result.value] : [],
      );
      if (ready.length !== results.length)
        setView((previous) => ({ ...previous, status: "unavailable" }));
      else setView({ status: "ready", ...mergeIssueLists(ready) });
      timer = setTimeout(() => void load(), HUMAN_LIST_POLL_MS);
    };
    void load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // revision is the explicit Refresh counter.
    // eslint-disable-next-line react/exhaustive-effect-dependencies
  }, [environmentId, projectKey, read, state, search, revision]);
  return { ...view, refresh: () => setRevision((n) => n + 1) };
}
