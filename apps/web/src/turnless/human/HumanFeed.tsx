import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { HumanActions } from "./actions";
import { readHumanState } from "./read";
import {
  unavailableHumanPorts,
  type HumanPorts,
  type HumanReadState,
  type HumanSnapshot,
} from "./ports";

interface HumanFeed {
  readonly connected: boolean;
  readonly read: HumanReadState;
  readonly refresh: () => void;
  readonly actions?: HumanActions;
}
const fallback: HumanFeed = {
  connected: false,
  read: { status: "unavailable", reason: "Team and Inbox are not connected yet." },
  refresh: () => {},
};
const Context = createContext<HumanFeed>(fallback);
export const useHumanFeed = () => useContext(Context);

/** One validated read/count for routes and sidebar. Production defaults to no endpoints. */
export function HumanFeedProvider({
  children,
  ports = unavailableHumanPorts,
  actions,
}: {
  readonly children: ReactNode;
  readonly ports?: HumanPorts;
  readonly actions?: HumanActions;
}) {
  const [result, setResult] = useState<{ ports: HumanPorts; read: HumanReadState }>({
    ports,
    read: { status: "loading" },
  });
  const [request, setRequest] = useState(0);
  const previous = useRef<{ ports: HumanPorts; snapshot: HumanSnapshot } | undefined>(undefined);
  useEffect(() => ports.subscribe(() => setRequest((n) => n + 1)), [ports]);
  useEffect(() => {
    const controller = new AbortController();
    const last = previous.current?.ports === ports ? previous.current.snapshot : undefined;
    void readHumanState(ports, controller.signal, last).then((next) => {
      if (controller.signal.aborted) return;
      if (next.status === "ready") previous.current = { ports, snapshot: next.snapshot };
      setResult({ ports, read: next });
    });
    return () => controller.abort();
    // request is the explicit Refresh/subscription invalidation counter.
    // eslint-disable-next-line react/exhaustive-effect-dependencies
  }, [request, ports]);
  // Reconcile saved uncertain work even when its original card is no longer mounted.
  useEffect(() => {
    if (!actions) return;
    const controller = new AbortController();
    const attempts = new Map<string, number>();
    const timer = setInterval(() => {
      for (const record of actions.getSavedInputs()) {
        if (!["unknown", "accepted"].includes(record.receipt.status)) continue;
        const count = attempts.get(record.mutationId) ?? 0;
        if (count >= 5) continue;
        attempts.set(record.mutationId, count + 1);
        void actions.reconcile(record.input, controller.signal).then((receipt) => {
          if (!controller.signal.aborted && ["resolved", "rejected"].includes(receipt.status))
            setRequest((n) => n + 1);
        });
      }
    }, 2000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [actions]);
  const value = useMemo(
    () => ({
      connected: ports !== unavailableHumanPorts,
      read: result.ports === ports ? result.read : { status: "loading" as const },
      refresh: () => setRequest((n) => n + 1),
      ...(actions ? { actions } : {}),
    }),
    [result, ports, actions],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
