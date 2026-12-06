import { ACCOUNTS_SETTINGS_PATH } from "../settings/settingsSearch";
import { Link } from "@tanstack/react-router";
import { ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { describeCapacityWaitPayload, type HumanProblem } from "@t3tools/shared/humanProblem";
import { ProblemDetails } from "../../turnless/human/ProblemDetails";
import type { Thread } from "../../types";
import { Button } from "../ui/button";

const payloadOf = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** The held turn's wait, said plainly, with what blocks it behind Details. */
export function subscriptionWait(
  thread: Pick<Thread, "activities" | "messages" | "session" | "latestTurn">,
): HumanProblem | null {
  if (
    thread.session?.activeTurnId ||
    ["running", "starting", "stopped"].includes(thread.session?.status ?? "")
  )
    return null;
  const requestId = thread.messages.findLast((message) => message.role === "user")?.id;
  const wait = thread.activities.findLast((activity) => {
    if (activity.kind !== "provider.capacity.waiting") return false;
    const payload = payloadOf(activity.payload);
    return (
      (requestId !== undefined && payload.requestId === requestId) ||
      (thread.latestTurn?.state === "error" && payload.failedTurnId === thread.latestTurn.turnId)
    );
  });
  if (!wait) return null;
  const payload = payloadOf(wait.payload);
  if (
    thread.activities.some((activity) => {
      const claim = payloadOf(activity.payload);
      return (
        activity.kind === "provider.capacity.claimed" &&
        payload.eventId !== undefined &&
        claim.eventId === payload.eventId
      );
    })
  )
    return null;
  return describeCapacityWaitPayload(wait.payload);
}

export function subscriptionWaitProviderInstanceId(
  thread: Pick<Thread, "activities" | "messages" | "session" | "latestTurn">,
): ProviderInstanceId | null {
  if (
    thread.session?.activeTurnId ||
    ["running", "starting", "stopped"].includes(thread.session?.status ?? "")
  )
    return null;
  const requestId = thread.messages.findLast((message) => message.role === "user")?.id;
  const wait = thread.activities.findLast((activity) => {
    if (activity.kind !== "provider.capacity.waiting") return false;
    const payload = payloadOf(activity.payload);
    return (
      (requestId !== undefined && payload.requestId === requestId) ||
      (thread.latestTurn?.state === "error" && payload.failedTurnId === thread.latestTurn.turnId)
    );
  });
  if (!wait) return null;
  const payload = payloadOf(wait.payload);
  if (
    payload.blocker === null ||
    typeof payload.blocker !== "object" ||
    (payload.blocker as Record<string, unknown>).kind !== "signed-out"
  )
    return null;
  const instanceId = (payload.blocker as Record<string, unknown>).providerInstanceId;
  if (typeof instanceId !== "string") return null;
  try {
    return ProviderInstanceId.make(instanceId);
  } catch {
    return null;
  }
}

export function SubscriptionWaitBanner({
  thread,
  providers = [],
  onSignIn,
}: {
  thread: Thread;
  providers?: readonly ServerProvider[];
  onSignIn?: (instanceId: ProviderInstanceId) => void;
}) {
  const wait = subscriptionWait(thread);
  const instanceId = subscriptionWaitProviderInstanceId(thread);
  const provider = instanceId ? providers.find((item) => item.instanceId === instanceId) : null;
  const accountName = provider?.displayName?.trim() || provider?.auth.email || "Claude account";
  return wait ? (
    <div
      role="status"
      className="pointer-events-auto mx-auto mt-3 flex max-w-[min(48rem,calc(100%-2rem))] flex-col gap-1 rounded-lg border border-border bg-background/95 px-4 py-3 text-sm shadow-sm"
    >
      <p>
        {wait.sentence}
        {wait.action === "open-accounts" && instanceId && onSignIn ? (
          <Button
            className="ms-1.5 h-auto px-0 text-sm"
            onClick={() => onSignIn(instanceId)}
            size="xs"
            variant="link"
          >
            Sign in to {accountName}
          </Button>
        ) : wait.action === "open-accounts" ? (
          <Link to={ACCOUNTS_SETTINGS_PATH} className="ms-1.5 underline">
            Open accounts
          </Link>
        ) : null}
      </p>
      <ProblemDetails raw={wait.raw} />
    </div>
  ) : null;
}
