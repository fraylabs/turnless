// @effect-diagnostics nodeBuiltinImport:off - the suite seeds and grows real
// transcript trees on disk, outside the service's Effect FileSystem.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import {
  ProviderInstanceId,
  ProviderDriverKind,
  UsageDay,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageService from "./UsageService.ts";
import { UsageAggregator } from "./usageAggregation.ts";
import { vi } from "vite-plus/test";

function claudeLine(id: number, outputTokens: number, model = "claude-fable-5"): string {
  return `${JSON.stringify({
    type: "assistant",
    timestamp: "2026-08-01T10:00:00Z",
    requestId: `req_${id}`,
    sessionId: "session-1",
    message: {
      id: `msg_${id}`,
      model,
      usage: { input_tokens: 10, output_tokens: outputTokens },
    },
  })}\n`;
}

const WINDOW: UsageSummaryInput = {
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-07-31"),
  untilDay: UsageDay.make("2026-08-02"),
};

const setup = Effect.gen(function* () {
  const home = yield* Effect.promise(() =>
    NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-service-test-")),
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
  );
  const transcriptDir = NodePath.join(home, "claude", "projects", "proj");
  yield* Effect.promise(() => NodeFSP.mkdir(transcriptDir, { recursive: true }));
  return {
    home,
    transcript: NodePath.join(transcriptDir, "session.jsonl"),
    settings: {
      providers: {
        claudeAgent: { homePath: NodePath.join(home, "claude") },
        codex: { homePath: NodePath.join(home, "codex") },
      },
    },
  };
});

const serviceLayers = (input: {
  readonly prefix: string;
  readonly home: string;
  readonly settings: Parameters<typeof ServerSettings.layerTest>[0];
  readonly onRatesFetch?: () => void;
  /** Defaults to an unparsable document so every scan retries the fetch. */
  readonly ratesDocument?: unknown;
  readonly ratesGate?: Deferred.Deferred<void>;
}) =>
  ServerConfig.layerTest(process.cwd(), { prefix: input.prefix }).pipe(
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(ServerSettings.layerTest(input.settings)),
    Layer.provideMerge(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            input.onRatesFetch?.();
            if (input.ratesGate) yield* Deferred.await(input.ratesGate);
            // Unparsable rates: every scan retries the fetch, which makes the
            // fetch count a boundary-level observation of how many scans ran.
            return HttpClientResponse.fromWeb(request, Response.json(input.ratesDocument ?? {}));
          }),
        ),
      ),
    ),
    Layer.provideMerge(
      Layer.succeed(HostProcessEnvironment, { GROK_HOME: NodePath.join(input.home, "grok") }),
    ),
  );

function totalOutputTokens(summary: { buckets: readonly { totals: { outputTokens: number } }[] }) {
  return summary.buckets.reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0);
}

describe("UsageService", () => {
  it.live(
    "counts configured accounts once, ignores unconfigured homes, and refreshes after instance edits",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const gate = yield* Deferred.make<void>();
        const accountHome = NodePath.join(home, "account");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(accountHome, "projects"), { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(accountHome, "projects", "session.jsonl"),
            claudeLine(2, 7),
          );
          await NodeFSP.writeFile(transcript, claudeLine(1, 100));
        });
        yield* Effect.gen(function* () {
          const settingsService = yield* ServerSettings.ServerSettingsService;
          const service = yield* UsageService.make;
          const first = yield* service.readSummary(WINDOW);
          assert.strictEqual(
            first.sources.find((source) => source.instanceIds?.includes("account"))?.scannedFiles,
            1,
          );
          assert.deepEqual(first.sources.find((s) => s.status !== "missing")?.instanceIds, [
            "account",
            "alias",
          ]);
          assert.strictEqual(first.sources.filter((s) => s.status === "missing").length, 1);
          assert.strictEqual(first.scanStatus, "scanning");
          yield* settingsService.updateSettings({
            providerInstances: {
              [ProviderInstanceId.make("account")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                config: { homePath: NodePath.join(home, "claude") },
              },
            },
          });
          yield* Deferred.succeed(gate, undefined);
          const next = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(next), 100);
          assert.strictEqual(
            next.sources.reduce((total, source) => total + (source.records ?? 0), 0),
            next.buckets.reduce((total, bucket) => total + bucket.records, 0),
          );
        }).pipe(
          Effect.provide(
            serviceLayers({
              prefix: "configured-instances",
              home,
              ratesGate: gate,
              settings: {
                ...settings,
                providerInstances: {
                  [ProviderInstanceId.make("account")]: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    config: { homePath: accountHome },
                  },
                  [ProviderInstanceId.make("alias")]: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    config: { homePath: accountHome },
                  },
                  [ProviderInstanceId.make("missing")]: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    config: { homePath: NodePath.join(home, "missing") },
                  },
                },
              },
            }),
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.live("reprices unchanged transcripts when custom prices are added, edited, or removed", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5, "example-model")));

      yield* Effect.gen(function* () {
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const service = yield* UsageService.make;

        const original = yield* service.readSummary(WINDOW);
        assert.strictEqual(original.buckets[0]?.costUsd, 0);
        assert.strictEqual(original.buckets[0]?.unpricedRecords, 1);

        yield* settingsService.updateSettings({
          usagePriceOverrides: {
            "example-model": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 },
          },
        });
        const overridden = yield* service.readSummary(WINDOW);
        assert.closeTo(overridden.buckets[0]?.costUsd ?? -1, 0.00006, 1e-12);
        assert.strictEqual(overridden.buckets[0]?.costSource, "modelPriced");
        assert.strictEqual(overridden.buckets[0]?.unpricedRecords, 0);
        assert.deepStrictEqual(overridden.buckets[0]?.totals, original.buckets[0]?.totals);

        yield* settingsService.updateSettings({
          usagePriceOverrides: {
            "example-model": { inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 16 },
          },
        });
        const edited = yield* service.readSummary(WINDOW);
        assert.closeTo(edited.buckets[0]?.costUsd ?? -1, 0.00012, 1e-12);

        yield* settingsService.updateSettings({ usagePriceOverrides: { "example-model": null } });
        const restored = yield* service.readSummary(WINDOW);
        assert.deepStrictEqual(restored.buckets, original.buckets);
      }).pipe(
        Effect.provide(
          serviceLayers({ prefix: "usage-service-price-overrides-test", home, settings }),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.live("counts appended usage on a rescan of a grown transcript", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));

      const service = yield* UsageService.make.pipe(
        Effect.provide(serviceLayers({ prefix: "usage-service-grow-test", home, settings })),
      );

      const first = yield* service.readSummary(WINDOW);
      assert.strictEqual(totalOutputTokens(first), 5);

      yield* Effect.promise(() => NodeFSP.appendFile(transcript, claudeLine(2, 7)));
      const second = yield* service.readSummary(WINDOW);
      assert.strictEqual(totalOutputTokens(second), 12);
    }).pipe(Effect.scoped),
  );

  it.live("does not share an in-flight scan after custom prices change", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5, "example-model")));

      yield* Effect.gen(function* () {
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const fileSystem = yield* FileSystem.FileSystem;
        const firstScanStarted = yield* Deferred.make<void>();
        const secondScanStarted = yield* Deferred.make<void>();
        const releaseRates = yield* Deferred.make<void>();
        let homeProbes = 0;
        const service = yield* UsageService.make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            exists: (path) =>
              fileSystem.exists(path).pipe(
                Effect.tap(() => {
                  if (path !== NodePath.join(home, "claude", ".claude", "projects"))
                    return Effect.void;
                  homeProbes += 1;
                  return Deferred.succeed(
                    homeProbes === 1 ? firstScanStarted : secondScanStarted,
                    undefined,
                  );
                }),
              ),
          }),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Deferred.await(releaseRates).pipe(
                Effect.as(HttpClientResponse.fromWeb(request, Response.json({}))),
              ),
            ),
          ),
        );

        const first = yield* service.readSummary(WINDOW).pipe(Effect.forkChild);
        yield* Deferred.await(firstScanStarted);
        yield* settingsService.updateSettings({
          usagePriceOverrides: {
            "example-model": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 },
          },
        });
        const second = yield* service.readSummary(WINDOW).pipe(Effect.forkChild);
        yield* Effect.sleep(20);
        assert.strictEqual(homeProbes, 1);
        yield* Deferred.succeed(releaseRates, undefined);
        yield* Deferred.await(secondScanStarted);

        const original = yield* Fiber.join(first);
        const updated = yield* Fiber.join(second);
        assert.strictEqual(original.buckets[0]?.costUsd, 0);
        assert.closeTo(updated.buckets[0]?.costUsd ?? -1, 0.00006, 1e-12);
      }).pipe(
        Effect.provide(serviceLayers({ prefix: "usage-service-price-race-test", home, settings })),
      );
    }).pipe(Effect.scoped),
  );

  it.live("shares one scan between concurrent identical requests", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));

      let ratesFetches = 0;
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          serviceLayers({
            prefix: "usage-service-flight-test",
            home,
            settings,
            onRatesFetch: () => {
              ratesFetches += 1;
            },
          }),
        ),
      );

      const [first, second] = yield* Effect.all(
        [service.readSummary(WINDOW), service.readSummary(WINDOW)],
        { concurrency: 2 },
      );
      assert.deepStrictEqual(first, second);
      assert.strictEqual(ratesFetches, 1);

      // A later request is fresh work again, not a stale cached answer.
      yield* service.readSummary(WINDOW);
      assert.strictEqual(ratesFetches, 2);
    }).pipe(Effect.scoped),
  );

  it.live(
    "returns bounded progress without caller aggregation and keeps one scan alive until completion",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
        const gate = yield* Deferred.make<void>();
        const aggregation = vi.spyOn(UsageAggregator.prototype, "add");
        yield* Effect.addFinalizer(() => Effect.sync(() => aggregation.mockRestore()));
        let ratesFetches = 0;
        const service = yield* UsageService.make.pipe(
          Effect.provide(
            serviceLayers({
              prefix: "usage-bounded-response-test",
              home,
              settings,
              ratesGate: gate,
              onRatesFetch: () => {
                ratesFetches++;
              },
            }),
          ),
        );
        const started = yield* Clock.currentTimeMillis;
        const partial = yield* service.readSummary(WINDOW);
        assert.strictEqual(partial.scanStatus, "scanning");
        assert.strictEqual(totalOutputTokens(partial), 0);
        // The rates gate blocks the background's final aggregation. Polling
        // must not secretly run its own full aggregation in the caller.
        assert.strictEqual(aggregation.mock.calls.length, 0);
        assert.strictEqual(
          partial.sources.find((source) => source.fingerprint.provider === "claude")?.status,
          "partial",
        );
        assert.isBelow((yield* Clock.currentTimeMillis) - started, 2_000);
        yield* Deferred.succeed(gate, undefined);
        yield* Effect.sleep(100);
        const complete = yield* service.readSummary(WINDOW);
        assert.strictEqual(complete.scanStatus, "complete");
        assert.strictEqual(totalOutputTokens(complete), 5);
        assert.strictEqual(
          complete.sources.find((source) => source.fingerprint.provider === "claude")?.records,
          1,
        );
        assert.strictEqual(ratesFetches, 1);
        assert.strictEqual(aggregation.mock.calls.length, 1);
      }).pipe(Effect.scoped),
  );

  it.live(
    "records cache, directory, provider and persist phases with numeric attributes only",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
        const spans: Tracer.Span[] = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (time, exit) => {
              end(time, exit);
              spans.push(span);
            };
            return span;
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          yield* service.readSummary(WINDOW);
        }).pipe(
          Effect.withTracer(tracer),
          Effect.provide(serviceLayers({ prefix: "usage-phase-traces-test", home, settings })),
        );
        for (const name of [
          "UsageService.loadScanCache",
          "UsageService.collectDirs",
          "UsageService.walkTranscripts",
          "UsageService.readProvider.claude",
          "UsageService.persistScanCache",
        ]) {
          const span = spans.find((span) => span.name === name);
          assert.isDefined(span, name);
          assert.isNumber(span!.attributes.get("durationMs"));
          assert.isNumber(span!.attributes.get("files"));
          for (const value of span!.attributes.values()) assert.isNumber(value);
        }
      }).pipe(Effect.scoped),
  );

  it.live(
    "traces successful counts for each sorted configured instance without identity strings",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
        const spans: Tracer.Span[] = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (time, exit) => {
              end(time, exit);
              if (span.name === "UsageService.instanceSummary") spans.push(span);
            };
            return span;
          },
        });
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const result = yield* service.readSummary(WINDOW);
          assert.strictEqual(result.scanStatus, "complete");
        }).pipe(
          Effect.withTracer(tracer),
          Effect.provide(
            serviceLayers({
              prefix: "usage-instance-count-trace",
              home,
              settings: {
                ...settings,
                providerInstances: {
                  [ProviderInstanceId.make("z_account")]: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    config: settings.providers.claudeAgent,
                  },
                  [ProviderInstanceId.make("a_alias")]: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    config: settings.providers.claudeAgent,
                  },
                  [ProviderInstanceId.make("m_missing")]: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    config: { homePath: NodePath.join(home, "missing") },
                  },
                },
              },
            }),
          ),
        );
        assert.strictEqual(spans.length, 3);
        const byOrdinal = spans.toSorted(
          (a, b) =>
            Number(a.attributes.get("instanceOrdinal")) -
            Number(b.attributes.get("instanceOrdinal")),
        );
        assert.deepEqual(
          byOrdinal.map((span) => span.attributes.get("records")),
          [1, 0, 1],
        );
        assert.deepEqual(
          byOrdinal.map((span) => span.attributes.get("files")),
          [1, 0, 1],
        );
        assert.deepEqual(
          byOrdinal.map((span) => span.attributes.get("missing")),
          [0, 1, 0],
        );
        assert.strictEqual(byOrdinal[0]!.attributes.get("sharedRootInstances"), 2);
        for (const span of spans) {
          assert.deepEqual(
            [...span.attributes.keys()].sort(),
            [
              "instanceOrdinal",
              "configuredInstances",
              "sharedRootInstances",
              "files",
              "contributingFiles",
              "records",
              "sessions",
              "missing",
            ].sort(),
          );
          for (const value of span.attributes.values()) assert.isNumber(value);
        }
      }).pipe(Effect.scoped),
  );

  it.live("refetches a rate table inside its TTL only when the client asks", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));

      let ratesFetches = 0;
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          serviceLayers({
            prefix: "usage-service-rates-refresh-test",
            home,
            settings,
            ratesDocument: {
              "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
            },
            onRatesFetch: () => {
              ratesFetches += 1;
            },
          }),
        ),
      );

      const first = yield* service.readSummary(WINDOW);
      assert.strictEqual(ratesFetches, 1);
      assert.strictEqual(first.pricing.status, "fresh");

      // Inside the daily TTL a plain rescan keeps the cached table.
      yield* TestClock.adjust(Duration.minutes(2));
      yield* service.readSummary(WINDOW);
      assert.strictEqual(ratesFetches, 1);

      // An explicit refresh fetches again so a newly listed model gets priced.
      // A burst of refreshes shares that one fetch.
      const [refreshed] = yield* Effect.all([service.refreshRates, service.refreshRates], {
        concurrency: 2,
      });
      assert.strictEqual(ratesFetches, 2);
      assert.strictEqual(refreshed.status, "fresh");
      assert.strictEqual(refreshed.knownModels, 1);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.live(
    "finishes and persists the single scan after every requesting fiber and request scope is cancelled",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
        const gate = yield* Deferred.make<void>();
        const persisted = yield* Deferred.make<void>();
        let writes = 0;
        let probes = 0;
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const service = yield* UsageService.make.pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              exists: (path) =>
                fs.exists(path).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      if (path === NodePath.join(home, "claude", ".claude", "projects")) probes++;
                    }),
                  ),
                ),
              writeFileString: (path, data, options) =>
                fs.writeFileString(path, data, options).pipe(
                  Effect.tap(() =>
                    path === NodePath.join(config.stateDir, "usage-scan-cache.json")
                      ? Effect.sync(() => {
                          writes++;
                        }).pipe(Effect.andThen(Deferred.succeed(persisted, undefined)))
                      : Effect.void,
                  ),
                ),
            }),
          );
          for (let attempt = 0; attempt < 3; attempt++) {
            const request = yield* service
              .readSummary(WINDOW)
              .pipe(Effect.scoped, Effect.forkChild);
            yield* Effect.sleep(25);
            yield* Fiber.interrupt(request);
          }
          assert.strictEqual(probes, 1);
          assert.strictEqual(writes, 0);
          yield* Deferred.succeed(gate, undefined);
          yield* Deferred.await(persisted).pipe(Effect.timeout(2_000));
          const complete = yield* service.readSummary(WINDOW);
          assert.strictEqual(complete.scanStatus, "complete");
          assert.strictEqual(
            complete.sources.find((source) => source.fingerprint.provider === "claude")?.records,
            1,
          );
          assert.strictEqual(totalOutputTokens(complete), 5);
          assert.strictEqual(writes, 1);
          assert.strictEqual(probes, 1);
          const raw = yield* fs.readFileString(
            NodePath.join(config.stateDir, "usage-scan-cache.json"),
          );
          assert.isTrue(raw.length > 0);
        }).pipe(
          Effect.provide(
            serviceLayers({
              prefix: "usage-cancelled-requests-persist",
              home,
              settings,
              ratesGate: gate,
            }),
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.live("does not orphan an in-flight scan when its first caller is interrupted", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          serviceLayers({ prefix: "usage-service-interruption-test", home, settings }),
        ),
      );

      let orphanedAt: number | undefined;
      for (let interruptAt = 1; interruptAt <= 31; interruptAt += 1) {
        const tasks: Array<() => void> = [];
        const dispatcher: Scheduler.SchedulerDispatcher = {
          scheduleTask: (task) => tasks.push(task),
          flush: () => {
            let task: (() => void) | undefined;
            while ((task = tasks.shift()) !== undefined) task();
          },
        };

        let requestFiber: Fiber.Fiber<unknown, unknown> | undefined;
        let requestChecks = 0;
        const scheduler: Scheduler.Scheduler = {
          executionMode: "async",
          makeDispatcher: () => dispatcher,
          shouldYield: (fiber) => {
            if (fiber !== requestFiber) return false;
            requestChecks += 1;
            if (requestChecks !== interruptAt) return false;
            fiber.interruptUnsafe();
            return true;
          },
        };

        // Each candidate needs a distinct key because the broken case leaves
        // its entry in the service's private in-flight map. The invalid window
        // keeps the real scan synchronous once its detached fiber starts.
        const input: UsageSummaryInput = {
          ...WINDOW,
          sinceDay: UsageDay.make("2026-09-01"),
          untilDay: UsageDay.make(`2026-08-${String(interruptAt).padStart(2, "0")}`),
        };
        const first = yield* service
          .readSummary(input)
          .pipe(
            Effect.exit,
            Effect.provideService(Scheduler.Scheduler, scheduler),
            Effect.forkChild,
          );
        requestFiber = first;
        yield* Effect.yieldNow;
        dispatcher.flush();

        const second = yield* service.readSummary(input).pipe(
          Effect.match({
            onFailure: (error) => error.reason,
            onSuccess: () => "success" as const,
          }),
          Effect.provideService(Scheduler.Scheduler, scheduler),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        dispatcher.flush();
        const secondExit = second.pollUnsafe();
        if (secondExit === undefined) {
          second.interruptUnsafe();
          orphanedAt = interruptAt;
          break;
        }
        if (Exit.isFailure(secondExit)) {
          assert.fail("the matching request fiber was interrupted");
        }
        assert.strictEqual(secondExit.value, "invalidWindow");
      }

      assert.isUndefined(
        orphanedAt,
        `interruption left the next matching request pending at scheduler check ${orphanedAt}`,
      );
    }).pipe(Effect.scoped),
  );
});
