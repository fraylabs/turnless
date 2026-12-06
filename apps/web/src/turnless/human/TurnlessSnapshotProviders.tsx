import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, TurnlessHumanEvent } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/unstable/reactivity";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useLocation } from "@tanstack/react-router";
import { useThreadShells } from "../../state/entities";
import { randomUUID } from "../../lib/utils";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";
import { browserHumanActionStore, HumanActions } from "./actions";
import { ActivityFeedProvider } from "./ActivityFeed";
import { HumanFeedProvider } from "./HumanFeed";
import { InboxDockBadge, InboxNotifier } from "./InboxCount";
import { createHumanScreenPorts, type HumanScreenPorts } from "./snapshotPorts";
import { CompanyScopeProvider, useCompanyScope } from "./CompanyScope";
import { companyForOpenChat } from "./companySelection";
import { BrowserFeedProvider } from "./BrowserFeed";
import { OwnerBrowserStrip } from "./BrowserOwnerControls";
import { IS_TURNLESS_BUILD } from "../../branding";

/**
 * Read-only ports over the environment's authenticated `turnless.human.*` RPC. A context
 * reset gives new ports; feeds reject previous-port data without remounting setup.
 * Callers key this by environment, so one set of ports never serves two environments.
 */
export function useTurnlessHumanPorts(environmentId: EnvironmentId, companyId?: string) {
  const readSnapshot = useAtomCommand(turnlessHumanEnvironment.snapshot, { reportFailure: false });
  const answer = useAtomCommand(turnlessHumanEnvironment.answer, { reportFailure: false });
  const fix = useAtomCommand(turnlessHumanEnvironment.fix, { reportFailure: false });
  const receipt = useAtomCommand(turnlessHumanEnvironment.receipt, { reportFailure: false });
  const input = companyId ? { companyId } : {};
  const event = useAtomValue(turnlessHumanEnvironment.events({ environmentId, input }));
  const [listeners] = useState(() => new Set<(event: TurnlessHumanEvent) => void>());
  const create = (): HumanScreenPorts =>
    createHumanScreenPorts({
      environmentId,
      source: {
        async read() {
          const result = await readSnapshot({ environmentId, input });
          if (result._tag !== "Success") throw new Error("Team and Inbox couldn't be read.");
          return result.value;
        },
        subscribe(onEvent) {
          listeners.add(onEvent);
          return () => listeners.delete(onEvent);
        },
        async answer(input) {
          const result = await answer({ environmentId, input });
          if (result._tag !== "Success") throw new Error("The answer couldn't be sent.");
          return result.value;
        },
        async fix(input) {
          const result = await fix({ environmentId, input });
          if (result._tag !== "Success") throw new Error("The fix couldn't be confirmed.");
          return result.value;
        },
        async receipt(mutationId) {
          const result = await receipt({ environmentId, input: { mutationId } });
          if (result._tag !== "Success") throw new Error("Couldn't check the answer.");
          return result.value;
        },
      },
      onContextReset: () => setReset({ initial: initialPorts, ports: create() }),
    });
  const initialPorts = useMemo(create, [environmentId, companyId]);
  const [reset, setReset] = useState<{
    initial: HumanScreenPorts;
    ports: HumanScreenPorts;
  } | null>(null);
  const ports = reset?.initial === initialPorts ? reset.ports : initialPorts;

  const latest = Option.getOrNull(AsyncResult.value(event));
  useEffect(() => {
    if (latest) for (const listener of listeners) listener(latest);
  }, [latest, listeners]);
  return ports;
}

/**
 * Live Turnless providers for one environment: Team/Inbox, Work and Outcomes from the
 * server snapshot, and the user's answers through one durable action record.
 */
export function TurnlessSnapshotProviders(props: {
  readonly environmentId: EnvironmentId;
  readonly children: ReactNode;
}) {
  return IS_TURNLESS_BUILD ? (
    <CompanyScopeProvider key={props.environmentId} environmentId={props.environmentId}>
      <CompanySnapshotProviders {...props} />
    </CompanyScopeProvider>
  ) : (
    <EnvironmentSnapshotProviders key={props.environmentId} {...props} />
  );
}

function CompanySnapshotProviders(props: { environmentId: EnvironmentId; children: ReactNode }) {
  const company = useCompanyScope();
  const { pathname } = useLocation();
  const threads = useThreadShells();
  const routeThread = threads.find(
    (thread) =>
      thread.environmentId === props.environmentId &&
      pathname.endsWith(`/${encodeURIComponent(thread.id)}`),
  );
  // An open chat always shows under its own company: a link, back/forward, or a
  // selection changed while the chat stays open all switch to the chat's company.
  // The switcher leaves the chat before it selects, so this never undoes it.
  const switchTo = companyForOpenChat(
    company?.companies ?? [],
    company?.current ?? null,
    routeThread?.projectId,
  );
  const selectCompany = company?.select;
  useEffect(() => {
    if (switchTo && selectCompany) selectCompany(switchTo);
  }, [switchTo, selectCompany]);
  const mismatch = switchTo !== null;
  const companyId =
    company?.current?.id ?? (company?.loading || company?.error ? "unavailable" : undefined);
  // Feed reads and actions already reset by their scoped ports. Keep the child
  // tree mounted so selecting a freshly installed company preserves its checklist.
  return (
    <EnvironmentSnapshotProviders
      environmentId={props.environmentId}
      {...(companyId ? { companyId } : {})}
    >
        {/* One light read of the open pages, for the globes on list rows and issue rows. */}
        <BrowserFeedProvider>
          <OwnerBrowserStrip />
          {mismatch ? (
            <div
              role="status"
              className="grid h-dvh place-items-center text-sm text-muted-foreground"
            >
              Opening company…
            </div>
          ) : (
            props.children
          )}
        </BrowserFeedProvider>
    </EnvironmentSnapshotProviders>
  );
}

function EnvironmentSnapshotProviders({
  environmentId,
  children,
  companyId,
}: {
  readonly environmentId: EnvironmentId;
  readonly children: ReactNode;
  readonly companyId?: string;
}) {
  const ports = useTurnlessHumanPorts(environmentId, companyId);
  // New ports mean a new viewer context: start a fresh action record with them.
  const actions = useMemo(() => {
    try {
      return new HumanActions(
        ports.human,
        browserHumanActionStore(window.localStorage, `${environmentId}:${companyId ?? "legacy"}`),
        randomUUID,
      );
    } catch {
      // Unreadable saved progress: show the Inbox, but don't send without a durable record.
      return undefined;
    }
  }, [ports, environmentId, companyId]);
  return (
    <HumanFeedProvider ports={ports.human} {...(actions ? { actions } : {})}>
      <ActivityFeedProvider workPorts={ports.work} outcomePorts={ports.outcomes}>
        <InboxDockBadge />
        <InboxNotifier />
        {children}
      </ActivityFeedProvider>
    </HumanFeedProvider>
  );
}
