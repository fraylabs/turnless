import type { TurnlessMeetingListResult } from "@t3tools/contracts";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";
import { useCompanyScope } from "./CompanyScope";
import { HUMAN_LIST_POLL_MS, pollPaused } from "./pollPaused";

type Meeting = Extract<TurnlessMeetingListResult, { status: "ready" }>["meetings"][number];
type Options = {
  projectId: string;
  options: Extract<TurnlessMeetingListResult, { status: "ready" }>["options"];
};
type Read = {
  status: "loading" | "ready" | "unavailable";
  meetings: readonly Meeting[];
  options: readonly Options[];
  refresh: () => void;
};
const Context = createContext<Read>({
  status: "loading",
  meetings: [],
  options: [],
  refresh: () => {},
});
export const useMeetingFeed = () => useContext(Context);

/** One company-scoped read for the sidebar and meeting list. */
export function MeetingFeedProvider({ children }: { children: ReactNode }) {
  const environmentId = usePrimaryEnvironmentId();
  const company = useCompanyScope();
  const projectKey = JSON.stringify(company?.current?.projectIds ?? []);
  const read = useAtomCommand(turnlessHumanEnvironment.meetingList, { reportFailure: false });
  const scopeKey = `${environmentId ?? ""}:${company?.current?.id ?? ""}:${projectKey}`;
  const [state, setState] = useState<Omit<Read, "refresh"> & { scopeKey: string }>({
    scopeKey,
    status: "loading",
    meetings: [],
    options: [],
  });
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!environmentId || !company?.current) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      // A hidden window reads nothing; the next visible tick refreshes it.
      if (pollPaused()) {
        timer = setTimeout(() => void load(), HUMAN_LIST_POLL_MS);
        return;
      }
      const results = await Promise.all(
        company.current!.projectIds.map((projectId) =>
          read({ environmentId, input: { projectId } }),
        ),
      );
      if (!live) return;
      if (results.some((result) => result._tag !== "Success" || result.value.status !== "ready")) {
        setState((previous) => ({
          scopeKey,
          meetings: previous.scopeKey === scopeKey ? previous.meetings : [],
          options: previous.scopeKey === scopeKey ? previous.options : [],
          status: "unavailable",
        }));
      } else {
        const meetings = results.flatMap((result) =>
          result._tag === "Success" && result.value.status === "ready"
            ? [...result.value.meetings]
            : [],
        );
        meetings.sort((a, b) =>
          a.state !== b.state
            ? a.state === "open"
              ? -1
              : 1
            : (b.closed_at ?? b.last?.created_at ?? b.started_at).localeCompare(
                a.closed_at ?? a.last?.created_at ?? a.started_at,
              ),
        );
        const options = results.flatMap((result, index) =>
          result._tag === "Success" && result.value.status === "ready"
            ? [{ projectId: company.current!.projectIds[index]!, options: result.value.options }]
            : [],
        );
        setState({ scopeKey, status: "ready", meetings, options });
      }
      timer = setTimeout(() => void load(), HUMAN_LIST_POLL_MS);
    };
    void load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [environmentId, company?.current?.id, projectKey, scopeKey, read, revision]);
  const visible =
    state.scopeKey === scopeKey ? state : { status: "loading" as const, meetings: [], options: [] };
  return (
    <Context.Provider value={{ ...visible, refresh: () => { setState((previous) => ({ ...previous, status: "loading" })); setRevision((n) => n + 1); } }}>
      {children}
    </Context.Provider>
  );
}
