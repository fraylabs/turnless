import { INTERNAL_TOOLS_INCLUDED } from "@t3tools/contracts";

export function shouldUseTurnlessWelcome(input: {
  readonly isTurnlessBuild: boolean;
  readonly localAvailable: boolean;
}): boolean {
  return input.isTurnlessBuild && input.localAvailable;
}

/** Company count from the first read, "failed" if the read never landed, or "pending" before it does. */
export type CompanyRead = number | "failed" | "pending";

/**
 * /welcome with a company already present goes to that company's Inbox instead of
 * offering "Start blank" as if this were a new box. `pack` keeps the explicit pack entry.
 */
export function welcomeRedirectTarget(input: {
  readonly companies: CompanyRead;
  readonly pack: boolean;
}): "/inbox" | null {
  return typeof input.companies === "number" && input.companies > 0 && !input.pack
    ? "/inbox"
    : null;
}

/** Phone pairing lives in Settings > Devices & remote access; a signed-in Turnless user has no pairing step. */
export function pairRedirectTarget(input: {
  readonly isTurnlessBuild: boolean;
  readonly internalTools?: boolean;
}): "/settings/connections" | "/" {
  return input.isTurnlessBuild && (input.internalTools ?? INTERNAL_TOOLS_INCLUDED)
    ? "/settings/connections"
    : "/";
}
