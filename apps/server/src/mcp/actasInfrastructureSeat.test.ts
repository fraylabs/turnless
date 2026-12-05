// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- Private fixture Board; the desktop custody broker is a synthetic stub.
// @effect-diagnostics preferSchemaOverJson:off -- The stub broker reads the exact request bodies the server sends.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { vi } from "vite-plus/test";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationThreadShell,
} from "@t3tools/contracts";
import { BoardStore } from "@turnless/board-engine";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ProjectBoardService, make, ROSTER_ADMINISTRATORS_FILE, type ProjectBoardScope } from "./ProjectBoardService.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ServerConfig } from "../config.ts";
import { installWorkSchema } from "../../../../turnless/modules/coordination/work-schema.mjs";
import { setTaskProjectEnabled } from "../../../../turnless/modules/coordination/tasks.mjs";
import { actasConnect } from "./toolkits/board/actasConnect.ts";
import { McpInvocationContext } from "./McpInvocationContext.ts";

vi.mock("../coordination/WriteBoundaries.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../coordination/WriteBoundaries.ts")>()),
  boardWorkspaces: () => [],
}));

const project = ProjectId.make("infrastructure-seat-project");
const admin = ThreadId.make("f0000003-0000-8000-b000-000000000003");
const named = ThreadId.make("c0d414df-0000-4000-8000-00000000000a");
const worker = ThreadId.make("c0d414df-0000-4000-8000-00000000000b");
const infrastructure = ThreadId.make("f0000009-0000-8000-8000-000000000009");
const now = "2099-01-01T00:00:00.000Z";
const brokerUrl = "http://127.0.0.1:9/custody";

function thread(id: ThreadId): OrchestrationThreadShell {
  return {
    id, projectId: project, title: id,
    modelSelection: { instanceId: ProviderInstanceId.make("fixture"), model: "fixture-model" },
    runtimeMode: "approval-required", interactionMode: "default", branch: null, worktreePath: null, latestTurn: null,
    createdAt: now, updatedAt: now, archivedAt: null, settledOverride: null, settledAt: null, session: null,
    latestUserMessageAt: null, hasPendingApprovals: false, hasPendingUserInput: false, hasActionableProposedPlan: false,
  };
}

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "infrastructure-seat-")));
  fs.writeFileSync(path.join(root, ".turnless-experiment"), "synthetic\n", { mode: 0o600 });
  const database = path.join(root, "board.sqlite");
  const store = new BoardStore({ path: database });
  installWorkSchema(store);
  setTaskProjectEnabled(store, project, true);
  for (const [id, role, reportsTo] of [[admin, "owner", null], [named, "owner", null], [infrastructure, "owner", null],
    [worker, "worker", named]] as const)
    store.db.prepare("INSERT INTO turnless_agent_roster VALUES(?,?,?,?,'active',1)").run(project, id, role, reportsTo);
  store.close();
  fs.writeFileSync(path.join(root, "board-view.json"), JSON.stringify({
    version: "turnless.board-view.v2", projects: [{ projectId: project, title: "Infrastructure seat", database }],
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(root, ROSTER_ADMINISTRATORS_FILE), JSON.stringify({ version: 1, administrators: [admin] }), { mode: 0o600 });
  const threads = [admin, named, worker, infrastructure].map(thread);
  const query = {
    getShellSnapshot: () => Effect.succeed({ snapshotSequence: 1, projects: [{ id: project, title: "Infrastructure seat", workspaceRoot: root }],
      threads, updatedAt: now }),
    getArchivedShellSnapshot: () => Effect.succeed({ snapshotSequence: 1, projects: [], threads: [], updatedAt: now }),
    getThreadDetailSnapshot: () => Effect.succeed(Option.none()),
    getThreadShellById: (id: ThreadId) => Effect.succeed(Option.fromUndefinedOr(threads.find((t) => t.id === id))),
    getProjectShellById: () => Effect.succeed(Option.some({ allowedProviderInstanceIds: ["fixture"] })),
  } as unknown as ProjectionSnapshotQuery["Service"];
  const scope = (id: ThreadId): ProjectBoardScope => ({ invokingThreadId: id, projectId: project, threads });
  return { root, query, scope };
}

/**
 * A stub host custody that names `named` as custody owner: it answers the named seat and refuses everyone else with
 * custody's own sentences, and records every operation the server sent.
 */
function stubBroker() {
  const sent: Array<Record<string, unknown>> = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url !== brokerUrl) throw new Error("No other request in this fixture");
    const operation = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push(operation);
    const refuse = (error: string) => Response.json({ error }, { status: 400 });
    if (operation.operation === "runner-custody")
      return operation.threadId === named ? Response.json({ result: { active: true, runnerCount: 0 } })
        : refuse("Only Infrastructure may change ActAs runner custody.");
    if (operation.operation === "seat-bearer-custody")
      return operation.threadId === named ? Response.json({ result: { issued: true, seatId: named, bindingId: "binding-named-123456",
        credentialId: "credential-1", expiresAt: 4_102_444_800_000, fingerprint: "a".repeat(20) } })
        : refuse("Only Infrastructure may adopt or rotate the ActAs seat bearer.");
    if (operation.operation === "management-call")
      return operation.threadId === named ? Response.json({ result: { data: { revision: 1, digest: "d".repeat(64), expiresAt: now } } })
        : refuse("ActAs management calls require the named custody owner.");
    if (operation.operation === "set-custody-owner")
      return operation.administrator === true ? Response.json({ result: { custodyOwner: operation.custodyOwner } })
        : refuse("ActAs custody owner changes require a company administrator.");
    return refuse("Unexpected operation in this fixture.");
  });
  return sent;
}

it.layer(Layer.mergeAll(NodeServices.layer, ServerSettings.layerTest()))("ActAs Infrastructure seat", (it) => {
  const run = Effect.fnUntraced(function* (f: ReturnType<typeof fixture>, seat: ThreadId, request: Parameters<typeof actasConnect>[1]) {
    const service = yield* make(f.root, f.query);
    return yield* actasConnect(f.scope(seat), request).pipe(
      Effect.provideService(ProjectBoardService, service),
      Effect.provideService(ProjectionSnapshotQuery, f.query),
      Effect.provideService(ServerConfig, { actasCustody: { url: brokerUrl, token: "synthetic-capability" } } as unknown as ServerConfig["Service"]),
      Effect.provideService(McpInvocationContext, {
        environmentId: EnvironmentId.make("synthetic-infrastructure-seat"), threadId: seat,
        providerInstanceId: ProviderInstanceId.make("fixture"), providerSessionId: "synthetic-session",
        capabilities: new Set<"preview">(), issuedAt: 0,
      }),
      Effect.result,
    );
  });
  const roster = (activeSeatIds: string[]) => ({ command: "actas.management.request" as const, resource: "agent-access" as const,
    method: "PUT" as const, action: "roster" as const, body: { schemaVersion: 1, ownerId: "f000000a-0000-4000-9000-00000000000a", installationId: "a".repeat(64),
      rosterRevision: 1, complete: true, activeSeatIds } });

  it.effect("sends the named seat's runner custody, seat-bearer custody and enrollment to host custody, and relays f0000009's refusal", () =>
    Effect.gen(function* () {
      const f = fixture();
      const sent = stubBroker();
      try {
        const seats = [admin, named, worker, infrastructure].sort();
        const runners = yield* run(f, named, { command: "actas.runners.custody", action: "adopt" });
        expect(runners._tag === "Success" && runners.success).toEqual({ active: true, runnerCount: 0 });
        const bearer = yield* run(f, named, { command: "actas.seatBearer.custody", action: "issue" });
        expect(bearer._tag === "Success" && bearer.success).toMatchObject({ issued: true, seatId: named });
        const enrolled = yield* run(f, named, roster(seats));
        expect(enrolled._tag === "Success" && enrolled.success).toMatchObject({ data: { revision: 1 } });
        expect(sent.map((operation) => [operation.operation, operation.threadId])).toEqual([
          ["runner-custody", named], ["seat-bearer-custody", named], ["management-call", named]]);
        expect(sent[2]).toMatchObject({ resource: "agent-access", method: "PUT", action: "roster", activeThreadIds: seats,
          nativeRosterProofDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });

        for (const [request, detail] of [
          [{ command: "actas.runners.custody", action: "adopt" }, "Only Infrastructure may change ActAs runner custody."],
          [{ command: "actas.seatBearer.custody", action: "issue" }, "Only Infrastructure may adopt or rotate the ActAs seat bearer."],
          [roster(seats), "ActAs management calls require the named custody owner."],
        ] as const) {
          const refused = yield* run(f, infrastructure, request);
          expect(refused._tag === "Failure" && refused.failure.detail).toBe(detail);
        }
        expect(sent.slice(3).map((operation) => operation.threadId)).toEqual([infrastructure, infrastructure, infrastructure]);
      } finally {
        vi.unstubAllGlobals();
        fs.rmSync(f.root, { recursive: true, force: true });
      }
    }));

  it.effect("lets only a company administrator name the custody owner", () =>
    Effect.gen(function* () {
      const f = fixture();
      const sent = stubBroker();
      try {
        for (const seat of [named, worker, infrastructure]) {
          const refused = yield* run(f, seat, { command: "actas.management.custodyOwner.set", custodyOwner: named });
          expect(refused._tag === "Failure" && refused.failure.detail).toBe("Only company administrators can manage ActAs custody.");
        }
        expect(sent).toEqual([]);
        const set = yield* run(f, admin, { command: "actas.management.custodyOwner.set", custodyOwner: named });
        expect(set._tag === "Success" && set.success).toEqual({ custodyOwner: named });
        expect(sent).toEqual([{ operation: "set-custody-owner", administrator: true, custodyOwner: named }]);
      } finally {
        vi.unstubAllGlobals();
        fs.rmSync(f.root, { recursive: true, force: true });
      }
    }));
});
