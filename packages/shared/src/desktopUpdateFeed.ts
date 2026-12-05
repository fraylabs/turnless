import type { DesktopUpdateChannel } from "@t3tools/contracts";

export function turnlessUpdateFeed(channel: DesktopUpdateChannel, baseUrl: string) {
  if (!baseUrl.trim()) throw new Error("An update feed endpoint must be explicitly configured.");
  return {
    provider: "generic" as const,
    url: `${baseUrl.replace(/\/$/, "")}/${channel === "nightly" ? "beta" : "stable"}`,
    channel: "latest",
    useMultipleRangeRequest: false,
  };
}
