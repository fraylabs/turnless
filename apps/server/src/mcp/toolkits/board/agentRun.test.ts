// @effect-diagnostics preferSchemaOverJson:off - assertions read the Board's JSON columns.
// @effect-diagnostics anyUnknownInErrorContext:off - refusal assertions read an intentionally opaque failure channel.
// @effect-diagnostics nodeBuiltinImport:off - the fixture exercises the real Board SQLite boundary.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type ServerProvider,
} from "@t3tools/contracts";
import { BoardStore, openExistingBoardStore } from "@turnless/board-engine";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { vi } from "vite-plus/test";

import { make, ProjectBoardService } from "../../ProjectBoardService.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { readBoardFacts } from "../../../turnless/humanSnapshot.ts";
import { ServerConfig } from "../../../config.ts";
import {
  STAYS_STUCK_MS,
  startAgentRunFollowUps,
  sweepAgentRuns,
  type AgentRunSweepOptions,
} from "../../../coordination/EphemeralWorkers.ts";
import { workflowHeartbeat } from "../../../coordination/WorkflowHeartbeat.ts";
import { actingSeat, clearAgentRunSeat, isAgentRunThreadId, runHolds } from "../../agentRunSeats.ts";
import { AGENT_RUN_REFUSED_COMMANDS } from "./agentRunCommands.ts";
import {
  AGENT_RUN_LIMIT_MS,
  AGENT_RUN_NO_DEADLINE,
  STAYS_HAND_BACK,
  agentAnswer,
  agentBudget,
  agentDone,
  agentRun,
  agentWait,
} from "./agentRun.ts";
import { installWorkSchema } from "../../../../../../turnless/modules/coordination/work-schema.mjs";
import {
  answerHumanTask,
  setTaskProjectEnabled,
} from "../../../../../../turnless/modules/coordination/tasks.mjs";
import {
  executeIssueCommand,
  installIssueSchema,
  readIssue,
} from "../../../../../../turnless/modules/coordination/issues.mjs";
import {
  executeSkillCommand,
  skillRuns,
  skillWriteBack,
} from "../../../../../../turnless/modules/coordination/skills.mjs";

import { workflowCommand } from "./workflow.ts";
import { installWorkflowSchema } from "../../../../../../turnless/modules/coordination/workflow-drafts.mjs";
import {
  recordStep,
  workflowState,
} from "../../../../../../turnless/modules/coordination/workflow-steps.mjs";

vi.mock("../../../agentBrowser/seatVault.ts", () => ({
  readSeatVault: vi.fn(async () => "synthetic"),
}));

const now = "2026-11-13T00:00:00.000Z";
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const character = ThreadId.make("character-thread");
const plain = ThreadId.make("plain-thread");

const sha256Fixture = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sha = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const skill = (id: string, name: string, instructions: string) => ({
  id,
  name,
  source: "local",
  instructions,
  sha256: sha(instructions),
});
const CUTTER = "---\nname: Cutter\nmodel: codex/gpt-5.5\nmodel-options: effort=high\n---\nCut the film into clips.";
const copies = [
  skill("cutter", "Cutter", CUTTER),
  skill("plain", "Plain", "No header here."),
  skill("broken", "Broken", "---\nmodel: gpt-5.5\n---\nBody."),
  skill("unserved", "Unserved", "---\nmodel: codex/gpt-9\n---\nBody."),
];

const account = (
  instanceId: string,
  priority: number,
  overrides: Partial<Record<string, unknown>> = {},
) =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: "codex",
    enabled: true,
    installed: true,
    availability: "available",
    auth: { status: "authenticated" },
    priority,
    models: [
      {
        slug: "gpt-5.5",
        name: "GPT-5.5",
        capabilities: {
          optionDescriptors: [
            { id: "effort", type: "select", options: [{ id: "low" }, { id: "high" }] },
          ],
        },
      },
    ],
    ...overrides,
  }) as unknown as ServerProvider;

// Pool order: highest priority first, among runnable (enabled, not errored or disabled),
// signed-in accounts whose catalog has the model.
const providers = [
  account("codex-low", 1),
  account("codex-best", 5),
  account("codex-signed-out", 9, { auth: { status: "unauthenticated" } }),
  account("codex-disabled", 8, { enabled: false }),
  account("codex-errored", 6, { status: "error" }),
  account("codex-status-disabled", 6, { status: "disabled" }),
  account("codex-old-catalog", 7, { models: [{ slug: "gpt-5", name: "GPT-5" }] }),
  account("claude", 10, {
    driver: "claudeAgent",
    models: [{ slug: "claude-opus", name: "Claude Opus", capabilities: { optionDescriptors: [] } }],
  }),
];

const shell = (id: ThreadId, title: string): OrchestrationThreadShell => ({
  id,
  projectId: projectA,
  title,
  modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  latestTurn: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  session: null,
  latestUserMessageAt: null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
});

// Seats for the agent.budget tests: another seat and two leads on project A, and a lead on a
// second project that shares A's database.
const seatX = ThreadId.make("seat-x");
const defaultLead = ThreadId.make("lead-default");
const entryLead = ThreadId.make("lead-entry");
const leadB = ThreadId.make("lead-b");
// Another seat on Board A, with no lead authority.
const unconfiguredSeat = ThreadId.make("unconfigured-seat");

// The orchestration events a sweep reads a run's turn start from, in memory: each turn
// start the fixture dispatches, and the capacity rows a test adds to it.
const orchestrationEvents = () => {
  const db = new NodeSqlite.DatabaseSync(":memory:");
  db.exec(`CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT,
    aggregate_kind TEXT, stream_id TEXT, event_type TEXT, command_id TEXT, payload_json TEXT)`);
  let n = 0;
  let unreadable = false;
  const add = (stream: string, type: string, payload: unknown) =>
    db
      .prepare(
        "INSERT INTO orchestration_events(event_id,aggregate_kind,stream_id,event_type,command_id,payload_json) VALUES(?,'thread',?,?,?,?)",
      )
      .run(`event-${++n}`, stream, type, `command-${n}`, JSON.stringify(payload));
  const read = (query: string, params: ReadonlyArray<string>) =>
    Effect.suspend(() =>
      unreadable
        ? Effect.fail("the events could not be read")
        : Effect.sync(() => db.prepare(query).all(...params)),
    );
  const activity = (
    stream: string,
    kind: string,
    payload: Record<string, unknown>,
    summary = kind,
  ) => add(stream, "thread.activity-appended", { activity: { kind, summary, payload } });
  return {
    sql: Object.assign(
      (parts: TemplateStringsArray, ...params: string[]) => read(parts.join("?"), params),
      { unsafe: (query: string, params: string[] = []) => read(query, params) },
    ) as unknown as SqlClient.SqlClient,
    /** The thread is sent `messageId` to start a turn. */
    start: (runId: string, messageId: string) => {
      add(runId, "thread.message-sent", { messageId, role: "user", text: "synthetic" });
      add(runId, "thread.turn-start-requested", { messageId });
    },
    /** The start for `messageId` is held on capacity, on quota until `nextCheckAt` unless `wait` says else. */
    hold: (
      runId: string,
      messageId: string,
      nextCheckAt: number | null,
      wait: { summary?: string; reason?: string; blocker?: Record<string, unknown> | null } = {},
    ) =>
      activity(
        runId,
        "provider.capacity.waiting",
        {
          eventId: `start-${messageId}`,
          requestId: messageId,
          reason: wait.reason ?? "waiting-for-subscription-quota",
          nextCheckAt,
          ...(wait.blocker === null ? {} : { blocker: wait.blocker ?? { kind: "over-quota" } }),
        },
        wait.summary ?? "Waiting for subscription quota",
      ),
    /** The account came back: the held start is claimed. */
    claim: (runId: string, messageId: string) =>
      activity(runId, "provider.capacity.claimed", { requestId: messageId }),
    accepted: (runId: string, messageId: string) =>
      activity(runId, "provider.turn.input.accepted", { requestId: messageId }),
    failed: (runId: string, messageId: string) =>
      activity(runId, "provider.turn.start.failed", { requestId: messageId }),
    stopped: (runId: string) => add(runId, "thread.session-stop-requested", {}),
    latest: () =>
      (
        db.prepare("SELECT max(sequence) AS latest FROM orchestration_events").get() as {
          latest: number;
        }
      ).latest,
    setUnreadable: (value: boolean) => {
      unreadable = value;
    },
    close: () => db.close(),
  };
};

function fixture(withBudgetSeats = false) {
  const events = orchestrationEvents();
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-run-")));
  NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "synthetic\n", { mode: 0o600 });
  const database = NodePath.join(root, "board.sqlite");
  const store = new BoardStore({ path: database });
  installWorkSchema(store);
  setTaskProjectEnabled(store, projectA, true);
  store.db
    .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,'owner',NULL,'active',1)")
    .run(projectA, character);
  if (withBudgetSeats) {
    setTaskProjectEnabled(store, projectB, true);
    for (const [project, seat] of [
      [projectA, seatX],
      [projectA, defaultLead],
      [projectA, entryLead],
      [projectA, unconfiguredSeat],
      [projectB, leadB],
    ] as const)
      store.db
        .prepare("INSERT INTO turnless_agent_roster VALUES(?,?,NULL,NULL,'active',0)")
        .run(project, seat);
  }
  store.close();
  NodeFS.writeFileSync(
    NodePath.join(root, "board-view.json"),
    JSON.stringify({
      version: "turnless.board-view.v2",
      projects: [
        { projectId: projectA, title: "A", database },
        ...(withBudgetSeats ? [{ projectId: projectB, title: "B", database }] : []),
      ],
    }),
    { mode: 0o600 },
  );
  const threads: OrchestrationThreadShell[] = [shell(character, "Character"), shell(plain, "Plain")];
  if (withBudgetSeats)
    threads.push(
      shell(seatX, "Seat X"),
      shell(defaultLead, "Default Lead"),
      shell(entryLead, "Entry Lead"),
      shell(unconfiguredSeat, "Unconfigured seat"),
      { ...shell(leadB, "Lead B"), projectId: projectB },
    );
  const commands: OrchestrationCommand[] = [];
  let detail: { messages: unknown[]; activities: unknown[] } = { messages: [], activities: [] };
  const query = {
    getShellSnapshot: () =>
      Effect.sync(() => ({
        snapshotSequence: 1,
        projects: [],
        threads: threads.filter((entry) => entry.archivedAt === null),
        updatedAt: now,
      })),
    getArchivedShellSnapshot: () =>
      Effect.sync(() => ({ snapshotSequence: 1, projects: [], threads: [], updatedAt: now })),
    getThreadShellById: (id: ThreadId) =>
      Effect.sync(() => Option.fromNullishOr(threads.find((entry) => entry.id === id))),
    getThreadDetailSnapshot: () => Effect.succeed(Option.none()),
    getThreadDetailById: () => Effect.sync(() => Option.some(detail)),
    getProjectShellById: (id: ProjectId) =>
      Effect.succeed(
        Option.some({
          id,
          workspaceRoot: root,
          allowedProviderInstanceIds: null,
        } as unknown as OrchestrationProjectShell),
      ),
  } as unknown as ProjectionSnapshotQuery["Service"];
  let bootSequence: number | undefined;
  const engine = {
    get bootSequence() {
      return bootSequence;
    },
    dispatch: (command: OrchestrationCommand) =>
      Effect.sync(() => {
        commands.push(command);
        if (command.type === "thread.turn.start")
          events.start(command.threadId, command.message.messageId);
        else if (command.type === "thread.create")
          threads.push({
            ...shell(command.threadId, command.title),
            modelSelection: command.modelSelection,
            runtimeMode: command.runtimeMode,
          });
        else if (command.type === "thread.archive") {
          const index = threads.findIndex((entry) => entry.id === command.threadId);
          if (index >= 0) threads[index] = { ...threads[index]!, archivedAt: now };
        }
        return { sequence: commands.length };
      }),
  } as unknown as OrchestrationEngineService["Service"];
  const scope = (invokingThreadId: ThreadId) => ({ invokingThreadId, projectId: projectA, threads });
  const scopeIn = (projectId: ProjectId, invokingThreadId: ThreadId) => ({ invokingThreadId, projectId, threads });
  // company/issues.json: a private regular file, as the lead check requires.
  const writeIssues = (config: unknown) => {
    NodeFS.mkdirSync(NodePath.join(root, "company"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(root, "company", "issues.json"), JSON.stringify(config), { mode: 0o600 });
  };
  const sql = (statement: string, ...params: string[]) => {
    const db = openExistingBoardStore({ path: database, readOnly: true });
    try {
      return db.db.prepare(statement).all(...params) as Array<Record<string, unknown>>;
    } finally {
      db.close();
    }
  };
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const board = yield* make(root, query);
      return yield* effect.pipe(Effect.provideService(ProjectBoardService, board));
    }).pipe(
      Effect.provideService(ProjectionSnapshotQuery, query),
      Effect.provideService(OrchestrationEngineService, engine),
      Effect.provideService(ProviderRegistry, {
        getProviders: Effect.succeed(providers),
      } as unknown as ProviderRegistry["Service"]),
      Effect.provideService(ServerSettingsService, {
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          skillInventory: { copies, roles: [] },
        }),
      } as unknown as ServerSettingsService["Service"]),
      Effect.provideService(ServerConfig, { attachmentsDir: root, stateDir: root } as unknown as ServerConfig["Service"]),
      Effect.provideService(SqlClient.SqlClient, events.sql),
    );
  const setThread = (id: ThreadId, change: Partial<OrchestrationThreadShell>) => {
    const index = threads.findIndex((entry) => entry.id === id);
    threads[index] = { ...threads[index]!, ...change };
  };
  return {
    root,
    database,
    threads,
    commands,
    scope,
    scopeIn,
    writeIssues,
    sql,
    provide,
    setThread,
    setDetail: (next: typeof detail) => {
      detail = next;
    },
    events,
    /** Turnless restarts: it forgets its runs, and every event so far is from before the boot. */
    restart: (...runIds: ReadonlyArray<string>) => {
      for (const runId of runIds) clearAgentRunSeat(runId);
      bootSequence = events.latest();
    },
    cleanup: () => {
      events.close();
      // Pinned skill folders are read-only; make them removable first.
      const writable = (dir: string) => {
        NodeFS.chmodSync(dir, 0o755);
        for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true }))
          if (entry.isDirectory()) writable(NodePath.join(dir, entry.name));
      };
      writable(root);
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}


it.layer(NodeServices.layer)("agent.run", (it) => {
  it.effect("refuses a skill with no model, a malformed header, or no account that serves it, with one line", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        for (const [name, expected] of [
          ["missing", 'No skill "missing" in this environment; see skills.list.'],
          ["broken", "The skill header's model must read"],
          ["unserved", "No enabled, signed-in codex account in this project serves gpt-9."],
        ] as const) {
          const refusal = yield* f
            .provide(agentRun(f.scope(character), { command: "agent.run", skill: name, brief: "Go." }))
            .pipe(Effect.flip);
          const detail = (refusal as unknown as { readonly detail: string }).detail;
          expect(detail).toContain(expected);
          expect(detail).not.toContain("\n");
        }
        // Nothing started, nothing recorded.
        expect(f.commands).toEqual([]);
        expect(f.threads.some((entry) => entry.id.startsWith("agent-run-"))).toBe(false);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("starts a hidden run with no roster row whose first and only input is the skill and the brief", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const rosterBefore = f.sql("SELECT * FROM turnless_agent_roster");
        const started = yield* f.provide(
          agentRun(f.scope(character), { command: "agent.run", skill: "Cutter", brief: "Cut the launch film." }),
        );
        expect(started).toMatchObject({ skill: "Cutter", model: "codex/gpt-5.5" });
        expect(started.runId.startsWith("agent-run-")).toBe(true);
        // The model and account come from the header and the pool, not the caller.
        expect(f.commands.map((command) => command.type)).toEqual(["thread.create", "thread.turn.start"]);
        const [create, start] = f.commands as [
          Extract<OrchestrationCommand, { type: "thread.create" }>,
          Extract<OrchestrationCommand, { type: "thread.turn.start" }>,
        ];
        expect(create).toMatchObject({
          threadId: started.runId,
          projectId: projectA,
          kind: "agent",
          modelSelection: {
            instanceId: "codex-best",
            model: "gpt-5.5",
            options: [{ id: "effort", value: "high" }],
          },
          runtimeMode: "full-access",
        });
        expect(start.message.text).toBe(
          [
            "Skill: Cutter",
            CUTTER,
            "",
            "Brief:",
            "Cut the launch film.",
            "",
            "Your final message is your result; it goes back to whoever started this run.",
            skillWriteBack("Cutter", false),
          ].join("\n"),
        );
        expect(start.message.attachments).toEqual([]);
        expect(f.sql("SELECT * FROM turnless_agent_roster")).toEqual(rosterBefore);
        expect(f.sql("SELECT owner, skill_name FROM turnless_agent_runs WHERE ended_at IS NULL")).toEqual([
          { owner: character, skill_name: "Cutter" },
        ]);
        const [row] = f.sql("SELECT started_at, deadline_at FROM turnless_agent_runs");
        expect(
          Date.parse(String(row!.deadline_at)) - Date.parse(String(row!.started_at)),
        ).toBeGreaterThanOrEqual(AGENT_RUN_LIMIT_MS - 1_000);
        // It acts as its character.
        expect(actingSeat(started.runId)).toBe(character);
        clearAgentRunSeat(started.runId);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("joins the item it names, and refuses a closed item before starting", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const store = openExistingBoardStore({ path: f.database, readOnly: false });
        try {
          installIssueSchema(store);
          const add = store.db.prepare(
            `INSERT INTO turnless_issues(id,project_id,title,body,opener,opener_name,opener_project,state,opened_at,updated_at)
            VALUES(?,?,?,?,'someone','someone',?,?,?,?)`,
          );
          add.run("item-1", projectA, "Launch film", "Cut it", projectA, "open", now, now);
          add.run("item-2", projectA, "Old film", "Done", projectA, "closed", now, now);
        } finally {
          store.close();
        }
        const exit = yield* f
          .provide(agentRun(f.scope(character), { command: "agent.run", skill: "cutter", brief: "Go.", issue: 2 }))
          .pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        // Refused before anything starts: no thread, and no run table or row.
        expect(f.commands).toEqual([]);
        const runTable = f.sql("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turnless_agent_runs'");
        if (runTable.length > 0) expect(f.sql("SELECT run_id FROM turnless_agent_runs")).toEqual([]);
        const started = yield* f.provide(
          agentRun(f.scope(character), { command: "agent.run", skill: "cutter", brief: "Cut it.", issue: 1 }),
        );
        expect(f.sql("SELECT issue, kind, ref, via FROM turnless_issue_work")).toEqual([
          { issue: 1, kind: "run", ref: started.runId, via: "explicit" },
        ]);
        clearAgentRunSeat(started.runId);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("0491-A: hands a versioned skill at one version, its whole folder, and records what it was handed on the run and its item", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const repo = NodePath.join(f.root, "company", "skills");
        const store = openExistingBoardStore({ path: f.database, readOnly: false });
        const principal = {
          actor: character,
          projectId: projectA,
          nativeThreadId: character,
          rosterThreads: [{ id: character, projectId: projectA, title: "Character" }],
          attachedProjectIds: new Set([projectA]),
        };
        try {
          installIssueSchema(store);
          store.db
            .prepare(
              `INSERT INTO turnless_issues(id,project_id,title,body,opener,opener_name,opener_project,state,opened_at,updated_at)
              VALUES('item-1',?,'Launch film','Cut it','someone','someone',?,'open',?,?)`,
            )
            .run(projectA, projectA, now, now);
          executeSkillCommand(
            store,
            principal,
            {
              command: "skills.create",
              key: "c",
              name: "film",
              text: "---\nmodel: codex/gpt-5.5\n---\nEvery shot has a gag.",
              files: [{ path: "cut.sh", text: "echo v1\n", executable: true }],
            },
            repo,
          );
          // The script changes only with a new version.
          executeSkillCommand(
            store,
            principal,
            {
              command: "skills.update",
              key: "u",
              skill: "film",
              files: [{ path: "cut.sh", text: "echo v2\n", executable: true }],
              reason: "A faster cut.",
            },
            repo,
          );
        } finally {
          store.close();
        }
        // An unknown version is refused before anything starts.
        const refusal = yield* f
          .provide(agentRun(f.scope(character), { command: "agent.run", skill: "film", brief: "Go.", version: 7 }))
          .pipe(Effect.flip);
        expect((refusal as unknown as { readonly detail: string }).detail).toContain("has no version 7");
        // A library copy has no versions to pick from.
        const unversioned = yield* f
          .provide(agentRun(f.scope(character), { command: "agent.run", skill: "cutter", brief: "Go.", version: 1 }))
          .pipe(Effect.flip);
        expect((unversioned as unknown as { readonly detail: string }).detail).toBe(
          "Skill Cutter has no versions; leave out version.",
        );
        expect(f.commands).toEqual([]);

        const started = yield* f.provide(
          agentRun(f.scope(character), {
            command: "agent.run",
            skill: "film",
            brief: "Cut the launch film.",
            version: 1,
            issue: 1,
          }),
        );
        expect(started).toMatchObject({ skill: "film", model: "codex/gpt-5.5", version: 1 });
        expect(started.commit).toMatch(/^[a-f0-9]{40,64}$/);
        const start = f.commands.find(
          (command): command is Extract<OrchestrationCommand, { type: "thread.turn.start" }> =>
            command.type === "thread.turn.start",
        )!;
        const text = start.message.text;
        expect(text).toContain("Every shot has a gag.");
        expect(text).toContain('skills.propose {key, skill: "film"');
        expect(text).toContain('one "Guessed: <what>" line');
        // The whole folder at version 1: its script is v1's.
        const folder = JSON.parse(/pinned read-only folder: ("(?:[^"\\]|\\.)*")/.exec(text)![1]!) as string;
        expect(NodeFS.readFileSync(NodePath.join(folder, "cut.sh"), "utf8")).toBe("echo v1\n");
        expect(
          f.sql("SELECT skill_name, skill_version, skill_commit, model, issue, handed FROM turnless_agent_runs"),
        ).toEqual([
          {
            skill_name: "film",
            skill_version: 1,
            skill_commit: started.commit,
            model: "codex/gpt-5.5",
            issue: 1,
            handed: text,
          },
        ]);
        expect(f.sql("SELECT issue, kind, ref FROM turnless_issue_work")).toEqual([
          { issue: 1, kind: "run", ref: started.runId },
        ]);
        clearAgentRunSeat(started.runId);

        // No version: the current one, with v2's script.
        const current = yield* f.provide(
          agentRun(f.scope(character), { command: "agent.run", skill: "film", brief: "Again." }),
        );
        expect(current.version).toBe(2);
        const again = (f.commands.at(-1) as Extract<OrchestrationCommand, { type: "thread.turn.start" }>).message.text;
        const folder2 = JSON.parse(/pinned read-only folder: ("(?:[^"\\]|\\.)*")/.exec(again)![1]!) as string;
        expect(NodeFS.readFileSync(NodePath.join(folder2, "cut.sh"), "utf8")).toBe("echo v2\n");
        clearAgentRunSeat(current.runId);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("0491-B: takes the model named, else the skill header's, else the character's own, and changes no one's model", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const own = f.threads.find((thread) => thread.id === character)!.modelSelection;
        const create = () =>
          f.commands.findLast(
            (command): command is Extract<OrchestrationCommand, { type: "thread.create" }> =>
              command.type === "thread.create",
          )!;
        // Named beats the header.
        const named = yield* f.provide(
          agentRun(f.scope(character), {
            command: "agent.run",
            skill: "Cutter",
            brief: "Go.",
            model: "claudeAgent/claude-opus",
          }),
        );
        expect(named.model).toBe("claudeAgent/claude-opus");
        expect(create().modelSelection).toEqual({ instanceId: "claude", model: "claude-opus" });
        clearAgentRunSeat(named.runId);
        // No header: the character's own model.
        const fallback = yield* f.provide(
          agentRun(f.scope(character), { command: "agent.run", skill: "plain", brief: "Go." }),
        );
        expect(fallback.model).toBe("claudeAgent/claude-opus");
        expect(create().modelSelection).toEqual({ instanceId: "claude", model: "claude-opus" });
        clearAgentRunSeat(fallback.runId);
        // Named beats the character's own; the account still comes from the pool.
        const pooled = yield* f.provide(
          agentRun(f.scope(character), { command: "agent.run", skill: "plain", brief: "Go.", model: "codex/gpt-5.5" }),
        );
        expect(create().modelSelection).toEqual({ instanceId: "codex-best", model: "gpt-5.5" });
        clearAgentRunSeat(pooled.runId);
        // The account check still holds for a named model, and a malformed one is refused.
        const before = f.commands.length;
        for (const [model, expected] of [
          ["codex/gpt-9", "No enabled, signed-in codex account in this project serves gpt-9."],
          ["gpt-5.5", 'model must read "<provider>/<model id>", for example "codex/gpt-5.5".'],
        ] as const) {
          const refusal = yield* f
            .provide(agentRun(f.scope(character), { command: "agent.run", skill: "Cutter", brief: "Go.", model }))
            .pipe(Effect.flip);
          expect((refusal as unknown as { readonly detail: string }).detail).toContain(expected);
        }
        expect(f.commands.length).toBe(before);
        // No character's own model or account changed.
        expect(f.threads.find((thread) => thread.id === character)!.modelSelection).toEqual(own);
        expect(
          f.commands.filter((command) => command.type !== "thread.create" && command.type !== "thread.turn.start"),
        ).toEqual([]);
        expect(f.sql("SELECT model FROM turnless_agent_runs ORDER BY rowid").map((row) => row.model)).toEqual([
          "claudeAgent/claude-opus",
          "claudeAgent/claude-opus",
          "codex/gpt-5.5",
        ]);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("M3 / 0491-C: copies held files and in-folder links, and refuses links outside the folder", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        NodeFS.mkdirSync(NodePath.join(f.root, "notes"));
        NodeFS.writeFileSync(NodePath.join(f.root, "notes", "a.txt"), "a\n");
        NodeFS.writeFileSync(NodePath.join(f.root, "b.txt"), "b\n");
        NodeFS.writeFileSync(NodePath.join(f.root, "secret.txt"), "no\n");
        // A file outside the character's folder is refused before anything starts.
        const outside = yield* f
          .provide(
            agentRun(f.scope(character), {
              command: "agent.run",
              skill: "cutter",
              brief: "Go.",
              holds: { files: ["../elsewhere.txt"] },
            }),
          )
          .pipe(Effect.flip);
        expect((outside as unknown as { readonly detail: string }).detail).toContain("is outside");
        expect(f.commands).toEqual([]);

        // M3: a directory walk applies the same boundary to its links.
        const sibling = NodeFS.mkdtempSync(NodePath.join(NodePath.dirname(f.root), "synthetic-held-files-"));
        try {
          NodeFS.symlinkSync(sibling, NodePath.join(f.root, "notes", "outside"));
          const outsideLink = yield* f.provide(agentRun(f.scope(character), {
            command: "agent.run",
            skill: "cutter",
            brief: "Go.",
            holds: { files: ["notes"] },
          })).pipe(Effect.flip);
          expect(outsideLink.detail).toContain("resolves outside the character's folder");
          expect(f.commands).toEqual([]);
        } finally {
          NodeFS.unlinkSync(NodePath.join(f.root, "notes", "outside"));
          NodeFS.rmSync(sibling, { recursive: true });
        }
        NodeFS.symlinkSync("a.txt", NodePath.join(f.root, "notes", "inside.txt"));

        const holds = { files: ["notes/inside.txt", "b.txt"], sites: ["x-com"], vaultPaths: ["/acme/x/"] };
        const started = yield* f.provide(
          agentRun(f.scope(character), { command: "agent.run", skill: "cutter", brief: "Post it.", holds }),
        );
        const workdir = NodePath.join(f.root, "agent-runs", started.runId);
        expect(started.workdir).toBe(workdir);
        expect(NodeFS.readFileSync(NodePath.join(workdir, "notes", "inside.txt"), "utf8")).toBe("a\n");
        expect(NodeFS.readFileSync(NodePath.join(workdir, "b.txt"), "utf8")).toBe("b\n");
        expect(NodeFS.existsSync(NodePath.join(workdir, "secret.txt"))).toBe(false);
        const [create, start] = f.commands as [
          Extract<OrchestrationCommand, { type: "thread.create" }>,
          Extract<OrchestrationCommand, { type: "thread.turn.start" }>,
        ];
        expect(create.worktreePath).toBe(workdir);
        expect(start.message.text).toContain(`You start in ${workdir}, holding copies of only: notes/inside.txt, b.txt.`);
        // The lists are what the run's routes check, and on its record.
        expect(runHolds(started.runId)).toEqual(holds);
        expect(f.sql("SELECT holds, workdir FROM turnless_agent_runs")).toEqual([
          { holds: JSON.stringify(holds), workdir },
        ]);
        // Ending the run drops its lists with its access.
        clearAgentRunSeat(started.runId);
        expect(runHolds(started.runId)).toBeUndefined();
        // No holds: as before.
        const plainRun = yield* f.provide(
          agentRun(f.scope(character), { command: "agent.run", skill: "cutter", brief: "Go." }),
        );
        expect(runHolds(plainRun.runId)).toBeUndefined();
        expect(
          (f.commands.at(-2) as Extract<OrchestrationCommand, { type: "thread.create" }>).worktreePath,
        ).toBeNull();
        clearAgentRunSeat(plainRun.runId);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("0491-A: keeps a run's tokens as they come, then its guesses and the files it made", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        NodeFS.writeFileSync(NodePath.join(f.root, "b.txt"), "b\n");
        const started = yield* f.provide(
          agentRun(f.scope(character), {
            command: "agent.run",
            skill: "cutter",
            brief: "Cut it.",
            holds: { files: ["b.txt"] },
          }),
        );
        const sweep = (nowMs: number) => f.provide(sweepAgentRuns(f.database, f.threads, nowMs));
        const t0 = yield* Clock.currentTimeMillis;
        // Still going: what its driver reported so far is kept on the run, so it
        // outlasts the session of the character waiting on it.
        f.setDetail({
          messages: [],
          activities: [
            { kind: "context-window.updated", payload: { usedTokens: 700 } },
            { kind: "context-window.updated", payload: { usedTokens: 900 } },
          ],
        });
        expect(yield* sweep(t0)).toEqual([]);
        expect(f.sql("SELECT tokens, tokens_note, ended_at FROM turnless_agent_runs")).toEqual([
          {
            tokens: 900,
            tokens_note: "Tokens of its largest turn: its driver reported no running total.",
            ended_at: null,
          },
        ]);

        const workdir = started.workdir!;
        NodeFS.writeFileSync(NodePath.join(workdir, "b.txt"), "b, cut\n");
        NodeFS.writeFileSync(NodePath.join(workdir, "clip.mp4"), "clip");
        f.setThread(ThreadId.make(started.runId), {
          latestTurn: {
            turnId: TurnId.make("turn-1"),
            state: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            assistantMessageId: null,
          } as OrchestrationThreadShell["latestTurn"],
          session: {
            threadId: ThreadId.make(started.runId),
            status: "ready",
            providerName: null,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        });
        f.setDetail({
          messages: [
            {
              role: "assistant",
              text: "Cut one clip.\nGuessed: the brand font\nGuessed: the clip length\nMade: clip.mp4",
            },
          ],
          activities: [
            { kind: "context-window.updated", payload: { usedTokens: 900 } },
            { kind: "context-window.updated", payload: { totalProcessedTokens: 52_000, usedTokens: 1_000 } },
          ],
        });
        expect(yield* sweep(t0 + 1_000)).toEqual([started.runId]);
        const [row] = f.sql("SELECT tokens, tokens_note, guesses, made FROM turnless_agent_runs");
        expect(row).toMatchObject({
          tokens: 52_000,
          tokens_note: "Total processed tokens, as its driver reported them.",
          guesses: JSON.stringify(["the brand font", "the clip length"]),
        });
        expect((JSON.parse(String(row!.made)) as string[]).toSorted()).toEqual(
          ["clip.mp4", NodePath.join(workdir, "b.txt"), NodePath.join(workdir, "clip.mp4")].toSorted(),
        );
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("0494-63: keeps a run's tokens in three parts and says them in its finished message", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const started = yield* f.provide(
          agentRun(f.scope(character), { command: "agent.run", skill: "cutter", brief: "Cut it." }),
        );
        const sweep = (nowMs: number) => f.provide(sweepAgentRuns(f.database, f.threads, nowMs));
        const t0 = yield* Clock.currentTimeMillis;
        // Still going: the split its driver reported so far is kept; a later, smaller sample never lowers it.
        f.setDetail({
          messages: [],
          activities: [
            {
              kind: "context-window.updated",
              payload: {
                usedTokens: 900,
                totalProcessedTokens: 52_000,
                totalFreshInputTokens: 1_400,
                totalCacheCreationInputTokens: 400,
                totalCachedInputTokens: 48_000,
                totalOutputTokens: 2_600,
              },
            },
            {
              kind: "context-window.updated",
              payload: { usedTokens: 800, totalFreshInputTokens: 10, totalOutputTokens: 5 },
            },
          ],
        });
        expect(yield* sweep(t0)).toEqual([]);
        expect(f.sql("SELECT tokens, token_parts FROM turnless_agent_runs")).toEqual([
          {
            tokens: 52_000,
            token_parts: JSON.stringify({
              freshInput: 1_400,
              cacheCreation: 400,
              cachedInput: 48_000,
              output: 2_600,
            }),
          },
        ]);
        f.setThread(ThreadId.make(started.runId), {
          latestTurn: {
            turnId: TurnId.make("turn-1"),
            state: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            assistantMessageId: null,
          } as OrchestrationThreadShell["latestTurn"],
          session: {
            threadId: ThreadId.make(started.runId),
            status: "ready",
            providerName: null,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        });
        f.setDetail({
          messages: [{ role: "assistant", text: "Cut one clip." }],
          activities: [
            {
              kind: "context-window.updated",
              payload: {
                usedTokens: 900,
                totalProcessedTokens: 52_000,
                totalFreshInputTokens: 1_400,
                totalCacheCreationInputTokens: 400,
                totalCachedInputTokens: 48_000,
                totalOutputTokens: 2_600,
              },
            },
          ],
        });
        expect(yield* sweep(t0 + 1_000)).toEqual([started.runId]);
        const message = f.sql(
          "SELECT body FROM revisions WHERE message_id=?",
          `agent-run-result:${started.runId}`,
        )[0]?.body;
        expect(message).toBe(
          "Agent run Cutter finished: Cut one clip.\n\n(52000 tokens: 1400 fresh input (400 of it cache creation), 48000 cached input re-read, 2600 output)",
        );
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("0494-63: a part its driver didn't report is said so in the message, never shown as 0", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const started = yield* f.provide(
          agentRun(f.scope(character), { command: "agent.run", skill: "cutter", brief: "Cut it." }),
        );
        f.setThread(ThreadId.make(started.runId), {
          latestTurn: {
            turnId: TurnId.make("turn-1"),
            state: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            assistantMessageId: null,
          } as OrchestrationThreadShell["latestTurn"],
          session: {
            threadId: ThreadId.make(started.runId),
            status: "ready",
            providerName: null,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        });
        f.setDetail({
          messages: [{ role: "assistant", text: "Done." }],
          activities: [
            {
              kind: "context-window.updated",
              payload: {
                usedTokens: 100,
                totalProcessedTokens: 9_000,
                totalFreshInputTokens: 1_000,
                totalOutputTokens: 1_000,
              },
            },
          ],
        });
        const t0 = yield* Clock.currentTimeMillis;
        expect(yield* f.provide(sweepAgentRuns(f.database, f.threads, t0))).toEqual([started.runId]);
        const message = f.sql(
          "SELECT body FROM revisions WHERE message_id=?",
          `agent-run-result:${started.runId}`,
        )[0]?.body;
        expect(message).toBe(
          "Agent run Cutter finished: Done.\n\n(9000 tokens: 1000 fresh input, cached input not reported, 1000 output)",
        );
        expect(f.sql("SELECT token_parts FROM turnless_agent_runs")[0]?.token_parts).toBe(
          JSON.stringify({ freshInput: 1_000, cacheCreation: null, cachedInput: null, output: 1_000 }),
        );
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("is only for roster seats", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const exit = yield* f
          .provide(agentRun(f.scope(plain), { command: "agent.run", skill: "cutter", brief: "Go." }))
          .pipe(Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(f.commands).toEqual([]);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("121 sends the result or the approval kind and shortened command, then retires the thread", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        const start = () =>
          f.provide(
            agentRun(f.scope(character), { command: "agent.run", skill: "cutter", brief: "Cut it." }),
          );
        const done = yield* start();
        const asks = yield* start();
        const late = yield* start();
        const orphan = yield* start();
        const fresh = yield* start();
        const sweep = (nowMs: number) =>
          f.provide(sweepAgentRuns(f.database, f.threads, nowMs));

        const t0 = yield* Clock.currentTimeMillis;
        // Still going: nothing ends.
        expect(yield* sweep(t0)).toEqual([]);

        f.setThread(ThreadId.make(done.runId), {
          latestTurn: {
            turnId: TurnId.make("turn-1"),
            state: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            assistantMessageId: null,
          } as OrchestrationThreadShell["latestTurn"],
          session: {
            threadId: ThreadId.make(done.runId),
            status: "ready",
            providerName: null,
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        });
        f.setDetail({
          messages: [
            { role: "user", text: "Cut it." },
            { role: "assistant", text: "Cut 3 clips: a, b, c." },
          ],
          activities: [
            { kind: "context-window.updated", payload: { totalProcessedTokens: 4321 } },
            {
              kind: "approval.requested",
              payload: {
                requestId: "fixture-command-approval",
                requestKind: "command",
                detail: "git commit -m fixture-only-message SAMPLE_ENV=synthetic",
              },
            },
          ],
        });
        f.setThread(ThreadId.make(asks.runId), { hasPendingApprovals: true });
        clearAgentRunSeat(orphan.runId);
        // Past the limit for the rest.
        f.setThread(ThreadId.make(fresh.runId), { archivedAt: now });
        const ended = yield* sweep(t0 + 30_000);
        expect(ended.toSorted()).toEqual([done.runId, asks.runId, orphan.runId].toSorted());
        expect((yield* sweep(t0 + AGENT_RUN_LIMIT_MS + 1_000)).toSorted()).toEqual(
          [late.runId, fresh.runId].toSorted(),
        );

        const body = (runId: string) =>
          f.sql(
            `SELECT r.body, d.recipient, d.state FROM revisions r
            JOIN turnless_message_deliveries d ON d.message_id=r.message_id WHERE r.message_id=?`,
            `agent-run-result:${runId}`,
          );
        expect(body(done.runId)).toEqual([
          {
            body: "Agent run Cutter finished: Cut 3 clips: a, b, c.\n\n(4321 tokens; its driver gave no split)",
            recipient: character,
            state: "queued",
          },
        ]);
        expect(body(asks.runId)[0]?.body).toBe(
          "Agent run Cutter stopped: it stopped to ask for command approval (git commit …).",
        );
        expect(body(orphan.runId)[0]?.body).toBe("Agent run Cutter stopped: Turnless restarted while it ran.");
        expect(body(late.runId)[0]?.body).toBe("Agent run Cutter stopped: it reached its 60-minute limit.");
        expect(body(fresh.runId)[0]?.body).toBe("Agent run Cutter stopped: its thread is gone.");
        expect(f.sql("SELECT run_id FROM turnless_agent_runs WHERE ended_at IS NULL")).toEqual([]);
        // Each ended thread loses its access and is archived.
        for (const runId of [done.runId, asks.runId, orphan.runId, late.runId])
          expect(actingSeat(runId)).toBeUndefined();
        expect(
          f.commands
            .filter((command) => command.type === "thread.archive")
            .map((command) => (command as { threadId: string }).threadId)
            .toSorted(),
        ).toEqual([done.runId, asks.runId, orphan.runId, late.runId].toSorted());
        // Never again.
        expect(yield* sweep(t0 + 2 * AGENT_RUN_LIMIT_MS)).toEqual([]);
      } finally {
        f.cleanup();
      }
    }),
  );
});

// A run that stays with its work: it keeps going across waits and turns until it
// says it is done, and its guard stops it when it is stuck, looping or over budget.
type Fixture = ReturnType<typeof fixture>;
type TurnStart = Extract<OrchestrationCommand, { type: "thread.turn.start" }>;

const addItem = (f: Fixture) => {
  const store = openExistingBoardStore({ path: f.database, readOnly: false });
  try {
    installIssueSchema(store);
    store.db
      .prepare(
        `INSERT INTO turnless_issues(id,project_id,title,body,opener,opener_name,opener_project,state,opened_at,updated_at)
        VALUES('item-1',?,'Launch film','Cut it','someone','someone',?,'open',?,?)`,
      )
      .run(projectA, projectA, now, now);
  } finally {
    store.close();
  }
};

it.layer(NodeServices.layer)("workflow commands", (it) => {
  it.effect(
    "0315 R4: the Board refuses off-step writes and executes open, request and merge for the named seat",
    () =>
      Effect.gen(function* () {
        const f = fixture(true);
        try {
          addItem(f);
          const scope = f.scope(character);
          const owner = yield* f.provide(
            Effect.flatMap(ProjectBoardService, (service) =>
              service.roster(f.scope(seatX), (_store, principal) => principal.actor),
            ),
          );
          const board = <A>(
            use: (store: BoardStore, principal: { actor: string; projectId: string }) => A,
          ) =>
            f.provide(Effect.flatMap(ProjectBoardService, (service) => service.roster(scope, use)));
          const at = "2026-11-13T00:00:00.000Z";
          yield* TestClock.setTime(Date.parse(at));
          const head = "a".repeat(40);
          const sha = "b".repeat(40);
          const repository = { slug: "sample-org/sample-repo", id: "10" };
          const repo = { id: 10, full_name: repository.slug, default_branch: "main" };
          const candidate = { head, title: "Sample", body: "Sample", marker: "Sample" };
          const step = {
            repository,
            headRepository: repository,
            headRef: "sample-branch",
            candidate,
            phase: "waiting",
            round: 0,
            passes: {},
            index: 4,
          };
          const binding = yield* board((store, principal) => {
            installWorkflowSchema(store);
            store.db
              .prepare("UPDATE turnless_issues SET owner=?,owner_project=? WHERE number=1")
              .run(owner, principal.projectId);
            const definition = {
              ...step,
              workflow: {
                github: {
                  actor: principal.actor,
                  seat: character,
                  login: "sample-executor",
                  vaultPath: "/sample/github",
                  techLead: "sample-lead",
                  reviewer: "sample-reviewer",
                  reviewBot: "sample-bot[bot]",
                },
                steps: [
                  "ownerYes",
                  "ownerYes",
                  "outsideYes",
                  "ownerYes",
                  "conditions",
                  "outsideYes",
                  "ownerYes",
                ].map((kind) => ({ kind })),
              },
            };
            recordStep(store, 1, principal.actor, "step.started", "Sample", definition, "start");
            return definition;
          });
          const nextHead = "c".repeat(40);
          let observedHead = head;
          let failRead = false;
          let failedChecks = false;
          let requestAt = "";
          let laterRequest = false;
          let opened = false;
          let requested = false;
          let rejectOpen = true;
          let recordRequest = false;
          let rejectRequest = true;
          let alreadyRequested = false;
          const writes: string[] = [];
          const pull = {
            number: 12,
            html_url: "https://github.com/sample-org/sample-repo/pull/12",
            base: { repo },
            head: { sha: head, ref: step.headRef, repo },
            created_at: at,
            merged_at: null,
            requested_reviewers: [],
          };
          const response = (value: unknown, status = 200) =>
            new Response(JSON.stringify(value), { status });
          vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
            const path = url.pathname.replace(`/repos/${repository.slug}`, "/repo");
            switch (path) {
              case "/user":
                return response({ login: "sample-executor" });
              case "/repo":
                return response(repo);
              case "/repo/branches/sample-branch":
                return response({ commit: { sha: head } });
              case "/repo/pulls": {
                if (init.method !== "POST")
                  return response(
                    opened ? [{ ...pull, head: { ...pull.head, sha: observedHead } }] : [],
                  );
                writes.push("open");
                if (rejectOpen) return response({}, 502);
                opened = true;
                return response(pull, 201);
              }
              case "/repo/pulls/12/reviews":
                return response([]);
              case "/repo/pulls/12":
                if (failRead) return response({}, 502);
                return response({
                  ...pull,
                  head: { ...pull.head, sha: observedHead },
                  requested_reviewers: alreadyRequested ? [{ login: "sample-reviewer" }] : [],
                });
              case "/graphql":
                return String(init.body).includes("statusCheckRollup")
                  ? response({
                      data: {
                        repository: {
                          object: {
                            statusCheckRollup: { state: failedChecks ? "FAILURE" : "SUCCESS" },
                          },
                        },
                      },
                    })
                  : response({
                      data: {
                        repository: {
                          pullRequest: { reviewThreads: { totalCount: 0, nodes: [] } },
                        },
                      },
                    });
              case "/repo/pulls/12/requested_reviewers":
                writes.push("request");
                if (rejectRequest) return response({}, 502);
                requested = recordRequest;
                if (requested) {
                  const row = f.sql(
                    "SELECT started_at FROM turnless_workflow_operations WHERE action='requestReviewer' AND receipt IS NULL",
                  )[0];
                  requestAt = String(row?.started_at).replace(/\.\d{3}Z$/, "Z");
                }
                return response(pull, 201);
              case "/repo/issues/12/timeline": {
                const event = {
                  id: 55,
                  event: "review_requested",
                  actor: { login: "sample-executor" },
                  requested_reviewer: { login: "sample-reviewer" },
                  created_at: requestAt,
                };
                return response(
                  requested ? (laterRequest ? [event, { ...event, id: 56 }] : [event]) : [],
                );
              }
              case "/repo/pulls/12/merge":
                writes.push("merge");
                expect(JSON.parse(String(init.body))).toEqual({ sha: observedHead });
                return response({ merged: true, sha });
              default:
                throw Error("Unexpected workflow endpoint");
            }
          });
          const command = (name: "pr.open" | "pr.requestReviewer" | "pr.merge", caller = scope) =>
            f.provide(workflowCommand(caller, { command: name, issue: 1 }));
          expect(detailOf(yield* command("pr.open").pipe(Effect.flip))).toMatch(/Step 4/);
          expect(detailOf(yield* command("pr.requestReviewer").pipe(Effect.flip))).toMatch(
            /Step 5/,
          );
          expect(detailOf(yield* command("pr.merge").pipe(Effect.flip))).toContain(
            "Step 7: merge after the company owner approves this revision.",
          );
          expect(writes).toEqual([]);
          yield* board((store, principal) =>
            recordStep(
              store,
              1,
              principal.actor,
              "step.yes",
              "Approved",
              {
                ...binding,
                approval: sha256Fixture(candidate),
              },
              "open",
            ),
          );
          const expire = () =>
            board((store) =>
              store.db
                .prepare(
                  "UPDATE turnless_workflow_operations SET started_at=? WHERE receipt IS NULL",
                )
                .run("2026-11-12T23:58:00Z"),
            );
          expect(detailOf(yield* command("pr.open").pipe(Effect.flip))).toMatch(/502/);
          expect(detailOf(yield* command("pr.open").pipe(Effect.flip))).toMatch(/unresolved/);
          yield* expire();
          expect(detailOf(yield* command("pr.open").pipe(Effect.flip))).toMatch(
            /GitHub did not open/,
          );
          expect(writes).toEqual(["open"]);
          rejectOpen = false;
          expect(yield* command("pr.open")).toMatchObject({ result: { number: 12, head } });
          expect(detailOf(yield* command("pr.requestReviewer").pipe(Effect.flip))).toMatch(/502/);
          yield* expire();
          expect(detailOf(yield* command("pr.requestReviewer").pipe(Effect.flip))).toMatch(
            /GitHub did not record/,
          );
          rejectRequest = false;
          alreadyRequested = true;
          expect(detailOf(yield* command("pr.requestReviewer").pipe(Effect.flip))).toMatch(
            /already requested/,
          );
          alreadyRequested = false;
          expect(detailOf(yield* command("pr.requestReviewer").pipe(Effect.flip))).toMatch(
            /unresolved/,
          );
          yield* expire();
          expect(detailOf(yield* command("pr.requestReviewer").pipe(Effect.flip))).toMatch(
            /GitHub did not record/,
          );
          recordRequest = true;
          expect(yield* command("pr.requestReviewer")).toMatchObject({
            result: { id: "55", head },
          });
          const repeatedRequest = yield* command("pr.requestReviewer").pipe(Effect.result);
          expect(repeatedRequest._tag, "the Board must refuse a reviewer request at step 6").toBe(
            "Failure",
          );
          if (repeatedRequest._tag === "Failure")
            expect(detailOf(repeatedRequest.failure)).toContain(
              "Step 5: request review after the checks pass and review-bot comments are resolved.",
            );
          expect(detailOf(yield* command("pr.merge").pipe(Effect.flip))).toContain(
            "Step 7: merge after the company owner approves this revision.",
          );
          const readState = () => {
            const read = openExistingBoardStore({ path: f.database, readOnly: true });
            try {
              return workflowState(read.db, 1) as { recordedAt: string; index: number };
            } finally {
              read.close();
            }
          };
          const heartbeat = workflowHeartbeat();
          const wallTime = Date.parse(readState().recordedAt);
          failRead = true;
          heartbeat(f.database, wallTime);
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(readState()).toMatchObject({ index: 6, readFailure: true })),
          );
          failRead = false;
          observedHead = nextHead;
          alreadyRequested = true;
          heartbeat(f.database, wallTime + 60_000);
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(readState()).toMatchObject({ index: 5, head: nextHead })),
          );
          heartbeat(f.database, wallTime + 120_000);
          yield* Effect.promise(() =>
            vi.waitFor(() =>
              expect(readState()).toMatchObject({
                index: 5,
                round: 1,
                readFailure: false,
                readiness: { head: nextHead, round: 1 },
              }),
            ),
          );
          const beforeReuse = writes.slice();
          failedChecks = true;
          expect(detailOf(yield* command("pr.requestReviewer").pipe(Effect.flip))).toMatch(
            /checks/i,
          );
          failedChecks = false;
          expect(yield* command("pr.requestReviewer")).toMatchObject({
            result: { id: "55", head: nextHead, carried: true },
          });
          expect(readState()).toMatchObject({ index: 6, round: 1 });
          expect(writes).toEqual(beforeReuse);
          const [carry] = f.sql(
            "SELECT json_extract(receipt, '$.at') AS accepted_at, started_at FROM turnless_workflow_operations WHERE action='requestReviewer' AND json_extract(receipt, '$.head')=?",
            nextHead,
          );
          expect(carry?.accepted_at).toEqual(expect.any(String));
          expect(carry?.accepted_at).toBe(carry?.started_at);
          observedHead = "d".repeat(40);
          laterRequest = true;
          heartbeat(f.database, wallTime + 180_000);
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(readState()).toMatchObject({ index: 5, head: observedHead })),
          );
          expect(detailOf(yield* command("pr.requestReviewer").pipe(Effect.flip))).toContain(
            "without a verified workflow receipt",
          );
          expect(writes).toEqual(beforeReuse);
          yield* board((store, principal) =>
            recordStep(
              store,
              1,
              principal.actor,
              "step.yes",
              "Approved",
              {
                ...binding,
                index: 7,
                phase: "working",
                head: observedHead,
                restricted: true,
                pull: { number: 12 },
                mergeGrant: { pr: 12, head: observedHead, at, round: 2, id: "merge" },
                round: 2,
              },
              "merge",
            ),
          );
          expect(detailOf(yield* command("pr.merge", f.scope(seatX)).pipe(Effect.flip))).toMatch(
            /named GitHub seat/,
          );
          expect(yield* command("pr.merge")).toEqual({ result: { merged: true, sha } });
          expect(yield* command("pr.merge")).toEqual({ result: { merged: true, sha } });
          expect(writes).toEqual(["open", "open", "request", "request", "request", "merge"]);
        } finally {
          vi.unstubAllGlobals();
          f.cleanup();
        }
      }),
  );

  const workflowRecoveryCases = [
    ["carries the app request after a lost reply and a push", "carry"],
    ["keeps a different login’s request red and refuses to carry it", "outside"],
    ["receipts the app request and keeps a later outside request red", "mixed"],
    ["keeps the operation pending while the timeline catches up", "lag"],
    ["ignores the latest request when it already has a receipt", "receipted"],
    ["keeps an unreceipted request from before the operation red", "before"],
    ["closes the pending Confirm card when the request passes step 5", "card"],
    ["reconciles a marked app PR on a newer head without another POST", "open"],
    ["binds the app PR when a push lands before GitHub's reply", "openRace"],
    ["keeps a marked PR opened by a different login red", "shellOpen"],
    ["keeps an unmarked PR opened by the named login red", "unmarkedOpen"],
    ["never binds a closed marked PR from before the operation", "oldOpen"],
    ["binds neither of two marked PRs until one marker is removed", "duplicateOpen"],
    ["restarts the no-checks wait when it binds a newer revision", "settleOpen"],
    ["refuses an opened PR with another base repository", "otherBase"],
    ["refuses an opened PR with another head repository", "otherHead"],
    ["refuses an opened PR from another branch", "otherRef"],
    ["adopts its PR dated seconds before the start, not an older or another login's", "skewOpen"],
    [
      "adopts its reviewer request dated seconds before the start, not an older or another login's",
      "skewRequest",
    ],
    ["adopts its merge dated seconds before the start without a red mark", "skewMerge"],
  ] as const;
  const openRecoveryScenarios = new Set<string>([
    "open",
    "openRace",
    "shellOpen",
    "unmarkedOpen",
    "oldOpen",
    "duplicateOpen",
    "settleOpen",
    "otherBase",
    "otherHead",
    "otherRef",
    "skewOpen",
  ]);
  for (const [description, scenario] of workflowRecoveryCases)
    it.effect(`0315 follow-up: ${description}`, () =>
      Effect.gen(function* () {
        const f = fixture(true);
        try {
          addItem(f);
          const scope = f.scope(character);
          const head = "d".repeat(40);
          const nextHead = "e".repeat(40);
          const repository = { slug: "sample-org/sample-repo", id: "10" };
          const repo = { id: 10, full_name: repository.slug, default_branch: "main" };
          const headRef = "sample-branch";
          const login = "sample-executor";
          const reviewer = "sample-reviewer";
          const number = 12;
          const prUrl = "https://github.com/sample-org/sample-repo/pull/12";
          const readBoard = <A>(
            use: (store: BoardStore, principal: { actor: string; projectId: string }) => A,
          ) =>
            f.provide(Effect.flatMap(ProjectBoardService, (service) => service.roster(scope, use)));
          const at = yield* readBoard((store, principal) => {
            installWorkflowSchema(store);
            store.db
              .prepare("UPDATE turnless_issues SET owner=?,owner_project=? WHERE number=1")
              .run(principal.actor, principal.projectId);
            const at = String(store.now());
            const opening = openRecoveryScenarios.has(scenario);
            const merging = scenario === "skewMerge";
            const candidate = {
              head,
              title: "Sample PR",
              body: "Sample marker",
              marker: "Sample marker",
            };
            recordStep(
              store,
              1,
              principal.actor,
              "step.started",
              "Sample",
              {
                workflow: {
                  github: {
                    actor: principal.actor,
                    seat: character,
                    login,
                    vaultPath: "/sample/github",
                    reviewer,
                    reviewBot: "sample-bot[bot]",
                  },
                  steps: [
                    "ownerYes",
                    "ownerYes",
                    "outsideYes",
                    "ownerYes",
                    "conditions",
                    "outsideYes",
                    "ownerYes",
                  ].map((kind) => ({ kind })),
                },
                repository,
                headRepository: repository,
                headRef,
                head,
                ...(opening
                  ? { candidate, approval: sha256Fixture(candidate) }
                  : { pull: { number } }),
                ...(merging ? { mergeGrant: { pr: number, head, at, round: 1, id: "merge" } } : {}),
                phase: merging ? "working" : "waiting",
                index: opening ? 4 : merging ? 7 : 5,
                round: 1,
                passes: opening ? { 3: { how: "confirmed", at } } : {},
              },
              "sample",
            );
            store.db
              .prepare("INSERT INTO turnless_workflow_operations VALUES(?,1,'requestReviewer',?,?)")
              .run(
                "previous-request",
                at,
                JSON.stringify({ id: scenario === "receipted" ? "57" : "55", number }),
              );
            return at;
          });

          const secondsAfter = (time: string, seconds: number) =>
            DateTime.formatIso(DateTime.makeUnsafe(Date.parse(time) + seconds * 1000));
          const earlier = secondsAfter(at, -240);
          const operationStart = secondsAfter(at, -120);
          const appTime = secondsAfter(operationStart, 1);
          const laterTime = secondsAfter(operationStart, 2);
          const event = (id: number, actor: string, created_at: string) => ({
            id,
            event: "review_requested",
            actor: { login: actor },
            requested_reviewer: { login: reviewer },
            created_at,
          });
          const outside = event(57, "sample-contributor", laterTime);
          const app = event(56, login, appTime);
          let timeline: ReturnType<typeof event>[] = [];
          yield* TestClock.setTime(Date.parse(at));
          let observedHead = head;
          let createdAt = at;
          let mergedAt: string | null = null;
          let opener = scenario === "shellOpen" ? "sample-contributor" : login;
          let opened = scenario === "oldOpen";
          let extraMarked = true;
          let failRead = false;
          let posts = 0;
          const response = (value: unknown, status = 200) =>
            new Response(JSON.stringify(value), { status });
          vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
            const pull = {
              number,
              html_url: prUrl,
              base: { repo },
              head: { sha: observedHead, ref: headRef, repo },
              created_at: createdAt,
              merged_at: mergedAt,
              ...(mergedAt ? { merged_by: { login }, merge_commit_sha: nextHead } : {}),
              state: scenario === "oldOpen" ? "closed" : "open",
              user: { login: opener },
              // A body that only mentions the marker does not carry its line.
              body: scenario === "unmarkedOpen" ? "About the Sample marker" : "Sample marker",
              requested_reviewers: timeline.length ? [{ login: reviewer }] : [],
            };
            const extraPull = {
              ...pull,
              number: 13,
              html_url: "https://github.com/sample-org/sample-repo/pull/13",
              body: extraMarked ? "Sample marker" : "Sample body",
            };
            switch (url.pathname.replace(`/repos/${repository.slug}`, "/repo")) {
              case "/user":
                return response({ login });
              case "/repo":
                return response(repo);
              case "/repo/branches/sample-branch":
                return response({ commit: { sha: observedHead } });
              case "/repo/issues/13/timeline":
                return response([]);
              case "/repo/pulls/13":
                return response(extraPull);
              case "/repo/pulls":
                if (init.method === "POST") {
                  posts += 1;
                  if (scenario === "oldOpen") return response({}, 502);
                  if (opened) return response({}, 422);
                  opened = true;
                  const [pending] = f.sql(
                    "SELECT started_at FROM turnless_workflow_operations WHERE action='open' AND receipt IS NULL",
                  );
                  createdAt = String(pending?.started_at);
                  const made = { ...pull, created_at: createdAt };
                  const other = { ...repo, id: 11 };
                  switch (scenario) {
                    case "openRace":
                      observedHead = nextHead;
                      return response({ ...made, head: { ...made.head, sha: nextHead } }, 201);
                    case "otherBase":
                      return response({ ...made, base: { repo: other } }, 201);
                    case "otherHead":
                      return response({ ...made, head: { ...made.head, repo: other } }, 201);
                    case "otherRef":
                      return response(
                        { ...made, head: { ...made.head, ref: "other-branch" } },
                        201,
                      );
                    default:
                      return response({}, 502);
                  }
                }
                if (scenario === "duplicateOpen") return response(opened ? [pull, extraPull] : []);
                return response(openRecoveryScenarios.has(scenario) && !opened ? [] : [pull]);
              case "/repo/pulls/12":
                return failRead ? response({}, 502) : response(pull);
              case "/repo/pulls/12/merge":
                posts += 1;
                return response({}, 502);
              case "/repo/pulls/12/requested_reviewers": {
                expect(init.method).toBe("POST");
                posts += 1;
                if (scenario !== "card") return response({}, 502);
                const [pending] = f.sql(
                  "SELECT started_at FROM turnless_workflow_operations WHERE receipt IS NULL",
                );
                timeline = [event(56, login, String(pending?.started_at))];
                return response({}, 201);
              }
              case "/repo/issues/12/timeline":
                return response(timeline);
              case "/graphql":
                return response({
                  data: {
                    repository: {
                      object: {
                        statusCheckRollup:
                          scenario === "settleOpen"
                            ? null
                            : { state: scenario === "open" ? "FAILURE" : "SUCCESS" },
                      },
                      pullRequest: { reviewThreads: { totalCount: 0, nodes: [] } },
                    },
                  },
                });
              default:
                throw Error("Unexpected workflow endpoint");
            }
          });
          const command = (name: "pr.read" | "pr.requestReviewer" | "pr.open" | "pr.merge") =>
            f.provide(workflowCommand(scope, { command: name, issue: 1 }));
          const readState = () => readBoard((store) => workflowState(store.db, 1));
          const outcome = (name: "pr.open" | "pr.requestReviewer" | "pr.merge") =>
            command(name).pipe(Effect.match({ onFailure: detailOf, onSuccess: (value) => value }));
          const warnings = () =>
            f.sql("SELECT body FROM turnless_item_events WHERE issue=1 AND kind='step.outOfTurn'");
          const operations = () =>
            f.sql("SELECT receipt FROM turnless_workflow_operations WHERE receipt IS NULL");
          const operationsWithStart = () =>
            f.sql("SELECT started_at FROM turnless_workflow_operations WHERE receipt IS NULL");

          if (scenario === "skewOpen") {
            expect(yield* outcome("pr.open")).toMatch(/502/);
            const start = String(operationsWithStart()[0]?.started_at);
            createdAt = secondsAfter(start, -61);
            expect(yield* outcome("pr.open")).toMatch(/unresolved/);
            createdAt = secondsAfter(start, -5);
            opener = "sample-contributor";
            expect(yield* outcome("pr.open")).toMatch(/unresolved/);
            opener = login;
            yield* command("pr.read");
            expect.soft(warnings()).toEqual([]);
            expect.soft(yield* outcome("pr.open")).toMatchObject({ result: { number, head } });
            expect(yield* readState()).toMatchObject({ index: 5, pull: { number } });
            expect(posts).toBe(1);
            return;
          }
          if (scenario === "skewRequest") {
            expect(yield* outcome("pr.requestReviewer")).toMatch(/502/);
            const start = String(operationsWithStart()[0]?.started_at);
            timeline = [event(56, login, secondsAfter(start, -61))];
            expect(yield* outcome("pr.requestReviewer")).toMatch(/unresolved/);
            timeline = [event(56, "sample-contributor", secondsAfter(start, -5))];
            expect(yield* outcome("pr.requestReviewer")).toMatch(/unresolved/);
            timeline = [event(56, login, secondsAfter(start, -5))];
            yield* command("pr.read");
            expect.soft(warnings()).toEqual([]);
            expect.soft(yield* outcome("pr.requestReviewer")).toMatchObject({
              result: { id: "56", head },
            });
            expect(yield* readState()).toMatchObject({ index: 6 });
            expect(posts).toBe(1);
            return;
          }
          if (scenario === "skewMerge") {
            expect(yield* outcome("pr.merge")).toMatch(/502/);
            mergedAt = secondsAfter(String(operationsWithStart()[0]?.started_at), -5);
            yield* command("pr.read");
            expect.soft(warnings()).toEqual([]);
            expect
              .soft(yield* outcome("pr.merge"))
              .toEqual({ result: { merged: true, sha: nextHead } });
            expect(posts).toBe(1);
            return;
          }
          if (scenario === "openRace") {
            expect
              .soft(yield* outcome("pr.open"))
              .toMatchObject({ result: { number, head: nextHead } });
            yield* command("pr.read");
            expect.soft(yield* readState()).toMatchObject({ index: 5, head: nextHead });
            expect(warnings()).toEqual([]);
            expect(posts).toBe(1);
            return;
          }
          if (scenario === "otherBase" || scenario === "otherHead" || scenario === "otherRef") {
            expect(yield* outcome("pr.open")).toEqual({
              result: {
                refused: true,
                reason:
                  "Pull request #12 opened outside the approved binding. Close it on GitHub, then hand in the draft for a fresh Ok.",
              },
            });
            const state = yield* readState();
            expect(state).toMatchObject({ index: 4, phase: "working", approval: null });
            expect(state).not.toHaveProperty("pull");
            expect(yield* outcome("pr.open")).toEqual(
              expect.stringMatching(/opens after the company owner oks it/),
            );
            expect(posts).toBe(1);
            return;
          }
          if (scenario === "oldOpen") {
            createdAt = earlier;
            expect(yield* outcome("pr.open")).toMatch(/502/);
            expect(yield* outcome("pr.open")).toEqual(
              expect.stringMatching(/creation is unresolved. Run pr.open again/),
            );
            yield* command("pr.read");
            expect(warnings()).toEqual([{ body: "PR #12 opened before step 3 passed" }]);
            const [pending] = operationsWithStart();
            yield* TestClock.setTime(Date.parse(String(pending?.started_at)) + 60_000);
            expect(yield* outcome("pr.open")).toEqual(expect.stringMatching(/Retry pr.open/));
            expect(yield* readState()).toMatchObject({ index: 4 });
            expect(posts).toBe(1);
            return;
          }
          if (scenario === "duplicateOpen") {
            expect(yield* outcome("pr.open")).toMatch(/502/);
            expect(yield* outcome("pr.open")).toEqual(
              expect.stringMatching(
                /more than one pull request carries its marker. Remove the marker line/,
              ),
            );
            expect(yield* readState()).toMatchObject({ index: 4 });
            extraMarked = false;
            expect(yield* outcome("pr.open")).toMatchObject({ result: { number, head } });
            expect(yield* readState()).toMatchObject({ index: 5, pull: { number } });
            yield* command("pr.read");
            expect(warnings()).toEqual([{ body: "PR #13 opened outside the approved step" }]);
            expect(posts).toBe(1);
            return;
          }
          if (scenario === "settleOpen") {
            expect(yield* outcome("pr.open")).toMatch(/502/);
            // The app made the PR 35 seconds before the push and the reconciling pr.open.
            createdAt = secondsAfter(at, -35);
            yield* readBoard((store) =>
              store.db
                .prepare(
                  "UPDATE turnless_workflow_operations SET started_at=? WHERE receipt IS NULL",
                )
                .run(createdAt),
            );
            observedHead = nextHead;
            const storeNow = readBoard((store) => Date.parse(String(store.now())));
            const before = yield* storeNow;
            expect(yield* outcome("pr.open")).toMatchObject({ result: { number, head: nextHead } });
            const after = yield* storeNow;
            const readiness = Effect.map(
              readState(),
              (state) => (state as { readiness?: object | null }).readiness ?? null,
            );
            yield* TestClock.setTime(before + 30_000);
            yield* command("pr.read");
            expect(yield* readiness).toBeNull();
            yield* TestClock.setTime(before + 59_999);
            yield* command("pr.read");
            expect(yield* readiness).toBeNull();
            yield* TestClock.setTime(after + 60_000);
            yield* command("pr.read");
            expect(yield* readiness).toEqual({ head: nextHead, round: 1 });
            expect(warnings()).toEqual([]);
            expect(posts).toBe(1);
            return;
          }
          if (scenario === "open" || scenario === "shellOpen" || scenario === "unmarkedOpen") {
            expect(yield* outcome("pr.open")).toMatch(/502/);
            observedHead = nextHead;
            yield* command("pr.read");
            if (scenario === "shellOpen" || scenario === "unmarkedOpen") {
              expect(yield* outcome("pr.open")).toEqual(
                expect.stringMatching(/creation is unresolved. Run pr.open again/),
              );
              expect(yield* readState()).toMatchObject({ index: 4 });
              expect(warnings()).toEqual([{ body: "PR #12 opened outside the approved step" }]);
              const [pending] = operationsWithStart();
              yield* TestClock.setTime(Date.parse(String(pending?.started_at)) + 60_000);
              expect(yield* outcome("pr.open")).toEqual(expect.stringMatching(/Retry pr.open/));
              observedHead = head;
              expect(yield* outcome("pr.open")).toEqual(
                expect.stringMatching(/close it on GitHub, then run pr.open again/),
              );
              expect(yield* readState()).toMatchObject({ index: 4 });
              expect(posts).toBe(2);
              return;
            } else {
              expect.soft(warnings()).toEqual([]);
              expect
                .soft(yield* outcome("pr.open"))
                .toMatchObject({ result: { number, head: nextHead } });
              expect.soft(yield* readState()).toMatchObject({ index: 5, head: nextHead });
              expect(warnings()).toEqual([]);
              expect
                .soft(yield* outcome("pr.requestReviewer"))
                .toEqual(expect.stringMatching(/successful checks/));
            }
            expect(posts).toBe(1);
            return;
          }
          if (scenario === "card") {
            failRead = true;
            workflowHeartbeat()(f.database, Date.parse(at));
            yield* Effect.promise(() =>
              vi.waitFor(() =>
                expect(
                  f.sql("SELECT body FROM turnless_item_events WHERE kind='step.asked'"),
                ).toEqual([{ body: "Pull request reading needs repair" }]),
              ),
            );
            yield* f.provide(
              Effect.flatMap(ProjectBoardService, (service) =>
                service.execute(scope, {
                  command: "step.source",
                  key: "sample-evidence",
                  issue: 1,
                  url: "https://example.invalid/sample-evidence",
                }),
              ),
            );
            const cards = () =>
              f.sql("SELECT state FROM turnless_tasks WHERE id LIKE 'workflow-step:%'");
            expect(cards()).toEqual([{ state: "waiting" }]);
            failRead = false;
            expect(yield* outcome("pr.requestReviewer")).toMatchObject({
              result: { id: "56", head },
            });
            expect(yield* readState()).toMatchObject({ index: 6 });
            expect(cards()).toEqual([{ state: "done" }]);
            expect(posts).toBe(1);
            return;
          }

          expect(yield* outcome("pr.requestReviewer")).toMatch(/502/);
          observedHead = nextHead;
          if (scenario === "lag") {
            const [pending] = operationsWithStart();
            const startedAt = String(pending?.started_at);
            yield* TestClock.setTime(Date.parse(startedAt) + 10_000);
            yield* command("pr.read");
            expect.soft(operations()).toEqual([{ receipt: null }]);
            expect.soft(yield* readState()).toMatchObject({ index: 5, head, round: 1 });
            timeline = [event(56, login, startedAt)];
            yield* command("pr.read");
            expect.soft(operations()).toEqual([{ receipt: null }]);
            expect.soft(warnings()).toEqual([]);
            yield* TestClock.setTime(Date.parse(startedAt) + 60_000);
          } else {
            yield* readBoard((store) =>
              store.db
                .prepare(
                  "UPDATE turnless_workflow_operations SET started_at=? WHERE receipt IS NULL",
                )
                .run(operationStart),
            );
          }
          switch (scenario) {
            case "lag":
              break;
            case "outside":
              timeline = [outside];
              break;
            case "mixed":
              timeline = [app, outside];
              break;
            case "receipted":
              timeline = [app, event(57, login, laterTime)];
              break;
            case "before":
              timeline = [event(56, login, earlier)];
              break;
            default:
              // Include an older event whose timestamp falls in this operation's window.
              timeline = [event(55, login, operationStart), app];
          }
          yield* command("pr.read");
          yield* command("pr.read");

          const expectedId = scenario === "outside" || scenario === "before" ? null : "56";
          const stale = f.sql(
            "SELECT json_extract(receipt, '$.id') AS id FROM turnless_workflow_operations WHERE json_extract(receipt, '$.stale')=1",
          );
          expect.soft(stale).toEqual([{ id: expectedId }]);
          if (scenario === "carry" || scenario === "lag" || scenario === "receipted") {
            expect.soft(yield* outcome("pr.requestReviewer")).toMatchObject({
              result: { id: scenario === "receipted" ? "57" : "56", head: nextHead, carried: true },
            });
            expect.soft(yield* readState()).toMatchObject({ index: 6, round: 2 });
            expect(warnings()).toEqual([]);
          } else {
            expect
              .soft(yield* outcome("pr.requestReviewer"))
              .toEqual(expect.stringMatching(/without a verified workflow receipt/));
            expect.soft(yield* readState()).toMatchObject({ index: 5, round: 2 });
            expect(warnings()).toEqual([
              { body: "Reviewer requested on PR #12 before step 5 passed" },
            ]);
            const [warning] = f.sql(
              "SELECT id FROM turnless_item_events WHERE kind='step.outOfTurn'",
            );
            const time = scenario === "before" ? earlier : laterTime;
            expect(warning?.id).toBe(
              `turnless-workflow:${sha256Fixture([1, "step.outOfTurn", `12:request:${time}`])}`,
            );
          }
          expect(posts).toBe(1);
        } finally {
          vi.unstubAllGlobals();
          f.cleanup();
        }
      }),
    );
});

const turnEnded = (
  f: Fixture,
  runId: string,
  turnId: string,
  state: "completed" | "interrupted" | "error" = "completed",
) =>
  f.setThread(ThreadId.make(runId), {
    latestTurn: {
      turnId: TurnId.make(turnId),
      state,
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      assistantMessageId: null,
    } as OrchestrationThreadShell["latestTurn"],
    session: {
      threadId: ThreadId.make(runId),
      status: state === "completed" ? "ready" : "interrupted",
      providerName: null,
      runtimeMode: "full-access",
      activeTurnId: null,
      lastError: null,
      updatedAt: now,
    },
    updatedAt: `${now}#${turnId}:${state}`,
  });

const turnRunning = (f: Fixture, runId: string, turnId: string) =>
  f.setThread(ThreadId.make(runId), {
    latestTurn: {
      turnId: TurnId.make(turnId),
      state: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      assistantMessageId: null,
    } as OrchestrationThreadShell["latestTurn"],
    session: {
      threadId: ThreadId.make(runId),
      status: "running",
      providerName: null,
      runtimeMode: "full-access",
      activeTurnId: TurnId.make(turnId),
      lastError: null,
      updatedAt: now,
    },
    updatedAt: `${now}#${turnId}:running`,
  });

const say = (f: Fixture, text: string, tokens?: number) =>
  f.setDetail({
    messages: [{ role: "assistant", text }],
    activities:
      tokens === undefined
        ? []
        : [{ kind: "context-window.updated", payload: { totalProcessedTokens: tokens } }],
  });

const runScope = (f: Fixture, runId: string) => ({ ...f.scope(character), agentRunThreadId: runId });
const turnStarts = (f: Fixture, runId: string) =>
  f.commands.filter(
    (command): command is TurnStart =>
      command.type === "thread.turn.start" && command.threadId === runId,
  );
const resultBody = (f: Fixture, runId: string) =>
  f.sql(
    `SELECT r.body, d.recipient, d.state FROM revisions r
    JOIN turnless_message_deliveries d ON d.message_id=r.message_id WHERE r.message_id=?`,
    `agent-run-result:${runId}`,
  );
const detailOf = (failure: unknown) => (failure as { readonly detail: string }).detail;

it.layer(NodeServices.layer)("agent.run that stays with its work", (it) => {
  it.effect("315 walk: 0315 R3: a staying run sleeps at the approval and resumes after the yes", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        addItem(f);
        const scope = f.scope(character);
        const board = <A>(
          use: (store: BoardStore, principal: { actor: string; projectId: string }) => A,
        ) =>
          f.provide(Effect.flatMap(ProjectBoardService, (service) => service.roster(scope, use)));
        yield* board((store, principal) => {
          installWorkflowSchema(store);
          store.db
            .prepare("UPDATE turnless_issues SET owner=?,owner_project=? WHERE number=1")
            .run(principal.actor, principal.projectId);
          recordStep(
            store,
            1,
            principal.actor,
            "step.started",
            "Sample",
            {
              workflow: {
                steps: [
                  { kind: "work", name: "Prepare", movesWhen: "Prepared" },
                  { kind: "ownerYes", name: "Sample", movesWhen: "Approved", waitsOn: "you" },
                  { kind: "work", name: "Finish", movesWhen: "Finished" },
                ],
              },
              phase: "working",
              index: 1,
              round: 0,
            },
            "sample",
          );
        });
        const { runId } = yield* f.provide(
          agentRun(scope, {
            command: "agent.run",
            skill: "cutter",
            brief: "Cut it.",
            issue: 1,
            stay: true,
          }),
        );
        yield* f.provide(
          Effect.flatMap(ProjectBoardService, (service) =>
            service.execute(scope, {
              command: "step.handIn",
              key: "sample",
              issue: 1,
              proof: "Prepared.",
            }),
          ),
        );
        say(f, "Prepared.");
        turnEnded(f, runId, "turn-1");
        const t0 = yield* Clock.currentTimeMillis;
        const sweep = (ms: number) => f.provide(sweepAgentRuns(f.database, f.threads, ms, {}));
        yield* sweep(t0);
        yield* sweep(t0 + STAYS_STUCK_MS * 2);
        expect(turnStarts(f, runId)).toHaveLength(1);
        expect(f.sql("SELECT ended_at FROM turnless_agent_runs WHERE run_id=?", runId)).toEqual([
          { ended_at: null },
        ]);
        expect(f.sql("SELECT body FROM turnless_item_events WHERE kind='step.refused'")).toEqual([
          { body: "held at step 2: waits on the company owner" },
        ]);
        yield* board((store, principal) => {
          const [{ ref }] = f.sql("SELECT ref FROM turnless_issue_work WHERE kind='todo'") as [
            { ref: string },
          ];
          answerHumanTask(store, principal.projectId, {
            id: ref,
            key: "accept",
            expectedVersion: 1,
            questionId: `question:${ref}:1`,
            answer: "Ok",
          });
        });
        yield* sweep(t0 + STAYS_STUCK_MS * 2 + 1);
        expect(turnStarts(f, runId)).toHaveLength(2);
        expect.soft(turnStarts(f, runId)[0]!.message.text).toContain(
          "\nBrief:\nStep 1 of 3: Prepare. Moves when: Prepared.\n\nCut it.",
        );
        expect.soft(turnStarts(f, runId)[1]!.message.text).toMatch(
          /^Step 3 of 3: Finish\. Moves when: Finished\./,
        );
        clearAgentRunSeat(runId);
      } finally {
        f.cleanup();
      }
    }),
  );

  for (const { requestKind, detail, stop } of [
    {
      requestKind: "file-change",
      detail: "fixture-only-file",
      stop: "file change approval",
    },
    {
      requestKind: "command",
      detail: "SAMPLE_ENV=synthetic /tmp/fixture-only-command",
      stop: "command approval (command text withheld)",
    },
    {
      requestKind: "mcp-elicitation",
      detail: "fixture-only-prompt",
      stop: "another kind of approval",
    },
  ]) {
    it.effect(`121 reports ${stop} when a staying run stops`, () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          addItem(f);
          const started = yield* f.provide(
            agentRun(f.scope(character), {
              command: "agent.run",
              skill: "cutter",
              brief: "Check the fixture.",
              issue: 1,
              stay: true,
            }),
          );
          turnRunning(f, started.runId, "turn-1");
          f.setThread(ThreadId.make(started.runId), { hasPendingApprovals: true });
          f.setDetail({
            messages: [],
            activities: [
              {
                kind: "approval.requested",
                payload: { requestId: "fixture-approval", requestKind, detail },
              },
            ],
          });
          const nowMs = yield* Clock.currentTimeMillis;
          expect(yield* f.provide(sweepAgentRuns(f.database, f.threads, nowMs))).toEqual([
            started.runId,
          ]);
          expect(resultBody(f, started.runId)[0]?.body).toBe(
            `Agent run Cutter stopped: it stopped to ask for ${stop}.`,
          );
        } finally {
          f.cleanup();
        }
      }),
    );
  }

  it.effect("stays-start: starts on an item with a skill at a version, on the run's record and the item's timeline", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        addItem(f);
        const repo = NodePath.join(f.root, "company", "skills");
        const store = openExistingBoardStore({ path: f.database, readOnly: false });
        const principal = {
          actor: character,
          projectId: projectA,
          nativeThreadId: character,
          rosterThreads: [{ id: character, projectId: projectA, title: "Character" }],
          attachedProjectIds: new Set([projectA]),
        };
        try {
          executeSkillCommand(
            store,
            principal,
            {
              command: "skills.create",
              key: "c",
              name: "film",
              text: "---\nmodel: codex/gpt-5.5\n---\nEvery shot has a gag.",
            },
            repo,
          );
        } finally {
          store.close();
        }
        // A staying run works on one named item; a budget is only for a staying run.
        const noItem = yield* f
          .provide(agentRun(f.scope(character), { command: "agent.run", skill: "film", brief: "Go.", stay: true }))
          .pipe(Effect.flip);
        expect(detailOf(noItem)).toBe("A run that stays works on one item: pass issue.");
        const budgetOnly = yield* f
          .provide(
            agentRun(f.scope(character), { command: "agent.run", skill: "film", brief: "Go.", budget: { turns: 3 } }),
          )
          .pipe(Effect.flip);
        expect(detailOf(budgetOnly)).toContain("budget is for a run that stays");
        expect(f.commands).toEqual([]);

        const started = yield* f.provide(
          agentRun(f.scope(character), {
            command: "agent.run",
            skill: "film",
            brief: "Cut the launch film.",
            version: 1,
            issue: 1,
            stay: true,
            budget: { tokens: 500_000, turns: 40 },
          }),
        );
        expect(started).toMatchObject({ skill: "film", version: 1, stays: true, issue: 1 });
        const text = turnStarts(f, started.runId)[0]!.message.text;
        expect(text).toContain(STAYS_HAND_BACK);
        expect(text).toContain("agent.done {output, evidence");
        expect(text).toContain('skills.propose {key, skill: "film"');
        expect(text).not.toContain("Your final message is your result");
        // On the run's record: the skill at its version, the item, no deadline, its budget.
        expect(
          f.sql("SELECT skill_name, skill_version, issue, stays, deadline_at, budget, turns FROM turnless_agent_runs"),
        ).toEqual([
          {
            skill_name: "film",
            skill_version: 1,
            issue: 1,
            stays: 1,
            deadline_at: AGENT_RUN_NO_DEADLINE,
            budget: JSON.stringify({ tokens: 500_000, turns: 40 }),
            turns: 1,
          },
        ]);
        // On the item's timeline: started with the skill at its version.
        const read = openExistingBoardStore({ path: f.database, readOnly: true });
        try {
          const item = readIssue(read, { actor: character, projectId: projectA }, 1) as {
            work: Array<Record<string, unknown>>;
            timeline: Array<{ kind: string; text: string }>;
          };
          expect(item.work).toMatchObject([
            { kind: "run", ref: started.runId, state: "running", skillVersion: 1, stays: true, turns: 1 },
          ]);
          expect(item.timeline.find((line) => line.kind === "run")?.text).toBe("started Agent run film@1");
        } finally {
          read.close();
        }
        // Not a seat: no roster row; acts as its character.
        expect(f.sql("SELECT native_thread_id FROM turnless_agent_roster")).toEqual([{ native_thread_id: character }]);
        expect(actingSeat(started.runId)).toBe(character);
        clearAgentRunSeat(started.runId);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("stays-wait-job: waits on a Boat job past any hour cap and carries on when it ends", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        addItem(f);
        const started = yield* f.provide(
          agentRun(f.scope(character), { command: "agent.run", skill: "cutter", brief: "Render it.", issue: 1, stay: true }),
        );
        const t0 = yield* Clock.currentTimeMillis;
        let job: ReturnType<NonNullable<AgentRunSweepOptions["resolveJob"]>> = "pending";
        const asked: string[] = [];
        const sweep = (nowMs: number) =>
          f.provide(
            sweepAgentRuns(f.database, f.threads, nowMs, {
              resolveJob: (id) => {
                asked.push(id);
                return job;
              },
            }),
          );
        turnRunning(f, started.runId, "turn-1");
        expect(yield* f.provide(agentWait(runScope(f, started.runId), { job: "render-1" }))).toMatchObject({
          waiting: "job",
          job: "render-1",
        });
        // One wait at a time.
        const twice = yield* f.provide(agentWait(runScope(f, started.runId), { job: "render-2" })).pipe(Effect.flip);
        expect(detailOf(twice)).toContain("You already wait on job render-1");
        say(f, "Started the render; waiting on it.");
        turnEnded(f, started.runId, "turn-1");
        // The job runs for hours: the run waits, with no hour cap and no stuck clock.
        expect(yield* sweep(t0 + 1_000)).toEqual([]);
        expect(yield* sweep(t0 + AGENT_RUN_LIMIT_MS * 3)).toEqual([]);
        expect(turnStarts(f, started.runId)).toHaveLength(1);
        expect(asked).toContain("render-1");
        // The job ends: the run carries on with what happened.
        job = { state: "done", exitCode: 0 };
        expect(yield* sweep(t0 + AGENT_RUN_LIMIT_MS * 3 + 5_000)).toEqual([]);
        const resumed = turnStarts(f, started.runId);
        expect(resumed).toHaveLength(2);
        expect(resumed[1]!.message.text).toBe(
          'Job render-1 ended: done (exit code 0). Read it with turnless remote.get {jobId: "render-1"} and carry on.',
        );
        expect(f.sql("SELECT turns, waiting, handled_turn, ended_at FROM turnless_agent_runs")).toEqual([
          { turns: 2, waiting: null, handled_turn: "turn-1", ended_at: null },
        ]);
        // Its wait and resume are on the item's timeline.
        const read = openExistingBoardStore({ path: f.database, readOnly: true });
        try {
          const item = readIssue(read, { actor: character, projectId: projectA }, 1) as {
            timeline: Array<{ kind: string; text: string }>;
          };
          expect(item.timeline.map((line) => line.text)).toEqual(
            expect.arrayContaining([
              "Agent run Cutter waits on job render-1",
              "Agent run Cutter carried on: Job render-1 ended: done (exit code 0).",
            ]),
          );
        } finally {
          read.close();
        }
        clearAgentRunSeat(started.runId);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("stays-wait-answer: asks only its character and carries on with the answer", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        addItem(f);
        const started = yield* f.provide(
          agentRun(f.scope(character), { command: "agent.run", skill: "cutter", brief: "Cut it.", issue: 1, stay: true }),
        );
        const t0 = yield* Clock.currentTimeMillis;
        const sweep = (nowMs: number) => f.provide(sweepAgentRuns(f.database, f.threads, nowMs, {}));
        turnRunning(f, started.runId, "turn-1");
        yield* f.provide(agentWait(runScope(f, started.runId), { question: "Which font, Inter or Futura?" }));
        // The question goes to its character as a message: not Alex, not a To-do.
        const asks = f.sql(
          `SELECT r.body, d.recipient FROM revisions r
          JOIN turnless_message_deliveries d ON d.message_id=r.message_id WHERE r.message_id LIKE 'agent-run-ask:%'`,
        );
        expect(asks).toEqual([
          {
            body: `Agent run Cutter asks: Which font, Inter or Futura?\n\nAnswer it with turnless agent.answer {run: "${started.runId}", answer}.`,
            recipient: character,
          },
        ]);
        expect(f.sql("SELECT recipient FROM turnless_message_deliveries WHERE recipient LIKE 'human:%'")).toEqual([]);
        expect(f.sql("SELECT id FROM turnless_tasks")).toEqual([]);
        say(f, "Asked which font.");
        turnEnded(f, started.runId, "turn-1");
        // No answer yet: it waits, however long.
        expect(yield* sweep(t0 + 1_000)).toEqual([]);
        expect(yield* sweep(t0 + STAYS_STUCK_MS * 4)).toEqual([]);
        expect(turnStarts(f, started.runId)).toHaveLength(1);
        // Only its character answers.
        const stranger = yield* f
          .provide(agentAnswer(f.scope(plain), { run: started.runId, answer: "Comic Sans" }))
          .pipe(Effect.flip);
        expect(detailOf(stranger)).toContain("No such agent run of yours.");
        expect(yield* f.provide(agentAnswer(f.scope(character), { run: started.runId, answer: "Inter" }))).toEqual({
          runId: started.runId,
          answered: true,
        });
        expect(yield* sweep(t0 + STAYS_STUCK_MS * 4 + 5_000)).toEqual([]);
        const resumed = turnStarts(f, started.runId);
        expect(resumed).toHaveLength(2);
        expect(resumed[1]!.message.text).toBe("Your character answered: Inter\n\nCarry on.");
        // Answered once; it isn't waiting any more.
        const again = yield* f
          .provide(agentAnswer(f.scope(character), { run: started.runId, answer: "Futura" }))
          .pipe(Effect.flip);
        expect(detailOf(again)).toContain("isn't waiting on an answer");
        clearAgentRunSeat(started.runId);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("stays-restart: comes back after a simulated server restart, from its record", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        addItem(f);
        const holds = { sites: ["x-com"] };
        const waiting = yield* f.provide(
          agentRun(f.scope(character), { command: "agent.run", skill: "cutter", brief: "Render it.", issue: 1, stay: true, holds }),
        );
        const working = yield* f.provide(
          agentRun(f.scope(character), { command: "agent.run", skill: "cutter", brief: "Cut it.", issue: 1, stay: true }),
        );
        const t0 = yield* Clock.currentTimeMillis;
        let job: ReturnType<NonNullable<AgentRunSweepOptions["resolveJob"]>> = "pending";
        const sweep = (nowMs: number) =>
          f.provide(sweepAgentRuns(f.database, f.threads, nowMs, { resolveJob: () => job }));
        turnRunning(f, waiting.runId, "turn-1");
        yield* f.provide(agentWait(runScope(f, waiting.runId), { job: "render-9" }));
        turnEnded(f, waiting.runId, "turn-1");
        turnRunning(f, working.runId, "turn-1");
        // The restart: the server's memory of both runs is gone; the Board keeps them.
        clearAgentRunSeat(waiting.runId);
        clearAgentRunSeat(working.runId);
        expect(actingSeat(waiting.runId)).toBeUndefined();
        expect(yield* sweep(t0 + 120_000)).toEqual([]);
        // Both act as their character again, with the same holds; neither ended.
        expect(actingSeat(waiting.runId)).toBe(character);
        expect(actingSeat(working.runId)).toBe(character);
        expect(runHolds(waiting.runId)).toEqual(holds);
        expect(f.sql("SELECT run_id FROM turnless_agent_runs WHERE ended_at IS NOT NULL")).toEqual([]);
        // The turn the restart cut off is stopped so the run carries on in a fresh one.
        expect(
          f.commands
            .filter((command) => command.type === "thread.session.stop")
            .map((command) => (command as { threadId: string }).threadId),
        ).toEqual([working.runId]);
        turnEnded(f, working.runId, "turn-1", "interrupted");
        expect(yield* sweep(t0 + 125_000)).toEqual([]);
        expect(turnStarts(f, working.runId).at(-1)!.message.text).toBe(
          "Turnless restarted while you worked. Carry on from where you were; your files and the item are as you left them.",
        );
        // The waiting run keeps waiting through the restart, then carries on when its job ends.
        expect(turnStarts(f, waiting.runId)).toHaveLength(1);
        job = { state: "failed", exitCode: 2 };
        expect(yield* sweep(t0 + 130_000)).toEqual([]);
        expect(turnStarts(f, waiting.runId).at(-1)!.message.text).toContain("Job render-9 ended: failed (exit code 2).");
        expect(
          f.sql("SELECT kind FROM turnless_agent_run_events WHERE run_id=? ORDER BY sequence", waiting.runId).map(
            (row) => row.kind,
          ),
        ).toEqual(["started", "waiting", "restarted", "resumed"]);
        clearAgentRunSeat(waiting.runId);
        clearAgentRunSeat(working.runId);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("121 stays-done: ends on its own done with output, evidence and guesses, then is archived and takes no more work", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        addItem(f);
        const started = yield* f.provide(
          agentRun(f.scope(character), { command: "agent.run", skill: "cutter", brief: "Cut it.", issue: 1, stay: true }),
        );
        const t0 = yield* Clock.currentTimeMillis;
        const sweep = (nowMs: number) => f.provide(sweepAgentRuns(f.database, f.threads, nowMs, {}));
        // A turn ending without done or a wait doesn't end it: it is told to carry on.
        say(f, "Cut two clips so far.");
        turnEnded(f, started.runId, "turn-1");
        expect(yield* sweep(t0 + 1_000)).toEqual([]);
        expect(turnStarts(f, started.runId).at(-1)!.message.text).toContain(
          "You ended your turn without agent.done or agent.wait.",
        );
        // A seat can't say done for it.
        const seat = yield* f
          .provide(agentDone(f.scope(character), { output: "Done.", guessed: [] }))
          .pipe(Effect.flip);
        expect(detailOf(seat)).toBe("agent.done is for an agent run that stays with its work.");
        turnRunning(f, started.runId, "turn-2");
        yield* f.provide(
          agentDone(runScope(f, started.runId), {
            output: "Cut 3 clips: a, b, c.",
            evidence: ["Boat job render-1 passed", "clips/a.mp4 plays"],
            guessed: ["the brand font"],
            made: ["clips/a.mp4"],
          }),
        );
        // It ends when that turn does.
        expect(yield* sweep(t0 + 2_000)).toEqual([]);
        f.setDetail({
          messages: [{ role: "assistant", text: "Done." }],
          activities: [
            {
              kind: "approval.resolved",
              payload: {
                requestId: "fixture-approval",
                requestKind: "command",
                decision: "decline",
              },
            },
          ],
        });
        turnEnded(f, started.runId, "turn-2");
        expect(yield* sweep(t0 + 3_000)).toEqual([started.runId]);
        expect(resultBody(f, started.runId)).toEqual([
          {
            body: [
              "Agent run Cutter finished: Cut 3 clips: a, b, c.",
              "",
              "Evidence:",
              "- Boat job render-1 passed",
              "- clips/a.mp4 plays",
              "",
              "Guessed: the brand font",
              "Made: clips/a.mp4",
              "",
              "A command approval was declined during this run.",
            ].join("\n"),
            recipient: character,
            state: "queued",
          },
        ]);
        expect(f.sql("SELECT end_reason, guesses, made FROM turnless_agent_runs")).toEqual([
          {
            end_reason: "finished",
            guesses: JSON.stringify(["the brand font"]),
            made: JSON.stringify(["clips/a.mp4"]),
          },
        ]);
        // Archived: no access, its thread archived, and it takes no more work.
        expect(actingSeat(started.runId)).toBeUndefined();
        expect(f.threads.find((thread) => thread.id === started.runId)?.archivedAt).not.toBeNull();
        const archived = "Agent run Cutter is archived; it takes no more work.";
        expect(
          detailOf(yield* f.provide(agentWait(runScope(f, started.runId), { question: "More?" })).pipe(Effect.flip)),
        ).toBe(archived);
        expect(
          detailOf(
            yield* f
              .provide(agentDone(runScope(f, started.runId), { output: "Again.", guessed: [] }))
              .pipe(Effect.flip),
          ),
        ).toBe(archived);
        expect(
          detailOf(
            yield* f.provide(agentAnswer(f.scope(character), { run: started.runId, answer: "Yes." })).pipe(Effect.flip),
          ),
        ).toBe(archived);
        expect(yield* sweep(t0 + AGENT_RUN_LIMIT_MS * 2)).toEqual([]);
        // What it did stays readable on the item.
        const read = openExistingBoardStore({ path: f.database, readOnly: true });
        try {
          const item = readIssue(read, { actor: character, projectId: projectA }, 1) as {
            work: Array<Record<string, unknown>>;
            timeline: Array<{ kind: string; text: string }>;
          };
          expect(item.work).toMatchObject([
            {
              state: "finished",
              output: "Cut 3 clips: a, b, c.",
              evidence: ["Boat job render-1 passed", "clips/a.mp4 plays"],
              guesses: ["the brand font"],
              made: ["clips/a.mp4"],
            },
          ]);
          expect(item.timeline.map((line) => line.kind)).toEqual(
            expect.arrayContaining(["run", "run-resumed", "run-done", "run-finished"]),
          );
        } finally {
          read.close();
        }
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("stays-guard: stops a stuck, looping or over-budget run and tells its character what it had reached", () =>
    Effect.gen(function* () {
      const cases = [
        {
          name: "stuck",
          budget: undefined,
          play: (f: Fixture, runId: string, t0: number) =>
            Effect.gen(function* () {
              say(f, "Halfway: 2 of 4 clips.");
              turnRunning(f, runId, "turn-1");
              const sweep = (nowMs: number) => f.provide(sweepAgentRuns(f.database, f.threads, nowMs, {}));
              expect(yield* sweep(t0 + 1_000)).toEqual([]);
              expect(yield* sweep(t0 + STAYS_STUCK_MS)).toEqual([]);
              return yield* sweep(t0 + STAYS_STUCK_MS + 2_000);
            }),
          expected: "it was stuck: no progress for 30 minutes. It had reached: Halfway: 2 of 4 clips.",
        },
        {
          name: "looping",
          budget: undefined,
          play: (f: Fixture, runId: string, t0: number) =>
            Effect.gen(function* () {
              say(f, "Trying the cut again.");
              const sweep = (nowMs: number) => f.provide(sweepAgentRuns(f.database, f.threads, nowMs, {}));
              turnEnded(f, runId, "turn-1");
              expect(yield* sweep(t0 + 1_000)).toEqual([]);
              turnEnded(f, runId, "turn-2");
              expect(yield* sweep(t0 + 2_000)).toEqual([]);
              turnEnded(f, runId, "turn-3");
              return yield* sweep(t0 + 3_000);
            }),
          expected: "it was looping: its last 3 turns ended the same way. It had reached: Trying the cut again.",
        },
        {
          name: "turn budget",
          budget: { turns: 2 },
          play: (f: Fixture, runId: string, t0: number) =>
            Effect.gen(function* () {
              const sweep = (nowMs: number) => f.provide(sweepAgentRuns(f.database, f.threads, nowMs, {}));
              say(f, "Cut clip 1.");
              turnEnded(f, runId, "turn-1");
              expect(yield* sweep(t0 + 1_000)).toEqual([]);
              say(f, "Cut clip 2.");
              turnEnded(f, runId, "turn-2");
              return yield* sweep(t0 + 2_000);
            }),
          expected: "it used its budget of 2 turns. It had reached: Cut clip 2.",
        },
        {
          name: "token budget",
          budget: { tokens: 1_000 },
          play: (f: Fixture, runId: string, t0: number) =>
            Effect.gen(function* () {
              say(f, "Cut clip 1.", 5_000);
              turnRunning(f, runId, "turn-1");
              return yield* f.provide(sweepAgentRuns(f.database, f.threads, t0 + 1_000, {}));
            }),
          expected: "it passed its budget of 1000 tokens (5000 used). It had reached: Cut clip 1.",
        },
      ];
      for (const guard of cases) {
        const f = fixture();
        try {
          addItem(f);
          const started = yield* f.provide(
            agentRun(f.scope(character), {
              command: "agent.run",
              skill: "cutter",
              brief: "Cut it.",
              issue: 1,
              stay: true,
              ...(guard.budget ? { budget: guard.budget } : {}),
            }),
          );
          const t0 = yield* Clock.currentTimeMillis;
          const ended = yield* guard.play(f, started.runId, t0);
          expect(ended, guard.name).toEqual([started.runId]);
          // Its character hears why, with what it had reached; nobody else does.
          expect(resultBody(f, started.runId), guard.name).toEqual([
            { body: `Agent run Cutter stopped: ${guard.expected}`, recipient: character, state: "queued" },
          ]);
          expect(f.sql("SELECT recipient FROM turnless_message_deliveries WHERE recipient LIKE 'human:%'")).toEqual([]);
          expect(actingSeat(started.runId)).toBeUndefined();
        } finally {
          f.cleanup();
        }
      }
    }),
  );

  it.effect("stays-not-a-seat: has no roster row, asks only its character, and a seat can't use the run's commands", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        addItem(f);
        const rosterBefore = f.sql("SELECT * FROM turnless_agent_roster");
        const started = yield* f.provide(
          agentRun(f.scope(character), { command: "agent.run", skill: "cutter", brief: "Cut it.", issue: 1, stay: true }),
        );
        expect(f.sql("SELECT * FROM turnless_agent_roster")).toEqual(rosterBefore);
        // agent.wait and agent.done are the run's; a seat calling them is refused.
        for (const refused of [
          agentWait(f.scope(character), { question: "Hm?" }),
          agentWait(f.scope(plain), { job: "render-1" }),
        ])
          expect(detailOf(yield* f.provide(refused).pipe(Effect.flip))).toBe(
            "agent.wait is for an agent run that stays with its work.",
          );
        // A one-shot run (not staying) can't wait either: it ends with its final message.
        const oneShot = yield* f.provide(
          agentRun(f.scope(character), { command: "agent.run", skill: "cutter", brief: "Cut it." }),
        );
        const notStaying = yield* f
          .provide(agentWait(runScope(f, oneShot.runId), { question: "Hm?" }))
          .pipe(Effect.flip);
        expect(detailOf(notStaying)).toContain("doesn't stay with its work");
        clearAgentRunSeat(started.runId);
        clearAgentRunSeat(oneShot.runId);
      } finally {
        f.cleanup();
      }
    }),
  );
});

// A making skill that names its review (and release): when its staying run says
// done, the server starts a fresh reviewer on the same item, as the same character;
// the verdict sends the work back once or on to the release. Final verdicts
// reach only that character.
const skillPrincipal = {
  actor: character,
  projectId: projectA,
  nativeThreadId: character,
  rosterThreads: [{ id: character, projectId: projectA, title: "Character" }],
  attachedProjectIds: new Set([projectA]),
};
const writeSkills = (f: Fixture, commands: ReadonlyArray<{ command: string } & Record<string, unknown>>) => {
  const store = openExistingBoardStore({ path: f.database, readOnly: false });
  try {
    for (const command of commands)
      executeSkillCommand(store, skillPrincipal, command, NodePath.join(f.root, "company", "skills"));
  } finally {
    store.close();
  }
};
const createSkill = (name: string, text: string) => ({ command: "skills.create", key: `create-${name}`, name, text });
const updateSkill = (name: string, text: string) => ({
  command: "skills.update",
  key: `update-${name}-${sha(text).slice(0, 8)}`,
  skill: name,
  text,
  reason: "Sharper.",
});
const FILM = "---\nmodel: codex/gpt-5.5\nreview: check\nrelease: ship\n---\nEvery shot has a gag.";
const CHECK_V1 = "Open every clip.";
const CHECK_V2 = "Open every clip and play it to the end.";
const SHIP = "---\nmodel: codex/gpt-5.5\n---\nShip it to the channel.";
const MAKER_BRIEF = "Cut the launch film. Only-the-maker-reads-this.";
const MAKER_DONE = {
  output: "Cut 3 clips: a, b, c.",
  evidence: ["maker-evidence: render-1 passed"],
  guessed: ["maker-guess: the brand font"],
  made: ["clips/a.mp4", "clips/b.mp4"],
};

type DoneInput = Parameters<typeof agentDone>[1];
/** The run says done in a turn, the turn ends, and the sweep ends it. */
const finish = (f: Fixture, runId: string, done: DoneInput, nowMs: number) =>
  Effect.gen(function* () {
    turnRunning(f, runId, `${runId}-turn`);
    yield* f.provide(agentDone(runScope(f, runId), done));
    say(f, "Done.");
    turnEnded(f, runId, `${runId}-turn`);
    expect(yield* f.provide(sweepAgentRuns(f.database, f.threads, nowMs, {}))).toContain(runId);
  });
const follow = (f: Fixture) => f.provide(startAgentRunFollowUps(f.database, f.threads));
const briefOf = (f: Fixture, runId: string) => {
  const text = turnStarts(f, runId)[0]!.message.text;
  return text.slice(text.indexOf("\nBrief:\n") + "\nBrief:\n".length, text.indexOf(`\n\n${STAYS_HAND_BACK}`));
};
const createOf = (f: Fixture, runId: string) =>
  f.commands.find(
    (command): command is Extract<OrchestrationCommand, { type: "thread.create" }> =>
      command.type === "thread.create" && command.threadId === runId,
  )!;
const runRow = (f: Fixture, runId: string) =>
  f.sql("SELECT * FROM turnless_agent_runs WHERE run_id=?", runId)[0] as Record<string, unknown>;
const json = (value: unknown) => JSON.parse(String(value)) as Record<string, unknown>;
const noHuman = (f: Fixture, wakesStarter = true) => {
  // Nothing reaches Alex: no human recipient, no To-do, no announcement.
  expect(f.sql("SELECT recipient FROM turnless_message_deliveries WHERE recipient LIKE 'human:%'")).toEqual([]);
  expect(f.sql("SELECT id FROM turnless_tasks")).toEqual([]);
  expect(
    f.sql("SELECT DISTINCT d.recipient FROM turnless_message_deliveries d").map((row) => row.recipient),
  ).toEqual(wakesStarter ? [character] : []);
};
const startMaker = (f: Fixture, skill = "film") =>
  f.provide(
    agentRun(f.scope(character), { command: "agent.run", skill, brief: MAKER_BRIEF, issue: 1, stay: true }),
  );
const clearAll = (f: Fixture) => {
  for (const thread of f.threads) if (thread.id.startsWith("agent-run-")) clearAgentRunSeat(thread.id);
};
const readItem = (f: Fixture) => {
  const read = openExistingBoardStore({ path: f.database, readOnly: true });
  try {
    return readIssue(read, { actor: character, projectId: projectA }, 1) as {
      work: Array<Record<string, unknown>>;
      timeline: Array<Record<string, unknown> & { kind: string; text: string }>;
    };
  } finally {
    read.close();
  }
};

it.layer(NodeServices.layer)("a making skill's review", (it) => {
  it.effect("0315 R3: the repair maker and its reviewer both use the current step grant", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        addItem(f);
        writeSkills(f, [
          createSkill("film", FILM),
          createSkill("check", CHECK_V1),
          createSkill("ship", SHIP),
        ]);
        const ref = "sample-repair";
        const turn = "sample-repair-turn";
        turnRunning(f, character, turn);
        yield* f.provide(
          Effect.flatMap(ProjectBoardService, (service) =>
            service.roster(f.scope(character), (store, principal) => {
              store.db
                .prepare("UPDATE turnless_issues SET owner=?,owner_project=? WHERE number=1")
                .run(principal.actor, principal.projectId);
              store.post({
                id: ref,
                title: "Sample repair",
                body: "Repair the sample checks.",
                author: principal.actor,
                recipients: [principal.actor],
              });
              store.db
                .prepare(
                  "INSERT INTO turnless_tasks(id,project_id,owner,state,version,turn_id,updated_at) VALUES(?,?,?,'working',1,?,?)",
                )
                .run(ref, principal.projectId, principal.actor, turn, now);
              recordStep(
                store,
                1,
                principal.actor,
                "step.started",
                "Sample",
                {
                  workflow: {
                    steps: [
                      "ownerYes",
                      "ownerYes",
                      "outsideYes",
                      "ownerYes",
                      "conditions",
                      "outsideYes",
                      "ownerYes",
                    ].map((kind) => ({ kind, waitsOn: "checks" })),
                  },
                  index: 5,
                  phase: "waiting",
                  round: 1,
                  readinessFailure: "Checks failed",
                  authorization: [
                    {
                      actor: principal.actor,
                      ref,
                      step: 5,
                      phase: "waiting",
                      round: 1,
                      purpose: "repair",
                    },
                  ],
                },
                "repair",
              );
            }),
          ),
        );
        const t0 = yield* Clock.currentTimeMillis;
        const maker = yield* startMaker(f);
        yield* finish(f, maker.runId, MAKER_DONE, t0 + 1_000);
        turnEnded(f, character, turn);
        const reviewer = yield* follow(f);
        expect(reviewer).toHaveLength(1);
        expect(runRow(f, reviewer[0]!)).toMatchObject({ issue: 1, skill_name: "check" });
        expect(
          f.sql(
            "SELECT json_extract(data,'$.repairFrom') AS ref FROM turnless_item_events WHERE kind='step.workAuthorized'",
          ),
        ).toEqual([{ ref }, { ref }]);
      } finally {
        clearAll(f);
        f.cleanup();
      }
    }),
  );

  it.effect("0315 R4: a queued review follow-up waits until the owner approves the item", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        addItem(f);
        writeSkills(f, [createSkill("film", FILM), createSkill("check", CHECK_V1)]);
        const scope = f.scope(character);
        const board = <A>(
          use: (store: BoardStore, principal: { actor: string; projectId: string }) => A,
        ) =>
          f.provide(Effect.flatMap(ProjectBoardService, (service) => service.roster(scope, use)));
        yield* board((store, principal) => {
          installWorkflowSchema(store);
          store.db
            .prepare("UPDATE turnless_issues SET owner=?,owner_project=? WHERE number=1")
            .run(principal.actor, principal.projectId);
          recordStep(
            store,
            1,
            principal.actor,
            "step.started",
            "Sample",
            {
              workflow: {
                steps: [
                  { kind: "work", name: "Prepare" },
                  { kind: "ownerYes", name: "Sample", movesWhen: "Approved", waitsOn: "you" },
                  { kind: "work", name: "Finish" },
                ],
              },
              phase: "working",
              index: 1,
              round: 0,
            },
            "sample",
          );
        });
        const t0 = yield* Clock.currentTimeMillis;
        const maker = yield* startMaker(f);
        yield* finish(f, maker.runId, MAKER_DONE, t0 + 1_000);
        yield* f.provide(
          Effect.flatMap(ProjectBoardService, (service) =>
            service.execute(scope, {
              command: "step.handIn",
              key: "sample",
              issue: 1,
              proof: "Prepared.",
            }),
          ),
        );
        expect(yield* follow(f)).toEqual([]);
        expect(f.sql("SELECT body FROM turnless_item_events WHERE kind='step.refused'")).toEqual([
          { body: "held at step 2: waits on the company owner" },
        ]);
        yield* board((store, principal) => {
          const [{ ref }] = f.sql("SELECT ref FROM turnless_issue_work WHERE kind='todo'") as [
            { ref: string },
          ];
          answerHumanTask(store, principal.projectId, {
            id: ref,
            key: "accept",
            expectedVersion: 1,
            questionId: `question:${ref}:1`,
            answer: "Ok",
          });
        });
        const reviewed = yield* follow(f);
        expect(reviewed).toHaveLength(1);
        expect(runRow(f, reviewed[0]!)).toMatchObject({ issue: 1, skill_name: "check" });
        expect(yield* follow(f)).toEqual([]);
      } finally {
        clearAll(f);
        f.cleanup();
      }
    }),
  );

  it.effect("131 reviewer-starts: the maker's done starts a fresh reviewer on the same item, shown only the item and the hand-back", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        addItem(f);
        writeSkills(f, [
          createSkill("film", FILM),
          createSkill("check", CHECK_V1),
          updateSkill("check", CHECK_V2),
          createSkill("ship", SHIP),
        ]);
        const t0 = yield* Clock.currentTimeMillis;
        const maker = yield* startMaker(f);
        expect(maker).toMatchObject({ skill: "film", version: 1, stays: true, issue: 1, role: "make" });
        expect(json(runRow(f, maker.runId).chain)).toEqual({
          role: "make",
          round: 0,
          review: "check",
          release: "ship",
          brief: MAKER_BRIEF,
        });
        // Nothing starts before the maker says done.
        expect(yield* follow(f)).toEqual([]);
        yield* finish(f, maker.runId, MAKER_DONE, t0 + 1_000);
        expect(resultBody(f, maker.runId)).toEqual([]);

        const started = yield* follow(f);
        expect(started).toHaveLength(1);
        const reviewer = started[0]!;
        // Started once only.
        expect(yield* follow(f)).toEqual([]);
        expect(json(runRow(f, maker.runId).next)).toEqual({ kind: "review", state: "started", run: reviewer });
        // On the same item, owned by the same character, staying, with the review skill at its current version.
        expect(runRow(f, reviewer)).toMatchObject({
          owner: character,
          issue: 1,
          stays: 1,
          skill_name: "check",
          skill_version: 2,
          model: "codex/gpt-5.5",
        });
        expect(json(runRow(f, reviewer).chain)).toEqual({ role: "review", maker: maker.runId, round: 0 });
        expect(f.sql("SELECT ref FROM turnless_issue_work WHERE issue=1 ORDER BY rowid").map((row) => row.ref)).toEqual([
          maker.runId,
          reviewer,
        ]);
        // The review skill names no model: the maker's, not the character's own.
        expect(createOf(f, reviewer).modelSelection).toMatchObject({ instanceId: "codex-best", model: "gpt-5.5" });
        // Its input: the review skill, and a brief of only the item and the maker's output and files.
        const text = turnStarts(f, reviewer)[0]!.message.text;
        expect(text).toContain("Skill: check");
        expect(text).toContain("Open every clip and play it to the end.");
        expect(text).toContain('agent.done {verdict: "passed" or "back"');
        expect(briefOf(f, reviewer)).toBe(
          [
            "Review the work on item #1. You are shown only the item and what its maker handed back. Gather your own evidence as your skill says (run the tests, open the files, look at the result); trust nothing you did not check.",
            "",
            "Work item #1: Launch film",
            "Wanted: Cut it",
            "",
            "What the maker handed back:",
            "Cut 3 clips: a, b, c.",
            "",
            "Files it made:",
            "- clips/a.mp4",
            "- clips/b.mp4",
          ].join("\n"),
        );
        for (const hidden of ["Only-the-maker-reads-this", "Every shot has a gag.", "maker-evidence", "maker-guess", "Done."])
          expect(text).not.toContain(hidden);
        // An agent run like any other: it acts as its character and has a run's limits.
        expect(isAgentRunThreadId(reviewer)).toBe(true);
        expect(actingSeat(reviewer)).toBe(character);
        for (const command of ["agent.run", "message", "announce", "todo.create", "task.assign", "agent.answer"])
          expect(AGENT_RUN_REFUSED_COMMANDS.has(command)).toBe(true);
        expect(f.sql("SELECT native_thread_id FROM turnless_agent_roster")).toEqual([{ native_thread_id: character }]);
        const item = readItem(f);
        expect(item.timeline.map((line) => line.text)).toContain("started Agent run check@2 (review)");
        expect(item.work.find((work) => work.ref === maker.runId)).toMatchObject({
          output: MAKER_DONE.output,
          evidence: MAKER_DONE.evidence,
        });
        expect(item.timeline).toContainEqual(expect.objectContaining({
          ref: maker.runId,
          kind: "run-finished",
          text: "Agent run film finished",
        }));
        noHuman(f, false);
        clearAll(f);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("reviewer-model: reviewModel, else the review skill's model, else the maker's", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        addItem(f);
        writeSkills(f, [
          createSkill("film-a", "---\nmodel: codex/gpt-5.5\nreview: check-a\nreviewModel: claudeAgent/claude-opus\n---\nA."),
          createSkill("check-a", "---\nmodel: codex/gpt-5.5\n---\nCheck A."),
          createSkill("film-b", "---\nmodel: codex/gpt-5.5\nreview: check-b\n---\nB."),
          createSkill("check-b", "---\nmodel: claudeAgent/claude-opus\n---\nCheck B."),
          createSkill("film-c", "---\nmodel: codex/gpt-5.5\nreview: check-c\n---\nC."),
          createSkill("check-c", "Check C."),
          createSkill("film-bad", "---\nmodel: codex/gpt-5.5\nreview: check-a\nreviewModel: opus\n---\nBad."),
        ]);
        const bad = yield* startMaker(f, "film-bad").pipe(Effect.flip);
        expect(detailOf(bad)).toContain('reviewModel must read "reviewModel: <provider>/<model id>"');
        const t0 = yield* Clock.currentTimeMillis;
        const expected = {
          "film-a": { instanceId: "claude", model: "claude-opus" },
          "film-b": { instanceId: "claude", model: "claude-opus" },
          "film-c": { instanceId: "codex-best", model: "gpt-5.5" },
        } as const;
        for (const [skill, model] of Object.entries(expected)) {
          const maker = yield* startMaker(f, skill);
          yield* finish(f, maker.runId, MAKER_DONE, t0 + 1_000);
          const [reviewer] = yield* follow(f);
          expect(createOf(f, reviewer!).modelSelection).toMatchObject(model);
        }
        clearAll(f);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("reviewer-verdict: the timeline shows verdict, reasons and skill@version, and the linked run carries evidence", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        addItem(f);
        writeSkills(f, [createSkill("film", FILM), createSkill("check", CHECK_V1), createSkill("ship", SHIP)]);
        const t0 = yield* Clock.currentTimeMillis;
        const maker = yield* startMaker(f);
        // A maker gives no verdict.
        turnRunning(f, maker.runId, "m-1");
        const makerVerdict = yield* f
          .provide(agentDone(runScope(f, maker.runId), { verdict: "passed", evidence: ["looked"] }))
          .pipe(Effect.flip);
        expect(detailOf(makerVerdict)).toContain("Only a review run gives a verdict");
        yield* finish(f, maker.runId, MAKER_DONE, t0 + 1_000);
        const [reviewer] = yield* follow(f);
        turnRunning(f, reviewer!, "r-1");
        const scope = runScope(f, reviewer!);
        // A reviewer ends with a verdict, not a maker's hand-back; "back" needs reasons; any verdict needs evidence.
        for (const [input, refusal] of [
          [{ output: "Looks fine.", guessed: [] }, 'You are reviewing: end with agent.done {verdict: "passed" | "back", reasons, evidence}.'],
          [{ verdict: "back", evidence: ["played b"] }, 'A verdict "back" needs reasons'],
          [{ verdict: "passed", evidence: [] }, "A verdict needs evidence"],
        ] as const)
          expect(detailOf(yield* f.provide(agentDone(scope, input as DoneInput)).pipe(Effect.flip))).toContain(refusal);
        expect(
          yield* f.provide(
            agentDone(scope, {
              verdict: "back",
              reasons: ["clip b has no gag"],
              evidence: ["played clips/b.mp4 to the end: no gag", "clips/a.mp4 plays"],
            }),
          ),
        ).toEqual({ runId: reviewer, done: true, verdict: "back" });
        expect(json(runRow(f, reviewer!).verdict)).toMatchObject({
          verdict: "back",
          reasons: ["clip b has no gag"],
          evidence: ["played clips/b.mp4 to the end: no gag", "clips/a.mp4 plays"],
          review: "check@1",
          skill: "check",
          version: 1,
          maker: maker.runId,
        });
        say(f, "Sent it back.");
        turnEnded(f, reviewer!, "r-1");
        expect(yield* f.provide(sweepAgentRuns(f.database, f.threads, t0 + 2_000, {}))).toEqual([reviewer]);
        const item = readItem(f);
        expect(item.work.find((entry) => entry.ref === reviewer)).toMatchObject({
          role: "review",
          reviews: maker.runId,
          state: "finished",
          verdict: "back",
          reasons: ["clip b has no gag"],
          review: "check@1",
          evidence: ["played clips/b.mp4 to the end: no gag", "clips/a.mp4 plays"],
        });
        const verdictLine = item.timeline.find((line) => line.kind === "run-verdict")!;
        expect(verdictLine).toMatchObject({
          verdict: "back",
          reasons: ["clip b has no gag"],
          review: "check@1",
        });
        expect(verdictLine).not.toHaveProperty("evidence");
        expect(verdictLine.text).not.toContain("evidence:");
        expect(item.timeline.find((line) => line.kind === "run-verdict")!.text).toContain(
          "Agent run check gave its verdict: back (check@1)",
        );
        clearAll(f);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("131 reviewer-back: back sends the work to the maker once (same skill@version, brief plus reasons), then a second review; after it nothing starts", () =>
    Effect.gen(function* () {
      for (const second of ["back", "passed"] as const) {
        const f = fixture();
        try {
          addItem(f);
          writeSkills(f, [createSkill("film", FILM), createSkill("check", CHECK_V1), createSkill("ship", SHIP)]);
          const t0 = yield* Clock.currentTimeMillis;
          const maker = yield* startMaker(f);
          yield* finish(f, maker.runId, MAKER_DONE, t0 + 1_000);
          const [reviewer] = yield* follow(f);
          yield* finish(
            f,
            reviewer!,
            { verdict: "back", reasons: ["clip b has no gag"], evidence: ["played clips/b.mp4"] },
            t0 + 2_000,
          );
          expect(resultBody(f, reviewer!)).toEqual([]);
          // The making skill moves on meanwhile; the work goes back to the version it was made with.
          writeSkills(f, [updateSkill("film", FILM.replace("a gag", "two gags"))]);
          const [again] = yield* follow(f);
          expect(runRow(f, again!)).toMatchObject({
            owner: character,
            issue: 1,
            skill_name: "film",
            skill_version: 1,
            model: "codex/gpt-5.5",
          });
          expect(json(runRow(f, again!).chain)).toMatchObject({ role: "make", round: 1, prior: maker.runId, brief: MAKER_BRIEF });
          const text = turnStarts(f, again!)[0]!.message.text;
          expect(text).toContain("Every shot has a gag.");
          expect(text).not.toContain("two gags");
          expect(briefOf(f, again!)).toBe(
            [
              MAKER_BRIEF,
              "",
              "Your earlier hand-back on this item went back from its review (check@1). Its reasons:",
              "- clip b has no gag",
              "",
              "Fix these, then call agent.done again; a second review follows.",
            ].join("\n"),
          );
          // Its done starts the second review.
          yield* finish(f, again!, { ...MAKER_DONE, output: "Recut b with a gag." }, t0 + 3_000);
          const [secondReview] = yield* follow(f);
          expect(json(runRow(f, secondReview!).chain)).toEqual({ role: "review", maker: again, round: 1 });
          expect(briefOf(f, secondReview!)).toContain("Recut b with a gag.");
          expect(briefOf(f, secondReview!)).not.toContain("clip b has no gag");
          // After the second verdict, whatever it is, nothing starts by itself: the character decides.
          yield* finish(
            f,
            secondReview!,
            second === "back"
              ? { verdict: "back", reasons: ["still no gag"], evidence: ["played clips/b.mp4"] }
              : { verdict: "passed", evidence: ["played clips/b.mp4: gag lands"] },
            t0 + 4_000,
          );
          const [last] = resultBody(f, secondReview!);
          expect(last!.body).toContain(`Verdict: ${second}`);
          expect(last!.body).toContain(
            second === "back"
              ? "The work went back once already; nothing starts by itself: you decide what's next."
              : "The work passed its second review; nothing starts by itself: you decide what's next.",
          );
          expect(last!.recipient).toBe(character);
          expect(f.sql(
            "SELECT message_id FROM turnless_message_deliveries WHERE message_id LIKE 'agent-run-%'",
          )).toEqual([{ message_id: `agent-run-result:${secondReview}` }]);
          expect(readItem(f).timeline).toContainEqual(expect.objectContaining({
            ref: reviewer,
            kind: "run-verdict",
            verdict: "back",
            reasons: ["clip b has no gag"],
          }));
          const store = openExistingBoardStore({ path: f.database, readOnly: true });
          try {
            expect(skillRuns(store, { skill: "check" })).toMatchObject({
              runs: expect.arrayContaining([expect.objectContaining({
                run: reviewer,
                result: expect.stringContaining("Verdict: back\nReasons:\n- clip b has no gag"),
              })]),
            });
          } finally {
            store.close();
          }
          const runsBefore = f.sql("SELECT run_id FROM turnless_agent_runs").length;
          expect(yield* follow(f)).toEqual([]);
          expect(f.sql("SELECT run_id FROM turnless_agent_runs")).toHaveLength(runsBefore);
          expect(runRow(f, secondReview!).next).toBeNull();
          noHuman(f);
          clearAll(f);
        } finally {
          f.cleanup();
        }
      }
    }),
  );

  it.effect("reviewer-passed: passed tells the character and starts the making skill's release with the item and the passed output", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        addItem(f);
        writeSkills(f, [
          createSkill("film", FILM),
          createSkill("check", CHECK_V1),
          createSkill("ship", SHIP),
          createSkill("film-norelease", "---\nmodel: codex/gpt-5.5\nreview: check\n---\nNo release."),
        ]);
        const t0 = yield* Clock.currentTimeMillis;
        const maker = yield* startMaker(f);
        yield* finish(f, maker.runId, MAKER_DONE, t0 + 1_000);
        const [reviewer] = yield* follow(f);
        yield* finish(f, reviewer!, { verdict: "passed", evidence: ["played all 3 clips"] }, t0 + 2_000);
        const [passed] = resultBody(f, reviewer!);
        expect(passed!.body).toContain("Agent run check finished: Verdict: passed");
        expect(passed!.body).toContain("The work passed review. Its release by ship starts by itself.");
        expect(passed!.recipient).toBe(character);
        const [release] = yield* follow(f);
        expect(runRow(f, release!)).toMatchObject({ owner: character, issue: 1, stays: 1, skill_name: "ship", skill_version: 1 });
        expect(json(runRow(f, release!).chain)).toEqual({ role: "release", maker: maker.runId, reviewer });
        expect(turnStarts(f, release!)[0]!.message.text).toContain("Ship it to the channel.");
        expect(briefOf(f, release!)).toBe(
          [
            "Release the work on item #1; it passed review (check@1).",
            "",
            "Work item #1: Launch film",
            "Wanted: Cut it",
            "",
            "The passed output:",
            "Cut 3 clips: a, b, c.",
            "",
            "Files it made:",
            "- clips/a.mp4",
            "- clips/b.mp4",
          ].join("\n"),
        );
        // The release's own done starts nothing more.
        yield* finish(f, release!, { output: "Posted.", guessed: [] }, t0 + 3_000);
        expect(resultBody(f, release!)).toMatchObject([
          { body: expect.stringContaining("Agent run ship finished: Posted."), recipient: character },
        ]);
        expect(yield* follow(f)).toEqual([]);
        expect(readItem(f).timeline.map((line) => line.text)).toContain("started Agent run ship@1 (release)");

        // A making skill with no release: passed is only a message.
        const plainMaker = yield* startMaker(f, "film-norelease");
        yield* finish(f, plainMaker.runId, MAKER_DONE, t0 + 4_000);
        const [plainReview] = yield* follow(f);
        yield* finish(f, plainReview!, { verdict: "passed", evidence: ["played all 3 clips"] }, t0 + 5_000);
        expect(resultBody(f, plainReview!)[0]!.body).toMatch(/The work passed review\.$/);
        expect(yield* follow(f)).toEqual([]);
        noHuman(f);
        clearAll(f);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("reviewer-owner-only: a step that can't start is told only to the character; nothing reaches Alex", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        addItem(f);
        writeSkills(f, [createSkill("film", "---\nmodel: codex/gpt-5.5\nreview: nosuch\n---\nCut.")]);
        const t0 = yield* Clock.currentTimeMillis;
        const maker = yield* startMaker(f);
        yield* finish(f, maker.runId, MAKER_DONE, t0 + 1_000);
        expect(yield* follow(f)).toEqual([]);
        expect(json(runRow(f, maker.runId).next)).toMatchObject({ kind: "review", state: "failed" });
        expect(resultBody(f, maker.runId)).toEqual([]);
        expect(
          f.sql(
            `SELECT r.body, d.recipient FROM revisions r JOIN turnless_message_deliveries d ON d.message_id=r.message_id
            WHERE r.message_id=?`,
            `agent-run-next:${maker.runId}`,
          ),
        ).toEqual([
          {
            body: `The review after agent run film on #1 could not start by itself: No skill "nosuch" in this environment; see skills.list.\n\nNothing else starts by itself: you decide what's next.`,
            recipient: character,
          },
        ]);
        // Never tried twice.
        expect(yield* follow(f)).toEqual([]);
        noHuman(f);
        clearAll(f);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("reviewer-none: work without a skill review, or a run that doesn't stay, gets no review", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        addItem(f);
        writeSkills(f, [createSkill("film", FILM), createSkill("check", CHECK_V1), createSkill("plainfilm", "---\nmodel: codex/gpt-5.5\n---\nCut.")]);
        const t0 = yield* Clock.currentTimeMillis;
        // A versioned skill naming no review, and a library skill with no header.
        for (const skill of ["plainfilm", "cutter"]) {
          const run = yield* startMaker(f, skill);
          expect(run).not.toHaveProperty("role");
          expect(runRow(f, run.runId).chain).toBeNull();
          yield* finish(f, run.runId, MAKER_DONE, t0 + 1_000);
          expect(resultBody(f, run.runId)[0]!.body).not.toContain("review");
          expect(yield* follow(f)).toEqual([]);
        }
        // A one-shot run of a skill that names a review: no chain, no review.
        const oneShot = yield* f.provide(
          agentRun(f.scope(character), { command: "agent.run", skill: "film", brief: "Go.", issue: 1 }),
        );
        expect(runRow(f, oneShot.runId).chain).toBeNull();
        say(f, "Cut.\nGuessed: nothing");
        turnEnded(f, oneShot.runId, "o-1");
        expect(yield* f.provide(sweepAgentRuns(f.database, f.threads, t0 + 2_000, {}))).toContain(oneShot.runId);
        expect(yield* follow(f)).toEqual([]);
        expect(f.sql("SELECT run_id FROM turnless_agent_runs")).toHaveLength(3);
        clearAll(f);
      } finally {
        f.cleanup();
      }
    }),
  );
});

// agent.budget: the seat that started a staying run, or the issue lead of its Board, changes
// or clears its limits while it runs or waits.
const startBudgetRun = (f: Fixture, budget?: { tokens?: number; turns?: number }) =>
  f.provide(
    agentRun(f.scope(character), {
      command: "agent.run",
      skill: "cutter",
      brief: "Render it.",
      issue: 1,
      stay: true,
      ...(budget ? { budget } : {}),
    }),
  );
const budgetRow = (f: Fixture) =>
  f.sql("SELECT budget, waiting, turns, ended_at FROM turnless_agent_runs")[0] as {
    budget: string | null;
    waiting: string | null;
    turns: number;
    ended_at: string | null;
  };
const runLines = (f: Fixture, kind: string) =>
  f.sql("SELECT text FROM turnless_agent_run_events WHERE kind=?", kind).map((row) => row.text);
const refusalOf = (f: Fixture, who: ReturnType<Fixture["scope"]>, run: string, change: object) =>
  f.provide(agentBudget(who, { run, ...change })).pipe(
    Effect.flip,
    // The Board wraps a refusal from a roster step in its standard lead-in.
    Effect.map((failure) => detailOf(failure).replace(/^The project Board operation failed: /, "")),
  );
const REFUSAL = "Only the seat that started this run, or the issue lead of its Board, can change its budget.";
const timelineOf = (f: Fixture) => {
  const read = openExistingBoardStore({ path: f.database, readOnly: true });
  try {
    return (
      readIssue(read, { actor: character, projectId: projectA }, 1) as { timeline: Array<{ kind: string; text: string }> }
    ).timeline;
  } finally {
    read.close();
  }
};

it.layer(NodeServices.layer)("agent.budget", (it) => {
  it.effect("86-A: a raise while the run waits on a job is picked up by the next sweep, which then does not stop it", () =>
    Effect.gen(function* () {
      const f = fixture(true);
      try {
        addItem(f);
        const started = yield* startBudgetRun(f, { tokens: 1_000 });
        const t0 = yield* Clock.currentTimeMillis;
        const sweep = (nowMs: number) => f.provide(sweepAgentRuns(f.database, f.threads, nowMs, { resolveJob: () => "pending" }));
        turnRunning(f, started.runId, "turn-1");
        yield* f.provide(agentWait(runScope(f, started.runId), { job: "render-1" }));
        say(f, "Started the render; waiting on it.", 900);
        turnEnded(f, started.runId, "turn-1");
        expect(yield* sweep(t0 + 1_000)).toEqual([]);
        const waitBefore = budgetRow(f).waiting;
        expect(JSON.parse(waitBefore!)).toMatchObject({ kind: "job", job: "render-1" });

        const changed = yield* f.provide(agentBudget(f.scope(character), { run: started.runId, tokens: 5_000 }));
        expect(changed).toMatchObject({ runId: started.runId, budget: { tokens: 5_000 }, tokens: 900, turns: 1 });
        // Only the budget changed: its wait and turns are untouched, and no new turn started.
        expect(budgetRow(f)).toMatchObject({ budget: JSON.stringify({ tokens: 5_000 }), waiting: waitBefore, turns: 1, ended_at: null });
        expect(turnStarts(f, started.runId)).toHaveLength(1);

        // 3,000 is past the old limit of 1,000: the run is not stopped.
        say(f, "Still rendering.", 3_000);
        expect(yield* sweep(t0 + 2_000)).toEqual([]);
        expect(yield* sweep(t0 + 3_000)).toEqual([]);
        expect(budgetRow(f).ended_at).toBeNull();
        expect(timelineOf(f).map((line) => line.text)).toEqual(
          expect.arrayContaining([expect.stringMatching(/^Agent run Cutter .+ raised the token budget 1,000 -> 5,000$/)]),
        );
        expect(timelineOf(f).find((line) => line.kind === "run-budget")).toBeDefined();
        // The new limit is the one that applies from now on.
        say(f, "Still rendering.", 6_000);
        expect(yield* sweep(t0 + 4_000)).toEqual([started.runId]);
        expect(resultBody(f, started.runId)[0]!.body).toContain("it passed its budget of 5000 tokens (6000 used)");
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("86-B: clear lifts both limits; the run goes on past any count, and the budget is null", () =>
    Effect.gen(function* () {
      const f = fixture(true);
      try {
        addItem(f);
        const started = yield* startBudgetRun(f, { tokens: 1_000, turns: 3 });
        const t0 = yield* Clock.currentTimeMillis;
        turnRunning(f, started.runId, "turn-1");
        yield* f.provide(agentWait(runScope(f, started.runId), { job: "render-1" }));
        say(f, "Waiting.", 900);
        turnEnded(f, started.runId, "turn-1");
        const sweep = (nowMs: number) => f.provide(sweepAgentRuns(f.database, f.threads, nowMs, { resolveJob: () => "pending" }));
        expect(yield* sweep(t0 + 1_000)).toEqual([]);
        const cleared = yield* f.provide(agentBudget(f.scope(character), { run: started.runId, clear: true }));
        expect(cleared).toMatchObject({ runId: started.runId, budget: null, tokens: 900 });
        say(f, "Waiting.", 50_000);
        expect(yield* sweep(t0 + 2_000)).toEqual([]);
        expect(budgetRow(f)).toMatchObject({ budget: null, ended_at: null });
        expect(runLines(f, "budget")[0]).toMatch(/cleared the budget \(was 1,000 tokens, 3 turns\)$/);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("86-C: refuses a seat that is neither starter nor lead, the lead of a second project, and every bad call", () =>
    Effect.gen(function* () {
      const f = fixture(true);
      try {
        addItem(f);
        // A boards entry for the second project only: A has the default lead, B's lead leads B.
        f.writeIssues({ lead: defaultLead, boards: { [projectB]: leadB } });
        const started = yield* startBudgetRun(f, { tokens: 8_000, turns: 40 });
        const t0 = yield* Clock.currentTimeMillis;
        turnRunning(f, started.runId, "turn-1");
        say(f, "Working.", 900);
        expect(yield* f.provide(sweepAgentRuns(f.database, f.threads, t0 + 1_000, {}))).toEqual([]);
        const unchanged = JSON.stringify({ tokens: 8_000, turns: 40 });
        const refused = (who: ReturnType<Fixture["scope"]>, change: object, run: string = started.runId) =>
          refusalOf(f, who, run, change);

        // Another seat on the same Board that is neither the starter nor the lead.
        expect(yield* refused(f.scope(seatX), { tokens: 9_000 })).toBe(REFUSAL);
        // The lead of a second project on the same database does not lead this run's project.
        expect(yield* refused(f.scopeIn(projectB, leadB), { tokens: 9_000 })).toBe(REFUSAL);
        // The run itself: a run acts as its starter, so the command is refused for it.
        expect(AGENT_RUN_REFUSED_COMMANDS.has("agent.budget")).toBe(true);
        // Bad calls from the starter.
        expect(yield* refused(f.scope(character), { tokens: 900 })).toContain("it has already used 900 tokens; set a limit above that, or clear it.");
        expect(yield* refused(f.scope(character), { tokens: 100 })).toContain("it has already used 900 tokens");
        expect(yield* refused(f.scope(character), { turns: 1 })).toContain("it has already used 1 turns; set a limit above that, or clear it.");
        expect(yield* refused(f.scope(character), { tokens: 0 })).toContain("tokens must be at least 1");
        expect(yield* refused(f.scope(character), { turns: -2 })).toContain("turns must be at least 1");
        expect(yield* refused(f.scope(character), {})).toContain("Pass tokens and/or turns");
        expect(yield* refused(f.scope(character), { clear: true, tokens: 5_000 })).toContain("Pass clear alone");
        expect(yield* refused(f.scope(character), { tokens: 9_000 }, "agent-run-nope")).toBe("No such agent run.");
        expect(budgetRow(f).budget).toBe(unchanged);
        expect(runLines(f, "budget")).toEqual([]);

        // A run that does not stay has no budget; an ended run takes no more work.
        const oneShot = yield* f.provide(agentRun(f.scope(character), { command: "agent.run", skill: "cutter", brief: "Cut it." }));
        expect(yield* refused(f.scope(character), { tokens: 9_000 }, oneShot.runId)).toContain("doesn't stay with its work");
        const db = openExistingBoardStore({ path: f.database, readOnly: false });
        try {
          db.db.prepare("UPDATE turnless_agent_runs SET ended_at=? WHERE run_id=?").run(now, started.runId);
        } finally {
          db.close();
        }
        expect(yield* refused(f.scope(character), { tokens: 9_000 })).toContain("archived; it takes no more work.");
        // Every refusal above left its budget as it was.
        expect(f.sql("SELECT budget FROM turnless_agent_runs WHERE run_id=?", started.runId)[0]!.budget).toBe(unchanged);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("86-D: the lead of the run's Board may change it: the default lead on a Board with no entry, or its boards entry", () =>
    Effect.gen(function* () {
      const setup = (config: unknown | undefined) =>
        Effect.gen(function* () {
          const f = fixture(true);
          addItem(f);
          if (config !== undefined) f.writeIssues(config);
          const started = yield* startBudgetRun(f, { tokens: 8_000 });
          return { f, runId: started.runId };
        });
      const messagesToStarter = (f: Fixture) =>
        f.sql("SELECT d.recipient, r.body FROM turnless_message_deliveries d JOIN revisions r ON r.message_id=d.message_id WHERE d.message_id LIKE 'agent-run-budget:%'");

      // 1. No entry for the Board: the config's default lead leads it. The lead's change messages the starter once.
      {
        const { f, runId } = yield* setup({ lead: defaultLead });
        try {
          expect(yield* refusalOf(f, f.scope(entryLead), runId, { tokens: 9_000 })).toBe(REFUSAL);
          const raised = yield* f.provide(agentBudget(f.scope(defaultLead), { run: runId, tokens: 20_000 }));
          expect(raised).toMatchObject({ budget: { tokens: 20_000 } });
          expect(messagesToStarter(f)).toEqual([
            { recipient: character, body: "Default Lead raised the token budget 8,000 -> 20,000 for your agent run Cutter on #1." },
          ]);
          // The starter's own change sends none.
          yield* f.provide(agentBudget(f.scope(character), { run: runId, tokens: 30_000 }));
          expect(messagesToStarter(f)).toHaveLength(1);
          expect(runLines(f, "budget")).toHaveLength(2);
          // A lead's clear names what the budget was, so the starter sees what was lifted.
          const cleared = yield* f.provide(agentBudget(f.scope(defaultLead), { run: runId, clear: true }));
          expect(cleared).toMatchObject({ budget: null });
          expect(messagesToStarter(f).at(-1)).toEqual({
            recipient: character,
            body: "Default Lead cleared the budget (was 30,000 tokens) for your agent run Cutter on #1.",
          });
          expect(messagesToStarter(f)).toHaveLength(2);
        } finally {
          f.cleanup();
        }
      }
      // 2. The Board's own boards entry names another lead: that lead is allowed, the default lead is refused.
      {
        const { f, runId } = yield* setup({ lead: defaultLead, boards: { [projectA]: entryLead } });
        try {
          expect(yield* refusalOf(f, f.scope(defaultLead), runId, { tokens: 9_000 })).toBe(REFUSAL);
          yield* f.provide(agentBudget(f.scope(entryLead), { run: runId, tokens: 12_000 }));
          expect(messagesToStarter(f)).toHaveLength(1);
        } finally {
          f.cleanup();
        }
      }
      // 3. No company/issues.json at all: no seat is the lead.
      {
        const { f, runId } = yield* setup(undefined);
        try {
          expect(yield* refusalOf(f, f.scope(defaultLead), runId, { tokens: 9_000 })).toBe(REFUSAL);
          expect(yield* refusalOf(f, f.scope(unconfiguredSeat), runId, { tokens: 9_000 })).toBe(REFUSAL);
          expect(messagesToStarter(f)).toHaveLength(0);
        } finally {
          f.cleanup();
        }
      }
      // 4. The lead cannot be found (the file is invalid, or names a seat that is not on the Board): the starter still succeeds, nobody else does.
      for (const config of [{ boards: { [projectA]: 5 } }, { lead: "not-a-seat" }]) {
        const { f, runId } = yield* setup(config);
        try {
          expect(yield* refusalOf(f, f.scope(defaultLead), runId, { tokens: 9_000 })).toBe(REFUSAL);
          expect(yield* refusalOf(f, f.scope(entryLead), runId, { tokens: 9_000 })).toBe(REFUSAL);
          yield* f.provide(agentBudget(f.scope(character), { run: runId, tokens: 9_000 }));
          expect(messagesToStarter(f)).toEqual([]);
        } finally {
          f.cleanup();
        }
      }
    }),
  );

  it.effect("86-F: a call that changes nothing writes nothing and sends no message", () =>
    Effect.gen(function* () {
      const f = fixture(true);
      try {
        addItem(f);
        f.writeIssues({ lead: defaultLead });
        const started = yield* startBudgetRun(f, { tokens: 8_000 });
        yield* f.provide(agentBudget(f.scope(defaultLead), { run: started.runId, tokens: 8_000 }));
        expect(runLines(f, "budget")).toEqual([]);
        expect(f.sql("SELECT 1 FROM turnless_message_deliveries WHERE message_id LIKE 'agent-run-budget:%'")).toEqual([]);
      } finally {
        f.cleanup();
      }
    }),
  );
});

const STAGED_HEADER = "---\nmakers: outline, assemble\n---\nPrepare the packet.";
const STAGED_FIRST = { output: "Approved outline", guessed: [], made: ["outline.txt"] };
const STAGED_SECOND = { output: "First packet", guessed: [], made: ["first.txt"] };
const STAGED_FINAL = { output: "Final packet", guessed: [], made: ["final.txt"] };
const STAGED_PASS = { verdict: "passed" as const, evidence: ["read the packet"] };
const stagedBack = (reason: string) => ({
  verdict: "back" as const, reasons: [reason], evidence: ["read the packet"],
});
const stagedSetup = (
  f: Fixture,
  { release = false, releaseFirst = false, checker = true } = {},
) => {
  const store = openExistingBoardStore({ path: f.database, readOnly: false });
  try {
    installIssueSchema(store);
    store.db.prepare(
      `INSERT INTO turnless_issues(id,project_id,title,body,opener,opener_name,opener_project,state,opened_at,updated_at)
        VALUES('item-1',?,'Prepare a packet','Collect the pages',?,'Starter',?,'open',?,?)`,
    ).run(projectA, character, projectA, now, now);
  } finally {
    store.close();
  }
  writeSkills(f, [
    createSkill("packet", STAGED_HEADER),
    createSkill("outline", [
      "---", "review: outline-check",
      ...(releaseFirst ? ["release: handover"] : []), "---", "Outline the packet.",
    ].join("\n")),
    createSkill("outline-check", "Check the outline."),
    createSkill("assemble", [
      "---", ...(checker ? ["review: packet-check"] : []),
      ...(release ? ["release: handover"] : []), "---", "Assemble the packet.",
    ].join("\n")),
    ...(release || releaseFirst ? [createSkill("handover", "Hand over the packet.")] : []),
    createSkill("packet-check", "Check the packet."),
  ]);
};
const stagedNotice = (f: Fixture, request: Parameters<typeof executeIssueCommand>[2]) => {
  const store = openExistingBoardStore({ path: f.database, readOnly: false });
  try {
    const principal = {
      ...skillPrincipal,
      actor: defaultLead,
      nativeThreadId: defaultLead,
      issueLead: defaultLead,
      rosterThreads: [
        ...skillPrincipal.rosterThreads,
        { id: defaultLead, projectId: projectA, title: "Lead" },
      ],
    };
    return executeIssueCommand(store, principal, request);
  } finally {
    store.close();
  }
};
const starterMessages = (f: Fixture) => f.sql(
  `SELECT r.body FROM turnless_message_deliveries d
     JOIN revisions r ON r.message_id=d.message_id WHERE d.recipient=? ORDER BY d.rowid`,
  character,
).map((row) => String(row.body));

it.layer(NodeServices.layer)("staged work", (it) => {
  it.effect("149: four stages and a send-back wake the starter once with both held notices", () =>
    Effect.gen(function* () {
      const f = fixture(true);
      try {
        stagedSetup(f);
        const t0 = yield* Clock.currentTimeMillis;
        const started = yield* startMaker(f, "packet");
        // The base needs the starter to launch both makers by hand.
        const first = started.skill === "packet" ? yield* startMaker(f, "outline") : started;
        yield* finish(f, first.runId, STAGED_FIRST, t0 + 1_000);
        const [check1] = yield* follow(f);
        yield* finish(f, check1!, STAGED_PASS, t0 + 2_000);
        const [autoSecond] = yield* follow(f);
        const second = autoSecond ?? (yield* startMaker(f, "assemble")).runId;
        const board = openExistingBoardStore({ path: f.database, readOnly: true });
        try {
          if (autoSecond)
            expect(readBoardFacts(board, projectA, f.threads, t0).members
              .find((member) => member.threadId === character)?.agentRuns)
              .toEqual([{ id: second, name: "stage 3 of 4: assemble" }]);
        } finally {
          board.close();
        }
        stagedNotice(f, { command: "issue.assign", key: "assign", issue: 1, owner: character });
        stagedNotice(f, { command: "issue.comment", key: "note", issue: 1, body: "Use the blue cover." });
        yield* finish(f, second, STAGED_SECOND, t0 + 3_000);
        const [check2] = yield* follow(f);
        yield* finish(f, check2!, stagedBack("Add an index."), t0 + 4_000);
        const [again] = yield* follow(f);
        yield* finish(f, again!, STAGED_FINAL, t0 + 5_000);
        const [last] = yield* follow(f);
        const beforeFinish = starterMessages(f);
        yield* finish(f, last!, STAGED_PASS, t0 + 6_000);
        expect(yield* follow(f)).toEqual([]);
        const messages = starterMessages(f);
        expect(messages).toHaveLength(1);
        expect(beforeFinish).toEqual([]);
        expect(messages[0]).toMatch(/Final packet[\s\S]*final\.txt/);
        for (const line of [
          "stage 1 of 4: outline", "stage 2 of 4: outline-check",
          "stage 3 of 4: assemble", "stage 4 of 4: packet-check",
          "Add an index.", "you opened this; it is now yours", "Use the blue cover.",
        ]) expect(messages[0]).toContain(line);
        expect(briefOf(f, check2!)).not.toContain("Approved outline");
        expect(briefOf(f, check2!)).not.toContain("Only-the-maker-reads-this");
        expect(briefOf(f, check2!)).toContain("first.txt");
        expect(briefOf(f, second)).toContain("Approved outline");
      } finally {
        clearAll(f);
        f.cleanup();
      }
    }),
  );

  const firstPass = (f: Fixture, t0: number) => Effect.gen(function* () {
    const first = yield* f.provide(agentRun(f.scope(character), {
      command: "agent.run", skill: "packet", brief: "Make one packet.", issue: 1,
    }));
    expect(first).toMatchObject({ skill: "outline", list: { skill: "packet", version: 1 }, stays: true });
    yield* finish(f, first.runId, STAGED_FIRST, t0 + 1_000);
    const [check] = yield* follow(f);
    yield* finish(f, check!, STAGED_PASS, t0 + 2_000);
    const [second] = yield* follow(f);
    return second!;
  });

  it.effect("149: a second back wakes the starter once with both reasons and the latest files", () =>
    Effect.gen(function* () {
      const f = fixture(true);
      try {
        stagedSetup(f);
        const t0 = yield* Clock.currentTimeMillis;
        const second = yield* firstPass(f, t0);
        yield* finish(f, second, STAGED_SECOND, t0 + 3_000);
        const [check] = yield* follow(f);
        yield* finish(f, check!, stagedBack("Add an index."), t0 + 4_000);
        const [again] = yield* follow(f);
        yield* finish(f, again!, STAGED_FINAL, t0 + 5_000);
        const [last] = yield* follow(f);
        yield* finish(f, last!, stagedBack("Number the pages."), t0 + 6_000);
        expect(yield* follow(f)).toEqual([]);
        const messages = starterMessages(f);
        expect(messages).toHaveLength(1);
        for (const line of [
          "stage 4 of 4: packet-check went back twice", "stage 2 of 4: outline-check — passed",
          "Add an index.", "Number the pages.", "Final packet", "final.txt", "packet@1",
        ]) expect(messages[0]).toContain(line);
        writeSkills(f, [updateSkill("packet", STAGED_HEADER.replace("outline, assemble", "outline"))]);
        const resumed = yield* f.provide(agentRun(f.scope(character), {
          command: "agent.run", skill: "packet", issue: 1, brief: "Use numbered tabs.", resume: last!,
        }));
        expect(resumed).toMatchObject({ skill: "assemble", stage: "stage 3 of 4: assemble", list: { version: 1 } });
        expect(briefOf(f, resumed.runId)).toContain("Number the pages.");
        expect(briefOf(f, resumed.runId)).toContain("Use numbered tabs.");
      } finally {
        clearAll(f);
        f.cleanup();
      }
    }),
  );

  it.effect("149: a stage question wakes the starter once and resumes the same run with its answer", () =>
    Effect.gen(function* () {
      const f = fixture(true);
      try {
        stagedSetup(f, { checker: false });
        const t0 = yield* Clock.currentTimeMillis;
        const second = yield* firstPass(f, t0);
        stagedNotice(f, { command: "issue.assign", key: "assign", issue: 1, owner: character });
        stagedNotice(f, { command: "issue.comment", key: "hold", issue: 1, body: "Use thick paper." });
        turnRunning(f, second, "question");
        yield* f.provide(agentWait(runScope(f, second), { question: "Which cover?" }));
        turnEnded(f, second, "question");
        const sweep = (nowMs: number) => f.provide(sweepAgentRuns(f.database, f.threads, nowMs, {}));
        expect(yield* sweep(t0 + 3_000)).toEqual([]);
        expect(yield* sweep(t0 + 4_000)).toEqual([]);
        const messages = starterMessages(f);
        expect(messages).toHaveLength(1);
        for (const line of ["stage 3 of 3: assemble asks: Which cover?", "Approved outline", "outline.txt", "Use thick paper."])
          expect(messages[0]).toContain(line);
        yield* f.provide(agentAnswer(f.scope(character), { run: second, answer: "Blue." }));
        expect(yield* sweep(t0 + 5_000)).toEqual([]);
        expect(turnStarts(f, second).at(-1)?.message.text).toContain("Your character answered: Blue.");
        expect(starterMessages(f)).toHaveLength(1);
        yield* finish(f, second, STAGED_FINAL, t0 + 6_000);
        expect(yield* follow(f)).toEqual([]);
        expect(starterMessages(f)).toHaveLength(2);
        expect(starterMessages(f)[1]).toContain("Final packet");
        expect(starterMessages(f)[1]).not.toContain("Use thick paper.");
      } finally {
        clearAll(f);
        f.cleanup();
      }
    }),
  );

  it.effect("149: the second pass releases before advancing and urgent comments and close notices bypass the hold", () =>
    Effect.gen(function* () {
      const f = fixture(true);
      try {
        stagedSetup(f, { releaseFirst: true, checker: false });
        const t0 = yield* Clock.currentTimeMillis;
        const first = yield* startMaker(f, "packet");
        stagedNotice(f, { command: "issue.assign", key: "assign", issue: 1, owner: character });
        stagedNotice(f, { command: "issue.comment", key: "hold", issue: 1, body: "Use thick paper." });
        stagedNotice(f, {
          command: "issue.comment", key: "now", issue: 1, body: "Confirm the size.", needsAnswerNow: true,
        });
        stagedNotice(f, { command: "issue.close", key: "close", issue: 1, body: "Closed for review." });
        stagedNotice(f, { command: "issue.reopen", key: "open", issue: 1, body: "Continue." });
        const immediate = starterMessages(f);
        expect(immediate).toHaveLength(3);
        expect(immediate[0]).toBe("Confirm the size.");
        expect(immediate[1]).toContain("closed issue #1");
        expect(immediate[2]).toContain("reopened issue #1");
        yield* finish(f, first.runId, STAGED_FIRST, t0 + 1_000);
        const [check] = yield* follow(f);
        yield* finish(f, check!, stagedBack("Add a section."), t0 + 2_000);
        const [again] = yield* follow(f);
        yield* finish(f, again!, STAGED_FIRST, t0 + 3_000);
        const [last] = yield* follow(f);
        yield* finish(f, last!, STAGED_PASS, t0 + 4_000);
        const [release] = yield* follow(f);
        expect(runRow(f, release!).skill_name).toBe("handover");
        expect(yield* follow(f)).toEqual([]);
        expect(starterMessages(f)).toEqual(immediate);
        yield* finish(f, release!, { output: "Handed over.", guessed: [] }, t0 + 5_000);
        const [second] = yield* follow(f);
        expect(runRow(f, second!).skill_name).toBe("assemble");
        expect(briefOf(f, second!)).toContain("Approved outline");
        yield* finish(f, second!, STAGED_FINAL, t0 + 6_000);
        const messages = starterMessages(f);
        expect(messages).toHaveLength(4);
        expect(messages[3]).toContain("Use thick paper.");
        expect(messages[3]).not.toContain("Confirm the size.");
      } finally {
        clearAll(f);
        f.cleanup();
      }
    }),
  );

  it.effect("149: a refused release wakes the starter once with the failed Boat result and kept files", () =>
    Effect.gen(function* () {
      const f = fixture(true);
      try {
        stagedSetup(f, { release: true });
        const t0 = yield* Clock.currentTimeMillis;
        const second = yield* firstPass(f, t0);
        yield* finish(f, second, STAGED_FINAL, t0 + 3_000);
        const [last] = yield* follow(f);
        yield* finish(f, last!, STAGED_PASS, t0 + 4_000);
        const [release] = yield* follow(f);
        expect(runRow(f, release!).skill_name).toBe("handover");
        expect(starterMessages(f)).toEqual([]);
        turnRunning(f, release!, "release");
        yield* f.provide(agentWait(runScope(f, release!), { job: "job-test" }));
        turnEnded(f, release!, "release");
        const sweep = (nowMs: number) => f.provide(sweepAgentRuns(f.database, f.threads, nowMs, {
          resolveJob: () => ({ state: "done", exitCode: 2 }),
        }));
        expect(yield* sweep(t0 + 5_000)).toEqual([release]);
        expect(yield* sweep(t0 + 6_000)).toEqual([]);
        expect(yield* follow(f)).toEqual([]);
        const messages = starterMessages(f);
        expect(messages).toHaveLength(1);
        for (const line of [
          "stage 4 of 4: packet-check (release: handover) stopped", "Job job-test ended: done (exit code 2).",
          "stage 4 of 4: packet-check — passed", "Final packet", "final.txt",
        ]) expect(messages[0]).toContain(line);
        const resumed = yield* f.provide(agentRun(f.scope(character), {
          command: "agent.run", skill: "packet", issue: 1, brief: "Retry.", resume: release!,
        }));
        expect(resumed).toMatchObject({ skill: "handover", list: { version: 1 } });
      } finally {
        clearAll(f);
        f.cleanup();
      }
    }),
  );
});

// #308: a run's turn held on provider capacity (an out-of-quota account) is not a hang.
const HOLDER = "---\nmodel: codex/gpt-5.5\n---\nWork the item.";
const ACCOUNTS = [
  {
    name: "Codex",
    modelSelection: { instanceId: ProviderInstanceId.make("codex-best"), model: "gpt-5.5" },
  },
  {
    name: "Claude",
    modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus" },
  },
] as const;
const isoOf = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const quotaHold = (account: string, resetsAt: number) =>
  `account ${account}: Waiting for subscription quota — resets at ${isoOf(resetsAt)}`;
const startHolderRun = (f: Fixture, stay = true, budget?: { tokens: number }) =>
  f.provide(
    agentRun(f.scope(character), {
      command: "agent.run",
      skill: "holder",
      brief: "Work it.",
      issue: 1,
      ...(stay ? { stay: true } : {}),
      ...(budget ? { budget } : {}),
    }),
  );
const startHolder = (f: Fixture, stay = true, budget?: { tokens: number }) => {
  addItem(f);
  writeSkills(f, [createSkill("holder", HOLDER)]);
  return startHolderRun(f, stay, budget);
};
const heldSweep =
  (f: Fixture, job: () => "pending" | { state: string } = () => "pending") =>
  (nowMs: number) =>
    f.provide(sweepAgentRuns(f.database, f.threads, nowMs, { resolveJob: job }));
const heldOf = (f: Fixture, runId: string) => {
  const store = openExistingBoardStore({ path: f.database, readOnly: true });
  try {
    const run = skillRuns(store, { skill: "holder" }).runs.find((entry) => entry.run === runId);
    const item = readIssue(store, { actor: character, projectId: projectA }, 1) as {
      work: Array<Record<string, unknown>>;
    };
    return { runs: run?.held, item: item.work.find((entry) => entry.ref === runId)?.held };
  } finally {
    store.close();
  }
};
const firstStart = (f: Fixture, runId: string) => turnStarts(f, runId)[0]!.message.messageId;
const runEventKinds = (f: Fixture, runId: string) =>
  f
    .sql("SELECT kind FROM turnless_agent_run_events WHERE run_id=? ORDER BY sequence", runId)
    .map((row) => row.kind);
const openRun = (f: Fixture, runId: string) =>
  f.sql("SELECT ended_at FROM turnless_agent_runs WHERE run_id=?", runId)[0]?.ended_at === null;

it.layer(NodeServices.layer)("agent.run held on provider capacity", (it) => {
  it.effect(
    "0308-A: a run held on quota after it carried on is not stuck, and says which account and when",
    () =>
      Effect.gen(function* () {
        for (const account of ACCOUNTS) {
          const f = fixture();
          try {
            const started = yield* startHolder(f);
            const runId = started.runId;
            f.setThread(ThreadId.make(runId), { modelSelection: account.modelSelection });
            const t0 = yield* Clock.currentTimeMillis;
            let job: "pending" | { state: string } = "pending";
            const sweep = heldSweep(f, () => job);
            turnRunning(f, runId, "turn-1");
            yield* f.provide(agentWait(runScope(f, runId), { job: "boat-1" }));
            turnEnded(f, runId, "turn-1");
            expect(yield* sweep(t0 + 1_000)).toEqual([]);
            job = { state: "done" };
            expect(yield* sweep(t0 + 2_000)).toEqual([]);
            const resumed = turnStarts(f, runId);
            expect(resumed, account.name).toHaveLength(2);
            // Its next turn is held at once: the account is out of quota for six hours.
            const resetsAt = t0 + 6 * 60 * 60_000;
            f.events.hold(runId, resumed[1]!.message.messageId, resetsAt);
            expect(yield* sweep(t0 + 30_000)).toEqual([]);
            // Within a minute skills.runs and the run on its item say so.
            expect(heldOf(f, runId), account.name).toEqual({
              runs: quotaHold(account.modelSelection.instanceId, resetsAt),
              item: quotaHold(account.modelSelection.instanceId, resetsAt),
            });
            // The old rule ended it 30 minutes in as stuck; held, it waits for the reset.
            expect(yield* sweep(t0 + STAYS_STUCK_MS + 60_000), account.name).toEqual([]);
            expect(yield* sweep(t0 + 5 * 60 * 60_000), account.name).toEqual([]);
            expect(openRun(f, runId), account.name).toBe(true);
            expect(resultBody(f, runId)).toEqual([]);
            expect(readItem(f).timeline).toContainEqual(
              expect.objectContaining({ ref: runId, kind: "run-held" }),
            );
            clearAgentRunSeat(runId);
          } finally {
            f.cleanup();
          }
        }
      }),
  );

  it.effect(
    "0308-B: the hold survives a restart, sends nothing over it, and a held restart notice is not stuck",
    () =>
      Effect.gen(function* () {
        for (const account of ACCOUNTS) {
          const f = fixture();
          try {
            const held = (yield* startHolder(f)).runId;
            const working = (yield* f.provide(
              agentRun(f.scope(character), {
                command: "agent.run",
                skill: "holder",
                brief: "Cut it.",
                issue: 1,
                stay: true,
              }),
            )).runId;
            for (const runId of [held, working])
              f.setThread(ThreadId.make(runId), { modelSelection: account.modelSelection });
            const t0 = yield* Clock.currentTimeMillis;
            const sweep = heldSweep(f);
            const resetsAt = t0 + 7 * 60 * 60_000;
            // One run is held at its first turn; the other is working when Turnless restarts.
            f.events.hold(held, turnStarts(f, held)[0]!.message.messageId, resetsAt);
            turnRunning(f, working, "turn-1");
            expect(yield* sweep(t0 + 1_000)).toEqual([]);
            f.restart(held, working);
            expect(yield* sweep(t0 + 60_000)).toEqual([]);
            turnEnded(f, working, "turn-1", "interrupted");
            expect(yield* sweep(t0 + 65_000)).toEqual([]);
            // The held start carries the held run on after the restart: no notice over it.
            expect(turnStarts(f, held), account.name).toHaveLength(1);
            // The working run's restart notice is held the same way (agent-run-4bd10e28).
            const notice = turnStarts(f, working);
            expect(notice.at(-1)!.message.text).toContain("Turnless restarted while you worked.");
            f.events.hold(working, notice.at(-1)!.message.messageId, resetsAt);
            expect(yield* sweep(t0 + 70_000)).toEqual([]);
            expect(yield* sweep(t0 + STAYS_STUCK_MS + 120_000), account.name).toEqual([]);
            expect(yield* sweep(t0 + 6 * 60 * 60_000), account.name).toEqual([]);
            expect([openRun(f, held), openRun(f, working)], account.name).toEqual([true, true]);
            expect(heldOf(f, held).runs).toBe(
              quotaHold(account.modelSelection.instanceId, resetsAt),
            );
            expect(heldOf(f, working).runs).toBe(
              quotaHold(account.modelSelection.instanceId, resetsAt),
            );
            expect(turnStarts(f, held)).toHaveLength(1);
            clearAgentRunSeat(held);
            clearAgentRunSeat(working);
          } finally {
            f.cleanup();
          }
        }
      }),
  );

  it.effect(
    "0308-C: a first turn that never begins is not stuck from the start: held it waits, else it never started",
    () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const never = (yield* startHolder(f)).runId;
          const held = (yield* f.provide(
            agentRun(f.scope(character), {
              command: "agent.run",
              skill: "holder",
              brief: "Cut it.",
              issue: 1,
              stay: true,
            }),
          )).runId;
          const t0 = yield* Clock.currentTimeMillis;
          const sweep = heldSweep(f);
          const resetsAt = t0 + 4 * 60 * 60_000;
          f.events.hold(held, turnStarts(f, held)[0]!.message.messageId, resetsAt);
          expect(yield* sweep(t0 + 1_000)).toEqual([]);
          expect(heldOf(f, held).runs).toBe(quotaHold("codex-best", resetsAt));
          expect(heldOf(f, never).runs).toBeUndefined();
          expect(yield* sweep(t0 + STAYS_STUCK_MS + 2_000)).toEqual([never]);
          expect(resultBody(f, never)[0]!.body).toContain(
            "stopped: it never started: its first turn did not begin in 30 minutes. It had reached: (no final text)",
          );
          expect(resultBody(f, never)[0]!.body).not.toContain("stuck");
          expect(yield* sweep(t0 + 3 * 60 * 60_000)).toEqual([]);
          expect(openRun(f, held)).toBe(true);
          clearAgentRunSeat(held);
        } finally {
          f.cleanup();
        }
      }),
  );

  it.effect(
    "0308-D: a real hang on a ready account is still stuck 30 minutes after the hold ends",
    () =>
      Effect.gen(function* () {
        for (const account of ACCOUNTS) {
          const f = fixture();
          try {
            const runId = (yield* startHolder(f)).runId;
            f.setThread(ThreadId.make(runId), { modelSelection: account.modelSelection });
            const t0 = yield* Clock.currentTimeMillis;
            const sweep = heldSweep(f);
            const first = turnStarts(f, runId)[0]!.message.messageId;
            const backAt = t0 + 2 * 60 * 60_000;
            f.events.hold(runId, first, backAt);
            expect(yield* sweep(t0 + 1_000)).toEqual([]);
            expect(yield* sweep(backAt - 1_000), account.name).toEqual([]);
            // The account is back: the turn starts, then hangs.
            f.events.claim(runId, first);
            f.events.accepted(runId, first);
            say(f, "Halfway there.");
            turnRunning(f, runId, "turn-1");
            expect(yield* sweep(backAt)).toEqual([]);
            expect(heldOf(f, runId)).toEqual({ runs: undefined, item: undefined });
            expect(yield* sweep(backAt + STAYS_STUCK_MS - 1_000), account.name).toEqual([]);
            expect(yield* sweep(backAt + STAYS_STUCK_MS), account.name).toEqual([runId]);
            expect(resultBody(f, runId)[0]!.body).toContain(
              "stopped: it was stuck: no progress for 30 minutes. It had reached: Halfway there.",
            );
            expect(resultBody(f, runId)[0]!.body).not.toContain("held");
          } finally {
            f.cleanup();
          }
        }
      }),
  );

  it.effect(
    "0308-E: a run that ends while held names the quota hold and its reset, never stuck",
    () =>
      Effect.gen(function* () {
        for (const account of ACCOUNTS) {
          const f = fixture();
          try {
            const runId = (yield* startHolder(f, false)).runId;
            f.setThread(ThreadId.make(runId), { modelSelection: account.modelSelection });
            const t0 = yield* Clock.currentTimeMillis;
            const sweep = heldSweep(f);
            const resetsAt = t0 + 5 * 60 * 60_000;
            f.events.hold(runId, turnStarts(f, runId)[0]!.message.messageId, resetsAt);
            expect(yield* sweep(t0 + 1_000)).toEqual([]);
            expect(heldOf(f, runId).runs).toBe(
              quotaHold(account.modelSelection.instanceId, resetsAt),
            );
            expect(yield* sweep(t0 + AGENT_RUN_LIMIT_MS + 1_000), account.name).toEqual([runId]);
            const body = resultBody(f, runId)[0]!.body as string;
            expect(body, account.name).toContain(
              `stopped: it reached its 60-minute limit while its turn was held on capacity: ${quotaHold(account.modelSelection.instanceId, resetsAt)}.`,
            );
            expect(body).not.toContain("stuck");
          } finally {
            f.cleanup();
          }
        }
      }),
  );

  it.effect(
    "0308-F: once the hold ends, claimed or not, nothing is held and a turn that never begins has 30 minutes",
    () =>
      Effect.gen(function* () {
        const ends: Record<string, (f: Fixture, runId: string, messageId: string) => void> = {
          claimed: (f, runId, messageId) => f.events.claim(runId, messageId),
          accepted: (f, runId, messageId) => f.events.accepted(runId, messageId),
          failed: (f, runId, messageId) => f.events.failed(runId, messageId),
          stopped: (f, runId) => f.events.stopped(runId),
          "a later turn start": (f, runId) => f.events.start(runId, "later"),
        };
        for (const account of ACCOUNTS)
          for (const [name, end] of Object.entries(ends)) {
            const f = fixture();
            try {
              const at = `${account.name} ${name}`;
              const runId = (yield* startHolder(f)).runId;
              f.setThread(ThreadId.make(runId), { modelSelection: account.modelSelection });
              const t0 = yield* Clock.currentTimeMillis;
              const sweep = heldSweep(f);
              const endsAt = t0 + 5 * 60 * 60_000;
              f.events.hold(runId, firstStart(f, runId), endsAt);
              expect(yield* sweep(t0 + 1_000), at).toEqual([]);
              expect(yield* sweep(endsAt - 1_000), at).toEqual([]);
              end(f, runId, firstStart(f, runId));
              // Nothing else about the run moves from here on.
              expect(yield* sweep(endsAt), at).toEqual([]);
              expect(heldOf(f, runId), at).toEqual({ runs: undefined, item: undefined });
              expect(runEventKinds(f, runId), at).toEqual(["started", "held", "unheld"]);
              expect(yield* sweep(endsAt + STAYS_STUCK_MS - 1_000), at).toEqual([]);
              expect(yield* sweep(endsAt + STAYS_STUCK_MS), at).toEqual([runId]);
              expect(resultBody(f, runId)[0]!.body, at).toContain(
                "stopped: it never started: its first turn did not begin in 30 minutes. It had reached: (no final text)",
              );
              expect(turnStarts(f, runId), at).toHaveLength(1);
            } finally {
              f.cleanup();
            }
          }
      }),
  );

  it.effect(
    "0308-G: a start claimed before a restart is carried on, as a claim is never replayed",
    () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          addItem(f);
          writeSkills(f, [createSkill("holder", HOLDER)]);
          const claimed = (yield* startHolderRun(f)).runId;
          const ended = (yield* startHolderRun(f)).runId;
          const t0 = yield* Clock.currentTimeMillis;
          const sweep = heldSweep(f);
          const backAt = t0 + 60 * 60_000;
          for (const runId of [claimed, ended]) f.events.hold(runId, firstStart(f, runId), backAt);
          expect(yield* sweep(t0 + 1_000)).toEqual([]);
          for (const runId of [claimed, ended]) f.events.claim(runId, firstStart(f, runId));
          // One quits between its claim and any receipt; the other's turn ran and ended, its receipt lost.
          turnRunning(f, ended, "turn-1");
          expect(yield* sweep(backAt)).toEqual([]);
          turnEnded(f, ended, "turn-1");
          f.restart(claimed, ended);
          expect(yield* sweep(backAt + 10_000)).toEqual([]);
          expect(yield* sweep(backAt + 15_000)).toEqual([]);
          expect(turnStarts(f, claimed)).toHaveLength(2);
          expect(turnStarts(f, claimed)[1]!.message.text).toBe(
            turnStarts(f, claimed)[0]!.message.text,
          );
          expect(turnStarts(f, ended)).toHaveLength(2);
          expect(turnStarts(f, ended)[1]!.message.text).toContain(
            "Turnless restarted while you worked.",
          );
          // The start sent over is the run's start now: held, it holds the run; nothing more is sent.
          f.events.hold(
            claimed,
            turnStarts(f, claimed)[1]!.message.messageId,
            backAt + 60 * 60_000,
          );
          expect(yield* sweep(backAt + 20_000)).toEqual([]);
          expect(heldOf(f, claimed).runs).toBe(quotaHold("codex-best", backAt + 60 * 60_000));
          expect(turnStarts(f, claimed)).toHaveLength(2);
          clearAgentRunSeat(claimed);
          clearAgentRunSeat(ended);
        } finally {
          f.cleanup();
        }
      }),
  );

  it.effect(
    "0308-H: a start held at a restart is sent once, however soon after it is claimed",
    () =>
      Effect.gen(function* () {
        for (const [seenHeld, seenClaimed] of [
          [true, true],
          [true, false],
          [false, true],
        ]) {
          const f = fixture();
          try {
            const runId = (yield* startHolder(f)).runId;
            const t0 = yield* Clock.currentTimeMillis;
            const sweep = heldSweep(f);
            const backAt = t0 + 60 * 60_000;
            f.events.hold(runId, firstStart(f, runId), backAt);
            expect(yield* sweep(t0 + 1_000)).toEqual([]);
            f.restart(runId);
            if (seenHeld) {
              expect(yield* sweep(backAt - 10_000)).toEqual([]);
              expect(yield* sweep(backAt - 5_000)).toEqual([]);
            }
            // This process claims it; its turn has yet to begin.
            f.events.claim(runId, firstStart(f, runId));
            if (seenClaimed) {
              expect(yield* sweep(backAt)).toEqual([]);
              expect(yield* sweep(backAt + 5_000)).toEqual([]);
            }
            expect(turnStarts(f, runId), `seenHeld ${seenHeld}`).toHaveLength(1);
            // The turn runs and ends with no word: it is told so, not that Turnless restarted.
            f.events.accepted(runId, firstStart(f, runId));
            turnRunning(f, runId, "turn-1");
            expect(yield* sweep(backAt + 10_000)).toEqual([]);
            turnEnded(f, runId, "turn-1");
            expect(yield* sweep(backAt + 15_000)).toEqual([]);
            expect(turnStarts(f, runId)).toHaveLength(2);
            expect(turnStarts(f, runId)[1]!.message.text).toContain(
              "You ended your turn without agent.done or agent.wait.",
            );
            clearAgentRunSeat(runId);
          } finally {
            f.cleanup();
          }
        }
      }),
  );

  it.effect("0308-I: a one-shot run names the hold only while it is held, at a restart too", () =>
    Effect.gen(function* () {
      const f = fixture();
      try {
        addItem(f);
        writeSkills(f, [createSkill("holder", HOLDER)]);
        const claimed = (yield* startHolderRun(f, false)).runId;
        const restarted = (yield* startHolderRun(f, false)).runId;
        const t0 = yield* Clock.currentTimeMillis;
        const sweep = heldSweep(f);
        const backAt = t0 + 10 * 60_000;
        for (const runId of [claimed, restarted])
          f.events.hold(runId, firstStart(f, runId), backAt);
        expect(yield* sweep(t0 + 1_000)).toEqual([]);
        f.events.claim(claimed, firstStart(f, claimed));
        expect(yield* sweep(backAt)).toEqual([]);
        expect(heldOf(f, claimed)).toEqual({ runs: undefined, item: undefined });
        f.restart(restarted);
        expect(yield* sweep(backAt + 1_000)).toEqual([restarted]);
        expect(resultBody(f, restarted)[0]!.body).toContain(
          `stopped: Turnless restarted while its turn was held on capacity: ${quotaHold("codex-best", backAt)}.`,
        );
        expect(yield* sweep(t0 + AGENT_RUN_LIMIT_MS + 1_000)).toEqual([claimed]);
        expect(resultBody(f, claimed)[0]!.body).toContain(
          "stopped: it reached its 60-minute limit.",
        );
        expect(resultBody(f, claimed)[0]!.body).not.toContain("held");
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect("0308-J: a hold that can't be read is logged and its run left alone until it can", () =>
    Effect.gen(function* () {
      const f = fixture();
      const logs: string[] = [];
      const logger = Logger.make(({ message }) => void logs.push(JSON.stringify(message)));
      try {
        addItem(f);
        writeSkills(f, [createSkill("holder", HOLDER)]);
        const held = (yield* startHolderRun(f)).runId;
        const oneShot = (yield* startHolderRun(f, false)).runId;
        const working = (yield* startHolderRun(f)).runId;
        const t0 = yield* Clock.currentTimeMillis;
        const sweep = (nowMs: number) =>
          heldSweep(f)(nowMs).pipe(Effect.provide(Logger.layer([logger])));
        const resetsAt = t0 + 5 * 60 * 60_000;
        for (const runId of [held, oneShot]) f.events.hold(runId, firstStart(f, runId), resetsAt);
        turnRunning(f, working, "turn-1");
        expect(yield* sweep(t0 + 1_000)).toEqual([]);
        f.restart(held);
        expect(yield* sweep(t0 + 60_000)).toEqual([]);
        const before = [held, oneShot].map((runId) => runEventKinds(f, runId));
        expect(before).toEqual([["started", "held", "restarted"], ["held"]]);
        f.events.setUnreadable(true);
        // Past the 30 minutes and the one-shot limit: neither is ended, sent to or noted.
        // A run mid-turn needs no read: its own hang is still stuck.
        expect(yield* sweep(t0 + 2 * 60 * 60_000)).toEqual([working]);
        expect([held, oneShot].map((runId) => runEventKinds(f, runId))).toEqual(before);
        expect([turnStarts(f, held), turnStarts(f, oneShot)].map((sent) => sent.length)).toEqual([
          1, 1,
        ]);
        for (const runId of [held, oneShot])
          expect(
            logs.filter((log) => log.includes("could not be read") && log.includes(runId)),
          ).toHaveLength(1);
        f.events.setUnreadable(false);
        expect(yield* sweep(t0 + 2 * 60 * 60_000 + 5_000)).toEqual([oneShot]);
        expect(resultBody(f, oneShot)[0]!.body).toContain(quotaHold("codex-best", resetsAt));
        expect(heldOf(f, held).runs).toBe(quotaHold("codex-best", resetsAt));
        expect(turnStarts(f, held)).toHaveLength(1);
        clearAgentRunSeat(held);
      } finally {
        f.cleanup();
      }
    }),
  );

  it.effect(
    "0308-K: a guard that ends a held run, its budget or a declined approval, names the hold",
    () =>
      Effect.gen(function* () {
        const f = fixture();
        const staged = fixture(true);
        try {
          const runId = (yield* startHolder(f, true, { tokens: 1_000 })).runId;
          const t0 = yield* Clock.currentTimeMillis;
          const resetsAt = t0 + 5 * 60 * 60_000;
          f.events.hold(runId, firstStart(f, runId), resetsAt);
          expect(yield* heldSweep(f)(t0 + 1_000)).toEqual([]);
          // Its driver reports its tokens late.
          say(f, "Cut clip 1.", 5_000);
          expect(yield* heldSweep(f)(t0 + 2_000)).toEqual([runId]);
          expect(resultBody(f, runId)[0]!.body).toContain(
            `stopped: it passed its budget of 1000 tokens (5000 used). Its turn was held on capacity: ${quotaHold("codex-best", resetsAt)}. It had reached: Cut clip 1.`,
          );

          stagedSetup(staged);
          const maker = (yield* startMaker(staged, "packet")).runId;
          const account = staged.threads.find((thread) => thread.id === maker)!.modelSelection
            .instanceId;
          staged.events.hold(maker, firstStart(staged, maker), resetsAt);
          expect(yield* heldSweep(staged)(t0 + 1_000)).toEqual([]);
          staged.setDetail({
            messages: [{ role: "assistant", text: "Outlined." }],
            activities: [
              {
                kind: "approval.resolved",
                payload: { requestId: "fixture", requestKind: "file-change", decision: "decline" },
              },
            ],
          });
          expect(yield* heldSweep(staged)(t0 + 2_000)).toEqual([maker]);
          expect(runRow(staged, maker).end_reason).toContain(
            `Approval was declined. Its turn was held on capacity: ${quotaHold(account, resetsAt)}. It had reached: Outlined.`,
          );
        } finally {
          clearAll(staged);
          staged.cleanup();
          f.cleanup();
        }
      }),
  );

  it.effect(
    "0308-L: a run carried on whose next turn never begins never started it, and is not stuck",
    () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const runId = (yield* startHolder(f)).runId;
          const t0 = yield* Clock.currentTimeMillis;
          const sweep = heldSweep(f);
          say(f, "Halfway there.");
          turnEnded(f, runId, "turn-1");
          expect(yield* sweep(t0 + 1_000)).toEqual([]);
          expect(turnStarts(f, runId)).toHaveLength(2);
          expect(yield* sweep(t0 + 2_000)).toEqual([]);
          expect(yield* sweep(t0 + 1_000 + STAYS_STUCK_MS)).toEqual([runId]);
          expect(resultBody(f, runId)[0]!.body).toContain(
            "stopped: its next turn never started: it did not begin in 30 minutes. It had reached: Halfway there.",
          );
          expect(resultBody(f, runId)[0]!.body).not.toContain("stuck");
        } finally {
          f.cleanup();
        }
      }),
  );

  it.effect(
    "0308-M: a hold says its account, why, and when it is checked again; a changed hold says so anew",
    () =>
      Effect.gen(function* () {
        const f = fixture();
        try {
          const runId = (yield* startHolder(f)).runId;
          const t0 = yield* Clock.currentTimeMillis;
          const first = firstStart(f, runId);
          const says = (nowMs: number) =>
            heldSweep(f)(nowMs).pipe(Effect.map(() => heldOf(f, runId).runs));
          f.events.hold(runId, first, t0 + 60_000, {
            reason: "capacity-unknown",
            summary: "Choosing an account with capacity...",
            blocker: null,
          });
          expect(yield* says(t0 + 1_000)).toBe(
            `account codex-best: Choosing an account with capacity... — checks again at ${isoOf(t0 + 60_000)}`,
          );
          f.events.hold(runId, first, null, {
            reason: "no-compatible-account",
            summary: "No compatible account is available",
            blocker: { kind: "signed-out", providerInstanceId: "codex-low" },
          });
          expect(yield* says(t0 + 2_000)).toBe(
            "account codex-low: No compatible account is available (signed-out)",
          );
          f.events.hold(runId, first, null);
          expect(yield* says(t0 + 3_000)).toBe(
            "account codex-best: Waiting for subscription quota — waiting until usage changes",
          );
          expect(yield* says(t0 + 4_000)).toBe(
            "account codex-best: Waiting for subscription quota — waiting until usage changes",
          );
          expect(runEventKinds(f, runId)).toEqual(["started", "held", "held", "held"]);
          clearAgentRunSeat(runId);
        } finally {
          f.cleanup();
        }
      }),
  );
});
