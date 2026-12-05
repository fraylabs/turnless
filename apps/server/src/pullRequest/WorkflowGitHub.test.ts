// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// @effect-diagnostics nodeBuiltinImport:off - the guard fixture opens a temporary Board.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { it as effectIt } from "@effect/vitest";
import { openExistingBoardStore } from "@turnless/board-engine";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import { ensureBoardCatalog, ensureProjectBoards } from "../board/AutoProjectBoards.ts";
import { installIssueSchema } from "../../../../turnless/modules/coordination/issues.mjs";
import { installWorkflowSchema } from "../../../../turnless/modules/coordination/workflow-drafts.mjs";
import { guardWorkflowMutation } from "./WorkflowMutationGuard.ts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { WorkflowContext } from "../../../../turnless/modules/coordination/workflow-actions.mjs";
import { isDefinitiveWorkflowRejection, workflowGitHub } from "./WorkflowGitHub.ts";

vi.mock("../agentBrowser/seatVault.ts", () => ({ readSeatVault: vi.fn(async () => "synthetic") }));
afterEach(() => vi.unstubAllGlobals());

const sha = "a".repeat(40);
const repository = { slug: "sample-org/sample-repo", id: "9" };
const repo = { id: 9, full_name: repository.slug, default_branch: "main" };
const github = {
  actor: "sample-executor",
  seat: "sample-executor",
  login: "sample-executor",
  vaultPath: "/sample/github",
  techLead: "sample-lead",
  reviewer: "sample-reviewer",
  reviewBot: "sample-bot[bot]",
};
const state: WorkflowContext["state"] = {
  workflow: { github },
  repository,
  headRepository: repository,
  headRef: "sample-branch",
  index: 7,
  phase: "working",
  recordedAt: "2026-11-24T00:00:00Z",
  eventId: "sample-event",
  mergeGrant: { head: sha, pr: 12, round: 1, at: "2026-11-24T00:00:00Z" },
};
const pull = {
  number: 12,
  head: { sha, ref: state.headRef, repo },
  base: { repo },
  merged_at: null,
};
const encodeFixture = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const reply = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

describe("the workflow GitHub executor", () => {
  it("checks the approved source SHA without requiring a locked branch", async () => {
    const fetch = vi.fn(async (url: URL) => {
      switch (url.pathname) {
        case "/user":
          return reply({ login: github.login });
        case "/repos/sample-org/sample-repo":
          return reply(repo);
        case "/repos/sample-org/sample-repo/branches/sample-branch":
          return reply({ commit: { sha } });
        default:
          throw Error("Unexpected workflow endpoint");
      }
    });
    vi.stubGlobal("fetch", fetch);
    const executor = await workflowGitHub(github);
    await expect(
      executor.verifyOpen(
        {
          ...state,
          candidate: { head: sha, title: "Sample", body: "Sample", marker: "sample" },
        },
        false,
      ),
    ).resolves.toEqual({ base: repo, head: repo });
    await expect(
      executor.verifyOpen(
        {
          ...state,
          candidate: { head: "b".repeat(40), title: "Sample", body: "Sample", marker: "sample" },
        },
        false,
      ),
    ).rejects.toThrow(/source revision changed/);
  });

  it("0315 R3: step 5 distinguishes pending, failed and absent checks for the observed head", async () => {
    const at = Date.parse(state.recordedAt);
    const otherHead = "b".repeat(40);
    const definition = {
      ...state,
      index: 5,
      head: sha,
      workflow: {
        github,
        steps: [
          "ownerYes",
          "ownerYes",
          "outsideYes",
          "ownerYes",
          "conditions",
          "outsideYes",
          "ownerYes",
        ].map((kind) => ({ kind: kind as "ownerYes" | "outsideYes" | "conditions" })),
      },
      pull: {
        number: pull.number,
        repositoryId: repository.id,
        headRepositoryId: repository.id,
        headRef: state.headRef,
        head: sha,
        url: "https://example.invalid/pull/12",
        createdAt: state.recordedAt,
        mergedAt: null,
        requests: [],
      },
    };
    let observedHead = sha;
    let checks: string | null = "PENDING";
    const checkedHeads: string[] = [];
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      switch (url.pathname.replace(`/repos/${repository.slug}`, "/repo")) {
        case "/user":
          return reply({ login: github.login });
        case "/repo":
          return reply(repo);
        case "/repo/pulls":
          return reply([pull]);
        case "/repo/pulls/12":
          return reply({ ...pull, head: { ...pull.head, sha: observedHead } });
        case "/repo/issues/12/timeline":
          return reply([]);
        case "/graphql": {
          const { variables } = JSON.parse(String(init.body)) as { variables: { head?: string } };
          if (variables.head) {
            checkedHeads.push(variables.head);
            return reply({
              data: {
                repository: {
                  object: {
                    statusCheckRollup: checks === null ? null : { state: checks },
                  },
                },
              },
            });
          }
          return reply({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: { totalCount: 0, nodes: [] },
                },
              },
            },
          });
        }
        default:
          throw Error("Unexpected workflow endpoint");
      }
    });
    const executor = await workflowGitHub(github);
    expect(await executor.discover(definition, at + 120_000)).toMatchObject({
      readiness: { kind: "pending" },
    });
    checks = "FAILURE";
    expect(await executor.discover(definition, at + 120_000)).toMatchObject({
      readiness: { kind: "failed" },
    });
    checks = null;
    expect(await executor.discover(definition, at + 10_000)).toMatchObject({
      readiness: { kind: "pending" },
    });
    expect(await executor.discover(definition, at + 120_000)).toMatchObject({ readiness: null });
    expect(checkedHeads).toEqual([sha, sha, sha, sha]);
    observedHead = otherHead;
    expect(await executor.discover(definition, at + 120_000)).not.toHaveProperty("readiness");
    expect(checkedHeads).toHaveLength(4);
    expect(
      await executor.discover(
        { ...definition, head: otherHead, headObservedAt: "2026-11-24T00:01:59Z" },
        at + 120_000,
      ),
    ).toMatchObject({ readiness: { kind: "pending" } });
    expect(checkedHeads.at(-1)).toBe(otherHead);
  });

  it("0315 R3: draft publication needs a complete empty read after the grace period", async () => {
    const path = `/repos/${repository.slug}/issues`;
    let completeRead = false;
    const fetch = vi.fn(async (url: URL, request: RequestInit) => {
      if (url.pathname === "/user") return reply({ login: github.login });
      if (url.pathname !== path) throw Error("Unexpected workflow endpoint");
      if (request.method === "POST") return reply({}, 502);
      return completeRead ? reply([]) : reply({}, 502);
    });
    vi.stubGlobal("fetch", fetch);
    const executor = await workflowGitHub(github);
    const draft = { id: "sample", title: "Sample", publicBody: "Sample" };
    const at = Date.parse(state.recordedAt);
    const publish = (reconcile: boolean, elapsed: number) =>
      executor.publish(repository, repo, draft, reconcile, state.recordedAt, at + elapsed);
    await expect(publish(false, 0)).rejects.toThrow(/502/);
    await expect(publish(true, 120_000)).rejects.toThrow(/502/);
    completeRead = true;
    await expect(publish(true, 10_000)).rejects.toThrow(/unresolved/);
    await expect(publish(true, 120_000)).resolves.toMatchObject({
      refused: expect.stringMatching(/did not post/),
    });
    expect(fetch.mock.calls.filter(([, request]) => request.method === "POST")).toHaveLength(1);
  });

  effectIt.effect(
    "315 walk: scopes panel actions to every pull on the workflow head and names the authorized route",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "test-pr-guard-")),
        );
        NodeFS.writeFileSync(NodePath.join(root, ".turnless-experiment"), "test", { mode: 0o600 });
        ensureBoardCatalog(root);
        ensureProjectBoards(root, [{ id: "sample", title: "Sample" }]);
        const store = openExistingBoardStore({
          path: NodePath.join(root, "boards/sample.sqlite"),
          readOnly: false,
        });
        try {
          installIssueSchema(store);
          installWorkflowSchema(store);
          const definition = {
            github,
            steps: [
              "ownerYes",
              "ownerYes",
              "outsideYes",
              "ownerYes",
              "conditions",
              "outsideYes",
              "ownerYes",
            ].map((kind) => ({ kind })),
          };
          const binding = { ...state, workflow: definition };
          store.db
            .prepare(
              "INSERT INTO turnless_workflow_drafts(id,author,owner,payload,version) VALUES('draft','a','a',?,1)",
            )
            .run(encodeFixture(binding));
          const host = { TURNLESS_EXPERIMENT_ROOT: root };
          const create = guardWorkflowMutation({
            action: "open",
            repository: repository.slug,
            branch: state.headRef,
          }).pipe(Effect.provideService(HostProcessEnvironment, host));
          const merge = guardWorkflowMutation({
            action: "merge",
            repository: repository.slug,
            number: pull.number,
          }).pipe(Effect.provideService(HostProcessEnvironment, host));
          expect(yield* create).toBeUndefined();
          store.db
            .prepare(
              `INSERT INTO turnless_issues(number,id,project_id,title,body,opener,opener_name,opener_project,state,opened_at,updated_at)
               VALUES(1,'i','sample','Sample','Sample','a','A','sample','open',?,?)`,
            )
            .run(state.recordedAt, state.recordedAt);
          const record = store.db.prepare(
            "INSERT INTO turnless_item_events(id,issue,kind,actor,actor_name,body,data,created_at) VALUES(?,1,?,'a','A','Sample',?,?)",
          );
          record.run(
            "start",
            "step.started",
            encodeFixture({ ...binding, index: 3, phase: "waiting" }),
            state.recordedAt,
          );
          expect(yield* create.pipe(Effect.flip)).toMatch(
            /Step 4: the PR opens after the company owner oks it/,
          );
          record.run(
            "merge",
            "step.yes",
            encodeFixture({ ...binding, pull: { number: pull.number } }),
            state.recordedAt,
          );
          expect(yield* merge.pipe(Effect.flip)).toMatch(
            /Step 7: GitHub seat sample-executor merges this revision with pr.merge on issue #1/,
          );
          const otherNumber = pull.number + 1;
          const otherHead = {
            repositoryId: repository.id,
            ref: "other-branch",
            headRepositoryId: null,
          };
          const sameHead = {
            repositoryId: repository.id,
            ref: state.headRef,
            headRepositoryId: repository.id,
          };
          const checkHead = (
            action: "merge" | "requestReviewer" | "update",
            head: typeof sameHead | typeof otherHead | null,
          ) =>
            guardWorkflowMutation(
              { action, repository: repository.slug, number: otherNumber },
              Effect.succeed(head),
            ).pipe(Effect.provideService(HostProcessEnvironment, host), Effect.result);
          const namedLoginCanRead = vi.fn(async (url: URL) => {
            switch (url.pathname) {
              case "/user":
                return reply({ login: github.login });
              case "/repos/sample-org/sample-repo":
                return reply(repo);
              case "/repos/sample-org/sample-repo/pulls/13":
                return reply({ ...pull, number: otherNumber });
              default:
                throw Error("Unexpected workflow endpoint");
            }
          });
          const namedLoginCannotRead = vi.fn(async () => reply({}, 403));
          const actions = ["merge", "requestReviewer", "update"] as const;
          const stepRefusal = {
            _tag: "Failure",
            failure: expect.stringMatching(/^Step [457]:.*issue #1/),
          };
          const ambiguousRefusal = {
            _tag: "Failure",
            failure: "Could not check whether this pull request belongs to issue #1.",
          };
          vi.stubGlobal("fetch", namedLoginCanRead);
          for (const action of actions) {
            expect
              .soft(yield* checkHead(action, null), "bound workflow, named login reads same head")
              .toMatchObject(stepRefusal);
          }
          vi.stubGlobal("fetch", namedLoginCannotRead);
          for (const action of actions) {
            expect
              .soft(yield* checkHead(action, otherHead), "bound workflow, different branch")
              .toMatchObject({ _tag: "Success" });
            expect
              .soft(yield* checkHead(action, sameHead), "bound workflow, caller reads same head")
              .toMatchObject(stepRefusal);
          }
          record.run(
            "unbound",
            "step.started",
            encodeFixture({ ...binding, index: 4, phase: "waiting" }),
            state.recordedAt,
          );
          for (const action of actions) {
            expect.soft(yield* checkHead(action, otherHead)).toMatchObject({ _tag: "Success" });
            expect
              .soft(yield* checkHead(action, { ...sameHead, headRepositoryId: "10" }))
              .toMatchObject({ _tag: "Success" });
            expect.soft(yield* checkHead(action, sameHead)).toMatchObject(stepRefusal);
            for (const head of [
              null,
              { ...sameHead, headRepositoryId: null },
              { ...otherHead, repositoryId: "10" },
            ]) {
              expect
                .soft(
                  yield* checkHead(action, head),
                  "unbound workflow, unverified head or destination",
                )
                .toMatchObject(ambiguousRefusal);
            }
          }
          record.run(
            "complete",
            "step.handedIn",
            encodeFixture({ ...binding, phase: "complete" }),
            state.recordedAt,
          );
          expect(yield* create).toBeUndefined();
          expect(yield* merge).toBeUndefined();
        } finally {
          store.close();
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
  );

  it("submits the human-approved SHA and reports GitHub's refusal if the head moves during merge", async () => {
    const fetch = vi.fn(async (url: URL, input: RequestInit) => {
      switch (url.pathname) {
        case "/user":
          return reply({ login: github.login });
        case "/repos/sample-org/sample-repo":
          return reply(repo);
        case "/repos/sample-org/sample-repo/pulls/12":
          return reply(pull);
        case "/repos/sample-org/sample-repo/pulls/12/merge":
          expect(input.method).toBe("PUT");
          expect(JSON.parse(String(input.body))).toEqual({ sha });
          return reply({ message: "Head changed" }, 409);
        default:
          throw Error("Unexpected workflow endpoint");
      }
    });
    vi.stubGlobal("fetch", fetch);
    const executor = await workflowGitHub(github);
    expect(
      await executor.merge(state, false, state.recordedAt, Date.parse(state.recordedAt)),
    ).toEqual({
      merged: false,
      reason: "GitHub refused the approved revision.",
    });
    expect(fetch.mock.calls.filter(([, init]) => init.method === "PUT")).toHaveLength(1);
  });

  it("recovers a lost merge reply using the bound revision and executor", async () => {
    const mergeSha = "b".repeat(40);
    let merged = false;
    const fetch = vi.fn(async (url: URL, input: RequestInit) => {
      switch (url.pathname) {
        case "/user":
          return reply({ login: github.login });
        case "/repos/sample-org/sample-repo":
          return reply(repo);
        case "/repos/sample-org/sample-repo/pulls/12":
          return reply(
            merged
              ? {
                  ...pull,
                  merged_at: "2026-11-24T00:00:05Z",
                  merged_by: { login: github.login },
                  merge_commit_sha: mergeSha,
                }
              : pull,
          );
        case "/repos/sample-org/sample-repo/pulls/12/merge":
          expect(input.method).toBe("PUT");
          merged = true;
          throw Error("Response lost after merge");
        default:
          throw Error("Unexpected workflow endpoint");
      }
    });
    vi.stubGlobal("fetch", fetch);
    const executor = await workflowGitHub(github);
    const at = state.recordedAt;
    await expect(executor.merge(state, false, at, Date.parse(at))).rejects.toThrow(
      /result is unknown\. Run pr\.merge again/,
    );
    await expect(executor.merge(state, true, at, Date.parse(at) + 61_000)).resolves.toEqual({
      merged: true,
      sha: mergeSha,
    });
    expect(fetch.mock.calls.filter(([, init]) => init.method === "PUT")).toHaveLength(1);
  });

  it.each([403, 500])(
    "records a refusal or reconciles an unmerged PR after HTTP %i",
    async (status) => {
      const fetch = vi.fn(async (url: URL, input: RequestInit) => {
        switch (url.pathname) {
          case "/user":
            return reply({ login: github.login });
          case "/repos/sample-org/sample-repo":
            return reply(repo);
          case "/repos/sample-org/sample-repo/pulls/12":
            return reply(pull);
          case "/repos/sample-org/sample-repo/pulls/12/merge":
            expect(input.method).toBe("PUT");
            return reply({}, status);
          default:
            throw Error("Unexpected workflow endpoint");
        }
      });
      vi.stubGlobal("fetch", fetch);
      const executor = await workflowGitHub(github);
      const at = state.recordedAt;
      if (status === 403) {
        await expect(executor.merge(state, false, at, Date.parse(at))).resolves.toMatchObject({
          merged: false,
          reason: expect.stringContaining("HTTP 403"),
        });
      } else {
        await expect(executor.merge(state, false, at, Date.parse(at))).rejects.toThrow(/HTTP 500/);
        await expect(
          executor.merge(state, true, at, Date.parse(at) + 61_000),
        ).resolves.toMatchObject({
          merged: false,
          reason: expect.stringContaining("did not merge"),
        });
      }
      expect(fetch.mock.calls.filter(([, init]) => init.method === "PUT")).toHaveLength(1);
    },
  );

  it("0315 R5: refuses a new unreceipted request after verifying the carried request", async () => {
    const event = {
      id: 55,
      event: "review_requested",
      actor: { login: github.login },
      requested_reviewer: { login: github.reviewer },
      created_at: state.recordedAt,
    };
    const history = [event];
    const fetch = vi.fn(async (url: URL, init: RequestInit) => {
      switch (url.pathname.replace(`/repos/${repository.slug}`, "/repo")) {
        case "/user":
          return reply({ login: github.login });
        case "/repo":
          return reply(repo);
        case "/repo/pulls/12":
          return reply({ ...pull, requested_reviewers: [{ login: github.reviewer }] });
        case "/repo/issues/12/timeline":
          return reply(history);
        case "/repo/pulls/12/requested_reviewers":
          return reply({}, 201);
        case "/graphql":
          expect(init.method).toBe("POST");
          return reply({
            data: {
              repository: {
                object: { statusCheckRollup: { state: "SUCCESS" } },
                pullRequest: { reviewThreads: { totalCount: 0, nodes: [] } },
              },
            },
          });
        default:
          throw Error("Unexpected workflow endpoint");
      }
    });
    vi.stubGlobal("fetch", fetch);
    const executor = await workflowGitHub(github);
    const at = Date.parse(state.recordedAt);
    const binding = await executor.verifyRequest(
      {
        ...state,
        head: sha,
        pull: {
          number: pull.number,
          repositoryId: repository.id,
          headRepositoryId: repository.id,
          headRef: state.headRef,
          head: sha,
          url: "https://example.invalid/pull/12",
          createdAt: state.recordedAt,
          mergedAt: null,
          requests: [],
        },
      },
      false,
      at,
      new Set(["55"]),
    );
    expect(binding.carriedRequest).toBe("55");

    history.push({ ...event, id: 56, actor: { login: "sample-contributor" } });
    await expect(
      executor.request(binding, state.recordedAt, false, at, new Set(["55"])),
    ).resolves.toEqual({
      refused: "The named reviewer was already requested without a verified workflow receipt.",
    });
    expect(
      fetch.mock.calls.filter(([url]) => url.pathname.endsWith("/requested_reviewers")),
    ).toEqual([]);
  });

  it("keeps a reviewer request unresolved if history fails after a successful send", async () => {
    const fetch = vi.fn(async (url: URL) => {
      switch (url.pathname) {
        case "/user":
          return reply({ login: github.login });
        case "/repos/sample-org/sample-repo/pulls/12/requested_reviewers":
          return reply({});
        case "/repos/sample-org/sample-repo/issues/12/timeline":
          return reply({}, 403);
        default:
          throw Error("Unexpected workflow endpoint");
      }
    });
    vi.stubGlobal("fetch", fetch);
    const executor = await workflowGitHub(github);
    const failure: unknown = await executor
      .request(
        {
          repository: repo,
          number: 12,
          head: sha,
          confirmed: false,
          alreadyRequested: false,
          carriedRequest: null,
        },
        state.recordedAt,
        false,
        Date.parse(state.recordedAt),
        new Set(),
      )
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(isDefinitiveWorkflowRejection(failure)).toBe(false);
    expect((failure as Error).message, "GitHub already took the request").not.toMatch(/refused/);
  });

  it("0317: adopts its merge dated seconds before the start, not an older or another login's", async () => {
    const mergeSha = "b".repeat(40);
    const start = "2026-11-24T00:01:30.900Z";
    let mergedAt = "2026-11-24T00:01:26Z";
    let actor = github.login;
    vi.stubGlobal("fetch", async (url: URL) => {
      switch (url.pathname) {
        case "/user":
          return reply({ login: github.login });
        case "/repos/sample-org/sample-repo":
          return reply(repo);
        case "/repos/sample-org/sample-repo/pulls/12":
          return reply({
            ...pull,
            merged_at: mergedAt,
            merged_by: { login: actor },
            merge_commit_sha: mergeSha,
          });
        default:
          throw Error("Unexpected workflow endpoint");
      }
    });
    const executor = await workflowGitHub(github);
    const merge = () => executor.merge(state, true, start, Date.parse(start));
    const adopted = { merged: true, sha: mergeSha };
    expect(await merge()).toEqual(adopted);
    mergedAt = "2026-11-24T00:00:31Z";
    expect(await merge()).toEqual(adopted);
    mergedAt = "2026-11-24T00:00:30Z";
    expect(await merge()).toMatchObject({ merged: false, outside: true });
    mergedAt = "2026-11-24T00:01:26Z";
    actor = "sample-contributor";
    expect(await merge()).toMatchObject({ merged: false, outside: true });
  });

  it.each(["issue.publishDraft", "pr.open", "pr.requestReviewer", "pr.merge"])(
    "0317: %s says the result is unknown and stays open after a 408, 5xx or lost reply, and refused and settled after a refusal",
    async (command) => {
      let act: () => Response;
      vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
        if (init.method !== "GET") return act();
        switch (url.pathname) {
          case "/user":
            return reply({ login: github.login });
          case "/repos/sample-org/sample-repo":
            return reply(repo);
          case "/repos/sample-org/sample-repo/pulls/12":
            return reply(pull);
          default:
            throw Error("Unexpected workflow endpoint");
        }
      });
      const executor = await workflowGitHub(github);
      const at = state.recordedAt;
      const now = Date.parse(at);
      const candidate = { head: sha, title: "Sample", body: "Sample", marker: "Sample" };
      const draft = { id: "sample", title: "Sample", publicBody: "Sample" };
      const request = {
        repository: repo,
        number: pull.number,
        head: sha,
        confirmed: false,
        alreadyRequested: false,
        carriedRequest: null,
      };
      const run = async () => {
        switch (command) {
          case "issue.publishDraft":
            return executor.publish(repository, repo, draft, false, at, now);
          case "pr.open":
            return executor.create(
              { ...state, candidate },
              { base: repo, head: repo },
              false,
              at,
              now,
            );
          case "pr.requestReviewer":
            return executor.request(request, at, false, now, new Set());
          default:
            return executor.merge(state, false, at, now);
        }
      };
      // A merge reports GitHub's refusal as its result; the other acts throw it.
      const outcome = async () => {
        const result: unknown = await run().catch((error: unknown) => error);
        return result instanceof Error
          ? { words: result.message, settled: isDefinitiveWorkflowRejection(result) }
          : { words: (result as { reason?: string }).reason, settled: true };
      };
      const unknown = (http: string) => ({
        words: `GitHub did not confirm the workflow request${http}, so its result is unknown. Run ${command} again in a minute.`,
        settled: false,
      });
      for (const status of [408, 502]) {
        act = () => reply({}, status);
        expect.soft(await outcome()).toEqual(unknown(` (HTTP ${status})`));
      }
      act = () => {
        throw Error("Reply lost");
      };
      expect.soft(await outcome()).toEqual(unknown(""));
      act = () => new Response("cut off", { status: 201 });
      expect.soft(await outcome()).toEqual(unknown(""));
      for (const status of [403, 410, 415, 451]) {
        act = () => reply({}, status);
        expect.soft(await outcome()).toEqual({
          words: `GitHub refused the workflow request (HTTP ${status}).`,
          settled: true,
        });
      }
    },
  );
});
