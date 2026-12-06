// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { TurnlessRemoteAccessStatus } from "@t3tools/contracts";

import type { ConnectorState } from "./relayConnector.ts";

type RemoteState = Omit<TurnlessRemoteAccessStatus, "linkedPhoneIds">;

export const PLAN_NEEDED =
  "Reaching this Mac from anywhere needs Turnless Mobile on your account. Get it in Turnless on your iPhone and this Mac connects by itself.";
export const PLAN_NEEDED_SIGNED_OUT =
  "Reaching this Mac from anywhere needs Turnless Mobile. Sign in on this Mac with the account that has it.";
export const RECONNECTING = "Reconnecting to the configured relay…";

export const planNeededReason = (signedIn: boolean): string =>
  signedIn ? PLAN_NEEDED : PLAN_NEEDED_SIGNED_OUT;

/**
 * What the Mac says about reaching it from anywhere, given the stored state and the live
 * connector. A Mac the relay won't carry until its account has a plan stays "starting" with
 * the reason, since it connects by itself once the plan is there.
 */
export function liveRemoteState(input: {
  readonly current: RemoteState;
  readonly connector: ConnectorState | null;
  /** The relay's last word: it gives this Mac an address but won't carry it without a plan. */
  readonly planNeeded: boolean;
  readonly signedIn: boolean;
}): RemoteState {
  const { current, connector } = input;
  if (!current.enabled || current.state !== "running" || connector === null) return current;
  if (connector.state === "connected") return current;
  return {
    ...current,
    state: "starting",
    reason: input.planNeeded ? planNeededReason(input.signedIn) : RECONNECTING,
  };
}
