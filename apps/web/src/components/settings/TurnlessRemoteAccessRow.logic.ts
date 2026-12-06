import type { TurnlessRemoteAccessStatus } from "@t3tools/contracts";

const IDLE_DESCRIPTION =
  "Sign in on your iPhone with the same account and it reaches this Mac from anywhere. No code to scan.";

export function remoteAccessDescription(status: TurnlessRemoteAccessStatus | null): string {
  if (status === null) return IDLE_DESCRIPTION;
  if (status.state === "running")
    return `${status.url ?? ""} · Sign in on your iPhone with the same account. No code to scan.`;
  // "starting" carries a reason while the Mac waits on something, such as a plan on its account.
  if (status.state === "starting") return status.reason ?? "Setting up this Mac's private address…";
  if (status.state === "failed") return status.reason ?? "Couldn't start.";
  // "off" carries a reason when remote access can't start here, such as no relay configured.
  return status.reason ?? IDLE_DESCRIPTION;
}
