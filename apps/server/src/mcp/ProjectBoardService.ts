import { backfillLooks } from "../../../../turnless/modules/coordination/looks.mjs";
import { isAgentRunThreadId } from "./agentRunSeats.ts";
import { installWorkSchema } from "../../../../turnless/modules/coordination/work-schema.mjs";
import { createHash } from "node:crypto";
import { RosterAdministratorsConfig } from "./RosterAdministratorConfiguration.ts";
import { type OrchestrationThreadShell, type ProjectId, ThreadId } from "@t3tools/contracts";
import { openExistingBoardStore, type BoardStore } from "@turnless/board-engine";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { bindOwnerTurn } from "../../../../turnless/modules/coordination/delivery.mjs";

import { boardSeatFacts, settleRosterKind } from "../board/ConversationKind.ts";
import {
  listProjectBoards,
  resolveProjectBoardCatalog,
  resolveProjectBoardDatabase,
} from "../board/BoardViewService.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  bindTaskMembers,
  expandTaskDisposition,
  ownerDisposeKey,
  readTask,
} from "../../../../turnless/modules/coordination/tasks.mjs";
import {
  taskLawTransition,
  taskLawAuthority,
  type TaskLawRole,
  type TaskLawState,
  type TaskLawCommand,
} from "../../../../turnless/modules/coordination/task-law-policy.mjs";
import {
  memberAliases,
  readRoster,
  type RosterPrincipal,
} from "../../../../turnless/modules/coordination/roster.mjs";
import { resolveTaskProject } from "../../../../turnless/modules/coordination/task-scope.mjs";
import {
  executeCommand,
  type TurnlessCommand,
} from "../../../../turnless/modules/coordination/commands.mjs";
import { announce } from "../../../../turnless/modules/coordination/announcements.mjs";
import {
  companyBasicsText,
  companyRules,
  type Decision,
} from "../../../../turnless/modules/coordination/records.mjs";
import {
  NOTES_KEEP_SMALL,
  NOTES_MAX_BYTES,
  NOTES_SCRATCHPAD_BYTES,
  addNote,
  listNotesVersions,
  notesBytes,
  readNotes,
  removeNote,
  restoreNotes,
  writeNotes,
} from "../../../../turnless/modules/coordination/notes.mjs";
import {
  COMPANY_INTRO_MAX_CHARS,
  COMPANY_MAX_CHARS,
  readCompany,
  writeCompany,
} from "../../../../turnless/modules/coordination/company.mjs";
import { threadSearch, type ThreadSearchRequest } from "./toolkits/board/threadSearch.ts";
import { ImagePurgeUnavailable, runImagePurge, type ImagePurgeRunInput } from "../turnless/imagePurgeRun.ts";
import { ImagePurgeRefused } from "../turnless/imagePurgeStore.ts";
import { historyTreeCommand, type HistoryTreeRequest } from "../turnless/historyTree.ts";
import { readCompanyServiceSeats } from "../../../../turnless/modules/company-seat-settings.mjs";
import { companyBasicsRoot, companyNameFor } from "../board/CompanyDirectory.ts";
import { skillRepoPath, withSkillTransaction } from "../../../../turnless/modules/coordination/skills.mjs";
import { writeTaskScratchManifest } from "../coordination/TaskScratchManifest.ts";
import { sendLinkedMessage } from "../../../../turnless/modules/coordination/messages.mjs";
import {
  BOARDS_LINK,
  type BoardSeat,
  MESSAGE_LINK_FILE,
  MessageLinkConfig,
  crossBoardRoute,
  linkStandIn,
  seatStandIn,
} from "./MessageLink.ts";

export type CompanyRequest =
  | { readonly command: "company.read" }
  | {
      readonly command: "company.write";
      readonly text: string;
      readonly announce?: boolean | string;
    };

export type AdminsRequest =
  | { readonly command: "admins" }
  | {
      readonly command: "admins.set";
      readonly key: string;
      readonly threadId: string;
      readonly admin: boolean;
    };

export type NotesRequest =
  | { readonly command: "notes.read"; readonly threadId?: ThreadId }
  | { readonly command: "notes.write"; readonly text: string }
  | { readonly command: "notes.add"; readonly line: string }
  | { readonly command: "notes.remove"; readonly match: string }
  | { readonly command: "notes.history"; readonly threadId?: ThreadId }
  | { readonly command: "notes.restore"; readonly version: string; readonly threadId?: ThreadId };

export const ProjectBoardStatus = Schema.Literals(["open", "in_progress", "blocked", "done"]);
export type ProjectBoardStatus = typeof ProjectBoardStatus.Type;

const isImagePurgeRefused = Schema.is(ImagePurgeRefused);
const isImagePurgeUnavailable = Schema.is(ImagePurgeUnavailable);

export const ProjectBoardFailureCode = Schema.Literals([
  "board_unavailable",
  "source_unavailable",
  "cross_project",
  "message_not_found",
  "permission_denied",
  "identity_ambiguous",
  "idempotency_conflict",
  "work_conflict",
  "query_failed",
  "storage_failed",
]);

export class ProjectBoardFailure extends Schema.TaggedErrorClass<ProjectBoardFailure>()(
  "ProjectBoardFailure",
  {
    code: ProjectBoardFailureCode,
    detail: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const isProjectBoardFailure = Schema.is(ProjectBoardFailure);

/**
 * Deployment configuration beside the installed Board mapping. It names the
 * native thread IDs allowed to change the roster, hire/archive agents and
 * resolve stale task claims through the guarded native administrator route.
 * Absent means nobody; agents cannot edit it through any tool.
 */
export const ROSTER_ADMINISTRATORS_FILE = "roster-administrators.json";

// These caches describe committed initialization only. A refused command rolls
// initialization back with its other writes and must not poison the next open.
const schemaInstalled = new Set<string>();
const looksBackfilled = new Set<string>();
const encodeRosterAdministrators = Schema.encodeSync(
  Schema.fromJsonString(RosterAdministratorsConfig),
);
const decodeRosterAdministrators = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RosterAdministratorsConfig),
);
const decodeMessageLink = Schema.decodeUnknownEffect(Schema.fromJsonString(MessageLinkConfig));
/**
 * `<data root>/company/issues.json` names the seat that leads issues:
 * {"lead":"<native thread id>"} for every Board, optionally with a lead of its
 * own per Board: {"lead":"<default>","boards":{"<project id>":"<thread id>"}}.
 * A Board uses its own entry (keyed by any project attached to it), else the
 * default; that seat must be on the Board. With no setting there is no lead.
 * Like the roster administrators file, it must be a private regular file.
 */
const ISSUES_CONFIG_FILE = ["company", "issues.json"] as const;
const decodeIssuesConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      lead: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\S+$/))),
      boards: Schema.optionalKey(
        Schema.Record(Schema.String, Schema.String.check(Schema.isPattern(/^\S+$/))),
      ),
    }),
  ),
);

export interface IssuesConfig {
  readonly lead?: string;
  readonly boards?: Readonly<Record<string, string>>;
}

/**
 * What a roster step asking for the issues config gets: the parsed company/issues.json
 * (undefined when there is none), or "unreadable" when it is invalid or not a private
 * regular file. The step decides what an unreadable config means for it.
 */
export type RosterIssuesConfig = IssuesConfig | undefined | "unreadable";

/**
 * The lead this Board's issue commands use: its own entry (`entry` names the key
 * that matched), else the default.
 */
export const issueLeadForBoard = (
  config: IssuesConfig | undefined,
  projectId: string,
  attachedProjectIds: Iterable<string>,
): { readonly lead: string | undefined; readonly entry?: string } => {
  const own = config?.boards ?? {};
  for (const id of [projectId, ...attachedProjectIds]) {
    if (Object.hasOwn(own, id)) return { lead: own[id], entry: id };
  }
  return { lead: config?.lead };
};

export interface ProjectBoardScope {
  readonly projectId: ProjectId;
  readonly invokingThreadId: ThreadId;
  readonly threads: ReadonlyArray<OrchestrationThreadShell>;
  readonly workspaceRoot?: string | null;
  /** Server-only setup exception for a new thread's own roster entry and initial company data. */
  readonly setupMember?: ThreadId;
  /** Set when an agent run is calling: invokingThreadId is then the character it acts as. */
  readonly agentRunThreadId?: string;
}

interface ResolvedProjectBoardScope extends ProjectBoardScope {
  readonly attachedProjectIds: ReadonlySet<ProjectId>;
  readonly workspaceRoot: string | null;
}

interface RecipientRow {
  readonly id: string;
  readonly routeId: string;
}

interface Membership {
  readonly invokingMemberId: string;
  readonly nativeToMember: ReadonlyMap<ThreadId, string>;
  readonly memberToNative: ReadonlyMap<string, ThreadId>;
  readonly members: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly title: string;
    readonly projectId: ProjectId;
  }>;
}

const importedCodexPrefix = "import:codex:";

function failure(
  code: typeof ProjectBoardFailureCode.Type,
  detail: string,
  cause?: unknown,
): ProjectBoardFailure {
  return new ProjectBoardFailure({ code, detail, ...(cause === undefined ? {} : { cause }) });
}

function membershipFor(
  store: BoardStore,
  scope: ResolvedProjectBoardScope,
  register = true,
): Membership {
  const existing = new Map(
    store.db
      .prepare<RecipientRow>('SELECT id,route_id AS "routeId" FROM recipients ORDER BY id')
      .all()
      .map((row) => [row.id, row] as const),
  );
  const activeRoster = new Set(
    readRoster(store, scope.projectId, scope.threads, scope.attachedProjectIds).members.map(
      (m) => m.id,
    ),
  );
  let invokingMemberId: string | undefined;
  const nativeToMember = new Map<ThreadId, string>();
  const memberToNative = new Map<string, ThreadId>();
  const registrations: Array<{
    readonly id: string;
    readonly title: string;
    readonly routeId: string;
  }> = [];
  const members: Array<{
    readonly threadId: ThreadId;
    readonly title: string;
    readonly projectId: ProjectId;
  }> = [];

  for (const thread of scope.threads) {
    if (!scope.attachedProjectIds.has(thread.projectId) || thread.archivedAt !== null) {
      continue;
    }
    const targetable = activeRoster.has(thread.id);
    if (!targetable && thread.id !== scope.invokingThreadId) continue;
    const retainedBinding = store.db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_task_members'")
      .get()
      ? store.db
          .prepare<{ actor: string }>(
            "SELECT actor FROM turnless_task_members WHERE project_id=? AND native_thread_id=?",
          )
          .get(thread.projectId, thread.id)
      : undefined;
    const candidateIds: string[] = [
      ...new Set([
        ...(retainedBinding ? [retainedBinding.actor] : []),
        thread.id,
        ...memberAliases(store, thread.projectId, thread.id),
      ]),
    ];
    if (thread.id.startsWith(importedCodexPrefix)) {
      const originalId = thread.id.slice(importedCodexPrefix.length);
      if (originalId !== "") candidateIds.push(ThreadId.make(originalId));
    }
    const matches = [...new Set(candidateIds)].filter((id) => existing.has(id));
    if (matches.length > 1) {
      throw failure(
        "identity_ambiguous",
        `T3 thread '${thread.id}' matches more than one existing Board identity.`,
      );
    }
    const memberId = matches[0] ?? thread.id;
    const matched = existing.get(memberId);
    if (matched !== undefined && matched.routeId !== matched.id) {
      throw failure(
        "identity_ambiguous",
        `T3 thread '${thread.id}' matches a routed child Board identity.`,
      );
    }
    if (memberToNative.has(memberId)) {
      throw failure(
        "identity_ambiguous",
        `Multiple active T3 threads resolve to Board identity '${memberId}'.`,
      );
    }
    if (thread.id === scope.invokingThreadId) invokingMemberId = memberId;
    registrations.push({ id: memberId, title: thread.title, routeId: memberId });
    if (!targetable) continue;
    nativeToMember.set(thread.id, memberId);
    memberToNative.set(memberId, thread.id);
    members.push({ threadId: thread.id, title: thread.title, projectId: thread.projectId });
  }

  for (const member of members) {
    for (const alias of [
      member.threadId,
      ...memberAliases(store, member.projectId, member.threadId),
    ]) {
      const prior = memberToNative.get(alias);
      if (prior !== undefined && prior !== member.threadId)
        throw failure("identity_ambiguous", "Roster alias matches multiple native members.");
      memberToNative.set(alias, member.threadId);
    }
  }

  if (invokingMemberId === undefined) {
    throw failure("source_unavailable", "The invoking T3 thread is no longer in this project.");
  }
  if (register) store.register(registrations);
  return {
    invokingMemberId,
    nativeToMember,
    memberToNative,
    members: members.toSorted((left, right) => left.title.localeCompare(right.title)),
  };
}

function mapRecipient(membership: Membership, threadId: ThreadId): string {
  const memberId = membership.nativeToMember.get(
    membership.memberToNative.get(threadId) ?? threadId,
  );
  if (memberId === undefined) {
    throw failure(
      "cross_project",
      `T3 thread '${threadId}' is not an active member of this Board.`,
    );
  }
  return memberId;
}

/**
 * What kind of error an unmapped failure was, without its message (which can hold
 * paths, SQL or Board content): a system error's code, or a code error's
 * type and the function that threw it.
 */
function internalError(cause: unknown): string {
  if (!(cause instanceof Error)) return "";
  const code = "code" in cause && typeof cause.code === "string" ? cause.code : "";
  if (/^[A-Z][A-Z0-9_]{1,63}$/.test(code)) return `system error ${code}`;
  const name = /^[A-Za-z]{1,40}$/.test(cause.name) ? cause.name : "Error";
  // Only the top frame, read after the message so message text can't pose as a frame.
  const stack = cause.stack ?? "";
  const header = `${cause.name}: ${cause.message}`;
  const frames = stack.startsWith(header) ? stack.slice(header.length) : "";
  const site = /^\n\s+at (?:async )?([\w$.]{1,80}) \(/.exec(frames)?.[1];
  return `internal ${name}${site ? ` in ${site}` : ""}; this is a Turnless bug, so report it to your administrator`;
}

export function mapStoreFailure(cause: unknown): ProjectBoardFailure {
  if (isProjectBoardFailure(cause)) return cause;
  const message = cause instanceof Error ? cause.message : "";
  if (
    message === "Only configured roster administrators may change the roster" ||
    message ===
      "Only configured roster administrators and owners may hire, archive or create projects" ||
    message === "Archived roster members cannot administer the roster" ||
    message.startsWith("Agent owners may ")
  )
    return failure("permission_denied", message);
  if (message === "start a one-shot agent inside your own conversation instead")
    return failure("permission_denied", message);
  if (message === "Agent target project is not attached to this Board")
    return failure("cross_project", message);
  if (message === "Agent hiring requires custody migration")
    return failure("board_unavailable", message);
  if (message === "Task project is no longer attached to this Board")
    return failure("cross_project", message);
  if (message.startsWith("Message refused:")) return failure("cross_project", message);
  if (message === "Message recipient 'to' is required")
    return failure("message_not_found", message);
  if (message.startsWith("Agent ")) return failure("work_conflict", message);
  if (message === "Roster version conflict") return failure("work_conflict", message);
  if (
    message.startsWith("Roster ") ||
    message.startsWith("Reports-to ") ||
    message.startsWith("Distinct roster ") ||
    message === "Verified current roster membership required"
  )
    return failure("identity_ambiguous", message);
  if (message === "Unknown or ambiguous board ID") {
    return failure("message_not_found", "No Board message exists with that ID.");
  }
  if (message === "Only author or request owner may change status") {
    return failure("permission_denied", "Only the author or request owner may change status.");
  }
  if (message === "Stable ID conflicts with existing message") {
    return failure(
      "idempotency_conflict",
      "That idempotency key was already used for different Board content.",
    );
  }
  if (message === "Operation key conflicts with prior request") {
    return failure("idempotency_conflict", message);
  }
  if (message === "Only the exact executing task turn may dispose work") {
    return failure("permission_denied", message);
  }
  if (
    new Set([
      "Task version conflict",
      "Team version conflict",
      "Schedule version conflict",
      "Question is no longer waiting",
      "Task is not working",
      "Task is already done",
      "Delegated work is unfinished; verify its result before closing the parent",
      "Assignment needs a new ID; historical messages are not enrolled",
      "Terminal schedule cannot be replayed; create new authorized work",
    ]).has(message)
  )
    return failure("work_conflict", `${message}. Read current state before acting again.`);
  if (
    new Set([
      "Only company administrators can message the team or everyone",
      "Only company administrators can record rules; they are the company basics",
      "Only administrators and owners can record decisions",
      "Only the user can answer this one",
      "Only the assigner or a roster administrator may reassign or cancel this task",
      "Only the assigned owner may dispose work",
      "Not the requested answerer",
      "Only the active parent owner may delegate",
      "Only the team's accountable owner may change it",
      "Only schedule creator or owner may change it",
    ]).has(message)
  )
    return failure("permission_denied", message);
  if (message === "Task lifecycle is not activated for this project") {
    return failure("board_unavailable", message);
  }
  // Only known validation messages pass through. Arbitrary storage/runtime errors
  // can contain paths, SQL, credentials or user content and stay generic.
  if (
    /^(title|body|timezone|owner|key|id|result|nextAction|question|answer|questionId) is required$/.test(
      message,
    ) ||
    new Set([
      "Schedule outside current project",
      "Schedule owner outside current project",
      "Schedule ID required",
      "Schedule timezone must be a valid IANA timezone",
      "Choose one time or one recurring cron expression",
      "Use a five-field cron expression (minimum one minute)",
      "Invalid five-field cron expression",
      "One-time date must be an ISO date-time, with an optional UTC offset",
      "One-time date contains invalid calendar or time components",
      "One-time date contains an invalid UTC offset",
      "One-time local date is ambiguous or nonexistent in the timezone; supply an explicit UTC offset",
      "A new schedule must start in the future",
      "Use active, paused or cancelled",
      "Team ID and title required",
      "Team state must be active or disbanded",
      "Distinct team members required (maximum 64)",
      "Team members must be current Board agents with a role; no access grants",
      "Active team must include its accountable owner",
      "Stable ID required for retries",
      "Unsupported Board command or field",
      "Use done, continuing or waiting",
      "waitForChildren must be boolean",
      "Child wait must be waiting without a question or answerer",
      "No delegated children to wait for",
      "Owner/answerer outside current project",
      "Owner outside current project",
      "Exact owner required",
      "Limit must be 1–100",
      "Invalid page cursor",
      "Search must be text",
    ]).has(message)
  )
    return failure("work_conflict", message);
  // Plain validation errors from the Board modules still say why. Storage and
  // file-system errors (they carry a system code) stay generic.
  const plain =
    cause instanceof Error && cause.name === "Error" && !("code" in cause && cause.code);
  const reason = plain ? message.trim().replace(/\s+/g, " ").slice(0, 300) : internalError(cause);
  return failure(
    "storage_failed",
    reason
      ? `The project Board operation failed: ${reason}`
      : "The project Board operation failed.",
    cause,
  );
}

function activeMembershipSignature(threads: ReadonlyArray<OrchestrationThreadShell>): string {
  // agent.run threads come and go without changing who is on the Board.
  return threads
    .filter(({ id, archivedAt }) => archivedAt === null && !isAgentRunThreadId(id))
    .map(({ id, projectId }) => `${id}\0${projectId}`)
    .toSorted()
    .join("\n");
}

export class ProjectBoardService extends Context.Service<
  ProjectBoardService,
  {
    readonly execute: (
      scope: ProjectBoardScope,
      input: TurnlessCommand,
    ) => Effect.Effect<{ readonly result: unknown }, ProjectBoardFailure>;
    /**
     * Runs one synchronous roster step against the caller's revalidated Board
     * with the authenticated principal and deployment-configured administrators.
     */
    readonly roster: <A>(
      scope: ProjectBoardScope,
      use: (
        store: BoardStore,
        principal: RosterPrincipal & {
          readonly actor: string;
          readonly memberIds: readonly string[];
          /** Only when the step asked for it (`options.issuesConfig`). */
          readonly issuesConfig?: RosterIssuesConfig;
        },
      ) => A,
      targetProjectId?: ProjectId,
      /** Read-only authorization preflight: no schema, registration or backfill writes. */
      options?: { readonly readOnly?: boolean; readonly issuesConfig?: true; readonly skillRepo?: string },
    ) => Effect.Effect<A, ProjectBoardFailure>;
    /**
     * The invoking agent's own durable notes and their last kept versions. Only
     * configured roster administrators may read, list or restore another agent's
     * notes; nobody else writes them.
     */
    readonly notes: (
      scope: ProjectBoardScope,
      input: NotesRequest,
    ) => Effect.Effect<unknown, ProjectBoardFailure>;
    /**
     * The company basics every seat brief opens with. Anyone may read them;
     * only configured roster administrators may replace them.
     */
    /**
     * Roster administrators. Anyone may read them; administrators add or remove
     * active members, never leaving none.
     */
    readonly admins: (
      scope: ProjectBoardScope,
      input: AdminsRequest,
    ) => Effect.Effect<unknown, ProjectBoardFailure>;
    readonly company: (
      scope: ProjectBoardScope,
      input: CompanyRequest,
    ) => Effect.Effect<unknown, ProjectBoardFailure>;
    /** The current company basics text, or "" when none are set or no data root exists. */
    readonly companyText: Effect.Effect<string, ProjectBoardFailure>;
    readonly companyTextFor: (projectId: string) => Effect.Effect<string, ProjectBoardFailure>;
    /**
     * The side of an active character on another Board of the one Board view, or
     * undefined when the thread is not one. thread.rename uses it so administrators
     * can rename characters on every side.
     */
    readonly otherSideOf?: (
      scope: ProjectBoardScope,
      threadId: string,
    ) => Effect.Effect<string | undefined, ProjectBoardFailure>;
    /**
     * The caller's company skills repo: company/skills.json's `repo`, else
     * company/skills in the company's own Turnless folder.
     */
    readonly skillRepo?: (scope: ProjectBoardScope) => Effect.Effect<string, ProjectBoardFailure>;
    /** history.search source "thread": the caller's own conversation, verbatim. */
    readonly threadSearch?: (
      scope: ProjectBoardScope,
      input: ThreadSearchRequest,
    ) => Effect.Effect<unknown, ProjectBoardFailure>;
    /** thread.images.purge, after the caller was authorized: counts only. */
    readonly imagePurge?: (input: ImagePurgeRunInput) => Effect.Effect<unknown, ProjectBoardFailure>;
    /** history.view and history.zoom: the caller's own history tree for configured seats. */
    readonly historyTree?: (
      scope: ProjectBoardScope,
      input: HistoryTreeRequest,
    ) => Effect.Effect<unknown, ProjectBoardFailure>;
  }
>()("t3/mcp/ProjectBoardService") {}

type RosterListMember = {
  readonly id: string;
  readonly title: string;
  readonly projectId: string;
  readonly role: string | null;
  readonly reportsTo: string | null;
  readonly lifecycle: string;
  readonly aliases: ReadonlyArray<string>;
};
type OtherSeatDetail = {
  readonly role: string | null;
  readonly reportsTo: string | null;
  readonly lifecycle: string;
  /** The title a configured link seat already goes by across. */
  readonly linkTitle?: string;
};

export const make = Effect.fn("ProjectBoardService.make")(function* (
  root: string | undefined,
  query: ProjectionSnapshotQuery["Service"],
): Effect.fn.Return<
  ProjectBoardService["Service"],
  never,
  FileSystem.FileSystem | Path.Path | ServerSettingsService
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settingsService = yield* ServerSettingsService;
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient));

  const resolveDatabase = (scope: ProjectBoardScope) =>
    resolveProjectBoardDatabase(root, scope.projectId, "seat_mcp").pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const run = <A>(
    scope: ProjectBoardScope,
    use: (store: BoardStore, membership: Membership, resolved: ResolvedProjectBoardScope) => A,
    {
      // Projects without threads yet are only considered when named explicitly.
      extraProjectIds = [],
      readOnly = false,
      allowPartialCatalog = false,
      skillRepo,
    }: {
      readonly extraProjectIds?: ReadonlyArray<ProjectId>;
      readonly readOnly?: boolean;
      readonly allowPartialCatalog?: boolean;
      readonly skillRepo?: string;
    } = {},
  ): Effect.Effect<A, ProjectBoardFailure> =>
    resolveDatabase(scope).pipe(
      Effect.mapError((cause) =>
        failure("board_unavailable", "This T3 project has no available Board mapping.", cause),
      ),
      Effect.flatMap((database) => {
        return query.getShellSnapshot().pipe(
          Effect.mapError((cause) =>
            failure("query_failed", "T3 could not revalidate current Board membership.", cause),
          ),
          Effect.flatMap((latest) => {
            const source = latest.threads.find(
              (thread) => thread.id === scope.invokingThreadId && thread.archivedAt === null,
            );
            if (source === undefined) {
              return failure("source_unavailable", "The invoking T3 thread is no longer active.");
            }
            return resolveProjectBoardDatabase(root, source.projectId, "seat_mcp").pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.mapError((cause) =>
                failure(
                  "source_unavailable",
                  "The invoking T3 thread is no longer attached to this Board.",
                  cause,
                ),
              ),
              Effect.flatMap((latestDatabase) => {
                if (latestDatabase !== database) {
                  return failure(
                    "source_unavailable",
                    "The invoking T3 thread moved to a different Board.",
                  );
                }
                const latestScope = {
                  projectId: source.projectId,
                  invokingThreadId: scope.invokingThreadId,
                  threads: latest.threads,
                  workspaceRoot:
                    latest.projects.find((project) => project.id === source.projectId)
                      ?.workspaceRoot ?? null,
                } satisfies ProjectBoardScope;
                const candidateProjectIds = [
                  ...new Set([
                    ...latest.projects.map(({ id }) => id),
                    ...latest.threads.map(({ projectId }) => projectId),
                    ...extraProjectIds,
                  ]),
                ];
                // One catalog read for every project, not one per project.
                // An incomplete message scan already requires exact addresses.
                // Keep validated local mappings usable even if a peer database is unavailable.
                const projects = allowPartialCatalog
                  ? resolveProjectBoardCatalog(root).pipe(
                      Effect.map(({ projects }) => projects.filter((board) => "database" in board)),
                    )
                  : listProjectBoards(root, "seat_mcp");
                return projects.pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                  Effect.orElseSucceed(() => []),
                  Effect.map((boards) => {
                    const onBoard = new Set(
                      boards.filter((b) => b.database === database).map((b) => b.projectId),
                    );
                    return {
                      ...latestScope,
                      attachedProjectIds: new Set(
                        candidateProjectIds.filter((id) => onBoard.has(id)),
                      ),
                    };
                  }),
                );
              }),
            );
          }),
          Effect.flatMap((resolved) =>
            query.getShellSnapshot().pipe(
              Effect.mapError((cause) =>
                failure("query_failed", "T3 could not complete the Board membership guard.", cause),
              ),
              Effect.flatMap((guarded) => {
                const source = guarded.threads.find(
                  (thread) => thread.id === resolved.invokingThreadId && thread.archivedAt === null,
                );
                const guardedWorkspaceRoot =
                  guarded.projects.find((project) => project.id === resolved.projectId)
                    ?.workspaceRoot ?? null;
                if (
                  source === undefined ||
                  source.projectId !== resolved.projectId ||
                  guardedWorkspaceRoot !== resolved.workspaceRoot ||
                  activeMembershipSignature(guarded.threads) !==
                    activeMembershipSignature(resolved.threads)
                ) {
                  return failure(
                    "source_unavailable",
                    "Project Board membership changed during the operation; retry from the current thread.",
                  );
                }
                return Effect.succeed({ ...resolved, threads: guarded.threads });
              }),
            ),
          ),
          Effect.map((resolved) => ({ database, resolved })),
        );
      }),
      // Membership can change while a slow call resolves (agents are hired and
      // retired all the time). These steps write nothing, so retry them briefly
      // instead of failing the caller; the write below runs once.
      Effect.retry({
        times: 2,
        while: (f) => f.code === "source_unavailable" || f.code === "board_unavailable",
      }),
      Effect.flatMap(({ database, resolved }) =>
        Effect.try({
          try: () => {
            const store = openExistingBoardStore({ path: database, readOnly });
            try {
              const step = () => {
                if (!readOnly) {
                  if (!schemaInstalled.has(database)) installWorkSchema(store);
                  if (!looksBackfilled.has(database)) backfillLooks(store);
                }
                return use(store, membershipFor(store, resolved, !readOnly), resolved);
              };
              const result = skillRepo === undefined
                ? store.tx(step)
                : withSkillTransaction(store, skillRepo, step);
              if (!readOnly) {
                schemaInstalled.add(database);
                looksBackfilled.add(database);
              }
              return result;
            } finally {
              store.close();
            }
          },
          catch: mapStoreFailure,
        }),
      ),
    );

  const readRosterAdministrators: Effect.Effect<
    ReadonlyArray<string>,
    ProjectBoardFailure
  > = Effect.gen(function* () {
    if (root === undefined || root.trim() === "" || !path.isAbsolute(root)) return [];
    const settings = yield* settingsService.getSettings;
    const file = path.join(root, ROSTER_ADMINISTRATORS_FILE);
    if (!(yield* fileSystem.exists(file))) return settings.rosterAdministrators;
    const info = yield* fileSystem.stat(file);
    const canonical = yield* fileSystem.realPath(file);
    if (info.type !== "File" || canonical !== path.resolve(file) || (info.mode & 0o077) !== 0)
      return yield* Effect.fail("private regular file required");
    const config = yield* decodeRosterAdministrators(yield* fileSystem.readFileString(file));
    return [...new Set([...config.administrators, ...settings.rosterAdministrators])];
  }).pipe(
    Effect.mapError((cause) =>
      failure(
        "permission_denied",
        "Roster administrator configuration is invalid; no roster change was made.",
        cause,
      ),
    ),
  );

  const readIssuesAt = (companyRoot: string) =>
    Effect.gen(function* () {
      const file = path.join(companyRoot, ...ISSUES_CONFIG_FILE);
      if (!(yield* fileSystem.exists(file))) return undefined;
      const info = yield* fileSystem.stat(file);
      const canonical = yield* fileSystem.realPath(file);
      if (info.type !== "File" || canonical !== path.resolve(file) || (info.mode & 0o077) !== 0)
        return yield* Effect.fail("private regular file required");
      return yield* decodeIssuesConfig(yield* fileSystem.readFileString(file));
    });

  const readIssuesConfig = (projectId: string): Effect.Effect<IssuesConfig | undefined, ProjectBoardFailure> =>
    Effect.gen(function* () {
      if (root === undefined || root.trim() === "" || !path.isAbsolute(root)) return undefined;
      const companyRoot = companyBasicsRoot(root, projectId);
      const config = yield* readIssuesAt(companyRoot);
      if (companyRoot === root || config !== undefined) return config;
      // Older installations stored explicit Board selections together at the
      // installation root. Keep those selections local to the named Boards.
      const legacy = yield* readIssuesAt(root);
      return legacy?.boards === undefined ? undefined : { boards: legacy.boards };
    }).pipe(
      Effect.mapError((cause) =>
        failure(
          "permission_denied",
          "The issue lead configuration (company/issues.json) is invalid; no issue change was made.",
          cause,
        ),
      ),
    );

  const readMessageLink: Effect.Effect<MessageLinkConfig | undefined, ProjectBoardFailure> =
    Effect.gen(function* () {
      if (root === undefined || root.trim() === "" || !path.isAbsolute(root)) return undefined;
      const file = path.join(root, MESSAGE_LINK_FILE);
      if (!(yield* fileSystem.exists(file))) return undefined;
      const info = yield* fileSystem.stat(file);
      const canonical = yield* fileSystem.realPath(file);
      if (info.type !== "File" || canonical !== path.resolve(file) || (info.mode & 0o077) !== 0)
        return yield* Effect.fail("private regular file required");
      return yield* decodeMessageLink(yield* fileSystem.readFileString(file));
    }).pipe(
      // A broken link file must not stop ordinary messages; it just means no link.
      Effect.catch((cause) =>
        Effect.logWarning("turnless.message-link: invalid configuration ignored", cause).pipe(
          Effect.as(undefined),
        ),
      ),
    );

  /**
   * The characters on every other Board, each labelled with its side (its company's
   * name), and this Board's own side. Undefined without a root or with one
   * confirmed Board. An unavailable mapping is incomplete for message routing.
   */
  const otherBoards = (
    scope: ProjectBoardScope,
    link: MessageLinkConfig | undefined,
    includeArchived: boolean,
  ): Effect.Effect<
    {
      readonly ownSide: string;
      readonly seats: ReadonlyArray<BoardSeat & OtherSeatDetail>;
      readonly complete: boolean;
    } | undefined,
    ProjectBoardFailure
  > =>
    Effect.gen(function* () {
      if (root === undefined) return undefined;
      const incomplete = { ownSide: "this Board", seats: [], complete: false };
      const own = yield* resolveDatabase(scope).pipe(Effect.option);
      if (Option.isNone(own)) return incomplete;
      const boards = yield* listProjectBoards(root, "seat_mcp").pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.option,
      );
      if (Option.isNone(boards)) return incomplete;
      const byDatabase = new Map<string, Array<(typeof boards.value)[number]>>();
      for (const board of boards.value)
        byDatabase.set(board.database, [...(byDatabase.get(board.database) ?? []), board]);
      if (!byDatabase.has(own.value)) return incomplete;
      if (byDatabase.size === 1) return undefined;
      const sideOf = (database: string) => {
        const projects = byDatabase.get(database) ?? [];
        return companyNameFor(root, projects.map((project) => project.projectId)) ??
          projects[0]?.title ?? "another Board";
      };
      const active = yield* query
        .getShellSnapshot()
        .pipe(Effect.mapError((cause) => failure("query_failed", "T3 could not read the other Boards' characters.", cause)));
      const archived = includeArchived
        ? yield* query
            .getArchivedShellSnapshot()
            .pipe(Effect.mapError((cause) => failure("query_failed", "T3 could not read archived members.", cause)))
        : undefined;
      const activeIds = new Set(active.threads.map((thread) => thread.id));
      const threads = [
        ...active.threads,
        ...(archived?.threads ?? []).filter((thread) => thread.archivedAt !== null && !activeIds.has(thread.id)),
      ];
      const seats: Array<BoardSeat & OtherSeatDetail> = [];
      let complete = true;
      for (const [database, projects] of byDatabase) {
        if (database === own.value) continue;
        const side = sideOf(database);
        const projectIds = projects.map((project) => project.projectId);
        try {
          const store = openExistingBoardStore({ path: database, readOnly: true });
          try {
            const roster = readRoster(
              store,
              projectIds[0]!,
              threads as never,
              projectIds,
              includeArchived,
            ) as { members: ReadonlyArray<RosterListMember> };
            for (const member of roster.members) {
              const configured = link?.seats.find((seat) => seat.threadId === member.id);
              seats.push({
                id: member.id,
                title: member.title,
                side,
                projectId: member.projectId,
                database,
                standIn: seatStandIn(member.id, link),
                names: [...new Set([...member.aliases, ...(configured ? [configured.alias] : [])])],
                role: member.role,
                reportsTo: member.reportsTo,
                lifecycle: member.lifecycle,
                ...(configured ? { linkTitle: configured.title } : {}),
              });
            }
          } finally {
            store.close();
          }
        } catch (cause) {
          complete = false;
          yield* Effect.logWarning("turnless.boards: another Board's roster is unreadable", { side, cause });
        }
      }
      return { ownSide: sideOf(own.value), seats, complete };
    });

  const rosterPrincipal = (
    membership: Membership,
    resolved: ResolvedProjectBoardScope,
    rosterAdministrators: ReadonlyArray<string>,
  ) => ({
    actor: membership.invokingMemberId,
    projectId: resolved.projectId,
    memberIds: membership.members.map((member) => mapRecipient(membership, member.threadId)),
    nativeThreadId: resolved.invokingThreadId,
    rosterThreads: resolved.threads,
    attachedProjectIds: resolved.attachedProjectIds,
    rosterAdministrators,
  });

  // Roster steps also see natively archived (never deleted) threads: the shell
  // snapshot lists active threads only, and an archived agent must stay
  // resolvable to finish, verify or replay its own operation.
  const roster: ProjectBoardService["Service"]["roster"] = (scope, use, targetProjectId, options) =>
    Effect.all([
      readRosterAdministrators,
      query
        .getArchivedShellSnapshot()
        .pipe(
          Effect.mapError((cause) =>
            failure("query_failed", "T3 could not read archived roster members.", cause),
          ),
        ),
      options?.issuesConfig === true
        ? readIssuesConfig(scope.projectId).pipe(Effect.orElseSucceed((): RosterIssuesConfig => "unreadable"))
        : Effect.succeed(undefined),
    ]).pipe(
      Effect.flatMap(([administrators, archived, issuesConfig]) =>
        run(
          scope,
          (store, membership, resolved) => {
            const active = new Set(resolved.threads.map((thread) => thread.id));
            const principal = rosterPrincipal(membership, resolved, administrators);
            return use(store, {
              ...principal,
              ...(options?.issuesConfig === true ? { issuesConfig } : {}),
              rosterThreads: [
                ...resolved.threads,
                ...archived.threads.filter(
                  (thread) => thread.archivedAt !== null && !active.has(thread.id),
                ),
              ],
            });
          },
          {
            extraProjectIds: targetProjectId === undefined ? [] : [targetProjectId],
            readOnly: options?.readOnly ?? false,
            ...(options?.skillRepo === undefined ? {} : { skillRepo: options.skillRepo }),
          },
        ),
      ),
    );

  const execute: ProjectBoardService["Service"]["execute"] = (scope, input) => {
    if (input.command === "roster.put" && sql)
      return runCommand(scope, input).pipe(
        Effect.tap(() =>
          settleRosterKind(sql, input.id, boardSeatFacts(root, input.id)).pipe(
            Effect.mapError((cause) =>
              failure(
                "query_failed",
                "Roster saved. Retry with the same key to update its conversation kind.",
                cause,
              ),
            ),
          ),
        ),
      );
    if (input.command !== "decision.record") return runCommand(scope, input);
    const { announce: summary, ...command } = input;
    if (command.rule !== true || summary === false) return runCommand(scope, command);
    return runCommand(scope, command).pipe(
      Effect.flatMap((out) => announceRule(scope, out.result as Decision, summary)),
    );
  };

  // A rule is part of the company basics: like company.write, it reaches the team now.
  const announceRule = (scope: ProjectBoardScope, decision: Decision, summary?: true | string) =>
    roster(scope, (store, principal) =>
      announce(store, principal, {
        key: `company-rule-${decision.id}`,
        title: "Company basics changed",
        body: `${
          typeof summary === "string"
            ? summary
            : `${decision.replaces ? `${decision.id} replaces ${decision.replaces} under` : `New rule ${decision.id} under`} "${decision.heading}": ${decision.text}`
        }\n\nRead the full company basics with company.read.`,
      }),
    ).pipe(Effect.map((announced) => ({ result: { ...decision, announced } })));

  const runCommand: ProjectBoardService["Service"]["execute"] = (scope, input) =>
    Effect.gen(function* () {
      const archived =
        input.command === "message" || (input.command === "roster.list" && input.includeArchived)
          ? yield* query
              .getArchivedShellSnapshot()
              .pipe(
                Effect.mapError((cause) =>
                  failure("query_failed", "T3 could not read archived members.", cause),
                ),
              )
          : undefined;
      const inboxDelegates: ReadonlyArray<string> = [];
      let rosterAdministrators =
        input.command === "roster.put" ||
        input.command === "announce" ||
        (input.command === "message" && (input.to === "team" || input.to === "everyone")) ||
        input.command === "decision.record" ||
        input.command === "task.dispose" ||
        input.command === "task.answer" ||
        input.command === "task.reassign" ||
        input.command === "task.cancel" ||
        input.command === "schedule.update" ||
        input.command === "inbox" ||
        input.command === "issue.assign" ||
        input.command === "issue.close" ||
        input.command === "issue.update" ||
        input.command === "outcome.update"
          ? yield* readRosterAdministrators
          : [];
      const issuesConfig =
        input.command.startsWith("issue.") || input.command.startsWith("outcome.")
          ? yield* readIssuesConfig(scope.projectId)
          : undefined;
      const recoverySeat =
        input.command === "integration.put" && input.health !== "working" && root
          ? yield* Effect.try({
              try: () => readCompanyServiceSeats(companyBasicsRoot(root, scope.projectId)).recovery,
              catch: (cause) =>
                failure("permission_denied", "The company recovery seat settings are invalid.", cause),
            })
          : undefined;
      // A setup member is not a global administrator. During trusted setup it
      // may enroll only itself, then record the initial company data.
      if (
        scope.setupMember !== undefined &&
        scope.setupMember === scope.invokingThreadId &&
        (input.command === "decision.record" ||
          (input.command === "roster.put" && input.id === scope.setupMember))
      )
        rosterAdministrators = [...rosterAdministrators, scope.setupMember];
      // Messages reach characters on every Board. message-link.json keeps only the
      // names and titles its two seats go by across, and the meeting pair.
      const link =
        input.command === "message" ||
        input.command === "meeting.start" ||
        input.command === "roster.list"
          ? yield* readMessageLink
          : undefined;
      const meetingBoards = input.command === "meeting.start" && link
        ? yield* listProjectBoards(root, "seat_mcp").pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
            Effect.orElseSucceed(() => []),
          )
        : [];
      const boards =
        (input.command === "message" && input.to !== "team" && input.to !== "everyone") ||
        input.command === "roster.list"
          ? yield* otherBoards(
              scope,
              link,
              input.command === "roster.list" && input.includeArchived === true,
            )
          : undefined;
      return yield* run(scope, (store, membership, resolved) => {
        if (input.command === "message" && boards !== undefined) {
          const parent =
            typeof input.parentId === "string"
              ? store.db
                  .prepare<{ author: string; metadata: string | null }>(
                    "SELECT author, metadata FROM messages WHERE id=?",
                  )
                  .get(input.parentId)
              : undefined;
          const parentLink = (() => {
            try {
              const value: unknown = JSON.parse(parent?.metadata ?? "{}").link;
              return typeof value === "string" ? value : undefined;
            } catch {
              return undefined;
            }
          })();
          let seat: (typeof boards.seats)[number] | undefined;
          if (input.to === undefined) {
            // A reply with no 'to' goes back across when it answers a message that crossed.
            if (parent !== undefined && parentLink !== undefined) {
              const other = parent.author.startsWith("turnless-link:")
                ? parent.author
                : store.db
                    .prepare<{ recipient_id: string }>(
                      "SELECT recipient_id FROM message_recipients WHERE message_id=?",
                    )
                    .get(input.parentId as string)?.recipient_id;
              seat = boards.seats.find((candidate) => candidate.standIn === other);
              if (seat === undefined)
                throw Error(
                  `Message refused: '${other?.replace(/^turnless-link:/, "") ?? "that character"}' isn't available right now`,
                );
            }
          } else {
            const local = readRoster(
              store,
              resolved.projectId,
              resolved.threads,
              resolved.attachedProjectIds,
            ).members.map((member) => {
              const configured = link?.seats.find((s) => s.threadId === member.id);
              return {
                id: member.id,
                title: member.title,
                names: [...member.aliases, ...(configured ? [configured.alias] : [])],
              };
            });
            const route = crossBoardRoute(boards.seats, local, boards.ownSide, input.to, boards.complete);
            if (route !== "local" && "refused" in route) throw Error(route.refused);
            if (route !== "local") seat = route.seat;
          }
          if (seat !== undefined) {
            // The reply comes back to this seat like any message, so it must be deliverable.
            bindTaskMembers(store, resolved.projectId, [
              { actor: membership.invokingMemberId, nativeThreadId: resolved.invokingThreadId },
            ]);
            const remote = openExistingBoardStore({ path: seat.database, readOnly: false });
            try {
              const bound = remote.db
                .prepare("SELECT 1 FROM sqlite_schema WHERE name='turnless_task_members'")
                .get()
                ? remote.db
                    .prepare<{ actor: string }>(
                      "SELECT actor FROM turnless_task_members WHERE project_id=? AND native_thread_id=?",
                    )
                    .get(seat.projectId, seat.id)
                : undefined;
              const name = typeof input.to === "string" ? input.to : seat.title;
              if (bound === undefined)
                throw Error(`Message refused: '${name}' isn't set up to receive messages yet`);
              const self = link?.seats.find((s) => s.threadId === resolved.invokingThreadId);
              const ownTitle =
                resolved.threads.find((thread) => thread.id === resolved.invokingThreadId)?.title ??
                membership.invokingMemberId;
              const sent = sendLinkedMessage(
                store,
                remote,
                {
                  link: parentLink ?? BOARDS_LINK,
                  to: name,
                  sender: {
                    actor: membership.invokingMemberId,
                    standIn: seatStandIn(resolved.invokingThreadId, link),
                    projectId: resolved.projectId,
                    title: self?.title ?? `${ownTitle} (${boards.ownSide})`,
                  },
                  recipient: {
                    actor: bound.actor,
                    standIn: seat.standIn,
                    projectId: seat.projectId,
                    title: seat.linkTitle ?? `${seat.title} (${seat.side})`,
                  },
                },
                input as Parameters<typeof sendLinkedMessage>[3],
              );
              return { result: { ...sent, to: seat.id, side: seat.side } };
            } finally {
              remote.close();
            }
          }
        }
        if (input.command === "roster.list" && boards !== undefined) {
          const listed = executeCommand(
            store,
            {
              ...rosterPrincipal(membership, resolved, rosterAdministrators),
              rosterThreads: [...resolved.threads, ...(archived?.threads ?? [])],
            },
            input,
          ) as { readonly members: ReadonlyArray<object> };
          return {
            result: {
              ...listed,
              members: [
                ...listed.members.map((member) => ({ ...member, side: boards.ownSide })),
                ...boards.seats.map((seat) => ({
                  id: seat.id,
                  title: seat.title,
                  projectId: seat.projectId,
                  role: seat.role,
                  reportsTo: seat.reportsTo,
                  lifecycle: seat.lifecycle,
                  aliases: seat.names,
                  side: seat.side,
                })),
              ],
            },
          };
        }
        if (
          input.command === "roster.list" ||
          input.command === "roster.put" ||
          input.command === "announce"
        ) {
          return {
            result: executeCommand(
              store,
              {
                ...rosterPrincipal(membership, resolved, rosterAdministrators),
                rosterThreads: [...resolved.threads, ...(archived?.threads ?? [])],
              },
              input,
            ),
          };
        }
        if (input.command === "message") {
          const bindings = membership.members.map((m) => ({
            actor: mapRecipient(membership, m.threadId),
            nativeThreadId: m.threadId,
          }));
          for (const projectId of resolved.attachedProjectIds)
            bindTaskMembers(
              store,
              projectId,
              bindings.filter((b) =>
                membership.members.some(
                  (m) => m.threadId === b.nativeThreadId && m.projectId === projectId,
                ),
              ),
            );
          return {
            result: executeCommand(
              store,
              {
                actor: membership.invokingMemberId,
                projectId: resolved.projectId,
                // Team and everyone messages are for roster administrators only.
                nativeThreadId: resolved.invokingThreadId,
                rosterAdministrators,
                memberIds: bindings.map((b) => b.actor),
                memberBindings: bindings,
                attachedProjectIds: resolved.attachedProjectIds,
                rosterThreads: [
                  ...resolved.threads,
                  ...(archived?.threads ?? []).filter(
                    (t) => !resolved.threads.some((active) => active.id === t.id),
                  ),
                ],
              },
              input,
            ),
          };
        }
        // outcome/waitingOn/then becomes the older fields before member mapping.
        if (input.command === "task.dispose") input = expandTaskDisposition(input);
        const nativeId = (id: string) => membership.memberToNative.get(id) ?? id;
        if (
          input.command === "task.assign" ||
          input.command === "task.reassign" ||
          input.command === "schedule.create"
        )
          input = { ...input, owner: nativeId(input.owner) };
        else if (input.command === "schedule.update" && input.owner !== undefined)
          input = { ...input, owner: nativeId(input.owner) };
        else if (input.command === "task.dispose" && input.answerer && input.answerer !== "human")
          input = { ...input, answerer: nativeId(input.answerer) };
        const mappedInput =
          input.command === "task.assign" || input.command === "schedule.create"
            ? { ...input, owner: mapRecipient(membership, ThreadId.make(input.owner)) }
            : input;
        const taskProjectId = resolveTaskProject(
          store,
          {
            projectId: resolved.projectId,
            attachedProjectIds: resolved.attachedProjectIds,
            members: membership.members.map((member) => ({
              actor: mapRecipient(membership, member.threadId),
              projectId: member.projectId,
            })),
          },
          mappedInput,
        );
        const members = membership.members;
        const memberIds = members.map((member) => mapRecipient(membership, member.threadId));
        for (const projectId of resolved.attachedProjectIds)
          bindTaskMembers(
            store,
            projectId,
            members
              .filter((m) => m.projectId === projectId)
              .map((m) => ({
                actor: mapRecipient(membership, m.threadId),
                nativeThreadId: m.threadId,
              })),
          );
        const boardMember = (id: string): string => {
          const mapped = mapRecipient(membership, ThreadId.make(id));
          if (!memberIds.includes(mapped))
            throw failure("cross_project", "Task recipient is outside this Board.");
          if (
            readRoster(
              store,
              taskProjectId,
              resolved.threads,
              resolved.attachedProjectIds,
            ).members.some(
              (member) => member.id === nativeId(id) && member.lifecycle === "archived",
            )
          )
            throw failure(
              "source_unavailable",
              "Roster member is archived; choose an active agent for new work.",
            );
          return mapped;
        };
        const command =
          input.command === "task.assign" ||
          input.command === "task.reassign" ||
          input.command === "schedule.create" ||
          (input.command === "schedule.update" && input.owner !== undefined)
            ? { ...input, owner: boardMember(input.owner ?? "") }
            : input.command === "task.dispose" &&
                input.answerer !== undefined &&
                input.answerer !== "human"
              ? { ...input, answerer: mapRecipient(membership, ThreadId.make(input.answerer)) }
              : input;
        if (input.command === "task.dispose" && input.answerer && input.answerer !== "human") {
          const answererId = input.answerer;
          const answerer = membership.members.find((m) => m.threadId === answererId);
          if (answerer && answerer.projectId !== taskProjectId)
            bindTaskMembers(store, answerer.projectId, [
              {
                actor: mapRecipient(membership, answerer.threadId),
                nativeThreadId: answerer.threadId,
              },
            ]);
        }
        const { lead: issueLead, entry: issueLeadEntry } = issueLeadForBoard(
          issuesConfig,
          resolved.projectId,
          resolved.attachedProjectIds,
        );
        const principal = {
          actor: membership.invokingMemberId,
          projectId: taskProjectId,
          sourceProjectId: resolved.projectId,
          attachedProjectIds: resolved.attachedProjectIds,
          memberProjects: membership.members.map((member) => ({
            actor: mapRecipient(membership, member.threadId),
            projectId: member.projectId,
          })),
          memberIds,
          nativeThreadId: resolved.invokingThreadId,
          inboxDelegates,
          rosterAdministrators,
          rosterThreads: resolved.threads,
          ...(issueLead === undefined ? {} : { issueLead }),
          ...(recoverySeat === undefined ? {} : { recoverySeat }),
          ...(issueLeadEntry === undefined ? {} : { issueLeadEntry }),
          ...(input.command === "meeting.start" && root
            ? { companyRoot: companyBasicsRoot(root, resolved.projectId) }
            : {}),
          ...(() => {
            if (input.command !== "meeting.start" || !link) return undefined;
            const local = link.seats.filter(seat => resolved.threads.some(thread => thread.id === seat.threadId && thread.archivedAt === null && resolved.attachedProjectIds.has(thread.projectId)));
            if (local.length !== 1 || local[0]?.threadId !== resolved.invokingThreadId) return undefined;
            const peer = link.seats.find(seat => seat !== local[0]);
            if (!peer || !resolved.threads.some(thread => thread.id === peer.threadId && thread.archivedAt === null && !resolved.attachedProjectIds.has(thread.projectId) && meetingBoards.some(board => board.projectId === thread.projectId))) return undefined;
            return {meetingLink:{alias:peer.alias,actor:linkStandIn(peer),title:peer.title}};
          })(),
          nativeTurnId: (() => {
            const thread = resolved.threads.find((row) => row.id === resolved.invokingThreadId);
            return (
              thread?.session?.activeTurnId ??
              (thread?.latestTurn?.state === "running" ? thread.latestTurn.turnId : null)
            );
          })(),
          // When the running turn started: an owner's dispose without a version
          // is refused if the task changed after this.
          nativeTurnStartedAt: (() => {
            const thread = resolved.threads.find((row) => row.id === resolved.invokingThreadId);
            return thread?.latestTurn?.state === "running" ? thread.latestTurn.startedAt : null;
          })(),
        };
        // A fast owner may finish before the delivery loop has recorded its turn.
        const taskId =
          input.command === "task.dispose" || input.command === "task.cancel" ? input.id : null;
        if (input.command === "task.dispose" && principal.nativeTurnId)
          bindOwnerTurn(store, input.id, principal.actor, principal.nativeTurnId);
        // The owner may leave out the key; the same derived key reaches the core.
        const disposeKey =
          input.command === "task.dispose" ? ownerDisposeKey(store, principal, input) : undefined;
        if (
          input.command === "task.dispose" ||
          input.command === "task.answer" ||
          input.command === "task.cancel" ||
          input.command === "task.reassign"
        ) {
          const task = readTask(store, principal, input.id);
          // Receipts and stale/revivable callbacks retain the core transaction's
          // checks. The finite table covers new, exact-current-version calls.
          const replay = store.db
            .prepare("SELECT 1 FROM turnless_task_receipts WHERE actor=? AND key=?")
            .get(principal.actor, disposeKey ?? input.key);
          if (!replay && (input.expectedVersion ?? task.version) === task.version) {
            const roles: TaskLawRole[] = [];
            if (task.owner === principal.actor) roles.push("Owner");
            if (
              store.db
                .prepare<{ author: string }>("SELECT author FROM messages WHERE id=?")
                .get(task.id)?.author === principal.actor
            )
              roles.push("Assigner");
            if (rosterAdministrators.includes(resolved.invokingThreadId)) roles.push("Admin");
            if (task.question?.answerer === principal.actor) roles.push("Answerer");
            const cancelled =
              task.state === "done" && Boolean(task.result?.startsWith("Cancelled:"));
            const state: TaskLawState =
              task.state === "queued"
                ? "Queued"
                : task.state === "working"
                  ? "Working"
                  : task.state === "done"
                    ? cancelled
                      ? "Cancelled"
                      : "Done"
                    : task.question
                      ? "Asking"
                      : task.waitingOn?.kind === "event"
                        ? "Outside"
                        : task.waitingOn?.kind === "job"
                          ? "OnJob"
                          : task.waitingOn?.kind === "task" || task.waitingOn?.kind === "children"
                            ? "OnTasks"
                            : "OnPerson";
            const operation: TaskLawCommand =
              input.command === "task.cancel"
                ? "Cancel"
                : input.command === "task.reassign"
                  ? "Reassign"
                  : input.command === "task.answer"
                    ? "Answer"
                    : input.disposition === "done"
                      ? "Finish"
                      : input.disposition === "continuing"
                        ? "Continue"
                        : input.question !== undefined || input.answerer !== undefined
                          ? "Ask"
                          : input.waitForJob !== undefined
                            ? "WaitJob"
                            : input.waitForMessageFrom !== undefined
                              ? "WaitPerson"
                              : input.waitForTask !== undefined ||
                                  input.waitForTasks !== undefined ||
                                  input.waitForChildren
                                ? "WaitTasks"
                                : "WaitOutside";
            // Human/delegated-answer rules and retry history remain explicit
            // core guards; they are outside the ordinary-agent table partition.
            const detailedAnswer =
              input.command === "task.answer" &&
              (task.state !== "waiting" || task.question?.answerer === "human");
            const allowed =
              state === "Queued" &&
              ["Continue", "Ask", "WaitPerson", "WaitJob", "WaitTasks", "WaitOutside"].includes(
                operation,
              )
                ? taskLawAuthority(roles, operation)
                : taskLawTransition(state, roles, operation).allowed;
            if (!detailedAnswer && !allowed) {
              if (taskLawAuthority(roles, operation))
                throw mapStoreFailure(
                  new Error(task.state === "done" ? "Task is already done" : "Task is not working"),
                );
              throw failure(
                "permission_denied",
                operation === "Cancel" || operation === "Reassign"
                  ? "Only the assigner or a roster administrator may reassign or cancel this task"
                  : operation === "Answer"
                    ? "Not the requested answerer"
                    : "Only the assigned owner may dispose work",
              );
            }
          }
        }
        const result = executeCommand(
          store,
          principal,
          disposeKey !== undefined && command.command === "task.dispose"
            ? { ...command, key: disposeKey }
            : command,
        );
        if (taskId !== null) {
          const pending = store.db
            .prepare(
              "SELECT final_state FROM turnless_task_scratch_manifests WHERE task_id=? AND written_at IS NULL",
            )
            .get(taskId) as { final_state: "done" | "cancelled" } | undefined;
          if (pending) {
            const task = readTask(store, principal, taskId);
            const message = store.db
              .prepare(
                `SELECT messages.title,revisions.body FROM messages
                LEFT JOIN revisions ON revisions.message_id=messages.id
                  AND revisions.revision=(SELECT MAX(revision) FROM revisions WHERE message_id=messages.id)
                WHERE messages.id=?`,
              )
              .get(taskId) as { title: string; body: string } | undefined;
            const history = store.db
              .prepare("SELECT payload FROM history WHERE message_id=? ORDER BY rowid")
              .all(taskId) as Array<{ payload: string }>;
            const recordedText = [
              message?.title ?? "",
              message?.body ?? "",
              task.result ?? "",
              ...history.map((row) => row.payload),
            ];
            try {
              if (resolved.workspaceRoot)
                writeTaskScratchManifest({
                  workspaceRoot: resolved.workspaceRoot,
                  taskId: task.id,
                  title: message?.title ?? task.id,
                  owner: membership.memberToNative.get(task.owner as ThreadId) ?? task.owner,
                  finalState: pending.final_state,
                  result: task.result ?? "",
                  recordedText,
                });
            } catch {
              // Finalization is authoritative; scratch metadata is best-effort.
              // Mark this attempt settled so it cannot hold disposal hostage.
            }
            store.db
              .prepare(
                "UPDATE turnless_task_scratch_manifests SET written_at=? WHERE task_id=? AND written_at IS NULL",
              )
              .run(store.now(), task.id);
          }
        }
        return { result };
      }, { allowPartialCatalog: input.command === "message" && boards?.complete === false });
    });

  const notes: ProjectBoardService["Service"]["notes"] = (scope, input) =>
    Effect.gen(function* () {
      if (root === undefined || root.trim() === "" || !path.isAbsolute(root))
        return yield* failure(
          "board_unavailable",
          "Notes need the Turnless data root, and none is configured.",
        );
      const agent =
        input.command === "notes.write" ||
        input.command === "notes.add" ||
        input.command === "notes.remove"
          ? scope.invokingThreadId
          : (input.threadId ?? scope.invokingThreadId);
      if (agent !== scope.invokingThreadId) {
        const administrators = yield* readRosterAdministrators;
        if (!administrators.includes(scope.invokingThreadId))
          return yield* failure(
            "permission_denied",
            "You can use only your own notes. Company administrators may read, list or restore anyone's.",
          );
      }
      if (input.command === "notes.history") {
        const versions = yield* Effect.try({
          try: () => listNotesVersions(root, agent),
          catch: (cause) =>
            failure("storage_failed", "The notes versions could not be read.", cause),
        });
        return { threadId: agent, versions };
      }
      if (input.command === "notes.restore") {
        const version = input.version;
        const restored = yield* Effect.try({
          try: () => restoreNotes(root, agent, version),
          catch: (cause) =>
            cause instanceof Error && cause.message.startsWith("No notes version")
              ? failure("work_conflict", cause.message)
              : failure("storage_failed", "The notes could not be restored.", cause),
        });
        return { threadId: agent, ...restored };
      }
      if (input.command === "notes.read") {
        const text = yield* Effect.try({
          try: () => readNotes(root, agent),
          catch: (cause) => failure("storage_failed", "The notes could not be read.", cause),
        });
        return { threadId: agent, text, bytes: notesBytes(text), limit: NOTES_MAX_BYTES };
      }
      // Saved notes past the scratchpad size come back with a reminder to keep them small.
      const keepSmall = (saved: { bytes: number }) =>
        saved.bytes > NOTES_SCRATCHPAD_BYTES ? { hint: NOTES_KEEP_SMALL } : {};
      if (input.command === "notes.add" || input.command === "notes.remove") {
        const change = input;
        const saved = yield* Effect.try({
          try: () =>
            change.command === "notes.add"
              ? addNote(root, agent, change.line)
              : removeNote(root, agent, change.match),
          catch: (cause) =>
            cause instanceof Error &&
            /^(Notes are |Notes need |No single line|No line)/.test(cause.message)
              ? failure("work_conflict", `${cause.message}. Nothing was saved.`)
              : failure("storage_failed", "The notes could not be saved.", cause),
        });
        return { threadId: agent, saved: true, ...saved, ...keepSmall(saved) };
      }
      const text = input.text;
      const saved = yield* Effect.try({
        try: () => writeNotes(root, agent, text),
        catch: (cause) =>
          cause instanceof Error && cause.message.startsWith("Notes are ")
            ? failure("work_conflict", `${cause.message}. Nothing was saved.`)
            : failure("storage_failed", "The notes could not be saved.", cause),
      });
      return { threadId: agent, saved: true, ...saved, ...keepSmall(saved) };
    });

  const hasRoot = root !== undefined && root.trim() !== "" && path.isAbsolute(root);
  const companyText: ProjectBoardService["Service"]["companyText"] = Effect.try({
    try: () => (hasRoot ? readCompany(root) : ""),
    catch: (cause) => failure("storage_failed", "The company basics could not be read.", cause),
  });
  const companyTextFor = (projectId: string) =>
    Effect.try({
      try: () => (hasRoot ? readCompany(companyBasicsRoot(root!, projectId)) : ""),
      catch: (cause) => failure("storage_failed", "The company basics could not be read.", cause),
    });

  const company: ProjectBoardService["Service"]["company"] = (scope, input) =>
    Effect.gen(function* () {
      if (input.command === "company.read") {
        const intro = yield* companyTextFor(scope.projectId);
        const rules = yield* run(scope, (store) => companyRules(store), { readOnly: true });
        const text = companyBasicsText(intro, rules);
        return {
          text,
          intro,
          rules: rules.map(({ heading, rules: items }) => ({
            heading,
            ids: items.map((r) => r.id),
          })),
          characters: text.length,
          limit: COMPANY_MAX_CHARS,
        };
      }
      if (!hasRoot)
        return yield* failure(
          "board_unavailable",
          "Company basics need the Turnless data root, and none is configured.",
        );
      const administrators = yield* readRosterAdministrators;
      if (
        !administrators.includes(scope.invokingThreadId) &&
        !(scope.setupMember !== undefined && scope.setupMember === scope.invokingThreadId)
      )
        return yield* failure(
          "permission_denied",
          "Only company administrators can change the company basics. Anyone can read them.",
        );
      const text = input.text;
      // Once the basics are rules, company.write sets only their short intro. Setup
      // writes the basics before its Board is readable; it has no rules yet.
      const rules = yield* run(scope, (store) => companyRules(store), { readOnly: true }).pipe(
        Effect.orElseSucceed(() => []),
      );
      if (rules.length && text.length > COMPANY_INTRO_MAX_CHARS)
        return yield* failure(
          "work_conflict",
          `The company basics are rules now (decision.record with rule:true and a heading); company.write sets only the intro, at most ${COMPANY_INTRO_MAX_CHARS} characters. This text is ${text.length}. Nothing was saved.`,
        );
      const saved = yield* Effect.try({
        try: () => writeCompany(companyBasicsRoot(root!, scope.projectId), text),
        catch: (cause) =>
          cause instanceof Error && cause.message.startsWith("Company basics are ")
            ? failure("work_conflict", `${cause.message}. Nothing was saved.`)
            : failure("storage_failed", "The company basics could not be saved.", cause),
      });
      // A rule change reaches the whole team now, not only future hires.
      if (input.announce === false) return { saved: true, ...saved };
      const key = `company-basics-${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
      const announced = yield* roster(scope, (store, principal) =>
        announce(store, principal, {
          key,
          title: "Company basics changed",
          body:
            typeof input.announce === "string"
              ? `${input.announce}\n\nRead the full company basics with company.read.`
              : "The company basics changed. Read them with company.read; they apply to everyone now.",
        }),
      );
      return { saved: true, ...saved, announced };
    });

  const admins: ProjectBoardService["Service"]["admins"] = (scope, input) =>
    Effect.gen(function* () {
      if (!hasRoot)
        return yield* failure(
          "board_unavailable",
          "Roster administrators need the Turnless data root, and none is configured.",
        );
      const current = yield* readRosterAdministrators;
      if (input.command === "admins") return { administrators: current, changed: false };
      if (!current.includes(scope.invokingThreadId))
        return yield* failure(
          "permission_denied",
          "Only roster administrators can change who the administrators are.",
        );
      // Adds grant authority only to a currently active seat. Removal must also
      // work for archived or otherwise stale IDs already present in either
      // source, so those entries can be cleaned up through this command.
      const target = input.admin
        ? scope.threads.find((thread) => thread.id === input.threadId && thread.archivedAt === null)
        : scope.threads.find((thread) => thread.id === input.threadId);
      if (input.admin && target === undefined)
        return yield* failure(
          "source_unavailable",
          "Only an active agent can be an administrator.",
        );
      const settings = yield* settingsService.getSettings.pipe(
        Effect.mapError((cause) =>
          failure("query_failed", "The app's administrator settings could not be read.", cause),
        ),
      );
      const file = path.join(root!, ROSTER_ADMINISTRATORS_FILE);
      const hasFile = yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false));
      const fromFile = hasFile
        ? (yield* decodeRosterAdministrators(
            yield* fileSystem
              .readFileString(file)
              .pipe(
                Effect.mapError((cause) =>
                  failure("storage_failed", "The administrator list could not be read.", cause),
                ),
              ),
          ).pipe(
            Effect.mapError((cause) =>
              failure(
                "permission_denied",
                "The administrator list is invalid; no change was made.",
                cause,
              ),
            ),
          )).administrators
        : [];
      const nextFile = input.admin
        ? [...new Set([...fromFile, input.threadId])]
        : fromFile.filter((id) => id !== input.threadId);
      const nextSettings = input.admin
        ? settings.rosterAdministrators
        : settings.rosterAdministrators.filter((id) => id !== input.threadId);
      if (new Set([...nextFile, ...nextSettings]).size === 0)
        return yield* failure("work_conflict", "There must always be at least one administrator.");
      const changed = input.admin
        ? !current.includes(input.threadId)
        : current.includes(input.threadId);
      if (changed) {
        if (!input.admin && nextSettings.length !== settings.rosterAdministrators.length)
          yield* settingsService
            .updateSettings({ rosterAdministrators: nextSettings })
            .pipe(
              Effect.mapError((cause) =>
                failure("storage_failed", "The administrator list could not be saved.", cause),
              ),
            );
        if (nextFile.join("\n") !== fromFile.join("\n")) {
          const temporary = `${file}.${input.key.replace(/[^A-Za-z0-9._-]/g, "_")}.tmp`;
          yield* fileSystem
            .writeFileString(
              temporary,
              `${encodeRosterAdministrators({ version: 1, administrators: nextFile })}\n`,
              { mode: 0o600 },
            )
            .pipe(
              Effect.andThen(fileSystem.chmod(temporary, 0o600)),
              Effect.andThen(fileSystem.rename(temporary, file)),
              Effect.mapError((cause) =>
                failure("storage_failed", "The administrator list could not be saved.", cause),
              ),
            );
        }
        const name = target?.title ?? input.threadId;
        yield* Effect.forEach(
          current.filter((id) => id !== scope.invokingThreadId),
          (to) =>
            runCommand(scope, {
              command: "message",
              to,
              title: "Roster administrators changed",
              body: `${input.admin ? "Added" : "Removed"} ${name} (${input.threadId}) as a roster administrator.`,
              notify: false,
            }).pipe(Effect.ignore),
          { discard: true },
        );
      }
      return { administrators: yield* readRosterAdministrators, changed };
    });

  const otherSideOf: NonNullable<ProjectBoardService["Service"]["otherSideOf"]> = (scope, threadId) =>
    otherBoards(scope, undefined, false).pipe(
      Effect.map(
        (boards) =>
          boards?.seats.find((seat) => seat.id === threadId && seat.lifecycle === "active")?.side,
      ),
    );
  const skillRepo = (scope: ProjectBoardScope) =>
    Effect.try({
      try: () => {
        if (!hasRoot) throw Error("Skills with versions need the company's Turnless folder, and none is configured.");
        return skillRepoPath(companyBasicsRoot(root!, scope.projectId));
      },
      catch: (cause) =>
        failure(
          "board_unavailable",
          cause instanceof Error ? cause.message : "The skills repo could not be found.",
          cause,
        ),
    });

  return ProjectBoardService.of({
    execute,
    admins,
    roster,
    notes,
    company,
    companyText,
    companyTextFor,
    otherSideOf,
    skillRepo,
  });
});

export const layer = Layer.effect(
  ProjectBoardService,
  Effect.gen(function* () {
    const environment = yield* HostProcessEnvironment;
    const query = yield* ProjectionSnapshotQuery;
    const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
    const service = yield* make(environment.TURNLESS_EXPERIMENT_ROOT, query);
    if (Option.isNone(sql)) return service;
    return {
      ...service,
      threadSearch: (scope: ProjectBoardScope, input: ThreadSearchRequest) =>
        threadSearch(scope, input).pipe(Effect.provideService(SqlClient.SqlClient, sql.value)),
      imagePurge: (input: ImagePurgeRunInput) =>
        runImagePurge(input).pipe(
          Effect.provideService(SqlClient.SqlClient, sql.value),
          Effect.mapError((cause) =>
            isImagePurgeRefused(cause)
              ? new ProjectBoardFailure({
                  code: cause.missing === true ? "source_unavailable" : "work_conflict",
                  detail: cause.missing === true ? cause.detail : `${cause.detail} Nothing was changed.`,
                })
              : new ProjectBoardFailure({
                  code: "query_failed",
                  detail: isImagePurgeUnavailable(cause) ? cause.detail : "The image purge failed; nothing was changed.",
                }),
          ),
        ),
      historyTree: (scope: ProjectBoardScope, input: HistoryTreeRequest) =>
        historyTreeCommand(environment.TURNLESS_EXPERIMENT_ROOT, scope, input).pipe(
          Effect.provideService(SqlClient.SqlClient, sql.value),
        ),
    };
  }),
);

export const __testing = { activeMembershipSignature, membershipFor };
