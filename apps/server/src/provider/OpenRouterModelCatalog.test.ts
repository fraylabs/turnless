import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";

import {
  fetchOpenRouterModels,
  openRouterCodexConfigToml,
  OPENROUTER_MODELS_URL,
  openRouterApiKeyFromEnvironment,
  parseOpenRouterModels,
  refreshOpenRouterModels,
  withOpenRouterDefaultModel,
} from "./OpenRouterModelCatalog.ts";

it("reads the sensitive stored key for the Codex child environment", () => {
  const key = openRouterApiKeyFromEnvironment([
    { name: "OPENROUTER_API_KEY", value: " sk-or-fixture " },
  ]);
  expect(key).toBe("sk-or-fixture");
});

it("parses valid OpenRouter model rows and ignores malformed or duplicate ids", () => {
  expect(
    parseOpenRouterModels({
      data: [
        { id: "anthropic/claude-sonnet", name: "Claude Sonnet" },
        { id: "qwen/qwen3-coder" },
        { id: "anthropic/claude-sonnet", name: "Duplicate" },
        { id: "   ", name: "Blank" },
        null,
      ],
    }),
  ).toEqual([
    {
      slug: "anthropic/claude-sonnet",
      name: "Claude Sonnet",
      isCustom: false,
      capabilities: null,
    },
    { slug: "qwen/qwen3-coder", name: "qwen/qwen3-coder", isCustom: false, capabilities: null },
  ]);
});

it("keeps every OpenRouter model on Codex and marks a usable default", () => {
  const models = parseOpenRouterModels({
    data: [
      { id: "anthropic/claude-sonnet-5.5" },
      { id: "openai/gpt-6.1-sol" },
      { id: "google/gemini-3.8-flash" },
    ],
  });
  const routed = withOpenRouterDefaultModel(models);
  expect(routed.map((model) => model.slug)).toEqual([
    "anthropic/claude-sonnet-5.5",
    "openai/gpt-6.1-sol",
    "google/gemini-3.8-flash",
  ]);
  expect(routed.find((model) => model.isDefault)?.slug).toBe("openai/gpt-6.1-sol");
});

it("configures a Codex custom Responses provider without writing the API key", () => {
  const config = openRouterCodexConfigToml();
  expect(config).toContain('model_provider = "openrouter"');
  expect(config).toContain('base_url = "https://openrouter.ai/api/v1"');
  expect(config).toContain('wire_api = "responses"');
  expect(config).toContain("[model_providers.openrouter.auth]");
  expect(config).toContain('command = "sh"');
  expect(config).toContain("OPENROUTER_API_KEY");
  expect(config).not.toContain("sk-or-");
});

it.effect("fetches the searchable catalog with the user's bearer key", () =>
  Effect.gen(function* () {
    let requestedUrl = "";
    let authorization = "";
    const client = HttpClient.make((request) => {
      requestedUrl = request.url;
      authorization = request.headers.authorization ?? "";
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json({ data: [{ id: "openai/gpt-fixture", name: "GPT fixture" }] }),
        ),
      );
    });

    const models = yield* fetchOpenRouterModels("sk-or-fixture").pipe(
      Effect.provideService(HttpClient.HttpClient, client),
    );

    expect(requestedUrl).toBe(OPENROUTER_MODELS_URL);
    expect(authorization).toBe("Bearer sk-or-fixture");
    expect(models.map((model) => [model.slug, model.name])).toEqual([
      ["openai/gpt-fixture", "GPT fixture"],
    ]);
  }),
);

interface CapturedLog {
  readonly message: unknown;
  readonly annotations: Record<string, unknown>;
}

const runRefresh = (client: HttpClient.HttpClient) => {
  const logs: CapturedLog[] = [];
  const logger = Logger.make(({ fiber, message }) => {
    logs.push({ message, annotations: fiber.getRef(References.CurrentLogAnnotations) });
  });
  return refreshOpenRouterModels("sk-or-fixture").pipe(
    Effect.provideService(HttpClient.HttpClient, client),
    Effect.map((models) => ({ models, logs })),
    Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
  );
};

const respondingWith = (response: () => Response) =>
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, response())),
  );

const expectNoSecrets = (logs: ReadonlyArray<CapturedLog>) => {
  const serialized = JSON.stringify(logs);
  expect(serialized).not.toContain("sk-or-");
  expect(serialized).not.toContain(OPENROUTER_MODELS_URL);
  expect(serialized).not.toContain("Bearer");
};

it.effect("returns the fetched list and logs nothing on a successful refresh", () =>
  Effect.gen(function* () {
    const { models, logs } = yield* runRefresh(
      respondingWith(() => Response.json({ data: [{ id: "openai/gpt-fresh" }] })),
    );
    expect(models.map((model) => model.slug)).toEqual(["openai/gpt-fresh"]);
    expect(logs).toEqual([]);
  }),
);

it.effect("returns no list and logs the failure outcome when the fetch fails", () =>
  Effect.gen(function* () {
    const { models, logs } = yield* runRefresh(
      respondingWith(() => new Response("upstream error", { status: 500 })),
    );
    expect(models).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.annotations).toEqual({
      driver: "codex",
      outcome: "failed",
      durationMs: expect.any(Number),
    });
    expectNoSecrets(logs);
  }),
);

it.effect("returns no list and logs the empty outcome when the catalog is empty", () =>
  Effect.gen(function* () {
    const { models, logs } = yield* runRefresh(
      respondingWith(() => Response.json({ data: [] })),
    );
    expect(models).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.annotations).toMatchObject({ driver: "codex", outcome: "empty" });
    expectNoSecrets(logs);
  }),
);

it.effect("returns no list and logs the timeout outcome when the fetch hangs", () =>
  Effect.gen(function* () {
    const logs: CapturedLog[] = [];
    const logger = Logger.make(({ fiber, message }) => {
      logs.push({ message, annotations: fiber.getRef(References.CurrentLogAnnotations) });
    });
    const hangingClient = HttpClient.make(() => Effect.never);
    const fiber = yield* refreshOpenRouterModels("sk-or-fixture").pipe(
      Effect.provideService(HttpClient.HttpClient, hangingClient),
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      Effect.forkChild,
    );
    yield* TestClock.adjust("15 seconds");
    const models = yield* Fiber.join(fiber);
    expect(models).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.annotations).toMatchObject({ driver: "codex", outcome: "timeout" });
    expectNoSecrets(logs);
  }),
);
