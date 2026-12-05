import { publicBoardResult } from "./publicNames.ts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  ProjectBoardFailure,
  ProjectBoardService,
  type ProjectBoardScope,
} from "../../ProjectBoardService.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectBoardToolkit } from "./tools.ts";
import { agentRunMayCall } from "./agentRunCommands.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { querySkillLibrary } from "../../../skills/library.ts";
import { threadModel } from "./threadModel.ts";
import { threadRuntime } from "./threadRuntime.ts";
import { agentInterrupt } from "./agentInterrupt.ts";
import { agentLifecycle } from "./agentLifecycle.ts";
import { agentAnswer, agentBudget, agentDone, agentRun, agentWait } from "./agentRun.ts";
import { isSkillStoreCommand, readSkillVersion, skillCommand, skillRepo } from "./skills.ts";
import {
  listSkills,
  skillNamed,
} from "../../../../../../turnless/modules/coordination/skills.mjs";
import { reconcileStepReceipt } from "../../../../../../turnless/modules/coordination/step-receipts.mjs";
import { projectCreate, projectScratch } from "./projectCreate.ts";
import { threadArchive } from "./threadArchive.ts";
import { imagePurge } from "./imagePurge.ts";
import { threadRename } from "./threadRename.ts";
import { agentRestart } from "./agentRestart.ts";
import { readAccountPoolsReport } from "../../../provider/accountPoolsReport.ts";
import { writeBoundarySetting } from "./writeBoundarySetting.ts";
import { actasConnect } from "./actasConnect.ts";
import { workflowCommand } from "./workflow.ts";
import { remoteRun } from "./remoteRun.ts";
import { secretCommand } from "./secretDeliver.ts";
import { agentBrowserCommand } from "./agentBrowser.ts";
import { agentBrowserFor } from "../../../agentBrowser/service.ts";
import { computerUseSiteConfig } from "./computerUseSiteConfig.ts";
import { reconcileComputerUseReceipt } from "./computerUse.ts";
import { heartbeatScan } from "./heartbeatScan.ts";
import guide from "../../../skills/guide.ts";
import {
  HELP_GROUP_COMMANDS,
  helpGroup,
  helpIndex,
  type HelpGroup,
} from "../../../skills/turnlessHelp.ts";
import { HUMAN_WRITING_GUIDANCE } from "../../../skills/humanCommunication.ts";
import { commandSignatureLines } from "./turnlessRequest.ts";
import { REMOTE_ACCOUNT_REQUIRED, VAULT_ACCOUNT_REQUIRED } from "@t3tools/contracts";
import { readVaultAvailability } from "../../../coordination/VaultAvailability.ts";
import { boatAccountPresent, boatAvailability, guideForBoat } from "../../../coordination/BoatAvailability.ts";
import * as Option from "effect/Option";
import { ServerConfig } from "../../../config.ts";

const currentScope = Effect.fn("ProjectBoard.currentScope")(function* (): Effect.fn.Return<
  ProjectBoardScope,
  ProjectBoardFailure,
  McpInvocationContext.McpInvocationContext | ProjectionSnapshotQuery
> {
  const invocation = yield* McpInvocationContext.McpInvocationContext;
  const query = yield* ProjectionSnapshotQuery;
  const snapshot = yield* query.getShellSnapshot().pipe(
    Effect.mapError(
      (cause) =>
        new ProjectBoardFailure({
          code: "query_failed",
          detail: "T3 could not resolve the invoking thread's current project.",
          cause,
        }),
    ),
  );
  const source = snapshot.threads.find(
    (thread) => thread.id === invocation.threadId && thread.archivedAt === null,
  );
  if (source === undefined) {
    return yield* new ProjectBoardFailure({
      code: "source_unavailable",
      detail: "The invoking T3 thread is no longer active.",
    });
  }
  return {
    projectId: source.projectId,
    invokingThreadId: invocation.threadId,
    threads: snapshot.threads,
    ...(invocation.agentRunThreadId === undefined
      ? {}
      : { agentRunThreadId: invocation.agentRunThreadId }),
  };
});

const handlers = {
  turnless: Effect.fn("ProjectBoard.turnless")(function* (input) {
    const invocation = yield* McpInvocationContext.McpInvocationContext;
    if (
      invocation.agentRunThreadId !== undefined &&
      !agentRunMayCall(input.request)
    )
      return yield* new ProjectBoardFailure({
        code: "permission_denied",
        detail: `An agent run can't use ${input.request.command}; end your turn with your result as your final message. A run that stays with its work asks its character with agent.wait and ends with agent.done.`,
      });
    const scope = yield* currentScope();
    if (
      input.request.command === "issue.publishDraft" ||
      input.request.command === "pr.read" ||
      input.request.command === "pr.open" ||
      input.request.command === "pr.requestReviewer" ||
      input.request.command === "pr.merge"
    )
      return yield* workflowCommand(scope, input.request);
    if (input.request.command === "agent.run") return yield* agentRun(scope, input.request);
    if (input.request.command === "agent.wait") return yield* agentWait(scope, input.request);
    if (input.request.command === "agent.done") return yield* agentDone(scope, input.request);
    if (input.request.command === "agent.answer") return yield* agentAnswer(scope, input.request);
    if (input.request.command === "agent.budget") return yield* agentBudget(scope, input.request);
    if (isSkillStoreCommand(input.request))
      return yield* skillCommand(scope, input.request, invocation.agentRunThreadId);
    if (
      input.request.command === "computerUse.site.put" ||
      input.request.command === "computerUse.site.list" ||
      input.request.command === "computerUse.site.remove" ||
      input.request.command === "computerUse.site.probeRenderIdentifier"
    )
      return yield* computerUseSiteConfig(scope, input.request);
    if (input.request.command === "computerUse.receipt.reconcile") {
      const request = input.request;
      if (!("key" in request)) return yield* reconcileComputerUseReceipt(scope, request);
      // A step's receipt, kept for whoever records it (a seat, or a run on its run).
      const board = yield* ProjectBoardService;
      const caller = scope.threads.find((thread) => thread.id === scope.invokingThreadId);
      const nativeTurnId =
        caller?.session?.activeTurnId ??
        (caller?.latestTurn?.state === "running" ? caller.latestTurn.turnId : null);
      return yield* board.roster(scope, (store, principal) =>
        reconcileStepReceipt(
          store,
          {
            ...principal,
            nativeTurnId,
            ...(scope.agentRunThreadId === undefined ? {} : { agentRunId: scope.agentRunThreadId }),
          },
          request,
        ),
      );
    }
    if (
      input.request.command === "actas.connect" ||
      input.request.command === "actas.management.import" ||
      input.request.command === "actas.management.status" ||
      input.request.command === "actas.access.snapshot" ||
      input.request.command === "actas.access.negativeCheck" ||
      input.request.command === "actas.runners.custody" ||
      input.request.command === "actas.seatBearer.custody" ||
      input.request.command === "actas.management.custodyOwner.set" ||
      input.request.command === "actas.management.request"
    )
      return yield* actasConnect(scope, input.request);
    if (input.request.command === "help") {
      const [boat, vaultConnected] = yield* Effect.all(
        [Effect.promise(boatAvailability), readVaultAvailability],
        { concurrency: "unbounded" },
      );
      const config = yield* Effect.serviceOption(ServerConfig);
      const browserBundled = Option.match(config, {
        onNone: () => false,
        onSome: (config) => Boolean(agentBrowserFor(config)),
      });
      const remoteConnected = boatAccountPresent(boat);
      const rendered = guideForBoat(guide, boat, vaultConnected, browserBundled);
      // Commands this install can't run stay out of the lists, as the old schema hid them.
      const commandsFor = (group: HelpGroup) => {
        if (
          (group === "boat" && !boat.available) ||
          (group === "actas" && !vaultConnected) ||
          (group === "browser" && !browserBundled)
        ) {
          return [];
        }
        return HELP_GROUP_COMMANDS[group].filter(
          (command) => vaultConnected || !command.startsWith("computerUse.site."),
        );
      };
      const unavailable = {
        ...(!vaultConnected ? { actas: VAULT_ACCOUNT_REQUIRED } : {}),
        ...(!boat.available
          ? { boat: remoteConnected ? boat.reason : REMOTE_ACCOUNT_REQUIRED }
          : {}),
        ...(!browserBundled && !vaultConnected ? { browser: VAULT_ACCOUNT_REQUIRED } : {}),
      };
      const group = input.request.group;
      return {
        content:
          group === undefined
            ? helpIndex(rendered, commandsFor, unavailable)
            : (group === "actas" || group === "boat" ? unavailable[group] : undefined) ?? helpGroup(
                rendered,
                group,
                commandSignatureLines(
                  commandsFor(group),
                  (command, fields) =>
                    remoteConnected ||
                    command !== "computerUse.receipt.reconcile" ||
                    fields.some(({ name }) => name === "key"),
                ),
                group === "work" ? HUMAN_WRITING_GUIDANCE : "",
              ),
      };
    }
    if (input.request.command === "secret.deliver" || input.request.command === "secret.shape")
      return yield* secretCommand(scope, input.request);
    if (input.request.command === "heartbeat.scan") return yield* heartbeatScan(scope);
    if (input.request.command === "history.view" || input.request.command === "history.zoom") {
      const board = yield* ProjectBoardService;
      if (!board.historyTree)
        return yield* new ProjectBoardFailure({
          code: "board_unavailable",
          detail: "The history tree isn't available here.",
        });
      return yield* board.historyTree(scope, input.request);
    }
    if (input.request.command === "history.search") {
      const { source, ...request } = input.request;
      const board = yield* ProjectBoardService;
      if (source !== "thread") return yield* board.execute(scope, request);
      if (!board.threadSearch)
        return yield* new ProjectBoardFailure({
          code: "board_unavailable",
          detail: "Searching your conversation isn't available here.",
        });
      return yield* board.threadSearch(scope, request);
    }
    if (input.request.command === "thread.runtime.set") return yield* threadRuntime(scope, input.request);
    if (
      input.request.command === "thread.model.get" ||
      input.request.command === "thread.model.set"
    ) {
      return yield* threadModel(scope, input.request);
    }
    if (
      input.request.command === "agent.catalog" ||
      input.request.command === "agent.create" ||
      input.request.command === "agent.archive" ||
      input.request.command === "agent.unarchive"
    ) {
      return yield* agentLifecycle(scope, input.request);
    }
    if (input.request.command === "agent.interrupt")
      return yield* agentInterrupt(scope, input.request);
    if (
      input.request.command === "notes.read" ||
      input.request.command === "notes.write" ||
      input.request.command === "notes.add" ||
      input.request.command === "notes.remove" ||
      input.request.command === "notes.history" ||
      input.request.command === "notes.restore"
    ) {
      const board = yield* ProjectBoardService;
      return yield* board.notes(scope, input.request);
    }
    if (input.request.command === "thread.images.purge")
      return yield* imagePurge(scope, input.request);
    if (input.request.command === "thread.rename") return yield* threadRename(scope, input.request);
    if (input.request.command === "thread.archive")
      return yield* threadArchive(scope, input.request);
    if (input.request.command === "write-boundary.set")
      return yield* writeBoundarySetting(scope, input.request);
    if (input.request.command === "agent.restart") return yield* agentRestart(scope, input.request);
    if (input.request.command === "accounts.get")
      return yield* readAccountPoolsReport().pipe(
        Effect.mapError(
          (cause) =>
            new ProjectBoardFailure({
              code: "query_failed",
              detail: "Could not read the account pools.",
              cause,
            }),
        ),
      );
    if (
      input.request.command === "remote.run" ||
      input.request.command === "review.run" ||
      input.request.command === "remote.get" ||
      input.request.command === "remote.cancel" ||
      input.request.command === "remote.reconcile"
    )
      return yield* remoteRun(scope, input.request);
    if (
      input.request.command === "browser.open" ||
      input.request.command === "browser.close" ||
      input.request.command === "browser.list"
    )
      return yield* agentBrowserCommand(scope, input.request);
    if (input.request.command === "admins" || input.request.command === "admins.set") {
      const board = yield* ProjectBoardService;
      return yield* board.admins(scope, input.request);
    }
    if (input.request.command === "company.read" || input.request.command === "company.write") {
      const board = yield* ProjectBoardService;
      return yield* board.company(scope, input.request);
    }
    if (input.request.command === "project.create")
      return yield* projectCreate(scope, input.request);
    if (input.request.command === "project.scratch")
      return yield* projectScratch(scope, input.request);
    if (input.request.command === "skills.list" || input.request.command === "skills.read") {
      const request = input.request;
      const config = yield* Effect.serviceOption(ServerConfig);
      const settings = yield* (yield* ServerSettingsService).getSettings.pipe(
        Effect.mapError(
          (cause) => new ProjectBoardFailure({ code: "query_failed", detail: String(cause), cause }),
        ),
      );
      // Versioned skills: the store's names, for reads at a version and for any
      // skill the library could not hold.
      const board = yield* ProjectBoardService;
      const stored = yield* skillRepo(scope).pipe(
        Effect.flatMap(() =>
          board.roster(
            scope,
            (store) =>
              request.command === "skills.read"
                ? { named: skillNamed(store, request.id), all: [] }
                : {
                    named: null,
                    all: listSkills(store).skills as Array<{
                      name: string;
                      version: number;
                      sha256: string;
                      copyId?: string;
                    }>,
                  },
            undefined,
            { readOnly: true },
          ),
        ),
        Effect.orElseSucceed(() => ({ named: null, all: [] })),
      );
      const inLibrary = (id: string) => settings.skillInventory.copies.some((copy) => copy.id === id);
      if (
        request.command === "skills.read" &&
        stored.named !== null &&
        (request.version !== undefined || !inLibrary(stored.named.copy_id ?? stored.named.name))
      )
        return yield* readSkillVersion(scope, {
          skill: stored.named.name,
          ...(request.version === undefined ? {} : { version: request.version }),
          ...(request.path === undefined ? {} : { path: request.path }),
        }).pipe(
          Effect.mapError(
            (cause) => new ProjectBoardFailure({ code: "query_failed", detail: cause.detail, cause }),
          ),
        );
      if (request.command === "skills.read" && request.version !== undefined)
        return yield* new ProjectBoardFailure({
          code: "query_failed",
          detail: `Skill ${request.id} has no versions; see skills.list.`,
        });
      const [boat, vaultConnected] = yield* Effect.all(
        [Effect.promise(boatAvailability), readVaultAvailability],
        { concurrency: "unbounded" },
      );
      const listed = yield* querySkillLibrary(
        settings.skillInventory,
        scope.invokingThreadId,
        request,
        guideForBoat(
          guide,
          boat,
          vaultConnected,
          Option.match(config, {
            onNone: () => false,
            onSome: (config) => Boolean(agentBrowserFor(config)),
          }),
        ),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectBoardFailure({ code: "query_failed", detail: String(cause), cause }),
        ),
      );
      if (request.command !== "skills.list" || !("nextOffset" in listed) || listed.nextOffset !== null)
        return listed;
      const search = request.search?.trim().toLowerCase() ?? "";
      const extra = stored.all
        .filter((skill) => !inLibrary(skill.copyId ?? skill.name) && skill.name.includes(search))
        .map((skill) => ({
          id: skill.name,
          name: skill.name,
          source: "skills repo",
          sha256: skill.sha256,
          model: null,
          version: skill.version,
          selected: false,
        }));
      return extra.length === 0 ? listed : { ...listed, skills: [...listed.skills, ...extra] };
    }
    const board = yield* ProjectBoardService;
    return publicBoardResult(yield* board.execute(scope, input.request));
  }),
} satisfies Parameters<typeof ProjectBoardToolkit.toLayer>[0];

export const ProjectBoardToolkitHandlersLive = ProjectBoardToolkit.toLayer(handlers);
