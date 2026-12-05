import {
  CommandId,
  type ModelSelection,
  type ProviderOptionSelection,
  type ProviderOptionSelections,
  type ProviderInstanceId,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ProjectBoardFailure, type ProjectBoardScope } from "../../ProjectBoardService.ts";
import { OrchestrationEngineService } from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderRegistry } from "../../../provider/Services/ProviderRegistry.ts";
import { isProjectProviderInstanceAllowed } from "../../../orchestration/ProjectProviderPolicy.ts";
import { resourceAccess } from "./resourceAccess.ts";
import { modelSelectionKey } from "../../../orchestration/clientModelSelectionGuard.ts";

type Request =
  | { command: "thread.model.get"; threadId?: ThreadId; instanceId?: ProviderInstanceId }
  | {
      command: "thread.model.set";
      threadId?: ThreadId;
      instanceId?: ProviderInstanceId;
      key: string;
      expectedModelSelection: ModelSelection;
      model: string;
      options?: ProviderOptionSelections;
    };
const fail = (detail: string) => new ProjectBoardFailure({ code: "work_conflict", detail });

/** An enabled, available account the project's account policy allows. */
export const projectMayUse = (
  project: Parameters<typeof isProjectProviderInstanceAllowed>[0],
  provider: ServerProvider,
): boolean =>
  provider.enabled &&
  provider.availability !== "unavailable" &&
  isProjectProviderInstanceAllowed(project, provider.instanceId);

/**
 * Matches an exact model and options against one account's live catalog and
 * option descriptors. Returns the catalog model, or a refusal to show the agent.
 */
export function catalogModel(
  provider: ServerProvider,
  slug: string,
  options: ReadonlyArray<ProviderOptionSelection>,
  /** The Board command that lists this account's catalog, for the refusal to name. */
  catalogCommand: "thread.model.get" | "agent.catalog",
): ServerProvider["models"][number] | string {
  const model = provider.models.find((entry) => entry.slug === slug);
  if (!model) return `Model is not in this account's current catalog. Use ${catalogCommand} first.`;
  const descriptors = model.capabilities?.optionDescriptors ?? [];
  const seen = new Set<string>();
  for (const option of options) {
    const descriptor = descriptors.find((entry) => entry.id === option.id);
    if (
      seen.has(option.id) ||
      !descriptor ||
      (descriptor.type === "boolean"
        ? typeof option.value !== "boolean"
        : !descriptor.options.some((choice) => choice.id === option.value))
    )
      return `Unsupported option '${option.id}' for this model. Read the catalog and supply compatible options explicitly.`;
    seen.add(option.id);
  }
  return model;
}

export const threadModel = Effect.fn("Turnless.threadModel")(function* (
  scope: ProjectBoardScope,
  input: Request,
) {
  const query = yield* ProjectionSnapshotQuery;
  const targetId = input.threadId ?? scope.invokingThreadId;
  const targetOption = yield* query.getThreadShellById(targetId).pipe(
    Effect.mapError(
      (cause) =>
        new ProjectBoardFailure({
          code: "query_failed",
          detail: "Could not read thread model.",
          cause,
        }),
    ),
  );
  const target = Option.getOrUndefined(targetOption);
  if (!target || target.archivedAt !== null)
    return yield* fail("Choose an active thread on the company Board.");
  const { administrator } = yield* resourceAccess(
    scope,
    target.id,
    "thread-model",
    target.projectId,
  );
  const project = yield* query.getProjectShellById(target.projectId).pipe(
    Effect.mapError(
      (cause) =>
        new ProjectBoardFailure({
          code: "query_failed",
          detail: "Could not read project account policy.",
          cause,
        }),
    ),
  );
  if (Option.isNone(project)) return yield* fail("The thread's project is unavailable.");
  const registry = yield* ProviderRegistry;
  const providers = yield* registry.getProviders;
  const usable = (entry: ServerProvider) => projectMayUse(project.value, entry);
  const current = providers.find((entry) => entry.instanceId === target.modelSelection.instanceId);
  const instanceId = input.instanceId ?? target.modelSelection.instanceId;
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  if (input.command === "thread.model.get")
    return {
      threadId: target.id,
      modelSelection: target.modelSelection,
      appliesTo: "next-turn",
      currentAccountUsable: current !== undefined && usable(current),
      // Accounts this thread's project may switch to (administrators only).
      accounts: providers.filter(usable).map((entry) => ({
        instanceId: entry.instanceId,
        driver: entry.driver,
        ...(entry.displayName ? { name: entry.displayName } : {}),
      })),
      ...(provider && usable(provider)
        ? {
            instanceId: provider.instanceId,
            requiresNewThreadForModelChange: provider.requiresNewThreadForModelChange ?? false,
            models: provider.models.map(({ slug, name, capabilities }) => ({
              model: slug,
              name,
              options: capabilities?.optionDescriptors ?? [],
            })),
          }
        : { models: [] }),
    };
  const accountChange = instanceId !== target.modelSelection.instanceId;
  if (accountChange && !administrator)
    return yield* new ProjectBoardFailure({
      code: "permission_denied",
      detail: "Only roster administrators can change a thread's account.",
    });
  if (!isProjectProviderInstanceAllowed(project.value, instanceId))
    return yield* fail(
      accountChange
        ? "That account is not enabled for this thread's project."
        : "The thread's selected account is not enabled for this project. Select an allowed account in the app first.",
    );
  if (!provider || !usable(provider))
    return yield* fail(
      accountChange
        ? "That account is unavailable."
        : "The thread's provider account is unavailable.",
    );
  if (
    (accountChange || input.model !== target.modelSelection.model) &&
    (provider.requiresNewThreadForModelChange ||
      (accountChange && current?.requiresNewThreadForModelChange))
  )
    return yield* fail("This provider requires a new thread to change models.");
  const options = input.options ?? input.expectedModelSelection.options ?? [];
  const model = catalogModel(provider, input.model, options, "thread.model.get");
  if (typeof model === "string") return yield* fail(model);
  const selection: ModelSelection = {
    instanceId: accountChange ? instanceId : input.expectedModelSelection.instanceId,
    model: model.slug,
    ...(options.length ? { options } : {}),
  };
  const key = createHash("sha256")
    .update(`${scope.invokingThreadId.length}:${scope.invokingThreadId}:${input.key}`)
    .digest("hex");
  // Give early feedback; the serialized guard repeats this for account changes.
  if (
    accountChange &&
    modelSelectionKey(input.expectedModelSelection) !== modelSelectionKey(target.modelSelection)
  )
    return yield* fail("Thread model selection changed. Read it again before updating.");
  const engine = yield* OrchestrationEngineService;
  const receipt = yield* engine
    .dispatch({
      type: "thread.meta.update",
      commandId: CommandId.make(`mcp:thread-model:${key}`),
      threadId: target.id,
      modelSelection: selection,
      modelChangeGuard: {
        sourceThreadId: scope.invokingThreadId,
        expectedModelSelection: input.expectedModelSelection,
      },
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new ProjectBoardFailure({
            code: "work_conflict",
            detail:
              "Model update was not confirmed. Read the thread again; reuse the same key only for the identical request.",
            cause,
          }),
      ),
    );
  return {
    threadId: target.id,
    modelSelection: selection,
    appliesTo: "next-turn",
    sequence: receipt.sequence,
  };
});
