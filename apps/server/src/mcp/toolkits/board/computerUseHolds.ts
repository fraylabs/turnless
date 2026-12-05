// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ServerConfig } from "../../../config.ts";
import { holdsSite, holdsVaultPath, runHolds } from "../../agentRunSeats.ts";
import { readComputerUsePurposeConfig, vaultPathsOf } from "./computerUsePurposeConfig.ts";

export const computerUseTarget = (input: {
  readonly purpose?: string;
  readonly siteId?: string;
  readonly apiKeyId?: string;
}) =>
  input.siteId !== undefined
    ? ({ kind: "site", id: input.siteId } as const)
    : input.apiKeyId !== undefined
      ? ({ kind: "apiKey", id: input.apiKeyId } as const)
      : input.purpose === "apple-asc"
        ? ({ kind: "apple", id: "apple-asc" } as const)
        : input.purpose === "stripe-dashboard"
          ? ({ kind: "stripe", id: "stripe-dashboard" } as const)
          : undefined;

/** Starts and receipt-backed steps apply the same holds before acting. */
export const refusedComputerUseTarget = Effect.fn("Turnless.computerUseHolds")(function* (
  runThreadId: string | undefined,
  target: ReturnType<typeof computerUseTarget>,
) {
  const holds = runHolds(runThreadId);
  if (holds === undefined || target === undefined) return undefined;
  if (!holdsSite(holds, target.id))
    return `This agent run doesn't hold "${target.id}" (agent.run holds.sites); nothing was done.`;
  if (holds.vaultPaths === undefined) return undefined;

  const server = yield* Effect.serviceOption(ServerConfig);
  const config = Option.isSome(server)
    ? readComputerUsePurposeConfig(server.value.stateDir).config
    : undefined;
  const entry =
    target.kind === "site"
      ? config?.sites?.[target.id]
      : target.kind === "apiKey"
        ? config?.apiKeys?.[target.id]
        : target.kind === "apple"
          ? config?.apple
          : config?.stripe;
  const paths = vaultPathsOf(entry);
  return paths.length > 0 && paths.every((path) => holdsVaultPath(holds, path))
    ? undefined
    : `This agent run doesn't hold every vault item "${target.id}" signs in with (agent.run holds.vaultPaths); nothing was done.`;
});
