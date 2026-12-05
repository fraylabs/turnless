import type { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import {
  isRosterAdministrator,
  readRoster,
} from "../../../../../../turnless/modules/coordination/roster.mjs";
import {
  ProjectBoardFailure,
  ProjectBoardService,
  type ProjectBoardScope,
} from "../../ProjectBoardService.ts";

export interface ReportingMember {
  readonly id: string;
  readonly reportsTo: string | null;
  readonly lifecycle: "active" | "archived";
}

/** Native IDs only. A role, alias, project or shared workspace is not a grant. */
export function isReportingManager(
  actor: string,
  target: string,
  members: ReadonlyArray<ReportingMember>,
): boolean {
  const active = new Map(members.filter((m) => m.lifecycle === "active").map((m) => [m.id, m]));
  if (!active.has(actor)) return false;
  const seen = new Set<string>([target]);
  let parent = active.get(target)?.reportsTo;
  let found = false;
  while (parent && !seen.has(parent)) {
    if (!active.has(parent)) return parent === "owner" && found;
    if (parent === actor) found = true;
    seen.add(parent);
    parent = active.get(parent)?.reportsTo;
  }
  return !parent && found;
}

export const resourceAccess = Effect.fn("Turnless.resourceAccess")(function* (
  scope: ProjectBoardScope,
  target: string,
  kind: "thread-model" | "remote-job",
  targetProjectId?: ProjectId,
) {
  const board = yield* ProjectBoardService;
  return yield* board.roster(
    scope,
    (store, principal) => {
      const administrator = isRosterAdministrator(principal);
      const self = target === principal.nativeThreadId;
      if (
        !administrator &&
        targetProjectId &&
        !new Set(principal.attachedProjectIds ?? [principal.projectId]).has(targetProjectId)
      )
        throw new ProjectBoardFailure({
          code: "cross_project",
          detail: "Choose an active thread on the company Board.",
        });
      if (
        !self &&
        !administrator &&
        !isReportingManager(
          principal.nativeThreadId,
          target,
          readRoster(
            store,
            principal.projectId,
            principal.rosterThreads,
            principal.attachedProjectIds,
          ).members,
        )
      )
        throw new ProjectBoardFailure({
          code: "permission_denied",
          detail:
            kind === "thread-model"
              ? "Only the thread itself, a roster administrator or its reporting managers may read or change its model."
              : "Only the job requester, a roster administrator or the requester's reporting managers may read or cancel this job.",
        });
      return { administrator };
    },
    targetProjectId,
    { readOnly: true },
  );
});
