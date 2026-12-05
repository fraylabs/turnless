import { describe, expect, it } from "@effect/vitest";

import { createFirstRunDiagnostic } from "./firstRunDiagnostics";

describe("first-run diagnostics", () => {
  it("reports only sanitized startup booleans and status labels", () => {
    const diagnostic = createFirstRunDiagnostic({
      desktopBridgePresent: true,
      primaryBootstrapEntryPresent: true,
      bootstrapTokenPresent: true,
      authGateStatus: "authenticated",
      settingsHydrated: true,
      allShellsBootstrapped: true,
      primaryShellLive: true,
      welcomeReceived: false,
      bootstrapStatus: null,
      catalogReady: true,
      serverConfigPresent: true,
      workspaceEvidenceLive: true,
      workspaceProvenanceAuthoritative: false,
      gateDecision: "pending",
      gateTimedOut: true,
    });

    expect(diagnostic).toEqual({
      desktopBridge: "present",
      primaryBootstrapEntry: "present",
      bootstrapToken: "present",
      authGate: "authenticated",
      settings: "ready",
      allShells: "ready",
      primaryShell: "live",
      serverWelcome: "not-received",
      bootstrap: "not-received",
      catalog: "ready",
      serverConfig: "present",
      workspaceEvidence: "live",
      workspaceProvenance: "pending",
      gate: "timed-out",
    });
    expect(JSON.stringify(diagnostic)).not.toMatch(/secret|token-value|errorMessage/i);
  });

  it("preserves an explicit pending bootstrap status without including welcome data", () => {
    const diagnostic = createFirstRunDiagnostic({
      desktopBridgePresent: false,
      primaryBootstrapEntryPresent: false,
      bootstrapTokenPresent: false,
      authGateStatus: "requires-auth",
      settingsHydrated: true,
      allShellsBootstrapped: false,
      primaryShellLive: false,
      welcomeReceived: true,
      bootstrapStatus: "pending",
      catalogReady: false,
      serverConfigPresent: false,
      workspaceEvidenceLive: true,
      workspaceProvenanceAuthoritative: false,
      gateDecision: "pending",
      gateTimedOut: false,
    });

    expect(diagnostic.bootstrap).toBe("pending");
    expect(diagnostic.gate).toBe("pending");
    expect(Object.keys(diagnostic)).not.toContain("bootstrapTokenValue");
  });

  it("does not infer bootstrap completion when the server omits its status", () => {
    const diagnostic = createFirstRunDiagnostic({
      desktopBridgePresent: true,
      primaryBootstrapEntryPresent: true,
      bootstrapTokenPresent: false,
      authGateStatus: "authenticated",
      settingsHydrated: true,
      allShellsBootstrapped: true,
      primaryShellLive: true,
      welcomeReceived: true,
      bootstrapStatus: null,
      catalogReady: true,
      serverConfigPresent: true,
      workspaceEvidenceLive: true,
      workspaceProvenanceAuthoritative: true,
      gateDecision: "app",
      gateTimedOut: false,
    });

    expect(diagnostic.bootstrap).toBe("unknown");
  });
});
