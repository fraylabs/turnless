import type { TurnlessRemoteAccessStatus } from "@t3tools/contracts";

const IDLE_DESCRIPTION =
  "Lets your paired iPhone reach this Mac away from home, through Turnless's own relay. No Cloudflare account needed.";

export function remoteAccessDescription(status: TurnlessRemoteAccessStatus | null): string {
  if (status === null) return IDLE_DESCRIPTION;
  if (status.state === "running") return `${status.url ?? ""} · Your signed-in iPhone links automatically.`;
  if (status.state === "starting") return "Setting up this Mac's private address…";
  if (status.state === "failed") return status.reason ?? "Couldn't start.";
  // "off" carries a reason when remote access can't start here, such as no relay configured.
  return status.reason ?? IDLE_DESCRIPTION;
}
