// @effect-diagnostics globalDate:off - the feed's times are plain wall-clock values from memory.
import {
  TurnlessBrowserError,
  type TurnlessBrowserCloseInput,
  type TurnlessBrowserEvent,
  type TurnlessBrowserFeed,
  type TurnlessBrowserFeedInput,
  type TurnlessBrowserOwnerInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { companyDirectoryUnreadable, storedCompanies } from "../board/CompanyDirectoryFile.ts";
import { ServerConfig } from "../config.ts";
import { readComputerUsePurposeConfig } from "../mcp/toolkits/board/computerUsePurposeConfig.ts";
import { AgentBrowserError, type AgentBrowserFeed } from "./AgentBrowserManager.ts";
import { siteBrowserId } from "./profile.ts";
import { agentBrowserFor } from "./service.ts";

const EMPTY: TurnlessBrowserFeed = {
  available: false,
  tabs: [],
  closedToday: { tabs: 0, keysSaved: 0, passwordsShown: 0 },
};

/** The browser's company for a company the Browser page names; undefined when it isn't one. */
function browserCompany(root: string | undefined, companyId: string): string | undefined {
  if (!root) return "default";
  return storedCompanies(root).companies.some((company) => company.id === companyId)
    ? companyId
    : undefined;
}

const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());

/** The manager's feed as the Browser page reads it, with each site's allowed origins. */
export function toBrowserFeed(
  feed: AgentBrowserFeed,
  allowedOrigins: (site: string) => ReadonlyArray<string>,
): TurnlessBrowserFeed {
  return {
    available: true,
    tabs: feed.sites.map((site) => ({
      seat: site.seat,
      site: site.site,
      origin: site.origin,
      path: site.path,
      tabs: site.tabs,
      state: site.state,
      openedAt: iso(site.openedAt),
      lastStepAt: iso(site.lastStepAt),
      allowedOrigins: [...allowedOrigins(site.site)],
      events: site.events.map(
        (event) =>
          ({
            at: new Date(event.at).toISOString(),
            kind: event.kind as TurnlessBrowserEvent["kind"],
            ...(event.detail === undefined ? {} : { detail: event.detail }),
          }) satisfies TurnlessBrowserEvent,
      ),
      thumbnail: site.thumbnail
        ? {
            data: `data:image/jpeg;base64,${site.thumbnail.data}`,
            width: site.thumbnail.width,
            height: site.thumbnail.height,
            at: new Date(site.thumbnail.at).toISOString(),
          }
        : null,
      view: site.view,
    })),
    closedToday: { ...feed.closedToday, passwordsShown: 0 },
  };
}

const refused = (cause: unknown) =>
  new TurnlessBrowserError({
    message:
      cause instanceof AgentBrowserError
        ? `${cause.code}: ${cause.message}`
        : "The agent browser failed.",
  });

/** turnless.browser.tabs: the company browser's seat sites for the Browser page. */
export const browserTabs = Effect.fn("Turnless.browser.tabs")(function* (
  input: TurnlessBrowserFeedInput,
  localOwner = false,
) {
  const config = yield* ServerConfig;
  const manager = agentBrowserFor(config);
  if (!manager) return EMPTY;
  const companyId = yield* Effect.try({
    try: () => browserCompany(process.env.TURNLESS_EXPERIMENT_ROOT, input.companyId),
    catch: () => new TurnlessBrowserError({ message: companyDirectoryUnreadable }),
  });
  if (!companyId) return { ...EMPTY, available: true };
  const feed = yield* Effect.tryPromise({
    try: () =>
      manager.feed(companyId, {
        thumbnails: input.thumbnails,
        ...(input.focus ? { focus: input.focus } : {}),
      }),
    catch: refused,
  });
  const sites = readComputerUsePurposeConfig(config.stateDir).config?.sites;
  const owner = localOwner
    ? {
        owner: {
          ...manager.ownerStatus(),
          handoffPages: Object.values(sites ?? {}).flatMap((site) => {
            if (site.runsOn !== "turnless-browser") return [];
            const url = new URL(site.startUrl);
            return [{ origin: url.origin, path: url.pathname }];
          }),
        },
      }
    : {};
  return {
    ...toBrowserFeed(feed, (site) => sites?.[site]?.allowedOrigins ?? []),
    ...owner,
  };
});

/** turnless.browser.close: Close tab on the Browser page; the seat isn't messaged. */
export const browserClose = Effect.fn("Turnless.browser.close")(function* (
  input: TurnlessBrowserCloseInput,
) {
  const config = yield* ServerConfig;
  const manager = agentBrowserFor(config);
  if (!manager)
    return yield* new TurnlessBrowserError({
      message: "This Turnless build has no agent browser.",
    });
  const companyId = yield* Effect.try({
    try: () => browserCompany(process.env.TURNLESS_EXPERIMENT_ROOT, input.companyId),
    catch: () => new TurnlessBrowserError({ message: companyDirectoryUnreadable }),
  });
  if (!companyId) return yield* new TurnlessBrowserError({ message: "No such company." });
  const site = readComputerUsePurposeConfig(config.stateDir).config?.sites?.[input.site];
  return yield* Effect.tryPromise({
    try: () =>
      manager.close(siteBrowserId(companyId, site?.browserProfile), { seat: input.seat, site: input.site }),
    catch: refused,
  });
});

/** The local desktop RPC is the only path to the owner controls. */
export const browserOwner = Effect.fn("Turnless.browser.owner")(function* (
  input: TurnlessBrowserOwnerInput,
) {
  const config = yield* ServerConfig;
  const manager = agentBrowserFor(config);
  if (!manager)
    return yield* new TurnlessBrowserError({
      message: "This Turnless build has no agent browser.",
    });
  if (input.action === "hand-back") {
    yield* Effect.tryPromise({ try: () => manager.handBack(), catch: refused });
    return {};
  }
  const companyId = yield* Effect.try({
    try: () => browserCompany(process.env.TURNLESS_EXPERIMENT_ROOT, input.companyId),
    catch: () => new TurnlessBrowserError({ message: "The company directory could not be read." }),
  });
  if (!companyId) return yield* new TurnlessBrowserError({ message: "No such company." });
  if (input.action === "open-preview") {
    const page = yield* Effect.tryPromise({
      try: () => manager.openOwnerPreview(companyId, input.url),
      catch: refused,
    });
    return { page };
  }
  const site = readComputerUsePurposeConfig(config.stateDir).config?.sites?.[input.site];
  yield* Effect.tryPromise({
    try: () => manager.takeOver(siteBrowserId(companyId, site?.browserProfile), input),
    catch: refused,
  });
  return {};
});
