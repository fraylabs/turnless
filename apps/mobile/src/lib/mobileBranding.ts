export type MobileStageLabel = "Alpha" | "Dev" | "Nightly";

export function resolveMobileLinkPrefixes(baseUrl: string, turnlessBuild: unknown): string[] {
  return turnlessBuild === true
    ? [baseUrl, "turnless://"]
    : [baseUrl, "t3code://", "t3code-dev://", "t3code-preview://"];
}

export function resolveMobileStageLabel(appVariant: unknown): MobileStageLabel {
  if (appVariant === "development") return "Dev";
  if (appVariant === "preview") return "Nightly";
  return "Alpha";
}
