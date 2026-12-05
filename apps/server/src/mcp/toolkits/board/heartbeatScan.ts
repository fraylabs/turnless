import type { ProjectId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  ProjectBoardFailure,
  ProjectBoardService,
  type ProjectBoardScope,
} from "../../ProjectBoardService.ts";
import {
  readRoster,
  requireRosterAdministrator,
} from "../../../../../../turnless/modules/coordination/roster.mjs";
import {
  taskWaitingOn,
  waitingOnText,
} from "../../../../../../turnless/modules/coordination/tasks.mjs";

const SECTION_LIMIT = 1_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type ScanRow = {
  id: string;
  owner: string;
  projectId: string;
  updatedAt: string;
  question?: string | null;
  waitForJob?: string | null;
  waitForMessageFrom?: string | null;
  waitForTask?: string | null;
  waitForChildren?: number | null;
  kind?: string | null;
};

const ageMinutes = (updatedAt: string, now: number) => {
  const parsed = Date.parse(updatedAt);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor((now - parsed) / MINUTE)) : 0;
};

const tableExists = (
  store: { db: { prepare: (sql: string) => { get: (...args: unknown[]) => unknown } } },
  name: string,
) =>
  Boolean(store.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));

/** One bounded, read-only snapshot for a company safety check. */
export const heartbeatScan = Effect.fn("ProjectBoard.heartbeatScan")(function* (
  scope: ProjectBoardScope,
) {
  const board = yield* ProjectBoardService;
  const now = yield* Clock.currentTimeMillis;
  return yield* board.roster(
    scope,
    (store, principal) => {
      try {
        requireRosterAdministrator(store, principal);
      } catch (cause) {
        // Name the scan for non-administrators; keep membership and archive reasons.
        if (
          cause instanceof Error &&
          cause.message === "Only configured roster administrators may change the roster"
        )
          throw new ProjectBoardFailure({
            code: "permission_denied",
            detail: "Only roster administrators can run heartbeat.scan.",
          });
        throw cause;
      }

      const projectIds = [...new Set(principal.attachedProjectIds ?? [principal.projectId])];
      const placeholders = projectIds.map(() => "?").join(",");
      if (!projectIds.length)
        return {
          waitingOnHuman: [],
          seats: [],
          staleTasks: [],
          unansweredQuestions: [],
          truncated: { waitingOnHuman: false, staleTasks: false, unansweredQuestions: false },
          generatedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
        };
      const projectArgs = projectIds as ProjectId[];
      const roster = readRoster(
        store,
        principal.projectId,
        principal.rosterThreads,
        projectIds,
      ).members;
      const shellById = new Map<string, (typeof scope.threads)[number]>(
        scope.threads.map((thread) => [thread.id, thread]),
      );

      const activeSeats = roster
        .filter((member) => member.lifecycle === "active")
        .map((member) => {
          const thread = shellById.get(member.id);
          return {
            id: member.id,
            runningTurn: Boolean(
              thread?.session?.activeTurnId || thread?.latestTurn?.state === "running",
            ),
            queuedDeliveries: 0,
            lastActivityAt: thread?.updatedAt ?? null,
          };
        });
      if (activeSeats.length && tableExists(store, "turnless_message_deliveries")) {
        const counts = store.db
          .prepare(
            `SELECT id, sum(count) AS count FROM (
            SELECT members.native_thread_id AS id, count(*) AS count
            FROM turnless_message_deliveries deliveries
            JOIN turnless_task_members members
              ON members.project_id=deliveries.project_id AND members.actor=deliveries.recipient
            JOIN turnless_agent_roster roster
              ON roster.project_id=members.project_id AND roster.native_thread_id=members.native_thread_id
            WHERE deliveries.project_id IN (${placeholders}) AND deliveries.state='queued'
              AND roster.lifecycle='active'
            GROUP BY members.native_thread_id
            UNION ALL
            SELECT members.native_thread_id AS id, count(*) AS count
            FROM turnless_task_events events
            JOIN turnless_tasks tasks ON tasks.id=events.task_id
            JOIN turnless_task_members members
              ON members.project_id=tasks.project_id AND members.actor=events.owner
            JOIN turnless_agent_roster roster
              ON roster.project_id=members.project_id AND roster.native_thread_id=members.native_thread_id
            WHERE tasks.project_id IN (${placeholders}) AND events.state='queued'
              AND roster.lifecycle='active'
            GROUP BY members.native_thread_id
          ) GROUP BY id`,
          )
          .all(...projectArgs, ...projectArgs) as Array<{ id: string; count: number }>;
        const countById = new Map(counts.map((row) => [row.id, row.count]));
        for (const seat of activeSeats) seat.queuedDeliveries = countById.get(seat.id) ?? 0;
      }

      const questionSql = `CASE WHEN json_valid(t.question) THEN json_extract(t.question,'$.answerer') END`;
      const taskOwnerSql = `coalesce(owner_member.native_thread_id,t.owner)`;
      const humanRows = store.db
        .prepare(
          `SELECT t.id, ${taskOwnerSql} AS owner, t.project_id AS projectId,
          t.updated_at AS updatedAt,
          CASE WHEN json_valid(t.question) THEN json_extract(t.question,'$.text') END AS question,
          CASE WHEN json_valid(t.question) AND json_extract(t.question,'$.kind') IN ('decision','action')
            THEN json_extract(t.question,'$.kind')
            WHEN EXISTS(SELECT 1 FROM history h WHERE h.message_id=t.id AND h.kind='task-todo')
            THEN 'todo' ELSE 'question' END AS kind
        FROM turnless_tasks t
        LEFT JOIN turnless_task_members owner_member
          ON owner_member.project_id=t.project_id AND owner_member.actor=t.owner
        WHERE t.project_id IN (${placeholders}) AND t.state='waiting'
          AND ${questionSql}='human'
        ORDER BY t.updated_at,t.id LIMIT ?`,
        )
        .all(...projectArgs, SECTION_LIMIT + 1) as ScanRow[];
      const waitingOnHuman = humanRows.slice(0, SECTION_LIMIT).map((row) => ({
        id: row.id,
        owner: row.owner,
        question: row.question ?? "",
        kind: row.kind ?? "question",
        updatedAt: row.updatedAt,
        ageMinutes: ageMinutes(row.updatedAt, now),
      }));

      const staleThreshold = DateTime.formatIso(DateTime.makeUnsafe(now - 3 * HOUR));
      const staleRows = store.db
        .prepare(
          `SELECT t.id, ${taskOwnerSql} AS owner, t.project_id AS projectId, t.state,
          t.updated_at AS updatedAt,
          ${questionSql} AS answerer,
          job.job_id AS waitForJob,
          coalesce(message_wait_member.native_thread_id,message_wait.sender) AS waitForMessageFrom,
          (SELECT waited_task_id FROM turnless_task_task_waits task_wait
            WHERE task_wait.task_id=t.id AND task_wait.version=t.version
            ORDER BY task_wait.rowid LIMIT 1) AS waitForTask,
          t.version, t.question AS rawQuestion, t.next_action AS nextAction,
          child_wait.parent_id AS waitForChildren
        FROM turnless_tasks t
        LEFT JOIN turnless_task_members owner_member
          ON owner_member.project_id=t.project_id AND owner_member.actor=t.owner
        LEFT JOIN turnless_task_job_waits job
          ON job.task_id=t.id AND job.version=t.version
        LEFT JOIN turnless_task_message_waits message_wait
          ON message_wait.task_id=t.id AND message_wait.version=t.version
        LEFT JOIN turnless_task_members message_wait_member
          ON message_wait_member.project_id=t.project_id AND message_wait_member.actor=message_wait.sender
        LEFT JOIN turnless_task_child_waits child_wait
          ON child_wait.parent_id=t.id AND child_wait.version=t.version
        WHERE t.project_id IN (${placeholders}) AND t.state!='done' AND t.updated_at<=?
          AND coalesce(${questionSql},'')!='human'
        ORDER BY t.updated_at,t.id LIMIT ?`,
        )
        .all(...projectArgs, staleThreshold, SECTION_LIMIT + 1) as Array<
        ScanRow & {
          state: string;
          answerer?: string | null;
          version: number;
          rawQuestion: string | null;
          nextAction: string | null;
        }
      >;
      const staleTasks = staleRows.slice(0, SECTION_LIMIT).map((row) => ({
        id: row.id,
        owner: row.owner,
        state: row.state,
        waitForJob: row.waitForJob ?? null,
        waitForMessageFrom: row.waitForMessageFrom ?? null,
        waitForTask: row.waitForTask ?? null,
        waitForChildren: Boolean(row.waitForChildren),
        waitingOn: waitingOnText(
          taskWaitingOn(store, {
            id: row.id,
            project_id: row.projectId,
            state: row.state,
            version: row.version,
            updated_at: row.updatedAt,
            question: row.rawQuestion,
            next_action: row.nextAction,
          }),
        ),
        updatedAt: row.updatedAt,
      }));

      const questionRows = store.db
        .prepare(
          `SELECT t.id, ${taskOwnerSql} AS owner, t.project_id AS projectId,
          coalesce(answerer_member.native_thread_id, ${questionSql}) AS answerer,
          CASE WHEN json_valid(t.question) THEN json_extract(t.question,'$.text') END AS question,
          t.updated_at AS updatedAt
        FROM turnless_tasks t
        LEFT JOIN turnless_task_members owner_member
          ON owner_member.project_id=t.project_id AND owner_member.actor=t.owner
        LEFT JOIN turnless_task_members answerer_member
          ON answerer_member.project_id=t.project_id AND answerer_member.actor=${questionSql}
        WHERE t.project_id IN (${placeholders}) AND t.state='waiting'
          AND coalesce(${questionSql},'')!='' AND ${questionSql}!='human'
          AND ${questionSql}!=t.owner AND t.updated_at<=?
        ORDER BY t.updated_at,t.id LIMIT ?`,
        )
        .all(
          ...projectArgs,
          DateTime.formatIso(DateTime.makeUnsafe(now - HOUR)),
          SECTION_LIMIT + 1,
        ) as ScanRow[];
      const unansweredQuestions = questionRows.slice(0, SECTION_LIMIT).map((row) => ({
        id: row.id,
        owner: row.owner,
        answerer: (row as ScanRow & { answerer?: string }).answerer ?? "",
        question: row.question ?? "",
        ageMinutes: ageMinutes(row.updatedAt, now),
      }));

      return {
        waitingOnHuman,
        seats: activeSeats,
        staleTasks,
        unansweredQuestions,
        truncated: {
          waitingOnHuman: humanRows.length > SECTION_LIMIT,
          staleTasks: staleRows.length > SECTION_LIMIT,
          unansweredQuestions: questionRows.length > SECTION_LIMIT,
        },
        generatedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      };
    },
    undefined,
    { readOnly: true },
  );
});
