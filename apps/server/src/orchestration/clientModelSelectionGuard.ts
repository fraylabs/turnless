import type {
  ClientOrchestrationCommand,
  ModelSelection,
  OrchestrationCommand,
  ProviderInstanceId,
} from "@t3tools/contracts";

type ClientTurnStartCommand = Extract<ClientOrchestrationCommand, { type: "thread.turn.start" }>;
type TurnStartCommand = Extract<OrchestrationCommand, { type: "thread.turn.start" }>;

/** Retained for callers that already supply a provider snapshot. */
export interface GuardProvider {
  readonly instanceId: ProviderInstanceId;
  readonly models: ReadonlyArray<{ readonly slug: string }>;
}

export { modelSelectionKey } from "./modelWritePolicy.ts";
import { modelWritePolicy } from "./modelWritePolicy.ts";

/** A send hint, including a picked flag, is never authority to change a saved model. */
export function guardClientTurnStartModelSelection(
  command: ClientTurnStartCommand,
  _providers: ReadonlyArray<GuardProvider> = [],
): ClientTurnStartCommand {
  // Bootstrap must first create the thread with its initial saved selection.
  // Quota recovery has separate server-side source/target compatibility checks.
  if (command.quotaRecovery !== undefined || command.bootstrap !== undefined) return command;
  const { modelSelection: _modelSelection, modelSelectionPicked: _picked, ...rest } = command;
  return rest;
}

/** Also enforce the rule for server/queued paths that do not pass through ws.ts. */
export function guardSavedTurnStartModelSelection(command: TurnStartCommand): TurnStartCommand {
  if (command.quotaRecovery !== undefined || modelWritePolicy("turn", false, "missing") === "save")
    return command;
  const { modelSelection: _modelSelection, ...rest } = command;
  return rest;
}

/** Snapshot taken from the server's saved thread at execution admission. */
export function savedModelForSend(saved: ModelSelection, _hint?: ModelSelection): ModelSelection {
  return saved;
}

/** Recovery targets were separately validated by admission; never rewrite their account. */
export function guardTurnStartEventModelSelection<
  T extends {
    readonly modelSelection?: ModelSelection | undefined;
    readonly quotaRecovery?: unknown;
  },
>(payload: T, saved: ModelSelection): T {
  if (payload.quotaRecovery !== undefined) return payload;
  return { ...payload, modelSelection: savedModelForSend(saved, payload.modelSelection) };
}
