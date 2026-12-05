import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { readWorkState } from "./work-model";
import {
  unavailableWorkPorts,
  type WorkPorts,
  type WorkReadState,
  type WorkSnapshot,
} from "./work-ports";
import { readOutcomeState } from "./outcome-model";
import {
  unavailableOutcomePorts,
  type OutcomePorts,
  type OutcomeReadState,
  type OutcomeSnapshot,
} from "./outcome-ports";

type ScreenRead<T> =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly snapshot: T }
  | { readonly status: "unavailable"; readonly reason: string; readonly previous?: T };
interface ReadPorts<T> {
  read(signal: AbortSignal): Promise<T>;
  subscribe(changed: () => void): () => void;
}
function useScreenRead<T, P extends ReadPorts<T>>(
  ports: P,
  load: (ports: P, signal: AbortSignal, previous?: T) => Promise<ScreenRead<T>>,
) {
  const [result, setResult] = useState<{ ports: P; read: ScreenRead<T> }>({
    ports,
    read: { status: "loading" },
  });
  const [request, setRequest] = useState(0);
  const previous = useRef<{ ports: P; snapshot: T } | undefined>(undefined);
  useEffect(() => ports.subscribe(() => setRequest((n) => n + 1)), [ports]);
  useEffect(() => {
    const controller = new AbortController();
    void load(
      ports,
      controller.signal,
      previous.current?.ports === ports ? previous.current.snapshot : undefined,
    ).then((read) => {
      if (controller.signal.aborted) return;
      if (read.status === "ready") previous.current = { ports, snapshot: read.snapshot };
      setResult({ ports, read });
    });
    return () => controller.abort();
    // Explicit Refresh and subscription invalidation counter.
    // eslint-disable-next-line react/exhaustive-effect-dependencies
  }, [ports, load, request]);
  return useMemo(
    () => ({
      read: result.ports === ports ? result.read : { status: "loading" as const },
      refresh: () => setRequest((n) => n + 1),
    }),
    [result, ports],
  );
}
interface ActivityFeed {
  readonly work: WorkReadState;
  readonly outcomes: OutcomeReadState;
  readonly refreshWork: () => void;
  readonly refreshOutcomes: () => void;
  /** False until a real adapter is supplied: routes keep T3's existing screens. */
  readonly workConnected: boolean;
  readonly outcomesConnected: boolean;
}
const Context = createContext<ActivityFeed>({
  work: { status: "unavailable", reason: "Work is not connected yet." },
  outcomes: { status: "unavailable", reason: "Outcomes are not connected yet." },
  refreshWork: () => {},
  refreshOutcomes: () => {},
  workConnected: false,
  outcomesConnected: false,
});
export const useActivityFeed = () => useContext(Context);
/** Read-only coverage; one shared HumanActions controller handles all exact mutations. */
export function ActivityFeedProvider({
  children,
  workPorts = unavailableWorkPorts,
  outcomePorts = unavailableOutcomePorts,
}: {
  readonly children: ReactNode;
  readonly workPorts?: WorkPorts;
  readonly outcomePorts?: OutcomePorts;
}) {
  const work = useScreenRead<WorkSnapshot, WorkPorts>(workPorts, readWorkState);
  const outcomes = useScreenRead<OutcomeSnapshot, OutcomePorts>(outcomePorts, readOutcomeState);
  const value = useMemo(
    () => ({
      work: work.read,
      outcomes: outcomes.read,
      refreshWork: work.refresh,
      refreshOutcomes: outcomes.refresh,
      workConnected: workPorts !== unavailableWorkPorts,
      outcomesConnected: outcomePorts !== unavailableOutcomePorts,
    }),
    [work, outcomes, workPorts, outcomePorts],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
