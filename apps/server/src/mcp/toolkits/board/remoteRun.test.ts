// @effect-diagnostics nodeBuiltinImport:off - a throwaway git repo in a temp folder.
// @effect-diagnostics preferSchemaOverJson:off - the fixtures deliberately exercise persisted JSON and redaction.
// @effect-diagnostics globalDateInEffect:off - live timeout fixtures compare against the wall clock.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import { afterEach, beforeEach } from "vite-plus/test";
import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import {
  REVIEW_MODEL,
  addMistakes,
  mistakesPath,
  readReview,
  reviewPending,
  writeReview,
} from "../../../coordination/ReviewRun.ts";
import { readBot, writeBot } from "../../../coordination/ReviewBot.ts";
import { processRemoteRunner } from "../../../coordination/RemoteRun.ts";
import { workspacePath } from "../../../coordination/workspaceDir.ts";
import { BOT_WORKFLOW } from "../../../coordination/ReviewBot.fixture.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import {
  TextGeneration,
  TextGenerationAccountRefusal,
} from "../../../textGeneration/TextGeneration.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectBoardFailure, ProjectBoardService } from "../../ProjectBoardService.ts";
import {
  BotSetupError,
  botFailure,
  remoteJobView,
  remoteReviewMetadata,
  remoteRun,
  resetReviewHolds,
  reviewRun,
  reviewStart,
} from "./remoteRun.ts";
import * as Cause from "effect/Cause";

const instanceId = ProviderInstanceId.make("review-account");
const provider = (usageLimits?: ServerProvider["usageLimits"]) =>
  ({
    instanceId,
    driver: "claudeAgent",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", type: "subscription" },
    continuation: { groupKey: "history" },
    models: [{ slug: REVIEW_MODEL }],
    ...(usageLimits ? { usageLimits } : {}),
  }) as unknown as ServerProvider;
const project = {
  workspaceRoot: "/workspace",
  allowedProviderInstanceIds: [instanceId],
} as unknown as Parameters<typeof reviewStart>[0];

it.live("refuses remote and review calls through the handler while updating", () =>
  Effect.gen(function* () {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "remote-drain-handler-"));
    const previous = process.env.TURNLESS_EXPERIMENT_ROOT;
    try {
      process.env.TURNLESS_EXPERIMENT_ROOT = root;
      NodeFS.writeFileSync(NodePath.join(root, "draining"), "");
      for (const request of [
        { command: "remote.run", product: "test", dir: root, run: "true" },
        { command: "review.run", dir: root },
      ] as const) {
        const result = yield* remoteRun({} as Parameters<typeof remoteRun>[0], request).pipe(
          Effect.provideService(ProjectionSnapshotQuery, {} as ProjectionSnapshotQuery["Service"]),
          Effect.provideService(ProjectBoardService, {} as ProjectBoardService["Service"]),
          Effect.result,
        );
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) expect(result.failure.detail).toContain("Turnless is updating");
      }
      expect(NodeFS.readdirSync(NodePath.join(root, "remote-admissions"))).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env.TURNLESS_EXPERIMENT_ROOT;
      else process.env.TURNLESS_EXPERIMENT_ROOT = previous;
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  }),
);

const usageAt = (now: number, usedPercent: number): ServerProvider["usageLimits"] => ({
  checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
  windows: [
    {
      id: "session",
      kind: "session" as const,
      label: "Session",
      usedPercent,
      resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + 3_600_000)),
    },
  ],
});
const noSettings = {
  getSettings: Effect.succeed({ allowSubscriptionAccountPooling: false }),
} as unknown as ServerSettingsService["Service"];

// Unknown usage no longer holds an account (6948506b): the review starts and nothing probes.
it.effect("starts a review on unknown account usage without probing", () =>
  Effect.gen(function* () {
    const probes = yield* Ref.make(0);
    const result = yield* reviewStart(project, undefined).pipe(
      Effect.provideService(ProviderRegistry, {
        getProviders: Effect.succeed([provider()]),
        refreshInstance: () => Ref.update(probes, (n) => n + 1).pipe(Effect.as([provider()])),
      } as unknown as ProviderRegistry["Service"]),
      Effect.provideService(ServerSettingsService, noSettings),
      Effect.result,
    );
    expect(yield* Ref.get(probes)).toBe(0);
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) expect(result.success.selection.instanceId).toBe(instanceId);
  }),
);

// An account in error is the one admission holds and a probe can bring back (capacityWait lists
// only errored accounts and ones whose usage it could not read; exhausted ones wait for their reset).
const erroring = () => ({ ...provider(), status: "error" }) as unknown as ServerProvider;
for (const scenario of ["available", "unknown", "exhausted", "still-erroring"] as const) {
  it.effect(`probes an errored review account once and handles ${scenario} results`, () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const current = yield* Ref.make([erroring()]);
      const probes = yield* Ref.make(0);
      const after = {
        available: provider(usageAt(now, 10)),
        // Usage the probe could not read starts the review too, like known capacity.
        unknown: provider(),
        exhausted: provider(usageAt(now, 100)),
        "still-erroring": erroring(),
      }[scenario];
      const result = yield* reviewStart(project, undefined).pipe(
        Effect.provideService(ProviderRegistry, {
          getProviders: Ref.get(current),
          refreshInstance: () =>
            Ref.update(probes, (n) => n + 1).pipe(
              Effect.andThen(Ref.set(current, [after])),
              Effect.andThen(Ref.get(current)),
            ),
        } as unknown as ProviderRegistry["Service"]),
        Effect.provideService(ServerSettingsService, noSettings),
        Effect.result,
      );
      expect(yield* Ref.get(probes)).toBe(1);
      if (scenario === "still-erroring") {
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) expect(result.failure.detail).toContain("no job was started");
      } else {
        expect(Result.isSuccess(result)).toBe(true);
        if (Result.isSuccess(result)) {
          expect(result.success.selection.instanceId).toBe(instanceId);
          // Known exhausted: the review still starts, and waits for the reset.
          expect(result.success.wait).toBe(scenario === "exhausted");
        }
      }
    }),
  );
}

it.effect("a timed-out review leaves its account probe running for later requests", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const finished = yield* Deferred.make<void>();
    const held = erroring();
    const registry = {
      getProviders: Effect.succeed([held]),
      refreshInstance: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(Deferred.succeed(finished, undefined)),
          Effect.as([held]),
        ),
    } as unknown as ProviderRegistry["Service"];
    const review = yield* reviewStart(project, undefined).pipe(
      Effect.provideService(ProviderRegistry, registry),
      Effect.provideService(ServerSettingsService, noSettings),
      Effect.result,
      Effect.forkChild,
    );
    yield* Deferred.await(started);
    yield* TestClock.adjust("60 seconds");
    const result = yield* Fiber.join(review);
    expect(Result.isFailure(result)).toBe(true);
    yield* Deferred.succeed(release, undefined);
    yield* Deferred.await(finished).pipe(Effect.timeout("1 second"));
  }),
);

it.effect(
  "review.run vendors the base patch and turns the base rerun on only for the base's checks, and reads only an in-repo plan",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-run-handler-")),
      );
      const dir = NodePath.join(root, "repo");
      NodeFS.mkdirSync(dir);
      NodeFS.writeFileSync(NodePath.join(root, "outside.md"), "outside-plan-text\n");
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync(
          "git",
          ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args],
          { cwd: dir, encoding: "utf8" },
        ).trim();
      git("init", "-q");
      NodeFS.writeFileSync(NodePath.join(dir, "a.ts"), "old\n");
      // A test check the base has too, so the base rerun can turn on.
      const pkg = (test: string) =>
        NodeFS.writeFileSync(
          NodePath.join(dir, "package.json"),
          JSON.stringify({ scripts: { test } }),
        );
      pkg("node t.js");
      // CI's audit step is a check of the head and the base alike.
      NodeFS.mkdirSync(NodePath.join(dir, ".github", "workflows"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(dir, ".github", "workflows", "pr.yml"),
        "on: pull_request\njobs:\n  test:\n    steps:\n      - run: npm run test\n      - run: npm audit --audit-level=high\n",
      );
      NodeFS.writeFileSync(NodePath.join(dir, "plan.md"), "inside-plan-text\n");
      // Over the read cap: its name is the plan, never a partial or unbounded read.
      NodeFS.writeFileSync(
        NodePath.join(dir, "big.md"),
        `big-plan-text\n${"x".repeat(512 * 1024)}\n`,
      );
      NodeFS.symlinkSync(NodePath.join(root, "outside.md"), NodePath.join(dir, "link.md"));
      git("add", "-A");
      git("commit", "-qm", "base");
      const base = git("rev-parse", "HEAD");
      NodeFS.writeFileSync(NodePath.join(dir, "a.ts"), "new\n");
      git("commit", "-qam", "change");

      const run = (plan: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const usage = {
            checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
            windows: [
              {
                id: "session",
                kind: "session" as const,
                label: "Session",
                usedPercent: 10,
                resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + 3_600_000)),
              },
            ],
          };
          const outputDir = NodeFS.mkdtempSync(NodePath.join(root, "out-"));
          const prompt = yield* Deferred.make<string>();
          let patchAtStart: string | undefined;
          let command = "";
          const result = yield* reviewRun(
            {} as Parameters<typeof reviewRun>[0],
            { command: "review.run", base, plan } as Parameters<typeof reviewRun>[1],
            {
              dataRoot: root,
              dir,
              workspace: root,
              project: { ...project, id: "project-1" } as unknown as Parameters<
                typeof reviewRun
              >[2]["project"],
              thread: undefined,
              start: (request) => {
                command = request.command;
                patchAtStart = NodeFS.readFileSync(
                  NodePath.join(dir, ".review-vendor", "base.patch"),
                  "utf8",
                );
                return {
                  id: "rj-test",
                  product: request.product,
                  dir,
                  command: request.command,
                  size: "large",
                  requestedBy: "seat-requester",
                  createdAt: "1970-01-01T00:00:00.000Z",
                  state: "queued",
                  outputDir,
                } as unknown as ReturnType<Parameters<typeof reviewRun>[2]["start"]>;
              },
              cancel: () => {},
            },
          ).pipe(
            Effect.provideService(TextGeneration, {
              generateReview: (input: { prompt: string }) =>
                Deferred.succeed(prompt, input.prompt).pipe(
                  Effect.as({ summary: "ok", findings: [], repeatedMistakes: [], lessons: [] }),
                ),
            } as unknown as TextGeneration["Service"]),
            Effect.provideService(ProviderRegistry, {
              getProviders: Effect.succeed([provider(usage)]),
              refreshInstance: () => Effect.succeed([provider()]),
            } as unknown as ProviderRegistry["Service"]),
            Effect.provideService(ServerSettingsService, {
              getSettings: Effect.succeed({ allowSubscriptionAccountPooling: false }),
            } as unknown as ServerSettingsService["Service"]),
          );
          return { result, command, patchAtStart, prompt: yield* Deferred.await(prompt) };
        });

      const inside = yield* run("plan.md");
      expect(inside.result.jobId).toBe("rj-test");
      expect(inside.patchAtStart).toContain("-old");
      expect(inside.patchAtStart).toContain("+new");
      // Only when review.run passes the base checks and the changed files: the check runs on the
      // base too, and the job copies the upload to rebuild it.
      expect(inside.command).toContain("check 'test (test)' 'npm run test' 1");
      expect(inside.command).toMatch(
        /check 'audit \(npm audit\)' 'set -e\nnpm audit --audit-level=high' 1/,
      );
      expect(inside.command).toContain("tar -cf - --exclude=./.git .");
      expect(inside.prompt).toContain("inside-plan-text");
      // A link out of the repo is not followed: its name is the plan, as plain text.
      const outside = yield* run("link.md");
      expect(outside.prompt).toContain("link.md");
      expect(outside.prompt).not.toContain("outside-plan-text");
      const big = yield* run("big.md");
      expect(big.prompt).toContain("big.md");
      expect(big.prompt).not.toContain("big-plan-text");
      // A package.json edit is a tooling change: no rerun, no base copy. A changed script alone
      // turning it off is the "treats every check as new when any package.json script changed"
      // test's: the diff here always holds package.json too.
      pkg("node t.js --changed");
      git("commit", "-qam", "script");
      const changed = yield* run("plan.md");
      expect(changed.command).toContain("check 'test (test)' 'npm run test' 0");
      expect(changed.command).toMatch(
        /check 'audit \(npm audit\)' 'set -e\nnpm audit --audit-level=high' 0/,
      );
      expect(changed.command).not.toContain("tar -cf - --exclude=./.git .");
      NodeFS.rmSync(root, { recursive: true, force: true });
    }),
);

it.effect(
  "review.run reads the registry's token from the vault entry npm-tokens.json names, blocks the checks when a private package won't pack, and removes .review-vendor when no job starts",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-run-private-")),
      );
      const dir = NodePath.join(root, "repo");
      const bin = NodePath.join(root, "bin");
      NodeFS.mkdirSync(dir);
      NodeFS.mkdirSync(bin);
      // A stub npm whose every pack is refused as GitHub Packages refuses a missing token.
      NodeFS.writeFileSync(
        NodePath.join(bin, "npm"),
        `#!/bin/sh\necho run >> "$(dirname "$0")/runs"\necho 'npm error code E401' >&2\necho 'npm error 401 Unauthorized - GET https://127.0.0.1:9/@acme%2fa - authentication token not provided' >&2\nexit 1\n`,
        { mode: 0o755 },
      );
      NodeFS.mkdirSync(NodePath.join(root, "reviews"));
      NodeFS.writeFileSync(
        NodePath.join(root, "reviews", "npm-tokens.json"),
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        JSON.stringify({ "127.0.0.1:9": "/acme/acme/NPM_TOKEN" }),
      );
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync(
          "git",
          ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args],
          { cwd: dir, encoding: "utf8" },
        ).trim();
      git("init", "-q");
      NodeFS.writeFileSync(NodePath.join(dir, "a.ts"), "old\n");
      NodeFS.writeFileSync(
        NodePath.join(dir, "package.json"),
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        JSON.stringify({ scripts: { test: "node t.js" } }),
      );
      NodeFS.writeFileSync(NodePath.join(dir, ".npmrc"), "@acme:registry=https://127.0.0.1:9/\n");
      NodeFS.writeFileSync(
        NodePath.join(dir, "package-lock.json"),
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        JSON.stringify({
          packages: {
            "node_modules/@acme/a": { version: "1.0.0" },
            "node_modules/@acme/b": { version: "2.0.0" },
          },
        }),
      );
      git("add", "-A");
      git("commit", "-qm", "base");
      const base = git("rev-parse", "HEAD");
      NodeFS.writeFileSync(NodePath.join(dir, "a.ts"), "new\n");
      git("commit", "-qam", "change");

      const now = yield* Clock.currentTimeMillis;
      const usage = {
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
        windows: [
          {
            id: "session",
            kind: "session" as const,
            label: "Session",
            usedPercent: 10,
            resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + 3_600_000)),
          },
        ],
      };
      const asked: string[] = [];
      let gate: Promise<void> | undefined;
      // Real time: the preparing body runs git and npm.
      const pause = Effect.promise(
        // @effect-diagnostics-next-line globalTimers:off
        () => new Promise<void>((resolve) => setTimeout(resolve, 5)),
      );
      const run = (start: (command: string) => void, unpackedIn?: (dir: string) => string) =>
        reviewRun(
          {} as Parameters<typeof reviewRun>[0],
          { command: "review.run", base } as Parameters<typeof reviewRun>[1],
          {
            dataRoot: root,
            dir,
            workspace: root,
            project: { ...project, id: "project-1" } as unknown as Parameters<
              typeof reviewRun
            >[2]["project"],
            thread: undefined,
            readVault: async (_thread, read) => {
              asked.push(read.path);
              await gate;
              throw new Error("vault_refused");
            },
            ...(unpackedIn ? { unpackedIn } : {}),
            start: (request) => {
              start(request.command);
              return {
                id: "rj-test",
                product: request.product,
                dir,
                command: request.command,
                size: "large",
                requestedBy: "seat-requester",
                createdAt: "1970-01-01T00:00:00.000Z",
                state: "queued",
                outputDir: NodeFS.mkdtempSync(NodePath.join(root, "out-")),
              } as unknown as ReturnType<Parameters<typeof reviewRun>[2]["start"]>;
            },
            cancel: () => {},
          },
        ).pipe(
          Effect.provideService(TextGeneration, {
            generateReview: () =>
              Effect.succeed({ summary: "ok", findings: [], repeatedMistakes: [], lessons: [] }),
          } as unknown as TextGeneration["Service"]),
          Effect.provideService(ProviderRegistry, {
            getProviders: Effect.succeed([provider(usage)]),
            refreshInstance: () => Effect.succeed([provider()]),
          } as unknown as ProviderRegistry["Service"]),
          Effect.provideService(ServerSettingsService, {
            getSettings: Effect.succeed({ allowSubscriptionAccountPooling: false }),
          } as unknown as ServerSettingsService["Service"]),
        );

      const savedPath = process.env.PATH;
      process.env.PATH = `${bin}:${savedPath}`;
      try {
        let command = "";
        const started = yield* run((text) => {
          command = text;
        });
        expect(started.jobId).toBe("rj-test");
        // Looked up by host, read from the vault; the refusal is said beside npm's reason.
        expect(asked).toEqual(["/acme/acme/NPM_TOKEN"]);
        expect(command).toContain(
          "NOT RUN private packages @acme/a@1.0.0, @acme/b@2.0.0 (did not pack on the Mac: 401 Unauthorized - GET https://127.0.0.1:9/... - authentication token not provided; vault token: vault_refused for 127.0.0.1:9)",
        );
        expect(command).toContain("NOT RUN install (2 private packages did not pack on the Mac)");
        // The registry refused the first package, so npm isn't run again for the second.
        expect(NodeFS.readFileSync(NodePath.join(bin, "runs"), "utf8")).toBe("run\n");
        expect(command).not.toContain("check install");

        const refused = yield* run(() => {
          throw new Error("busy");
        }).pipe(Effect.result);
        expect(Result.isFailure(refused)).toBe(true);
        expect(NodeFS.existsSync(NodePath.join(dir, ".review-vendor"))).toBe(false);

        // A job of this dir that hasn't packed its vendor folder yet: refused before touching it.
        NodeFS.mkdirSync(NodePath.join(dir, ".review-vendor"));
        NodeFS.writeFileSync(NodePath.join(dir, ".review-vendor", "base.patch"), "queued job's\n");
        let startedAgain = false;
        const waiting = yield* run(
          () => {
            startedAgain = true;
          },
          () => "rj-queued",
        ).pipe(Effect.result);
        expect(Result.isFailure(waiting)).toBe(true);
        expect(startedAgain).toBe(false);
        expect(
          NodeFS.readFileSync(NodePath.join(dir, ".review-vendor", "base.patch"), "utf8"),
        ).toBe("queued job's\n");

        // Two overlapping review.runs: the second is refused while the first is preparing.
        let release = () => {};
        gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const before = asked.length;
        const first = yield* Effect.forkChild(run(() => {}));
        while (asked.length === before) yield* pause;
        let secondStarted = false;
        const second = yield* run(() => {
          secondStarted = true;
        }).pipe(Effect.result);
        expect(Result.isFailure(second)).toBe(true);
        expect(secondStarted).toBe(false);
        release();
        expect((yield* Fiber.join(first)).jobId).toBe("rj-test");
        // Released once the first job has started.
        gate = undefined;
        expect((yield* run(() => {})).jobId).toBe("rj-test");

        // An interrupted call keeps the lock until its preparing body has settled.
        gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const counted = asked.length;
        const cancelled = yield* Effect.forkChild(run(() => {}));
        while (asked.length === counted) yield* pause;
        yield* Fiber.interrupt(cancelled);
        // An interrupted call starts no job, so its vendor folder goes at once.
        expect(NodeFS.existsSync(NodePath.join(dir, ".review-vendor"))).toBe(false);
        const meanwhile = yield* run(() => {}).pipe(Effect.result);
        expect(Result.isFailure(meanwhile)).toBe(true);
        gate = undefined;
        release();
        let after = yield* run(() => {}).pipe(Effect.result);
        for (let tries = 0; Result.isFailure(after) && tries < 200; tries++) {
          yield* pause;
          after = yield* run(() => {}).pipe(Effect.result);
        }
        expect(Result.isSuccess(after)).toBe(true);
      } finally {
        process.env.PATH = savedPath;
        NodeFS.rmSync(root, { recursive: true, force: true });
      }
    }),
);

it.live("review.run gives called workflows read-only; their lines are not repeatedMistakes", () =>
  Effect.gen(function* () {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-run-called-")),
    );
    const dir = NodePath.join(root, "repo");
    const shared = NodePath.join(root, "shared-clone");
    const git = (cwd: string, ...args: string[]) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args],
        { cwd, encoding: "utf8" },
      ).trim();
    for (const repo of [dir, shared]) {
      NodeFS.mkdirSync(NodePath.join(repo, ".github", "workflows"), { recursive: true });
      git(repo, "init", "-q", "-b", "main");
    }
    git(shared, "remote", "add", "origin", "https://github.com/acme/shared.git");
    const sharedCi = NodePath.join(shared, ".github", "workflows", "ci.yml");
    NodeFS.writeFileSync(sharedCi, "on: workflow_call\njobs: {}\n# v1\n");
    git(shared, "add", "-A");
    git(shared, "commit", "-qm", "v1");
    git(shared, "update-ref", "refs/remotes/origin/main", "HEAD");
    // The clone's working tree is never what the review gets.
    NodeFS.writeFileSync(sharedCi, "# tree\n");
    const pr = NodePath.join(dir, ".github", "workflows", "pr.yml");
    NodeFS.writeFileSync(pr, "on: pull_request\njobs: {}\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    const base = git(dir, "rev-parse", "HEAD");
    NodeFS.writeFileSync(
      pr,
      "on: pull_request\njobs:\n  ci:\n    uses: acme/shared/.github/workflows/ci.yml@main\n  other:\n    uses: acme/missing/.github/workflows/x.yml@main\n",
    );
    git(dir, "commit", "-qam", "change");
    const now = yield* Clock.currentTimeMillis;
    const usage = {
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      windows: [
        {
          id: "session",
          kind: "session" as const,
          label: "Session",
          usedPercent: 10,
          resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + 3_600_000)),
        },
      ],
    };
    const outputDir = NodeFS.mkdtempSync(NodePath.join(root, "out-"));
    const copy = NodePath.join(
      dir,
      ".review-called-workflows",
      "rj-called",
      "acme",
      "shared",
      "main",
      ".github",
      "workflows",
      "ci.yml",
    );
    const mistakes = mistakesPath(root, "project-1", "repo");
    NodeFS.mkdirSync(NodePath.dirname(mistakes), { recursive: true });
    addMistakes(mistakes, "repo", ["Unpinned reusable workflow ref", "Unbounded retry"], "prior", [], "rj-20261106105515-1dac6f");
    const seen = yield* Deferred.make<{ prompt: string; text: string; mode: number }>();
    yield* reviewRun(
      {} as Parameters<typeof reviewRun>[0],
      { command: "review.run", base } as Parameters<typeof reviewRun>[1],
      {
        dataRoot: root,
        dir,
        workspace: root,
        project: { ...project, id: "project-1" } as unknown as Parameters<
          typeof reviewRun
        >[2]["project"],
        thread: undefined,
        start: (request) =>
          ({
            id: "rj-called",
            product: request.product,
            dir,
            command: request.command,
            size: "large",
            requestedBy: "seat-requester",
            createdAt: "1970-01-01T00:00:00.000Z",
            state: "queued",
            outputDir,
          }) as unknown as ReturnType<Parameters<typeof reviewRun>[2]["start"]>,
        cancel: () => {},
      },
    ).pipe(
      Effect.provideService(TextGeneration, {
        generateReview: (input: { prompt: string }) =>
          Effect.suspend(() =>
            Deferred.succeed(seen, {
              prompt: input.prompt,
              text: NodeFS.readFileSync(copy, "utf8"),
              mode: NodeFS.statSync(copy).mode & 0o777,
            }),
          ).pipe(
            // The qflytrg rerun's review put lines of the called workflow here, not rules.
            Effect.as({
              summary: "ok",
              findings: [{file:"workflow",line:1,severity:"medium",fault:"A private finding",fix:"Fix it"}],
              findingCitations: [{finding:0,existing:"Unpinned reusable workflow ref"}],
              repeatedMistakes: [
                "    uses: acme/shared/.github/workflows/ci.yml@main",
                "      id-token: write",
                "- Unpinned reusable workflow ref",
              ],
              lessons: [],
            }),
          ),
      } as unknown as TextGeneration["Service"]),
      Effect.provideService(ProviderRegistry, {
        getProviders: Effect.succeed([provider(usage)]),
        refreshInstance: () => Effect.succeed([provider()]),
      } as unknown as ProviderRegistry["Service"]),
      Effect.provideService(ServerSettingsService, {
        getSettings: Effect.succeed({ allowSubscriptionAccountPooling: false }),
      } as unknown as ServerSettingsService["Service"]),
    );
    const run = yield* Deferred.await(seen).pipe(Effect.timeout("20 seconds"));
    expect(run.text).toBe("on: workflow_call\njobs: {}\n# v1\n");
    expect(run.mode).toBe(0o444);
    expect(run.prompt).toContain(
      "- acme/shared/.github/workflows/ci.yml@main: .review-called-workflows/rj-called/acme/shared/main/.github/workflows/ci.yml",
    );
    expect(run.prompt).toContain(
      "- acme/missing/.github/workflows/x.yml@main (no clone of acme/missing beside the repo)",
    );
    let review = readReview(outputDir);
    for (let tries = 0; tries < 100 && review?.state !== "done"; tries++) {
      yield* Effect.sleep("50 millis");
      review = readReview(outputDir);
    }
    // Only the listed mistake stays, as the list words it.
    expect(review?.repeatedMistakes).toEqual(["Unpinned reusable workflow ref"]);
    expect(review?.findingProvenance).toEqual([{finding:0,relation:"cited_older",lessonId:expect.any(String)}]);
    expect(review?.calledWorkflows).toEqual({
      given: ["acme/shared/.github/workflows/ci.yml@main"],
      notGiven: [
        "acme/missing/.github/workflows/x.yml@main (no clone of acme/missing beside the repo)",
      ],
    });
    // The copies go with the review.
    for (let tries = 0; tries < 100 && NodeFS.existsSync(copy); tries++)
      yield* Effect.sleep("50 millis");
    expect(NodeFS.existsSync(NodePath.join(dir, ".review-called-workflows"))).toBe(false);
    NodeFS.rmSync(root, { recursive: true, force: true });
  }),
);

it.live("review.run runs the repo's review bot in a throwaway clone and records its comments", () =>
  Effect.gen(function* () {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-run-bot-")),
    );
    const dir = NodePath.join(root, "repo");
    NodeFS.mkdirSync(NodePath.join(dir, ".github", "workflows"), { recursive: true });
    const git = (...args: string[]) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args],
        { cwd: dir, encoding: "utf8" },
      ).trim();
    git("init", "-q");
    NodeFS.writeFileSync(
      NodePath.join(dir, ".github", "workflows", "pr.yml"),
      "on: pull_request\njobs:\n  review:\n    uses: ./.github/workflows/claude-code-review.yml\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(dir, ".github", "workflows", "claude-code-review.yml"),
      BOT_WORKFLOW,
    );
    NodeFS.writeFileSync(NodePath.join(dir, "a.ts"), "old\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    NodeFS.writeFileSync(NodePath.join(dir, "a.ts"), "new\n");
    git("commit", "-qam", "change");
    const now = yield* Clock.currentTimeMillis;
    const usage = {
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      windows: [
        {
          id: "session",
          kind: "session" as const,
          label: "Session",
          usedPercent: 10,
          resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + 3_600_000)),
        },
      ],
    };
    const outputDir = NodeFS.mkdtempSync(NodePath.join(root, "out-"));
    const seen = yield* Deferred.make<{
      cwd: string;
      prompt: string;
      model: string;
      disallowed: ReadonlyArray<string>;
      prose: unknown;
      origin: string;
    }>();
    yield* reviewRun(
      {} as Parameters<typeof reviewRun>[0],
      {
        command: "review.run",
        base,
        pr: { title: "Change a", body: "Why" },
      } as Parameters<typeof reviewRun>[1],
      {
        dataRoot: root,
        dir,
        workspace: root,
        project: { ...project, id: "project-1" } as unknown as Parameters<
          typeof reviewRun
        >[2]["project"],
        thread: undefined,
        start: (request) =>
          ({
            id: "rj-bot",
            product: request.product,
            dir,
            command: request.command,
            size: "large",
            requestedBy: "seat-requester",
            createdAt: "1970-01-01T00:00:00.000Z",
            state: "queued",
            outputDir,
          }) as unknown as ReturnType<Parameters<typeof reviewRun>[2]["start"]>,
        cancel: () => {},
      },
    ).pipe(
      Effect.provideService(TextGeneration, {
        generateReview: () =>
          Effect.succeed({ summary: "ok", findings: [], repeatedMistakes: [], lessons: [] }),
        generateBotReview: (input: {
          cwd: string;
          prompt: string;
          modelSelection: { model: string };
          disallowed: ReadonlyArray<string>;
        }) =>
          Deferred.succeed(seen, {
            cwd: input.cwd,
            prompt: input.prompt,
            model: input.modelSelection.model,
            disallowed: input.disallowed,
            prose: JSON.parse(
              NodeFS.readFileSync(NodePath.join(input.cwd, "PR_PROSE.json"), "utf8"),
            ),
            origin: NodeChildProcess.execFileSync("git", ["rev-parse", "origin/main"], {
              cwd: input.cwd,
              encoding: "utf8",
            }).trim(),
          }).pipe(
            Effect.as({
              comments: [{ file: "a.ts", line: 1, body: "Say why." }],
              summary: "One finding.",
              summaryFindings: 0,
              turns: 3,
            }),
          ),
      } as unknown as TextGeneration["Service"]),
      Effect.provideService(ProviderRegistry, {
        getProviders: Effect.succeed([provider(usage)]),
        refreshInstance: () => Effect.succeed([provider()]),
      } as unknown as ProviderRegistry["Service"]),
      Effect.provideService(ServerSettingsService, {
        getSettings: Effect.succeed({ allowSubscriptionAccountPooling: false }),
      } as unknown as ServerSettingsService["Service"]),
    );
    const run = yield* Deferred.await(seen).pipe(Effect.timeout("20 seconds"));
    expect(run.prompt).toContain(
      "which the file REVIEW_DIFF.patch at the repository root holds (`git diff origin/main...HEAD`),",
    );
    expect(run.model).toBe("claude-opus-5-5");
    expect(run.disallowed).toEqual(["Edit", "Write", "Bash(git add:*)"]);
    expect(run.prose).toEqual({ title: "Change a", body: "Why" });
    expect(run.origin).toBe(base);
    expect(run.cwd.startsWith(dir)).toBe(false);
    // The record is written, then the clone goes.
    let bot = readBot(outputDir);
    for (let tries = 0; tries < 100 && bot?.state !== "done"; tries++) {
      yield* Effect.sleep("50 millis");
      bot = readBot(outputDir);
    }
    expect(bot).toMatchObject({
      state: "done",
      workflow: ".github/workflows/claude-code-review.yml (this repo)",
      model: "claude-opus-5-5",
      comments: [{ file: "a.ts", line: 1, body: "Say why." }],
      summaryFindings: 0,
      turns: 3,
    });
    for (let tries = 0; tries < 100 && NodeFS.existsSync(run.cwd); tries++)
      yield* Effect.sleep("50 millis");
    expect(NodeFS.existsSync(NodePath.dirname(run.cwd))).toBe(false);
    NodeFS.rmSync(root, { recursive: true, force: true });
  }),
);

it.live("review.run gives the repo's review bot the node_modules the checks installed", () =>
  Effect.gen(function* () {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-run-bot-modules-")),
    );
    const dir = NodePath.join(root, "repo");
    NodeFS.mkdirSync(NodePath.join(dir, ".github", "workflows"), { recursive: true });
    const git = (...args: string[]) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args],
        { cwd: dir, encoding: "utf8" },
      ).trim();
    git("init", "-q");
    NodeFS.writeFileSync(
      NodePath.join(dir, ".github", "workflows", "pr.yml"),
      "on: pull_request\njobs:\n  review:\n    uses: ./.github/workflows/claude-code-review.yml\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(dir, ".github", "workflows", "claude-code-review.yml"),
      BOT_WORKFLOW,
    );
    // A lockfile and no node_modules: the bot's runner would `npm ci`.
    NodeFS.writeFileSync(NodePath.join(dir, "package-lock.json"), "{}\n");
    NodeFS.writeFileSync(NodePath.join(dir, "a.ts"), "old\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    NodeFS.writeFileSync(NodePath.join(dir, "a.ts"), "new\n");
    git("commit", "-qam", "change");
    const now = yield* Clock.currentTimeMillis;
    const usage = {
      checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      windows: [
        {
          id: "session",
          kind: "session" as const,
          label: "Session",
          usedPercent: 10,
          resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + 3_600_000)),
        },
      ],
    };
    const outputDir = NodeFS.mkdtempSync(NodePath.join(root, "out-"));
    let requested: { get?: ReadonlyArray<string>; command: string } | undefined;
    const job = {
      id: "rj-bot-modules",
      product: "review",
      dir,
      command: "",
      size: "large",
      requestedBy: "seat",
      createdAt: "1970-01-01T00:00:00.000Z",
      state: "running",
      outputDir,
    };
    const seen = yield* Deferred.make<{ dep: string | undefined }>();
    yield* reviewRun(
      {} as Parameters<typeof reviewRun>[0],
      { command: "review.run", base } as Parameters<typeof reviewRun>[1],
      {
        dataRoot: root,
        dir,
        workspace: root,
        project: { ...project, id: "project-1" } as unknown as Parameters<
          typeof reviewRun
        >[2]["project"],
        thread: undefined,
        start: (request) => {
          requested = request;
          return job as unknown as ReturnType<Parameters<typeof reviewRun>[2]["start"]>;
        },
        cancel: () => {},
      },
    ).pipe(
      Effect.provideService(TextGeneration, {
        generateReview: () =>
          Effect.succeed({ summary: "ok", findings: [], repeatedMistakes: [], lessons: [] }),
        generateBotReview: (input: { cwd: string }) => {
          const file = NodePath.join(input.cwd, "node_modules", "dep", "index.js");
          return Deferred.succeed(seen, {
            dep: NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : undefined,
          }).pipe(Effect.as({ comments: [], summary: "None.", summaryFindings: 0 }));
        },
      } as unknown as TextGeneration["Service"]),
      Effect.provideService(ProviderRegistry, {
        getProviders: Effect.succeed([provider(usage)]),
        refreshInstance: () => Effect.succeed([provider()]),
      } as unknown as ProviderRegistry["Service"]),
      Effect.provideService(ServerSettingsService, {
        getSettings: Effect.succeed({ allowSubscriptionAccountPooling: false }),
      } as unknown as ServerSettingsService["Service"]),
    );
    // The checks job packs its install and sends it back.
    expect(requested?.get).toEqual(["review-checks.txt", "review-node-modules.tgz"]);
    expect(requested?.command).toContain("review-node-modules.tgz");
    // The bot waits for the job rather than running without them.
    yield* Effect.sleep("1500 millis");
    expect(yield* Deferred.isDone(seen)).toBe(false);
    expect(readBot(outputDir)?.state).toBe("running");
    const boat = NodePath.join(root, "boat");
    NodeFS.mkdirSync(NodePath.join(boat, "node_modules", "dep"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(boat, "node_modules", "dep", "index.js"), "dep\n");
    NodeFS.mkdirSync(NodePath.join(outputDir, "outputs"), { recursive: true });
    NodeChildProcess.execFileSync("tar", [
      "-czf",
      NodePath.join(outputDir, "outputs", "review-node-modules.tgz"),
      "-C",
      boat,
      "node_modules",
    ]);
    job.state = "done";
    const run = yield* Deferred.await(seen).pipe(Effect.timeout("20 seconds"));
    expect(run.dep).toBe("dep\n");
    let bot = readBot(outputDir);
    for (let tries = 0; tries < 100 && bot?.state !== "done"; tries++) {
      yield* Effect.sleep("50 millis");
      bot = readBot(outputDir);
    }
    expect(bot?.state).toBe("done");
    expect(bot?.notRun?.join("\n") ?? "").not.toContain("npm ci");
    NodeFS.rmSync(root, { recursive: true, force: true });
  }),
);

it.live("enforces the same requester access for live and recovered metadata", () => Effect.gen(function* () {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-metadata-access-"));
  const previous = process.env.TURNLESS_EXPERIMENT_ROOT;
  const runner = processRemoteRunner(root);
  const originalGet = runner.get;
  const id = "rj-20261106105515-1dac6f";
  const outputDir = workspacePath(root, "work", "remote", id);
  const job = {id, requestedBy:"owner", state:"done", outputDir, command:"private command"} as unknown as NonNullable<ReturnType<typeof runner.get>>;
  const store = {db:{prepare:() => ({get:() => undefined})}};
  const invoke = (actor: string, metadataOnly = true) => remoteRun({} as Parameters<typeof remoteRun>[0], {command:"remote.get",jobId:id,metadataOnly}).pipe(
    Effect.provideService(ProjectionSnapshotQuery, {getShellSnapshot:() => Effect.succeed({projects:[{workspaceRoot:root}]})} as unknown as ProjectionSnapshotQuery["Service"]),
    Effect.provideService(ProjectBoardService, {roster:(_scope: unknown, callback: (store: unknown, principal: unknown) => unknown) => Effect.try({try:() => callback(store, {nativeThreadId:actor,projectId:"p",rosterThreads:[]}),catch: cause => Schema.is(ProjectBoardFailure)(cause) ? cause : new ProjectBoardFailure({code:"source_unavailable",detail:"Fixture failed"})})} as unknown as ProjectBoardService["Service"]),
    Effect.result,
  );
  try {
    process.env.TURNLESS_EXPERIMENT_ROOT = root;
    NodeFS.mkdirSync(outputDir, {recursive:true});
    NodeFS.writeFileSync(NodePath.join(outputDir, "job.json"), JSON.stringify(job));
    writeReview(outputDir, {state:"done",startedAt:"2026-11-06T10:00:00Z",repo:"private repo",base:"b",head:"h",model:REVIEW_MODEL,summary:"private text",findings:[]});
    for (const pending of [true, false]) {
      runner.get = () => ({ ...job, ...(pending ? { cleanupPending: true } : {}) });
      for (const metadataOnly of [true, false]) {
        const result = yield* invoke("owner", metadataOnly);
        expect(Result.isSuccess(result)).toBe(true);
        if (Result.isSuccess(result)) expect(JSON.stringify(result.success).includes('"cleanupPending":true')).toBe(pending);
      }
    }
    for (const recovered of [false,true]) {
      runner.get = () => recovered ? undefined : job;
      const allowed = yield* invoke("owner");
      expect(Result.isSuccess(allowed)).toBe(true);
      if (Result.isSuccess(allowed)) expect(JSON.stringify(allowed.success)).not.toContain("private");
      const denied = yield* invoke("other");
      expect(Result.isFailure(denied)).toBe(true);
      if (Result.isFailure(denied)) expect(denied.failure.code).toBe("permission_denied");
    }
  } finally {
    runner.get = originalGet;
    if (previous === undefined) delete process.env.TURNLESS_EXPERIMENT_ROOT; else process.env.TURNLESS_EXPERIMENT_ROOT = previous;
    NodeFS.rmSync(root, {recursive:true,force:true});
  }
}));

it.live("remote.get with waitSeconds returns once the job ends, or its current view when the wait runs out", () => Effect.gen(function* () {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "remote-get-wait-"));
  const previous = process.env.TURNLESS_EXPERIMENT_ROOT;
  const runner = processRemoteRunner(root);
  const originalGet = runner.get;
  const id = "rj-20261119010101-abc123";
  const outputDir = workspacePath(root, "work", "remote", id);
  const job = {id, requestedBy:"owner", state:"running", outputDir, createdAt:"2026-11-19T01:01:01Z"} as unknown as NonNullable<ReturnType<typeof runner.get>>;
  const store = {db:{prepare:() => ({get:() => undefined})}};
  const get = (waitSeconds: number) => remoteRun({} as Parameters<typeof remoteRun>[0], {command:"remote.get",jobId:id,waitSeconds}).pipe(
    Effect.provideService(ProjectionSnapshotQuery, {getShellSnapshot:() => Effect.succeed({projects:[{workspaceRoot:root}]})} as unknown as ProjectionSnapshotQuery["Service"]),
    Effect.provideService(ProjectBoardService, {roster:(_scope: unknown, callback: (store: unknown, principal: unknown) => unknown) => Effect.try({try:() => callback(store, {nativeThreadId:"owner",projectId:"p",rosterThreads:[]}),catch: cause => Schema.is(ProjectBoardFailure)(cause) ? cause : new ProjectBoardFailure({code:"source_unavailable",detail:"Fixture failed"})})} as unknown as ProjectBoardService["Service"]),
  );
  try {
    process.env.TURNLESS_EXPERIMENT_ROOT = root;
    NodeFS.mkdirSync(outputDir, {recursive:true});
    // The job ends on the third read: the wait returns then, well before its 30 seconds.
    let reads = 0;
    runner.get = () => ++reads >= 3 ? {...job, state:"done", exitCode:0} : job;
    const started = Date.now();
    const ended = yield* get(30);
    expect(ended).toMatchObject({jobId:id, state:"done", exitCode:0});
    expect(reads).toBe(3);
    expect(Date.now() - started).toBeLessThan(10_000);
    // Still running when the wait runs out: the current view comes back, not an error.
    reads = 0;
    runner.get = () => (reads++, job);
    const waited = Date.now();
    const running = yield* get(1);
    expect(running).toMatchObject({jobId:id, state:"running"});
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(Date.now() - waited).toBeGreaterThanOrEqual(1000);
    // No wait: one read, as before.
    reads = 0;
    expect(yield* get(0)).toMatchObject({state:"running"});
    expect(reads).toBe(1);
  } finally {
    runner.get = originalGet;
    if (previous === undefined) delete process.env.TURNLESS_EXPERIMENT_ROOT; else process.env.TURNLESS_EXPERIMENT_ROOT = previous;
    NodeFS.rmSync(root, {recursive:true,force:true});
  }
}));

it.live("returns only bounded review metadata without findings or arbitrary values", () => Effect.sync(() => {
  const outputDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-metadata-"));
  try {
    writeReview(outputDir, {state:"done", startedAt:"2026-11-06T10:00:00Z", repo:"private repo", base:"private base", head:"private head", model:REVIEW_MODEL, summary:"private summary", findings:[{file:"private file",line:1,severity:"high",fault:"private fault",fix:"private fix"}], repeatedMistakes:["private lesson"], findingProvenance:[{finding:0,relation:"cited_older",lessonId:"2b6d8593-a8e3-4d28-896a-ef22d08cb1b4",firstSeenRun:"rj-20261106105515-1dac6f"}]});
    const job = {id:"rj-metadata",state:"done",outputDir,command:"private command"} as unknown as Parameters<typeof remoteReviewMetadata>[0];
    expect(remoteReviewMetadata(job)).toEqual({jobId:"rj-metadata",state:"done",reviewState:"done",findingCount:1,repeatedCount:1,provenance:[{finding:0,relation:"cited_older",lessonId:"2b6d8593-a8e3-4d28-896a-ef22d08cb1b4"}]});
    expect(remoteReviewMetadata({ ...job, cleanupPending: true })).toMatchObject({ cleanupPending: true });
    expect(JSON.stringify(remoteJobView(job))).not.toContain("rj-20261106105515-1dac6f");
    writeReview(outputDir, {state:"done", startedAt:"2026-11-06T10:00:00Z", repo:"r", base:"b", head:"h", model:REVIEW_MODEL, findings:[{file:"private file",line:1,severity:"high",fault:"private fault",fix:"private fix"}], findingProvenance:[{finding:0,relation:"cited_older",lessonId:"private value",firstSeenRun:"private run"},{finding:1,relation:"unknown"}]});
    expect(remoteReviewMetadata(job)).toEqual({jobId:"rj-metadata",state:"done",reviewState:"done",findingCount:1,repeatedCount:null,provenance:[{finding:0,relation:"unknown"}]});
    writeReview(outputDir, {state:"done", startedAt:"2026-11-06T10:00:00Z", repo:"r", base:"b", head:"h", model:REVIEW_MODEL, findings:[{file:"private file",line:1,severity:"high",fault:"private fault",fix:"private fix"}]});
    expect(remoteReviewMetadata(job)).toEqual({jobId:"rj-metadata",state:"done",reviewState:"done",findingCount:1,repeatedCount:null,provenance:[{finding:0,relation:"unknown"}]});
    writeReview(outputDir, {state:"running", startedAt:"2000-01-01T00:00:00Z", repo:"r", base:"b", head:"h", model:REVIEW_MODEL});
    expect(remoteReviewMetadata(job).reviewState).toBe("failed");
    // @effect-diagnostics-next-line globalDate:off - this live test exercises the wall-clock timeout.
    writeReview(outputDir, {state:"running", startedAt:new Date().toISOString(), repo:"r", base:"b", head:"h", model:REVIEW_MODEL});
    expect(remoteReviewMetadata(job)).toMatchObject({state:"running",reviewState:"running"});
  } finally { NodeFS.rmSync(outputDir, {recursive:true,force:true}); }
}));

// Live clock: the bot's start must be recent for it to count as still running.
it.live("reports the whole review job duration, not only the shorter Boat checks", () =>
  Effect.gen(function* () {
    const outputDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-duration-"));
    const now = yield* Clock.currentTimeMillis;
    const start = DateTime.formatIso(DateTime.makeUnsafe(now - 270_000));
    const finish = DateTime.formatIso(DateTime.makeUnsafe(now));
    writeReview(outputDir, { state: "done", startedAt: start, finishedAt: finish, repo: "r", base: "b", head: "h", model: REVIEW_MODEL, summary: "ok", findings: [] });
    const job = { id: "rj-duration", product: "review", dir: outputDir, command: "", size: "default", requestedBy: "seat", createdAt: start, startedAt: start, state: "done", seconds: 70, exitCode: 0, outputDir } as unknown as Parameters<typeof remoteJobView>[0];
    expect(remoteJobView(job).seconds).toBe(270);
    expect(remoteJobView({ ...job, cleanupPending: true })).toMatchObject({ cleanupPending: true });
    expect(remoteJobView(job)).not.toHaveProperty("cleanupPending");
    NodeFS.rmSync(outputDir, { recursive: true, force: true });
  }),
);

it.live("includes a review that finishes before the Boat checks start", () =>
  Effect.gen(function* () {
    const outputDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-before-checks-"));
    try {
      const createdAt = "2026-11-05T08:03:38.780Z";
      const startedAt = "2026-11-05T08:04:10.269Z";
      writeReview(outputDir, { state: "done", startedAt: "2026-11-05T08:03:38.782Z", finishedAt: "2026-11-05T08:04:09.320Z", repo: "r", base: "b", head: "h", model: REVIEW_MODEL, summary: "ok", findings: [] });
      const job = { id: "rj-review-first", product: "review", dir: outputDir, command: "", size: "default", requestedBy: "seat", createdAt, startedAt, state: "done", seconds: 6, exitCode: 0, outputDir } as unknown as Parameters<typeof remoteJobView>[0];
      expect(remoteJobView(job).seconds).toBe(38);
    } finally {
      NodeFS.rmSync(outputDir, { recursive: true, force: true });
    }
  }),
);

it.live("keeps elapsed review time ticking while checks are running and freezes it once done", () =>
  Effect.gen(function* () {
    const outputDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-running-duration-"));
    try {
      const now = yield* Clock.currentTimeMillis;
      const createdAt = DateTime.formatIso(DateTime.makeUnsafe(now - 120_000));
      const reviewEnd = DateTime.formatIso(DateTime.makeUnsafe(now - 90_000));
      const checksStart = DateTime.formatIso(DateTime.makeUnsafe(now - 60_000));
      writeReview(outputDir, { state: "done", startedAt: createdAt, finishedAt: reviewEnd, repo: "r", base: "b", head: "h", model: REVIEW_MODEL, summary: "ok", findings: [] });
      const job = { id: "rj-running-duration", product: "review", dir: outputDir, command: "", size: "default", requestedBy: "seat", createdAt, startedAt: checksStart, state: "running", outputDir } as unknown as Parameters<typeof remoteJobView>[0];
      expect(remoteJobView(job).seconds).toBeGreaterThanOrEqual(120);
      expect(remoteJobView({ ...job, state: "done", seconds: 6 }).seconds).toBe(66);
    } finally {
      NodeFS.rmSync(outputDir, { recursive: true, force: true });
    }
  }),
);

it.live("reports a review.run job done, with its prSummary, only once its bot has finished", () =>
  Effect.gen(function* () {
    const outputDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-run-held-"));
    const now = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
    writeReview(outputDir, {
      state: "done",
      startedAt: now,
      finishedAt: now,
      repo: "acme/service",
      base: "b",
      head: "h",
      model: REVIEW_MODEL,
      summary: "ok",
      findings: [],
    });
    writeBot(outputDir, { state: "running", startedAt: now });
    const job = {
      id: "rj-held",
      product: "review",
      dir: outputDir,
      command: "",
      size: "large",
      requestedBy: "seat",
      createdAt: now,
      state: "done",
      exitCode: 0,
      outputDir,
    } as unknown as Parameters<typeof remoteJobView>[0];
    // The checks are back but the bot isn't: the job still runs, with no summary to take.
    const held = remoteJobView(job) as Record<string, unknown>;
    expect(held.state).toBe("running");
    expect(held.exitCode).toBeUndefined();
    expect(held.step).toBe("The checks finished (exit 0); waiting for the review bot");
    expect(held.prSummary).toBeUndefined();
    writeBot(outputDir, {
      state: "done",
      startedAt: now,
      finishedAt: now,
      comments: [],
      summary: "Bot says fine.",
      summaryFindings: 0,
    });
    const final = remoteJobView(job) as Record<string, unknown>;
    expect(final.state).toBe("done");
    expect(final.exitCode).toBe(0);
    expect(final.step).toBeUndefined();
    expect(String(final.prSummary)).toContain("Bot says fine.");
    // A bot that timed out ends the wait too, and the summary says why it has no review.
    writeBot(outputDir, {
      state: "failed",
      startedAt: now,
      finishedAt: now,
      error: "timed out after 40 minutes",
    });
    const failed = remoteJobView(job) as Record<string, unknown>;
    expect(failed.state).toBe("done");
    expect(String(failed.prSummary)).toContain("timed out after 40 minutes");
    NodeFS.rmSync(outputDir, { recursive: true, force: true });
  }),
);

it.effect("names a bot run's bug by its class and frame, and keeps a plain failure's message", () =>
  Effect.gen(function* () {
    const bug = yield* botFailure(Cause.fail(new TypeError("Cannot read properties of undefined")));
    expect(bug).toMatch(/^Turnless bug: TypeError at .+; report it to your administrator$/);
    expect(bug).not.toContain("Cannot read");
    expect(yield* botFailure(Cause.die(new Error("boom")))).toMatch(/^Turnless bug: Error at /);
    expect(yield* botFailure(Cause.fail(new Error("git clone failed")))).toBe("git clone failed");
    expect(yield* botFailure(Cause.fail("no clone"))).toBe("no clone");
    // What the set-up threw is named through its wrapper.
    expect(
      yield* botFailure(Cause.fail(new BotSetupError({ cause: new TypeError("x is undefined") }))),
    ).toMatch(/^Turnless bug: TypeError at .+; report it to your administrator$/);
    expect(
      yield* botFailure(Cause.fail(new BotSetupError({ cause: new Error("git fetch failed") }))),
    ).toBe("git fetch failed");
    expect(yield* botFailure(Cause.interrupt())).toBe("cancelled before it finished");
  }),
);

// 0494-54: a provider rate limit (429) must not end a review as an error.
// The held accounts are module state shared by every review on the server: each test starts
// and ends with none, so one test's 429 never decides where the next one starts.
beforeEach(resetReviewHolds);
afterEach(resetReviewHolds);
const secondId = ProviderInstanceId.make("review-account-b");
const usageWithReset = (now: number, usedPercent: number, resetsInMs: number): ServerProvider["usageLimits"] => ({
  checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
  windows: [
    {
      id: "session",
      kind: "session" as const,
      label: "Session",
      usedPercent,
      resetsAt: DateTime.formatIso(DateTime.makeUnsafe(now + resetsInMs)),
    },
  ],
});
const named = (id: typeof instanceId, usage: ServerProvider["usageLimits"]) =>
  ({ ...provider(usage), instanceId: id }) as unknown as ServerProvider;

/** A review.run on a two-account pool whose text generation answers per account. */
const rateLimitedReview = (
  answer: (account: string, call: number) => "429" | "other" | "ok",
  // What the account probe after a 429 reads for each account.
  afterRefusal: (now: number) => ServerProvider[],
  options: {
    /** The pool before any call; default: both accounts with plenty of usage left. */
    readonly initial?: (now: number) => ServerProvider[];
    /** Board messages the review sends, recorded here. */
    readonly sent?: Array<{ readonly from: string; readonly message: Record<string, unknown> }>;
  } = {},
) =>
  Effect.gen(function* () {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "review-run-429-")),
    );
    const dir = NodePath.join(root, "repo");
    NodeFS.mkdirSync(dir);
    const git = (...args: string[]) =>
      NodeChildProcess.execFileSync(
        "git",
        ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args],
        { cwd: dir, encoding: "utf8" },
      ).trim();
    git("init", "-q");
    NodeFS.writeFileSync(NodePath.join(dir, "a.ts"), "old\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    NodeFS.writeFileSync(NodePath.join(dir, "a.ts"), "new\n");
    git("commit", "-qam", "change");
    const now = yield* Clock.currentTimeMillis;
    const providers = yield* Ref.make(
      options.initial?.(now) ?? [
        named(instanceId, usageWithReset(now, 10, 3_600_000)),
        named(secondId, usageWithReset(now, 10, 3_600_000)),
      ],
    );
    const calls: string[] = [];
    const outputDir = NodeFS.mkdtempSync(NodePath.join(root, "out-"));
    yield* reviewRun(
      {} as Parameters<typeof reviewRun>[0],
      { command: "review.run", base } as Parameters<typeof reviewRun>[1],
      {
        dataRoot: root,
        dir,
        workspace: root,
        project: {
          ...project,
          id: "project-1",
          allowedProviderInstanceIds: [instanceId, secondId],
        } as unknown as Parameters<typeof reviewRun>[2]["project"],
        thread: undefined,
        start: (request) =>
          ({
            id: "rj-429",
            product: request.product,
            dir,
            command: request.command,
            size: "large",
            requestedBy: "seat-requester",
            createdAt: "1970-01-01T00:00:00.000Z",
            state: "queued",
            outputDir,
          }) as unknown as ReturnType<Parameters<typeof reviewRun>[2]["start"]>,
        cancel: () => {},
      },
    ).pipe(
      Effect.provideService(TextGeneration, {
        generateReview: (input: { modelSelection: { instanceId: string } }) =>
          Effect.suspend(() => {
            const account = input.modelSelection.instanceId;
            calls.push(account);
            const outcome = answer(account, calls.length);
            if (outcome === "ok")
              return Effect.succeed({ summary: "ok", findings: [], repeatedMistakes: [], lessons: [] });
            return Effect.fail({
              _tag: "TextGenerationError",
              detail: outcome === "429" ? "Claude account refused the call: usage limit reached (HTTP 429)." : "boom",
              ...(outcome === "429"
                ? { cause: new TextGenerationAccountRefusal({ reason: "usage-limit", status: 429 }) }
                : {}),
            });
          }),
      } as unknown as TextGeneration["Service"]),
      Effect.provideService(ProviderRegistry, {
        getProviders: Ref.get(providers),
        refreshInstance: () =>
          Effect.gen(function* () {
            yield* Ref.set(providers, afterRefusal(yield* Clock.currentTimeMillis));
            return yield* Ref.get(providers);
          }),
      } as unknown as ProviderRegistry["Service"]),
      Effect.provideService(ServerSettingsService, {
        getSettings: Effect.succeed({ allowSubscriptionAccountPooling: true }),
      } as unknown as ServerSettingsService["Service"]),
      // The Board: the requester's lead is the sender; each message is recorded.
      Effect.provideService(ProjectBoardService, {
        roster: () => Effect.succeed("seat-lead"),
        execute: (scope: { invokingThreadId: string }, message: Record<string, unknown>) =>
          Effect.sync(() => {
            options.sent?.push({ from: scope.invokingThreadId, message });
            return { result: {} };
          }),
      } as unknown as ProjectBoardService["Service"]),
    );
    return { root, outputDir, calls };
  });

const settled = (outputDir: string, seconds = 20) =>
  Effect.gen(function* () {
    let review = readReview(outputDir);
    for (let tries = 0; tries < seconds * 20 && (!review || review.state === "running"); tries++) {
      yield* Effect.sleep("50 millis");
      review = readReview(outputDir);
    }
    return review;
  });

it.live("0494-54-A a review refused with a 429 moves to the pool account with capacity", () =>
  Effect.gen(function* () {
    const { root, outputDir, calls } = yield* rateLimitedReview(
      (account) => (account === instanceId ? "429" : "ok"),
      (now) => [
        named(instanceId, usageWithReset(now, 100, 6 * 3_600_000)),
        named(secondId, usageWithReset(now, 10, 3_600_000)),
      ],
    );
    const review = yield* settled(outputDir);
    expect(calls).toEqual([instanceId, secondId]);
    expect(review?.state).toBe("done");
    expect(review?.error).toBeUndefined();
    expect(review?.instanceId).toBe(secondId);
    expect(review?.moved).toEqual([{ from: instanceId, to: secondId }]);
    expect(review?.waiting).toBeUndefined();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }),
);

it.live("0494-54-B with every account limited the review says so once, waits for the reset and retries", () =>
  Effect.gen(function* () {
    let resetAt = 0;
    const { root, outputDir, calls } = yield* rateLimitedReview(
      // The first account refuses once; after its reset it answers.
      (account, call) => (call === 1 ? "429" : "ok"),
      (now) => {
        resetAt = now + 2_500;
        return [
          named(instanceId, usageWithReset(now, 100, 2_500)),
          named(secondId, usageWithReset(now, 100, 2_500)),
        ];
      },
    );
    // While every account is limited the record holds one plain line and the retry time.
    let waiting = readReview(outputDir);
    for (let tries = 0; tries < 100 && !waiting?.waiting; tries++) {
      yield* Effect.sleep("20 millis");
      waiting = readReview(outputDir);
    }
    expect(waiting?.state).toBe("running");
    expect(waiting?.waiting?.line).toContain("rate limited");
    expect(waiting?.waiting?.line).toContain("retries by itself");
    expect(waiting?.waiting?.retryAt).toBe(new Date(resetAt).toISOString());
    expect(calls).toHaveLength(1);
    const review = yield* settled(outputDir);
    expect(review?.state).toBe("done");
    expect(review?.error).toBeUndefined();
    expect(review?.waiting).toBeUndefined();
    expect(calls).toHaveLength(2);
    NodeFS.rmSync(root, { recursive: true, force: true });
  }),
);

it.live("0494-54-C a failure that is not a usage limit still ends the review without a retry", () =>
  Effect.gen(function* () {
    const { root, outputDir, calls } = yield* rateLimitedReview(
      () => "other",
      (now) => [
        named(instanceId, usageWithReset(now, 10, 3_600_000)),
        named(secondId, usageWithReset(now, 10, 3_600_000)),
      ],
    );
    const review = yield* settled(outputDir);
    expect(calls).toHaveLength(1);
    expect(review?.state).toBe("failed");
    expect(review?.moved).toBeUndefined();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }),
);

const limitedPool = (now: number) => [
  named(instanceId, usageWithReset(now, 100, 3_500)),
  named(secondId, usageWithReset(now, 100, 3_500)),
];

it.live("0494-54-D the requester gets one Board message while the review waits; the result comes once", () =>
  Effect.gen(function* () {
    const sent: Array<{ from: string; message: Record<string, unknown> }> = [];
    const { root, outputDir, calls } = yield* rateLimitedReview(
      (_account, call) => (call === 1 ? "429" : "ok"),
      limitedPool,
      { sent },
    );
    let waiting = readReview(outputDir);
    for (let tries = 0; tries < 100 && !waiting?.waiting; tries++) {
      yield* Effect.sleep("20 millis");
      waiting = readReview(outputDir);
    }
    expect(waiting?.waiting).toBeDefined();
    const review = yield* settled(outputDir);
    expect(review?.state).toBe("done");
    // Several ticks of waiting (the reset is seconds away, ticks are a second apart) sent one message.
    expect(sent).toHaveLength(1);
    expect(sent[0]?.from).toBe("seat-lead");
    expect(sent[0]?.message).toMatchObject({
      command: "message",
      id: "rj-429:review-waiting",
      to: "seat-requester",
    });
    expect(String(sent[0]?.message.body)).toContain("rate limited");
    expect(String(sent[0]?.message.body)).toContain("retries by itself at 20");
    // The job's wake needs no pending review, and the result is the review itself.
    expect(reviewPending(outputDir)).toBe(false);
    expect(review?.summary).toBe("ok");
    expect(calls).toHaveLength(2);
    NodeFS.rmSync(root, { recursive: true, force: true });
  }),
);

it.live("0494-54-E a review started while every account is limited starts, tells the requester once and retries", () =>
  Effect.gen(function* () {
    const sent: Array<{ from: string; message: Record<string, unknown> }> = [];
    const { root, outputDir, calls } = yield* rateLimitedReview(
      () => "ok",
      limitedPool,
      { initial: limitedPool, sent },
    );
    // The call returned with a job and a running review that already says it is waiting.
    let waiting = readReview(outputDir);
    for (let tries = 0; tries < 100 && !waiting?.waiting; tries++) {
      yield* Effect.sleep("20 millis");
      waiting = readReview(outputDir);
    }
    expect(waiting?.state).toBe("running");
    expect(waiting?.waiting?.line).toContain("retries by itself");
    expect(calls).toHaveLength(0);
    const review = yield* settled(outputDir);
    expect(review?.state).toBe("done");
    expect(review?.error).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.message.id).toBe("rj-429:review-waiting");
    NodeFS.rmSync(root, { recursive: true, force: true });
  }),
);

// The probe: after the whole 0494-54 run above (A holds the first account for hours, B to E hold
// both), a fresh review on a pool with both accounts free starts on the first account.
it.live("0494-54-F after the 429 scenarios a fresh review with both accounts free starts on the first account", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const both = [
      named(instanceId, usageWithReset(now, 10, 3_600_000)),
      named(secondId, usageWithReset(now, 10, 3_600_000)),
    ];
    const result = yield* reviewStart(
      {
        ...project,
        allowedProviderInstanceIds: [instanceId, secondId],
      } as unknown as Parameters<typeof reviewStart>[0],
      undefined,
    ).pipe(
      Effect.provideService(ProviderRegistry, {
        getProviders: Effect.succeed(both),
        refreshInstance: () => Effect.succeed(both),
      } as unknown as ProviderRegistry["Service"]),
      Effect.provideService(ServerSettingsService, {
        getSettings: Effect.succeed({ allowSubscriptionAccountPooling: true }),
      } as unknown as ServerSettingsService["Service"]),
    );
    expect(result.wait).toBe(false);
    expect(result.selection.instanceId).toBe(instanceId);
  }),
);
