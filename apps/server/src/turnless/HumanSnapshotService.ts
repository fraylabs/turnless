// @effect-diagnostics globalFetch:off globalFetchInEffect:off preferSchemaOverJson:off - the host-only ActAs broker has a narrow JSON request/response contract and is not part of the user-facing API client.
// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { workflowGitHub } from "../pullRequest/WorkflowGitHub.ts";
import { workflowFallbackContext } from "../../../../turnless/modules/coordination/workflow-actions.mjs";
import { TurnlessHumanFixInput } from "@t3tools/contracts";
import { TurnlessMeetingListResult, TurnlessMeetingTranscriptResult } from "@t3tools/contracts";
import {
  TurnlessIssueListResult,
  TurnlessIssueReadResult,
  type TurnlessItemTimelineEntry,
  type TurnlessItemWork,
  type TurnlessOutcome,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type {
  InboxDeliveryStatus,
  TurnlessHumanAnswerInput,
  TurnlessHumanEvent,
  TurnlessHumanReceipt,
  TurnlessHumanReplyInput,
  TurnlessHumanTeamInput,
  TurnlessHumanSnapshot,
  TurnlessMemoryAgentView,
  TurnlessMemoryDecisions,
  TurnlessMemorySearch,
  TurnlessMemorySearchResult,
  TurnlessMeetingMutationInput,
  TurnlessMeetingMutationResult,
  TurnlessMeetingListInput,
  TurnlessMeetingTranscriptInput,
  TurnlessIssueListInput,
  TurnlessIssueRow,
  TurnlessIssueReadInput,
} from "@t3tools/contracts";
import {
  humanMeetingStart,
  humanMeetingSay,
  humanMeetingClose,
  humanMeetingDecision,
  humanMeetingRooms,
  humanMeetingTranscript,
  humanMeetingMentions,
} from "../../../../turnless/modules/coordination/meeting-human.mjs";
import {
  humanIssueList,
  humanIssueRead,
} from "../../../../turnless/modules/coordination/issue-human.mjs";
import { installWorkSchema } from "../../../../turnless/modules/coordination/work-schema.mjs";
import { meetingLinkForBoard } from "../coordination/MeetingLinkRelay.ts";
import { reconcileDeliveredSecretNotices } from "./deliveredSecretNotices.ts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { DeliveredSecretStore } from "./secretDelivery.ts";
import { answerHumanTask } from "../../../../turnless/modules/coordination/tasks.mjs";
import { replyAsHuman } from "../../../../turnless/modules/coordination/messages.mjs";
import { setHumanTeamMembership } from "../../../../turnless/modules/coordination/roster.mjs";
import { readRoster } from "../../../../turnless/modules/coordination/roster.mjs";
import {
  boardDecisions,
  searchBoard,
  whereYouAre,
  memoryView,
} from "../../../../turnless/modules/coordination/records.mjs";
import type { MemoryView } from "../../../../turnless/modules/coordination/records.mjs";
import { maskSecrets } from "./maskSecrets.ts";
import {
  expandFixedAnswer,
  FIRST_NEXT_TASK_ID,
  FIRST_NEXT_TITLE,
  FIRST_WELCOME_TASK_ID,
  firstPickTitle,
  storedRecommendation,
} from "./fixedAnswers.ts";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { boardSeatFacts, settleRosterKind } from "../board/ConversationKind.ts";
import { ServerRuntimeStartup } from "../serverRuntimeStartup.ts";
import { ServerConfig } from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { resolveProjectAgentBrowserAccess } from "@t3tools/shared/serverSettings";
import { cachedBoatAvailability } from "../coordination/BoatAvailability.ts";
import { readServiceAvailabilityFor } from "../coordination/VaultAvailability.ts";
import type { ProjectId } from "@t3tools/contracts";
import {
  createAgentPermissionProjectionCache,
  type CachedAgentPermissionSources,
} from "./agentPermissionProjection.ts";
import type { BoardStore } from "@turnless/board-engine";
import { listIntegrations } from "../../../../turnless/modules/coordination/integrations.mjs";
import { activeScheduleRuns } from "../../../../turnless/modules/coordination/schedules.mjs";
import * as Stream from "effect/Stream";

import { offInboxDeliveryStatus } from "../coordination/InboxDeliveryStatus.ts";
import { BoardViewFailure, BoardViewService } from "../board/BoardViewService.ts";
import { boardSides, companyBasicsRoot, companyProjectIds } from "../board/CompanyDirectory.ts";
import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ThreadBackgroundLivenessService } from "../orchestration/ThreadBackgroundLiveness.ts";
import {
  BoardFactsUnavailable,
  buildHumanSnapshot,
  contentHash,
  readBoardFacts,
  type StoreWideReads,
} from "./humanSnapshot.ts";

/** How often the events stream re-reads to look for changes. Bounded and read-only. */
// Each tick reads every Board; under memory pressure that adds stalls, so look less often.
export const HUMAN_EVENTS_INTERVAL = "10 seconds";
/** The phone notifier's internal reader: never a client session, so never reset by one. */
export const NOTIFIER_EPOCH = "turnless-push";
const agentPermissionProjectionCache =
  createAgentPermissionProjectionCache<CachedAgentPermissionSources>();

type PermissionMember = { readonly threadId: string; readonly projectId: string };
type SettingsForPermissions = {
  readonly enableAgentBrowserAccess: boolean;
  readonly projectAgentBrowserAccessOverrides: Readonly<Record<string, boolean>>;
};

async function loadAgentPermissionSources(
  members: ReadonlyArray<PermissionMember>,
  custody: { readonly url: string; readonly token: string } | undefined,
): Promise<CachedAgentPermissionSources> {
  const availability = await readServiceAvailabilityFor(custody, { waitForRemote: true });
  const boatAvailable = cachedBoatAvailability()?.available === true;
  if (!custody || !availability.vaultAvailable) return { seats: {}, boatAvailable, ...availability };
  const response = await fetch(custody.url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${custody.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      operation: "human-permissions",
      activeThreadIds: members.map((member) => member.threadId),
    }),
  });
  if (!response.ok) throw new Error("ActAs permission projection unavailable.");
  const envelope = (await response.json()) as { result?: { seats?: unknown } };
  const seats = envelope.result?.seats;
  if (!seats || typeof seats !== "object" || Array.isArray(seats))
    throw new Error("Invalid ActAs permission projection.");
  const safeSeats: Record<
    string,
    { connections: string[]; vaultRead: string[]; vaultWrite: string[] }
  > = {};
  for (const [threadId, value] of Object.entries(seats)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const seat = value as Record<string, unknown>;
    const strings = (key: string) =>
      Array.isArray(seat[key])
        ? (seat[key] as unknown[]).filter(
            (v): v is string => typeof v === "string" && v.length <= 256,
          )
        : [];
    safeSeats[threadId] = {
      connections: strings("connections"),
      vaultRead: strings("vaultRead"),
      vaultWrite: strings("vaultWrite"),
    };
  }
  return { seats: safeSeats, boatAvailable, ...availability };
}

function agentPermissionsForSnapshot(
  members: ReadonlyArray<PermissionMember>,
  settings: SettingsForPermissions | undefined,
  custody: { readonly url: string; readonly token: string } | undefined,
) {
  const threadIds = members.map((member) => member.threadId).toSorted();
  const cacheKey = JSON.stringify([custody?.url ?? null, threadIds]);
  const sources = agentPermissionProjectionCache.get(cacheKey, () =>
    loadAgentPermissionSources(members, custody),
  );
  return Object.fromEntries(
    members.map((member) => {
      const grant = sources?.seats[member.threadId];
      const secretGrants = grant
        ? [
            ...grant.connections.map((name) => `ActAs: ${name}`),
            ...grant.vaultRead.map((prefix) => `Vault read: ${prefix}`),
            ...grant.vaultWrite.map((prefix) => `Vault write: ${prefix}`),
          ]
        : custody && sources?.vaultAvailable !== false
          ? undefined
          : [];
      const preview = settings
        ? Object.keys(settings.projectAgentBrowserAccessOverrides).length === 0
          ? settings.enableAgentBrowserAccess
          : resolveProjectAgentBrowserAccess(settings, member.projectId as ProjectId)
        : false;
      const tools = [
        "Board",
        ...(sources?.remoteAvailable || sources?.vaultAvailable ? ["computer use"] : []),
        ...(preview ? ["preview"] : []),
        ...(sources?.boatAvailable ? ["remote.run"] : []),
      ];
      return [member.threadId, { ...(secretGrants ? { secretGrants } : {}), tools }];
    }),
  );
}

/**
 * The authorization context a snapshot was read under. Any change to the session's
 * identity, scopes or expiry gives a new epoch, so clients drop the old viewer's data.
 */
export function humanContextEpoch(
  session: Pick<AuthenticatedSession, "sessionId" | "subject" | "scopes" | "expiresAt">,
): string {
  return contentHash(
    JSON.stringify([
      session.sessionId,
      session.subject,
      [...session.scopes].toSorted(),
      session.expiresAt ? DateTime.formatIso(session.expiresAt) : null,
    ]),
  );
}

const unavailable = (epoch: string, reason: string): TurnlessHumanSnapshot => ({
  status: "unavailable",
  context: { epoch },
  reason,
});

export class TurnlessHumanService extends Context.Service<
  TurnlessHumanService,
  {
    /** One complete read for this authorization context. Never fails; unreadable is unavailable. */
    readonly snapshot: (
      epoch: string,
      view?: "summary",
      companyId?: string,
    ) => Effect.Effect<TurnlessHumanSnapshot>;
    /**
     * Change notices for this context: one per new revision, then `context-reset` and
     * the end of the stream as soon as `resets` emits (session removed, rescoped or expired).
     */
    readonly events: (input: {
      readonly epoch: string;
      readonly resets: Stream.Stream<void>;
      readonly view?: "summary";
      readonly companyId?: string;
    }) => Stream.Stream<TurnlessHumanEvent>;
    /** The user answers one question as the human; the agent's task resumes at once. */
    readonly answer: (input: TurnlessHumanAnswerInput) => Effect.Effect<TurnlessHumanReceipt>;
    /** The user writes a reply to one Board message; it posts as the human, once per mutation ID. */
    readonly reply: (input: TurnlessHumanReplyInput) => Effect.Effect<TurnlessHumanReceipt>;
    readonly meetingList: (input: TurnlessMeetingListInput) => Effect.Effect<TurnlessMeetingListResult>;
    readonly meetingTranscript: (input: TurnlessMeetingTranscriptInput) => Effect.Effect<TurnlessMeetingTranscriptResult>;
    readonly meetingMutate: (input: TurnlessMeetingMutationInput) => Effect.Effect<TurnlessMeetingMutationResult>;
    /** Company issues, read-only for the person: open or closed, with search. */
    readonly issueList: (input: TurnlessIssueListInput) => Effect.Effect<TurnlessIssueListResult>;
    /** One issue with its whole timeline. */
    readonly issueRead: (input: TurnlessIssueReadInput) => Effect.Effect<TurnlessIssueReadResult>;
    /** Internal notifier metadata; no meeting text leaves the host. */
    readonly meetingMentions: Effect.Effect<ReadonlyArray<{id:string;meetingId:string;projectId:string;title:string;author:string}> | null>;
    /** The user puts one chat on its project's team or takes it off (a roster.put). */
    readonly team: (input: TurnlessHumanTeamInput) => Effect.Effect<TurnlessHumanReceipt>;
    /** Whether an earlier answer with this mutation ID was recorded. */
    readonly fix: (input: TurnlessHumanFixInput) => Effect.Effect<TurnlessHumanReceipt>;
    readonly receipt: (mutationId: string) => Effect.Effect<TurnlessHumanReceipt>;
    /** Memory screen, read-only and local: the decision log, newest first. */
    readonly memoryDecisions: (
      includeSuperseded: boolean,
      companyId?: string,
    ) => Effect.Effect<TurnlessMemoryDecisions>;
    /** The "Where you are" view an agent would get now, built by the same query. */
    readonly memoryAgent: (input: {
      readonly threadId: string;
      readonly projectId: string;
    }) => Effect.Effect<TurnlessMemoryAgentView>;
    /** The whole Board record, verbatim, newest first. */
    readonly memorySearch: (
      query: string,
      companyId?: string,
      kind?: TurnlessMemorySearchResult["kind"],
    ) => Effect.Effect<TurnlessMemorySearch>;
  }
>()("t3/turnless/HumanSnapshotService/TurnlessHumanService") {}

/**
 * The phone's view: projects, agents, inbox and health, without work and outcomes
 * (every task and every finished task, most of the payload). Its revision covers only
 * what it carries, so changes to tasks elsewhere don't make the phone refetch.
 */
export function summaryOf(snapshot: TurnlessHumanSnapshot): TurnlessHumanSnapshot {
  if (snapshot.status !== "ready") return snapshot;
  const { projects, agents, inbox, health, unsupported } = snapshot;
  return {
    ...snapshot,
    work: { tasks: [], queues: [] },
    outcomes: [],
    // lastActiveAt moves on every agent turn and the phone doesn't show it, so it's
    // left out of the revision (it made the phone refetch every few seconds).
    revision: contentHash(
      JSON.stringify({
        summary: true,
        projects,
        agents: agents.map(({ lastActiveAt: _lastActiveAt, ...agent }) => agent),
        inbox,
        health,
        unsupported,
      }),
    ),
  };
}

const FIRST_RUN_TASK_IDS = new Set([FIRST_WELCOME_TASK_ID, FIRST_NEXT_TASK_ID]);

const storedResult = (store: BoardStore, taskId: string): string | null =>
  (
    store.db.prepare("SELECT result FROM turnless_tasks WHERE id=?").get(taskId) as
      | { result: string | null }
      | undefined
  )?.result ?? null;

function withoutBody<T extends { text: string; title?: string; snippet?: string }>(
  result: T,
  outcome: string | null,
): T {
  const { snippet: _snippet, ...rest } = result;
  return {
    ...rest,
    text: result.title ?? "",
    ...(outcome ? { snippet: outcome } : {}),
  } as T;
}

const maskOptional = (text: string | null) => (text === null ? null : maskSecrets(text));
const maskOutcome = (outcome: TurnlessOutcome): TurnlessOutcome => ({
  ...outcome,
  title: maskSecrets(outcome.title),
  measure: maskSecrets(outcome.measure),
  ownerName: maskOptional(outcome.ownerName),
  createdByName: maskSecrets(outcome.createdByName),
});
const maskIssueWorkflow = (issue: TurnlessIssueRow) => ({
  ...(issue.workflow === undefined
    ? {}
    : { workflow: { ...issue.workflow, name: maskSecrets(issue.workflow.name) } }),
  ...(issue.step === undefined
    ? {}
    : {
        step: {
          ...issue.step,
          name: maskSecrets(issue.step.name),
          waitsOn: maskSecrets(issue.step.waitsOn),
          movesWhen: maskSecrets(issue.step.movesWhen),
        },
      }),
  ...(issue.workflowWarnings === undefined
    ? {}
    : { workflowWarnings: issue.workflowWarnings.map(maskSecrets) }),
});
/** The item fields of one issue read, masked like its body. */
const maskItem = (issue: {
  readonly wanted?: string | null;
  readonly doneMeans?: string | null;
  readonly outcomeTitle?: string | null;
  readonly proof?: string | null;
  readonly work?: ReadonlyArray<TurnlessItemWork>;
  readonly timeline?: ReadonlyArray<TurnlessItemTimelineEntry>;
}) => ({
  ...(issue.wanted === undefined ? {} : { wanted: maskOptional(issue.wanted) }),
  ...(issue.doneMeans === undefined ? {} : { doneMeans: maskOptional(issue.doneMeans) }),
  ...(issue.outcomeTitle === undefined ? {} : { outcomeTitle: maskOptional(issue.outcomeTitle) }),
  ...(issue.proof === undefined ? {} : { proof: maskOptional(issue.proof) }),
  ...(issue.work === undefined
    ? {}
    : {
        work: issue.work.map((work) => ({
          ...work,
          title: maskSecrets(work.title),
          linkedByName: maskSecrets(work.linkedByName),
          ...(work.ownerName === undefined ? {} : { ownerName: maskSecrets(work.ownerName) }),
          ...(work.result === undefined ? {} : { result: maskOptional(work.result) }),
          ...(work.output === undefined ? {} : { output: maskSecrets(work.output) }),
          ...(work.evidence === undefined ? {} : { evidence: work.evidence.map(maskSecrets) }),
          ...(work.answer === undefined ? {} : { answer: maskOptional(work.answer) }),
        })),
      }),
  ...(issue.timeline === undefined
    ? {}
    : {
        timeline: issue.timeline.map((entry) => ({
          ...entry,
          text: maskSecrets(entry.text),
          actorName: maskOptional(entry.actorName),
        })),
      }),
});
const maskRef = <T extends { title: string }>(ref: T): T => ({
  ...ref,
  title: maskSecrets(ref.title),
});
/** Every text a person reads goes through the same masking, not only Memory. */
export const maskHumanSnapshot = (result: TurnlessHumanSnapshot): TurnlessHumanSnapshot =>
  result.status !== "ready"
    ? result
    : {
        ...result,
        agents: result.agents.map((agent) => ({
          ...agent,
          current: agent.current ? maskRef(agent.current) : null,
          next: agent.next ? maskRef(agent.next) : null,
          humanWait: agent.humanWait
            ? { ...agent.humanWait, reason: maskSecrets(agent.humanWait.reason) }
            : null,
          ...(agent.runningAgents
            ? {
                runningAgents: agent.runningAgents.map((run) => ({
                  ...run,
                  name: maskSecrets(run.name),
                })),
              }
            : {}),
          problem: agent.problem
            ? {
                ...agent.problem,
                reason: maskSecrets(agent.problem.reason),
                ...(agent.problem.detail ? { detail: maskSecrets(agent.problem.detail) } : {}),
              }
            : null,
          ...(agent.lastResult
            ? {
                lastResult: {
                  ...agent.lastResult,
                  title: maskSecrets(agent.lastResult.title),
                  result: maskOptional(agent.lastResult.result),
                },
              }
            : {}),
        })),
        inbox: result.inbox.map((item) => ({
          ...item,
          title: maskSecrets(item.title),
          context: maskSecrets(item.context),
          ...(item.kind === "question" && item.approvalPreview
            ? {
                approvalPreview: {
                  copyText: maskSecrets(item.approvalPreview.copyText),
                  ...(item.approvalPreview.markdown === undefined
                    ? {}
                    : { markdown: maskSecrets(item.approvalPreview.markdown) }),
                  // workflowApprovalCard masks the one link it doesn't build itself.
                  ...(item.approvalPreview.link ? { link: item.approvalPreview.link } : {}),
                },
              }
            : {}),
          ...(item.kind === "problem" && item.recovery?.kind === "instruction"
            ? { recovery: { ...item.recovery, text: maskSecrets(item.recovery.text) } }
            : {}),
          ...(item.kind === "problem" && item.detail ? { detail: maskSecrets(item.detail) } : {}),
          ...(item.answerSummary ? { answerSummary: maskSecrets(item.answerSummary) } : {}),
          ...(item.kind === "question" && item.todo
            ? {
                todo: {
                  ...item.todo,
                  recommendation: maskOptional(item.todo.recommendation),
                  why: maskOptional(item.todo.why),
                  where: maskOptional(item.todo.where),
                },
              }
            : {}),
        })),
        work: {
          ...result.work,
          tasks: result.work.tasks.map((task) => ({
            ...task,
            ref: maskRef(task.ref),
            waitsFor: task.waitsFor.map(maskRef),
            waitReason: maskOptional(task.waitReason),
            result: maskOptional(task.result),
            ...(task.answerSummary ? { answerSummary: maskSecrets(task.answerSummary) } : {}),
          })),
        },
        outcomes: result.outcomes.map((outcome) => ({
          ...outcome,
          title: maskSecrets(outcome.title),
          result: maskOptional(outcome.result),
          ...(outcome.answerSummary ? { answerSummary: maskSecrets(outcome.answerSummary) } : {}),
        })),
        health: { ...result.health, summary: maskSecrets(result.health.summary) },
      };

/** How long one Meetings or Issues read is shared across a company's projects. */
const SHARED_LIST_READ = "2 seconds";

export const make = Effect.gen(function* () {
  const board = yield* BoardViewService;
  const query = yield* ProjectionSnapshotQuery;
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));
  const startup = yield* Effect.serviceOption(ServerRuntimeStartup);
  const config = yield* Effect.serviceOption(ServerConfig);
  if (Option.isSome(config) && config.value.mode === "desktop") {
    yield* reconcileDeliveredSecretNotices(
      new DeliveredSecretStore(config.value.secretsDir, yield* HostProcessPlatform),
    ).pipe(Effect.provideService(BoardViewService, board));
  }
  const serverSettings = yield* Effect.serviceOption(ServerSettingsService);
  const backgroundLiveness = yield* Effect.serviceOption(ThreadBackgroundLivenessService);
  const deliveryStatus = Option.isNone(startup)
    ? Effect.sync(offInboxDeliveryStatus)
    : startup.value.getDeliveryStatus;

  // The user's Meetings and Issues views poll once per project every 10 s, and a
  // company's projects share one Board database. Each database is read once per
  // short window and every project gets its part of that read, so N projects cost
  // one shell snapshot and one Board read per cycle instead of N (#14). The user's writes invalidate the shared reads so their next view includes the change.
  const firstProjectOf = (database: string) =>
    board.listProjects().pipe(
      Effect.flatMap((boards) => {
        const attached = new Set(
          boards.filter((entry) => entry.database === database).map((entry) => entry.projectId),
        );
        const first = [...attached][0];
        return first === undefined
          ? Effect.fail(new BoardViewFailure({ reason: "not_configured" }))
          : Effect.succeed({ first, attached });
      }),
    );
  const meetingReads = yield* Cache.make({
    capacity: 16,
    lookup: (database: string) =>
      Effect.gen(function* () {
        const snapshot = yield* query.getShellSnapshot();
        const { first, attached } = yield* firstProjectOf(database);
        return yield* board.humanReadProject(first, (store) => ({
          threads: snapshot.threads,
          rooms: humanMeetingRooms(store) as ReadonlyArray<{ readonly project_id?: unknown }>,
          members: readRoster(store, first, snapshot.threads, attached).members,
        }));
      }),
    timeToLive: SHARED_LIST_READ,
  });
  const issueReads = yield* Cache.make({
    capacity: 64,
    lookup: (key: string) =>
      Effect.gen(function* () {
        const [database, state, search] = key.split("\u0000") as [
          string,
          "open" | "closed",
          string,
        ];
        const { first } = yield* firstProjectOf(database);
        return yield* board.humanReadProject(first, (store) =>
          humanIssueList(store, { state, ...(search ? { search } : {}) }),
        );
      }),
    timeToLive: SHARED_LIST_READ,
  });
  const databaseOf = (projectId: string) =>
    board.listProjects().pipe(
      Effect.flatMap((boards) => {
        const database = boards.find((entry) => entry.projectId === projectId)?.database;
        return database === undefined
          ? Effect.fail(new BoardViewFailure({ reason: "not_configured" }))
          : Effect.succeed({ database, boards });
      }),
    );
  const humanWrite = <A>(projectId: string, use: (store: BoardStore) => A) =>
    board
      .humanWrite(projectId, use)
      .pipe(
        Effect.ensuring(
          Effect.andThen(Cache.invalidateAll(meetingReads), Cache.invalidateAll(issueReads)),
        ),
      );

  // The notifier reads its snapshot and mentions together, sharing the same
  // Board handles instead of opening every Board twice on each poll.
  let notifierMentions: ReadonlyArray<{id:string;meetingId:string;projectId:string;title:string;author:string}> | null = null;

  const full = (epoch: string, companyId?: string) =>
    Effect.gen(function* () {
      const allowed = yield* Effect.sync(() =>
        companyProjectIds(process.env.TURNLESS_EXPERIMENT_ROOT, companyId),
      );
      const now = yield* DateTime.now;
      const active = yield* query.getShellSnapshot();
      const archived = yield* query.getArchivedShellSnapshot();
      const activeIds = new Set(active.threads.map((thread) => thread.id));
      const threads = [
        ...active.threads,
        ...archived.threads.filter(
          (thread) => thread.archivedAt !== null && !activeIds.has(thread.id),
        ),
      ];
      const shared: StoreWideReads = new WeakMap();
      const boardRead = yield* board.humanRead((projectId, store) => {
        if (allowed && !allowed.has(projectId)) return undefined;
        const readSafely = <A>(read: () => A): { value?: A; cause?: unknown } => {
          try {
            return { value: read() };
          } catch (cause) {
            return { cause };
          }
        };
        return {
          facts: readSafely(() =>
            readBoardFacts(store, projectId, threads, DateTime.toEpochMillis(now), shared),
          ),
          integrations: readSafely(() => listIntegrations(store, { projectId })),
          schedules: readSafely(() => activeScheduleRuns(store, projectId)),
          ...(epoch === NOTIFIER_EPOCH && !companyId ? { mentions: readSafely(() => humanMeetingMentions(store, projectId)) } : {}),
        };
      });
      if (epoch === NOTIFIER_EPOCH && !companyId) {
        notifierMentions = boardRead.projects.flatMap(project =>
          (project.value?.mentions?.value ?? []).map(item => ({ ...item, title: maskSecrets(item.title), author: maskSecrets(item.author) })),
        );
      }
      const members = boardRead.projects.flatMap(
        (project) => project.value?.facts.value?.members ?? [],
      );
      const currentSettings = Option.isSome(serverSettings)
        ? yield* serverSettings.value.getSettings.pipe(Effect.option)
        : Option.none();
      const permissions = agentPermissionsForSnapshot(
        members,
        Option.getOrUndefined(currentSettings),
        Option.getOrUndefined(config)?.actasCustody,
      );
      const status = yield* deliveryStatus;
      // With more than one Board, each Inbox item says which side it is from.
      const sides = boardSides(
        process.env.TURNLESS_EXPERIMENT_ROOT,
        boardRead.projects.flatMap((project) =>
          project.database !== undefined && (!allowed || allowed.has(project.projectId))
            ? [{ projectId: project.projectId, title: project.title, database: project.database }]
            : [],
        ),
      );
      const visibleThreadIds = new Set(
        threads.filter((t) => !allowed || allowed.has(t.projectId)).map((t) => t.id as string),
      );
      const visibleProblems = status.problems.filter(
        (p) => !p.incident || visibleThreadIds.has(p.incident.threadId),
      );
      const scopedStatus = allowed
        ? {
            ...status,
            problems: visibleProblems,
            state:
              status.state === "problem" && !visibleProblems.some((p) => !p.informational)
                ? status.heartbeat
                  ? ("delivering" as const)
                  : ("off" as const)
                : status.state,
          }
        : status;
      return maskHumanSnapshot(
        buildHumanSnapshot({
          epoch,
          capturedAt: DateTime.formatIso(now),
          threads: allowed ? threads.filter((thread) => allowed.has(thread.projectId)) : threads,
          deliveryStatus: scopedStatus,
          integrations: boardRead.projects.flatMap(
            (project) => project.value?.integrations.value ?? [],
          ),
          schedules: boardRead.projects
            .flatMap((project) => project.value?.schedules.value ?? [])
            .toSorted((a, b) => a.nextAt.localeCompare(b.nextAt))
            .map((run) => ({ owner: run.owner, title: run.title, nextAt: run.nextAt })),
          permissions,
          ...(Option.isSome(backgroundLiveness)
            ? { runningAgents: backgroundLiveness.value.getThreadRunningAgents }
            : {}),
          projects: boardRead.projects
            .filter((project) => !allowed || allowed.has(project.projectId))
            .map((project) => {
              const facts = project.value?.facts;
              const side = sides.get(project.projectId);
              return facts?.value !== undefined
                ? {
                    projectId: project.projectId,
                    name: project.title,
                    ...(side ? { side } : {}),
                    facts: facts.value,
                  }
                : {
                    projectId: project.projectId,
                    name: project.title,
                    ...(side ? { side } : {}),
                    unavailable:
                      (facts?.cause ?? project.cause) instanceof BoardFactsUnavailable
                        ? ((facts?.cause ?? project.cause) as BoardFactsUnavailable).message
                        : "This project's Board couldn't be read.",
                  };
            }),
        }),
      );
    }).pipe(
      Effect.catchTag("BoardViewFailure", (error) =>
        Effect.succeed(
          unavailable(
            epoch,
            error.reason === "not_configured"
              ? "Turnless isn't set up for this environment."
              : "Turnless's project list couldn't be read.",
          ),
        ),
      ),
      Effect.catchCause(() =>
        Effect.succeed(unavailable(epoch, "Team and Inbox couldn't be read. Try again shortly.")),
      ),
    );

  const events = (input: {
    readonly epoch: string;
    readonly resets: Stream.Stream<void>;
    readonly view?: "summary";
    readonly companyId?: string;
  }) => {
    const epoch = input.companyId ? `${input.epoch}:${input.companyId}` : input.epoch;
    const changed: Stream.Stream<TurnlessHumanEvent> = Stream.tick(HUMAN_EVENTS_INTERVAL).pipe(
      Stream.mapEffect(() => snapshot(input.epoch, input.view, input.companyId)),
      Stream.map((result) =>
        result.status === "ready" ? result.revision : `unavailable:${result.reason}`,
      ),
      Stream.changes,
      Stream.map((revision) => ({ kind: "changed" as const, epoch, revision })),
    );
    const reset: Stream.Stream<TurnlessHumanEvent> = input.resets.pipe(
      Stream.take(1),
      Stream.map(() => ({ kind: "context-reset" as const, epoch })),
    );
    return Stream.merge(changed, reset).pipe(
      Stream.takeUntil((event) => event.kind === "context-reset"),
    );
  };

  const answerKey = (mutationId: string) => `inbox-answer:${mutationId}`;
  const answer = (input: TurnlessHumanAnswerInput) =>
    Effect.gen(function* () {
      const fallback = yield* board.humanReadProject(input.projectId, (store) =>
        workflowFallbackContext(store, input.taskId, input.answer),
      );
      const now = yield* Clock.currentTimeMillis;
      const verified = fallback
        ? yield* Effect.promise(async () => {
            try {
              const github = await workflowGitHub(fallback.state.workflow.github);
              const facts = await github.discover(fallback.state, now);
              const pull = facts.pulls.find((row) => row.number === fallback.state.pull?.number);
              if (pull && (pull.head !== fallback.state.head || pull.mergedAt)) return undefined;
              return facts.readable ? undefined : fallback.state.eventId;
            } catch {
              return fallback.state.eventId;
            }
          })
        : undefined;
      return yield* board.humanWrite(input.projectId, (store) =>
        answerHumanTask(
          store,
          input.projectId,
          {
            id: input.taskId,
            key: answerKey(input.mutationId),
            expectedVersion: input.expectedVersion,
            questionId: input.questionId,
            // One-tap answers arrive as fixed phrases; the recommendation they stand for
            // is read here, unmasked, so masking stays display-only.
            answer: expandFixedAnswer(input.answer, storedRecommendation(store, input.taskId)),
          },
          verified,
        ),
      );
    }).pipe(
      Effect.as({
        mutationId: input.mutationId,
        status: "resolved" as const,
        explanation: "Answered. The agent picks it up now.",
      }),
      Effect.catch((error) => {
        const cause = (error as { cause?: unknown }).cause;
        const message = cause instanceof Error ? cause.message : "";
        return Effect.succeed({
          mutationId: input.mutationId,
          status: "rejected" as const,
          explanation: /no longer waiting|version conflict/.test(message)
            ? "This was already answered or changed. Refresh to see where it stands."
            : message || "The answer couldn't be saved.",
        });
      }),
    );
  type FixRecord = {
    signature: string;
    incidentId: string;
    result: TurnlessHumanReceipt;
    confirmed: boolean;
  };
  const readFix = (store: BoardStore, mutationId: string): FixRecord | undefined => {
    if (
      !store.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_human_fix_receipts'")
        .get()
    )
      return undefined;
    const row = store.db
      .prepare("SELECT record FROM turnless_human_fix_receipts WHERE id=?")
      .get(mutationId) as { record: string } | undefined;
    return row ? (JSON.parse(row.record) as FixRecord) : undefined;
  };
  const saveFix = (store: BoardStore, mutationId: string, record: FixRecord) => {
    store.db.exec(
      "CREATE TABLE IF NOT EXISTS turnless_human_fix_receipts (id TEXT PRIMARY KEY, record TEXT NOT NULL)",
    );
    store.db
      .prepare("INSERT OR REPLACE INTO turnless_human_fix_receipts VALUES (?,?)")
      .run(mutationId, JSON.stringify(record));
  };
  const confirmedReceipt = (
    record: FixRecord,
    status: InboxDeliveryStatus,
  ): TurnlessHumanReceipt =>
    !record.confirmed
      ? {
          ...record.result,
          status: "unknown",
          explanation:
            "The fix may have started before the connection stopped. Check the agent before trying again.",
        }
      : record.result.status === "accepted" &&
          status.heartbeat > 0 &&
          !status.problems.some((p) => p.incident?.id === record.incidentId)
        ? { ...record.result, status: "resolved" }
        : record.result;
  const encodeFixInput = Schema.encodeEffect(Schema.fromJsonString(TurnlessHumanFixInput));
  // A reply lands once per mutation ID: a retry gets the same receipt, a reused ID with
  // other content is refused by sendMessage's stable-ID check.
  const reply = (input: TurnlessHumanReplyInput) =>
    board
      .humanWrite(input.projectId, (store) =>
        replyAsHuman(store, input.projectId, {
          mutationId: input.mutationId,
          parentId: input.parentId,
          body: input.body,
        }),
      )
      .pipe(
        Effect.as({
          mutationId: input.mutationId,
          status: "accepted" as const,
          explanation: "Sent. Your reply is on its way to the agent.",
        }),
        Effect.catch((error) => {
          const cause = (error as { cause?: unknown }).cause;
          const message = cause instanceof Error ? cause.message : "";
          return Effect.succeed({
            mutationId: input.mutationId,
            status: "rejected" as const,
            explanation: message || "The reply couldn't be sent.",
          });
        }),
      );
  const meetingList = (input: TurnlessMeetingListInput) =>
    Effect.gen(function* () {
      const { database, boards } = yield* databaseOf(input.projectId);
      const shared = yield* Cache.get(meetingReads, database);
      const link = yield* Effect.sync(() => {
        try {
          const root = process.env.TURNLESS_EXPERIMENT_ROOT;
          return root
            ? meetingLinkForBoard(root, input.projectId, boards, shared.threads)
            : undefined;
        } catch {
          return undefined;
        }
      });
      const options = shared.members.map((member) => ({
        id: member.id,
        title: maskSecrets(member.title),
        role: member.role,
      }));
      if (link) {
        options.push({ id: link.alias, title: maskSecrets(link.title), role: "Meeting link" });
      }
      const project = {
        meetings: shared.rooms.filter((room) => room.project_id === input.projectId),
        options,
      };
      const result = yield* Schema.decodeUnknownEffect(TurnlessMeetingListResult)({
        status: "ready",
        ...project,
      });
      return result.status === "ready"
        ? {
            ...result,
            meetings: result.meetings.map((room) => ({
              ...room,
              title: maskSecrets(room.title),
              last: room.last
                ? {
                    ...room.last,
                    body: maskSecrets(room.last.body),
                    author_name: maskSecrets(room.last.author_name),
                  }
                : null,
            })),
          }
        : result;
    }).pipe(
      Effect.orElseSucceed(() => ({
        status: "unavailable" as const,
        reason: "Meetings are unavailable.",
      })),
    );
  const meetingTranscript = (input: TurnlessMeetingTranscriptInput) =>
    humanWrite(input.projectId, (store) =>
      humanMeetingTranscript(store, input.projectId, input.meeting),
    ).pipe(
      Effect.map((view) => {
        try {
          const result = Schema.decodeUnknownSync(TurnlessMeetingTranscriptResult)({
            status: "ready",
            ...(view as object),
          });
          return result.status === "ready"
            ? {
                ...result,
                meeting: { ...result.meeting, title: maskSecrets(result.meeting.title) },
                members: result.members.map((member) => ({
                  ...member,
                  display_name: maskSecrets(member.display_name),
                })),
                lines: result.lines.map((line) => ({
                  ...line,
                  body: maskSecrets(line.body),
                  author_name: maskSecrets(line.author_name),
                })),
              }
            : result;
        } catch {
          return { status: "unavailable" as const, reason: "This meeting is unavailable." };
        }
      }),
      Effect.orElseSucceed(() => ({
        status: "unavailable" as const,
        reason: "This meeting is unavailable.",
      })),
    );
  const issueList = (input: TurnlessIssueListInput) =>
    databaseOf(input.projectId)
      .pipe(
        Effect.flatMap(({ database }) =>
          Cache.get(
            issueReads,
            [database, input.state ?? "open", input.search?.trim() ?? ""].join("\u0000"),
          ),
        ),
      )
      .pipe(
        Effect.flatMap((view) =>
          Schema.decodeUnknownEffect(TurnlessIssueListResult)({
            status: "ready",
            ...(view as object),
          }),
        ),
        Effect.map((result) =>
          result.status === "ready"
            ? {
                ...result,
                issues: result.issues.map((issue) => ({
                  ...issue,
                  title: maskSecrets(issue.title),
                  ownerName: maskOptional(issue.ownerName),
                  openerName: maskSecrets(issue.openerName),
                  ...maskIssueWorkflow(issue),
                })),
                ...(result.outcomes === undefined
                  ? {}
                  : { outcomes: result.outcomes.map(maskOutcome) }),
              }
            : result,
        ),
        Effect.orElseSucceed(() => ({
          status: "unavailable" as const,
          reason: "Issues are unavailable.",
        })),
      );
  const issueRead = (input: TurnlessIssueReadInput) =>
    board
      .humanReadProject(input.projectId, (store) => humanIssueRead(store, input.issue))
      .pipe(
        Effect.flatMap((view) =>
          Schema.decodeUnknownEffect(TurnlessIssueReadResult)({ status: "ready", issue: view }),
        ),
        Effect.map((result) =>
          result.status === "ready"
            ? {
                ...result,
                issue: {
                  ...result.issue,
                  title: maskSecrets(result.issue.title),
                  body: maskSecrets(result.issue.body),
                  ownerName: maskOptional(result.issue.ownerName),
                  openerName: maskSecrets(result.issue.openerName),
                  events: result.issue.events.map((event) => ({
                    ...event,
                    body: maskSecrets(event.body),
                    actorName: maskSecrets(event.actorName),
                  })),
                  ...maskItem(result.issue),
                  ...maskIssueWorkflow(result.issue),
                  ...(result.issue.steps === undefined
                    ? {}
                    : {
                        steps: result.issue.steps.map((step) => ({
                          ...step,
                          name: maskSecrets(step.name),
                          waitsOn: maskSecrets(step.waitsOn),
                          movesWhen: maskSecrets(step.movesWhen),
                        })),
                      }),
                },
              }
            : result,
        ),
        Effect.orElseSucceed(() => ({
          status: "unavailable" as const,
          reason: "This issue is unavailable.",
        })),
      );
  const meetingMentions = Effect.sync(() => notifierMentions);
  const meetingMutate = (input: TurnlessMeetingMutationInput) =>
    Effect.gen(function* () {
      if (input.action === "start") {
        const snapshot = yield* query.getShellSnapshot();
        const boards = yield* board.listProjects();
        const database = boards.find((b) => b.projectId === input.projectId)?.database;
        if (!database)
          return {
            mutationId: input.mutationId,
            status: "rejected" as const,
            explanation: "This project is unavailable.",
          };
        const attachedProjectIds = new Set(
          boards.filter((b) => b.database === database).map((b) => b.projectId),
        );
        const root = process.env.TURNLESS_EXPERIMENT_ROOT;
        const meetingLink = yield* Effect.sync(() => {
          try {
            return root
              ? meetingLinkForBoard(root, input.projectId, boards, snapshot.threads)
              : undefined;
          } catch {
            return undefined;
          }
        });
        const meeting = yield* humanWrite(input.projectId, (store) => {
          installWorkSchema(store);
          return humanMeetingStart(store, input.projectId, input, {
            rosterThreads: snapshot.threads,
            attachedProjectIds,
            ...(meetingLink ? { meetingLink } : {}),
            ...(root ? { companyRoot: companyBasicsRoot(root, input.projectId) } : {}),
          }) as { id: string };
        });
        return {
          mutationId: input.mutationId,
          status: "accepted" as const,
          explanation: "Meeting started.",
          meetingId: meeting.id,
        };
      }
      const result = yield* humanWrite(input.projectId, (store) => {
        if (input.action === "say") return humanMeetingSay(store, input.projectId, input);
        if (input.action === "close")
          return humanMeetingClose(store, input.projectId, input.meeting);
        return humanMeetingDecision(store, input.projectId, input.meeting, input.line);
      });
      return {
        mutationId: input.mutationId,
        status: "accepted" as const,
        explanation:
          input.action === "decision"
            ? "Decision recorded."
            : input.action === "close"
              ? "Meeting closed."
              : "Sent.",
        ...(input.action === "decision" ? { decisionId: result as string } : {}),
      };
    }).pipe(
      Effect.catch(() =>
        Effect.succeed({
          mutationId: input.mutationId,
          status: "rejected" as const,
          explanation: "The meeting action could not be completed.",
        }),
      ),
    );
  const team = (input: TurnlessHumanTeamInput) =>
    Effect.gen(function* () {
      const active = yield* query.getShellSnapshot();
      const archived = yield* query.getArchivedShellSnapshot();
      const threads = [
        ...active.threads,
        ...archived.threads.filter((t) => !active.threads.some((a) => a.id === t.id)),
      ];
      const thread = threads.find((t) => t.id === input.threadId);
      if (!thread)
        return {
          mutationId: input.mutationId,
          status: "rejected" as const,
          explanation: "That chat no longer exists.",
        };
      yield* humanWrite(thread.projectId, (store) =>
        setHumanTeamMembership(store, threads as never, input),
      );
      if (sql)
        yield* settleRosterKind(
          sql,
          thread.id,
          boardSeatFacts(process.env.TURNLESS_EXPERIMENT_ROOT, thread.id),
        ).pipe(Effect.mapError(() => new BoardViewFailure({ reason: "invalid_configuration" })));
      return {
        mutationId: input.mutationId,
        status: "accepted" as const,
        explanation: input.onTeam ? "On the team." : "Off the team.",
      };
    }).pipe(
      Effect.catch((error) => {
        const cause = (error as { cause?: unknown }).cause;
        const message = cause instanceof Error ? cause.message : "";
        return Effect.succeed({
          mutationId: input.mutationId,
          status: "rejected" as const,
          explanation:
            (error as { reason?: string }).reason === "not_configured"
              ? "This chat's project has no team yet."
              : message || "The team couldn't be changed.",
        });
      }),
    );
  const fix = (input: TurnlessHumanFixInput) =>
    Effect.gen(function* () {
      const signature = yield* encodeFixInput(input);
      const previous = yield* humanWrite(input.projectId, (store) =>
        readFix(store, input.mutationId),
      );
      if (previous)
        return previous.signature === signature
          ? confirmedReceipt(previous, yield* deliveryStatus)
          : {
              mutationId: input.mutationId,
              status: "rejected" as const,
              explanation: "This action ID was already used for another fix.",
            };
      const current = yield* full("fix");
      const incident =
        current.status === "ready"
          ? current.inbox.find(
              (item) =>
                item.kind === "problem" &&
                item.id === input.incidentId &&
                item.projectId === input.projectId,
            )
          : undefined;
      if (
        !incident ||
        incident.kind !== "problem" ||
        incident.fingerprint !== input.fingerprint ||
        incident.recovery?.kind !== "action" ||
        incident.recovery.id !== input.actionId ||
        Option.isNone(startup)
      )
        return {
          mutationId: input.mutationId,
          status: "rejected" as const,
          explanation: "This problem changed or recovered. Refresh before fixing it.",
        };
      const record: FixRecord = {
        signature,
        incidentId: input.incidentId,
        confirmed: false,
        result: {
          mutationId: input.mutationId,
          status: "accepted",
          explanation: "Fixing this agent’s session.",
        },
      };
      const claimed = yield* humanWrite(input.projectId, (store) => {
        if (readFix(store, input.mutationId)) return false;
        saveFix(store, input.mutationId, record);
        return true;
      });
      if (!claimed)
        return {
          mutationId: input.mutationId,
          status: "unknown" as const,
          explanation: "This fix is already being checked.",
        };
      const outcome = yield* startup.value.fixDelivery(input.actionId);
      record.confirmed = true;
      record.result = {
        mutationId: input.mutationId,
        status: outcome.fixed ? "accepted" : "rejected",
        explanation: outcome.message,
      };
      record.result = confirmedReceipt(record, yield* deliveryStatus);
      yield* humanWrite(input.projectId, (store) => saveFix(store, input.mutationId, record));
      return record.result;
    }).pipe(
      Effect.catchCause(() =>
        Effect.succeed({
          mutationId: input.mutationId,
          status: "unknown" as const,
          explanation: "Could not confirm the fix. Check the agent before trying again.",
        }),
      ),
    );
  const receipt = (mutationId: string) =>
    Effect.gen(function* () {
      const read = yield* board.humanRead(
        (_projectId, store) =>
          readFix(store, mutationId) ??
          (store.db
            .prepare("SELECT 1 FROM turnless_task_receipts WHERE actor='human:desktop' AND key=?")
            .get(answerKey(mutationId))
            ? true
            : undefined),
      );
      const record = read.projects.map((p) => p.value).find((value) => value && value !== true);
      if (record && record !== true) return confirmedReceipt(record, yield* deliveryStatus);
      return read.projects.some((p) => p.value === true)
        ? { mutationId, status: "resolved" as const, explanation: "Answered." }
        : {
            mutationId,
            status: "rejected" as const,
            explanation: "This action wasn't recorded. You can try again.",
          };
    }).pipe(
      Effect.orElseSucceed(() => ({
        mutationId,
        status: "unknown" as const,
        explanation: "Couldn't check whether this action was saved.",
      })),
    );

  // Projects can share one Board file; read each file once.
  const eachBoard = <A>(use: (store: BoardStore, projectId: string) => A, companyId?: string) =>
    Effect.gen(function* () {
      const allowed = yield* Effect.sync(() =>
        companyProjectIds(process.env.TURNLESS_EXPERIMENT_ROOT, companyId),
      );
      const seen = new Set<BoardStore>();
      const read = yield* board.humanRead((projectId, store) => {
        if (allowed && !allowed.has(projectId)) return undefined;
        if (seen.has(store)) return undefined;
        seen.add(store);
        return use(store, projectId);
      });
      return read.projects.flatMap((project) =>
        project.value === undefined ? [] : [project.value as A],
      );
    });

  // Phone polls use fixed cadence and can overlap when a Board read is slow.
  // Share the in-flight summary read only within the same authenticated context,
  // and reuse its result briefly to bound duplicate synchronous SQLite work.
  const summaryCache = yield* Cache.make({
    capacity: 64,
    lookup: (key: string) => {
      const separator = key.indexOf("\u0000");
      const epoch = key.slice(0, separator);
      const companyId = key.slice(separator + 1) || undefined;
      const scopedEpoch = companyId ? `${epoch}:${companyId}` : epoch;
      return full(scopedEpoch, companyId).pipe(Effect.map(summaryOf));
    },
    timeToLive: "500 millis",
  });

  const snapshot = (epoch: string, view?: "summary", companyId?: string) =>
    view === "summary"
      ? Cache.get(summaryCache, `${epoch}\u0000${companyId ?? ""}`)
      : full(companyId ? `${epoch}:${companyId}` : epoch, companyId);

  const memoryDecisions = (includeSuperseded: boolean, companyId?: string) =>
    eachBoard((store) => boardDecisions(store, { includeSuperseded }), companyId).pipe(
      Effect.map((lists) => ({
        decisions: lists
          .flat()
          .map((decision) => ({ ...decision, text: maskSecrets(decision.text) }))
          .toSorted((a, b) => b.decidedAt.localeCompare(a.decidedAt)),
      })),
      Effect.orElseSucceed(() => ({ decisions: [] })),
    );

  // The answered first pick reads as the work chosen, as in the snapshot.
  const maskSections = (sections: MemoryView, pick: string | null): MemoryView => {
    const title = (text: string) => maskSecrets(pick && text === FIRST_NEXT_TITLE ? pick : text);
    return {
      ...sections,
      working: sections.working.map((t) => ({ ...t, title: title(t.title) })),
      waiting: sections.waiting.map((t) => ({ ...t, title: title(t.title) })),
      queued: sections.queued.map((t) => ({ ...t, title: title(t.title) })),
      handed: sections.handed.map((t) => ({ ...t, title: title(t.title) })),
      finished: sections.finished.map((t) => ({
        ...t,
        title: title(t.title),
        result: maskSecrets(t.result),
      })),
      answers: sections.answers.map((a) => ({
        ...a,
        title: maskSecrets(a.title),
        answer: maskSecrets(a.answer),
      })),
      decisions: sections.decisions.map((d) => ({ ...d, text: maskSecrets(d.text) })),
    };
  };

  const memoryAgent = (input: { readonly threadId: string; readonly projectId: string }) =>
    board
      .humanRead((projectId, store) =>
        projectId === input.projectId
          ? {
              text: whereYouAre(store, {
                actor: input.threadId,
                nativeThreadId: input.threadId,
                projectId,
              }),
              sections: memoryView(store, {
                actor: input.threadId,
                nativeThreadId: input.threadId,
                projectId,
              }),
              pick: firstPickTitle(store),
            }
          : undefined,
      )
      .pipe(
        Effect.map(({ projects }) => {
          const view = projects.find((project) => project.value !== undefined)?.value;
          return {
            threadId: input.threadId,
            text: maskSecrets(view?.text ?? ""),
            ...(view ? { sections: maskSections(view.sections, view.pick) } : {}),
          };
        }),
        Effect.orElseSucceed(() => ({ threadId: input.threadId, text: "" })),
      );

  const memorySearch = (
    query: string,
    companyId?: string,
    kind?: TurnlessMemorySearchResult["kind"],
  ) =>
    eachBoard((store) => {
      const found = searchBoard(store, kind === undefined ? { query } : { query, kind });
      return {
        ...found,
        pick: firstPickTitle(store),
        results: found.results.map((result) =>
          // Turnless wrote these tasks' bodies for the agent; a person sees the result or nothing.
          result.kind === "task" && FIRST_RUN_TASK_IDS.has(result.id)
            ? withoutBody(result, storedResult(store, result.id))
            : result,
        ),
      };
    }, companyId).pipe(
      Effect.map((reads) => {
        const results = reads
          .flatMap((read) =>
            read.results.map((result) =>
              read.pick && result.kind === "task" && result.id === FIRST_NEXT_TASK_ID
                ? { ...result, title: read.pick }
                : result,
            ),
          )
          .toSorted((a, b) => b.date.localeCompare(a.date));
        const omitted =
          reads.reduce((sum, read) => sum + (read.omitted ?? 0), 0) +
          Math.max(0, results.length - 50);
        return {
          results: results.slice(0, 50).map((result) => ({
            ...result,
            text: maskSecrets(result.text),
            ...(result.title === undefined ? {} : { title: maskSecrets(result.title) }),
            ...(result.snippet === undefined ? {} : { snippet: maskSecrets(result.snippet) }),
          })),
          ...(omitted > 0 ? { omitted } : {}),
        };
      }),
      Effect.orElseSucceed(() => ({ results: [] })),
    );

  return TurnlessHumanService.of({
    snapshot,
    events,
    answer,
    reply,
    meetingList,
    meetingTranscript,
    meetingMutate,
    meetingMentions,
    issueList,
    issueRead,
    team,
    fix,
    receipt,
    memoryDecisions,
    memoryAgent,
    memorySearch,
  });
});

export const layer = Layer.effect(TurnlessHumanService, make);
