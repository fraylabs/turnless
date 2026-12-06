import * as Effect from "effect/Effect";

import { AgentBrowserError } from "../../../agentBrowser/AgentBrowserManager.ts";
import { closeSite, openSite } from "../../../agentBrowser/seatTools.ts";
import { agentBrowserFor } from "../../../agentBrowser/service.ts";
import {
  companyDirectoryUnreadable,
  storedCompanies,
} from "../../../board/CompanyDirectoryFile.ts";
import { ServerConfig } from "../../../config.ts";
import { ProjectBoardFailure, type ProjectBoardScope } from "../../ProjectBoardService.ts";
import { readComputerUsePurposeConfig } from "./computerUsePurposeConfig.ts";
import { agentRunWorkflow, holdsSite, runHolds, withRunHolds, workflowRunSeatToolsRefusal } from "../../agentRunSeats.ts";

type Request =
  | { readonly command: "browser.open"; readonly site: string }
  | { readonly command: "browser.close"; readonly site: string }
  | { readonly command: "browser.list" };

const fail = (code: ProjectBoardFailure["code"], detail: string, cause?: unknown) =>
  new ProjectBoardFailure({ code, detail, ...(cause === undefined ? {} : { cause }) });

/** The company whose Board holds this project; installs without companies share one profile. */
export function companyForProject(root: string | undefined, projectId: string): string {
  if (!root) return "default";
  const { companies } = storedCompanies(root);
  return companies.find((company) => company.projectIds.includes(projectId))?.id ?? "default";
}

/** browser.open/close/list for the calling seat, in Turnless's own agent browser. */
export const agentBrowserCommand = Effect.fn("Turnless.agentBrowser")(function* (
  scope: ProjectBoardScope,
  input: Request,
) {
  if (agentRunWorkflow(scope.agentRunThreadId) !== undefined)
    return yield* fail("permission_denied", workflowRunSeatToolsRefusal);
  const config = yield* ServerConfig;
  const manager = agentBrowserFor(config);
  if (!manager)
    return yield* fail("board_unavailable", "This Turnless build has no agent browser.");
  const seat = scope.invokingThreadId;
  const companyId = yield* Effect.try({
    try: () => companyForProject(process.env.TURNLESS_EXPERIMENT_ROOT, scope.projectId),
    catch: () => fail("board_unavailable", companyDirectoryUnreadable),
  });
  // A run holding a site list opens only those; its vault list is checked at the vault.
  const holds = runHolds(scope.agentRunThreadId);
  if (input.command !== "browser.list" && !holdsSite(holds, input.site))
    return yield* fail(
      "permission_denied",
      `This agent run doesn't hold site "${input.site}" (agent.run holds.sites); nothing was opened.`,
    );
  const run = <A>(work: () => Promise<A>) =>
    Effect.tryPromise({
      try: () => withRunHolds(holds, work, scope.agentRunThreadId),
      catch: (cause) =>
        cause instanceof AgentBrowserError
          ? fail("board_unavailable", `${cause.code}: ${cause.message}`)
          : fail("board_unavailable", "The agent browser failed.", cause),
    });

  if (input.command === "browser.list") {
    const sites = yield* run(() => manager.list(companyId, seat));
    return {
      sites: sites.map(({ site, tabs, origins, popupsAsTabs, blocked }) => ({
        site,
        tabs,
        origins,
        popupsAsTabs,
        blocked,
      })),
    };
  }
  const seatName = scope.threads.find((thread) => thread.id === seat)?.title?.trim() || "Seat";
  const browser = {
    manager,
    companyId,
    seat,
    seatName,
    siteConfig: (site: string) =>
      readComputerUsePurposeConfig(config.stateDir).config?.sites?.[site],
  };
  if (input.command === "browser.close") {
    const closed = yield* run(() => closeSite(browser, input.site));
    return { site: input.site, ...closed };
  }
  return yield* run(() => openSite(browser, input.site));
});
