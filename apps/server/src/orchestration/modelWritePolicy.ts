import type { ModelSelection, OrchestrationClientOrigin } from "@t3tools/contracts";

/** Entry paths that can propose a saved selection; queued and run hints have no write authority. */
export type ModelWriter =
  | "create"
  | "bootstrap"
  | "metadata"
  | "settings-sync"
  | "admin"
  | "turn"
  | "queued-turn"
  | "queue-drain"
  | "server-turn"
  | "recovery";
export type ModelWriteGuard = "missing" | "fresh" | "stale";
export type ModelWriteAction = "save" | "keep" | "refuse";

/** Single saved-selection policy. Provider/account permissions remain admission checks. */
export function modelWritePolicy(
  writer: ModelWriter,
  mobile: boolean,
  guard: ModelWriteGuard,
): ModelWriteAction {
  switch (writer) {
    case "create":
    case "bootstrap":
      return "save"; // No previous selection exists; create rejects an existing thread.
    case "turn":
    case "queued-turn":
    case "queue-drain":
    case "server-turn":
      return "keep";
    case "admin":
    case "recovery":
      return guard === "fresh" ? "save" : "refuse";
    case "metadata":
    case "settings-sync":
      return guard === "missing"
        ? mobile
          ? "keep"
          : "save"
        : guard === "fresh"
          ? "save"
          : "refuse";
  }
}

/** Canonical complete selection: account, model, and option values independent of order. */
export const modelSelectionKey = (selection: ModelSelection): string =>
  JSON.stringify({
    instanceId: selection.instanceId,
    model: selection.model,
    options: [...(selection.options ?? [])]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(({ id, value }) => ({ id, value })),
  });

export function modelWriteRequest(input: {
  writer: ModelWriter;
  current?: ModelSelection;
  proposed?: ModelSelection;
  expected?: ModelSelection;
  origin?: OrchestrationClientOrigin;
}): { action: ModelWriteAction; selection?: ModelSelection } {
  if (input.proposed === undefined) return { action: "keep" };
  const guard: ModelWriteGuard =
    input.expected === undefined
      ? "missing"
      : input.current !== undefined &&
          modelSelectionKey(input.current) === modelSelectionKey(input.expected)
        ? "fresh"
        : "stale";
  const action = modelWritePolicy(input.writer, input.origin?.surface === "mobile", guard);
  return action === "save" ? { action, selection: input.proposed } : { action };
}

export function modelWriteNotice(
  writer: ModelWriter,
  action: ModelWriteAction,
  changed: boolean,
): boolean {
  return (writer === "metadata" || writer === "settings-sync") && action === "keep" && changed;
}
