import type {
  TurnlessBrowserFeed,
  TurnlessBrowserFeedInput,
  TurnlessBrowserOwnerInput,
} from "@t3tools/contracts";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

import { usePrimaryEnvironmentId } from "../../state/environments";
import { turnlessHumanEnvironment } from "../../state/turnlessHuman";
import { useAtomCommand } from "../../state/use-atom-command";
import { useCompanyScope } from "./CompanyScope";

export type BrowserRead =
  | { readonly status: "loading" }
  | { readonly status: "unavailable"; readonly previous?: TurnlessBrowserFeed }
  | { readonly status: "ready"; readonly feed: TurnlessBrowserFeed };

export const browserFeedOf = (read: BrowserRead) =>
  read.status === "ready" ? read.feed : read.status === "unavailable" ? read.previous : undefined;

/** Installs with no companies share one browser, which the server calls "default". */
export function useBrowserCompanyId(): string {
  return useCompanyScope()?.current?.id ?? "default";
}

/**
 * Reads the company browser's tabs every `everyMs` while mounted. Pictures are asked
 * for only by the page that shows them, so none are taken once it is closed.
 */
export function useBrowserTabs(
  options: {
    readonly thumbnails: TurnlessBrowserFeedInput["thumbnails"];
    readonly focus?: { readonly seat: string; readonly site: string };
  },
  everyMs: number,
  heldEveryMs = everyMs,
) {
  const environmentId = usePrimaryEnvironmentId();
  const companyId = useBrowserCompanyId();
  const read = useAtomCommand(turnlessHumanEnvironment.browserTabs, { reportFailure: false });
  const [state, setState] = useState<BrowserRead>({ status: "loading" });
  const [revision, setRevision] = useState(0);
  const { thumbnails } = options;
  const focusSeat = options.focus?.seat;
  const focusSite = options.focus?.site;
  useEffect(() => {
    if (!environmentId) return;
    let live = true;
    let timer: number | undefined;
    let held = false;
    const load = async () => {
      const result = await read({
        environmentId,
        input: {
          companyId,
          thumbnails,
          ...(focusSeat && focusSite ? { focus: { seat: focusSeat, site: focusSite } } : {}),
        },
      });
      if (!live) return;
      if (result._tag === "Success") held = result.value.owner?.held === true;
      setState((previous) => {
        if (result._tag === "Success") return { status: "ready", feed: result.value };
        const kept = browserFeedOf(previous);
        return { status: "unavailable", ...(kept ? { previous: kept } : {}) };
      });
      timer = window.setTimeout(() => void load(), held ? heldEveryMs : everyMs);
    };
    void load();
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [environmentId, companyId, read, thumbnails, focusSeat, focusSite, everyMs, heldEveryMs, revision]);
  return { read: state, refresh: () => setRevision((n) => n + 1) };
}

const Context = createContext<BrowserRead>({ status: "loading" });
const RefreshContext = createContext<() => void>(() => {});

/** The sidebar's one light read (no pictures): the Browser count and each seat's site. */
export function BrowserFeedProvider({ children }: { readonly children: ReactNode }) {
  const { read, refresh } = useBrowserTabs({ thumbnails: "none" }, 10_000, 3_000);
  return (
    <Context.Provider value={read}>
      <RefreshContext.Provider value={refresh}>{children}</RefreshContext.Provider>
    </Context.Provider>
  );
}
export const useSidebarBrowser = () => browserFeedOf(useContext(Context));

export function useBrowserOwnerAction() {
  const environmentId = usePrimaryEnvironmentId();
  const refresh = useContext(RefreshContext);
  const execute = useAtomCommand(turnlessHumanEnvironment.browserOwner, { reportFailure: false });
  return async (input: TurnlessBrowserOwnerInput) => {
    if (!environmentId) return undefined;
    const result = await execute({ environmentId, input });
    refresh();
    return result._tag === "Success" ? result.value : undefined;
  };
}

/** Close tab on the Browser page. The seat isn't messaged. */
export function useCloseBrowserTab() {
  const environmentId = usePrimaryEnvironmentId();
  const companyId = useBrowserCompanyId();
  const close = useAtomCommand(turnlessHumanEnvironment.browserClose, { reportFailure: false });
  return async (seat: string, site: string) => {
    if (!environmentId) return false;
    const result = await close({ environmentId, input: { companyId, seat, site } });
    return result._tag === "Success";
  };
}
