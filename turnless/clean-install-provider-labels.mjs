// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Agent names and installed CLI names intentionally differ for Claude.
export function cleanInstallProviderLabels(provider) {
  if (!["Claude", "Codex"].includes(provider)) throw Error("Choose Claude or Codex.");
  const cli = provider === "Claude" ? "Claude Code" : "Codex";
  return { agent: provider, cli, install: `Install ${cli}` };
}
