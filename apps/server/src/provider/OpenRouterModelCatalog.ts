import type { ServerProviderModel } from "@t3tools/contracts";
import { causeErrorTag } from "@t3tools/shared/observability";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";

export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
export const OPENROUTER_API_KEY_VARIABLE = "OPENROUTER_API_KEY";
export const OPENROUTER_CODEX_DEFAULT_MODEL = "openai/gpt-6.1-sol";
export const OPENROUTER_AUTH_LABEL = "OpenRouter API key";
const OPENROUTER_REFRESH_TIMEOUT = "15 seconds";

export function withOpenRouterDefaultModel(
  models: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> {
  const defaultSlug = models.some((model) => model.slug === OPENROUTER_CODEX_DEFAULT_MODEL)
    ? OPENROUTER_CODEX_DEFAULT_MODEL
    : models.find(
        (model) => !/(embedding|rerank|transcri|tts|image|audio|moderation)/i.test(model.slug),
      )?.slug;
  return models.map((model) =>
    model.slug === defaultSlug && !model.isDefault ? { ...model, isDefault: true } : model,
  );
}

/** Codex reads this from its private per-instance CODEX_HOME; the key stays in the process env. */
export function openRouterCodexConfigToml(): string {
  return [
    `model = "${OPENROUTER_CODEX_DEFAULT_MODEL}"`,
    `model_provider = "openrouter"`,
    "",
    "[model_providers.openrouter]",
    `name = "OpenRouter"`,
    `base_url = "https://openrouter.ai/api/v1"`,
    `wire_api = "responses"`,
    "",
    "[model_providers.openrouter.auth]",
    `command = "sh"`,
    `args = ["-c", "printf '%s' \\\"$${OPENROUTER_API_KEY_VARIABLE}\\\""]`,
    "",
  ].join("\n");
}

export function openRouterApiKeyFromEnvironment(
  environment: ReadonlyArray<{ readonly name: string; readonly value: string }>,
): string | undefined {
  return (
    environment.find((variable) => variable.name === OPENROUTER_API_KEY_VARIABLE)?.value.trim() ||
    undefined
  );
}

export function makeOpenRouterCodexEnvironment(
  inherited: NodeJS.ProcessEnv,
  apiKey: string,
): NodeJS.ProcessEnv {
  return { ...inherited, [OPENROUTER_API_KEY_VARIABLE]: apiKey };
}

/** Decode the public shape returned by OpenRouter without trusting any field. */
export function parseOpenRouterModels(payload: unknown): ReadonlyArray<ServerProviderModel> {
  if (payload === null || typeof payload !== "object") return [];
  const rows = (payload as { data?: unknown }).data;
  if (!Array.isArray(rows)) return [];

  const seen = new Set<string>();
  const models: ServerProviderModel[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const rawId = (row as { id?: unknown }).id;
    if (typeof rawId !== "string" || rawId.trim().length === 0) continue;
    const id = rawId.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    const name = (row as { name?: unknown }).name;
    models.push({
      slug: id,
      name: typeof name === "string" && name.trim().length > 0 ? name.trim() : id,
      isCustom: false,
      capabilities: null,
    });
  }
  return models;
}

/** Fetch models with the user's OpenRouter key; errors are handled by the caller. */
export const fetchOpenRouterModels = (apiKey: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const payload = yield* client
      .get(OPENROUTER_MODELS_URL, {
        headers: { authorization: `Bearer ${apiKey}` },
      })
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
      );
    return parseOpenRouterModels(payload);
  });

export type OpenRouterRefreshOutcome = "ok" | "empty" | "timeout" | "failed";

interface OpenRouterRefreshAttempt {
  readonly outcome: OpenRouterRefreshOutcome;
  readonly models: ReadonlyArray<ServerProviderModel>;
}

/**
 * Refresh the Codex OpenRouter model list. A failed, timed-out or empty
 * refresh returns `[]` and logs its outcome; the provider registry keeps the
 * last good list for that case. Logs carry only the driver, outcome and
 * duration, never the URL, key or headers.
 */
export const refreshOpenRouterModels = Effect.fn("refreshOpenRouterModels")(function* (
  apiKey: string,
) {
  const startedAt = yield* Clock.currentTimeMillis;
  const attempt = yield* fetchOpenRouterModels(apiKey).pipe(
    Effect.timeout(OPENROUTER_REFRESH_TIMEOUT),
    Effect.map(
      (models): OpenRouterRefreshAttempt => ({
        outcome: models.length > 0 ? "ok" : "empty",
        models,
      }),
    ),
    Effect.catchCause(
      (cause): Effect.Effect<OpenRouterRefreshAttempt> =>
        Effect.succeed({
          outcome: causeErrorTag(cause) === "TimeoutError" ? "timeout" : "failed",
          models: [],
        }),
    ),
  );
  if (attempt.outcome !== "ok") {
    const durationMs = (yield* Clock.currentTimeMillis) - startedAt;
    yield* Effect.logWarning("OpenRouter model refresh returned no usable list").pipe(
      Effect.annotateLogs({ driver: "codex", outcome: attempt.outcome, durationMs }),
    );
  }
  return attempt.models;
});
