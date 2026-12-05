import type { InitialServerAuthGateStatus } from "../environments/primary/auth";

export interface FirstRunDiagnosticInput {
  readonly desktopBridgePresent: boolean;
  readonly primaryBootstrapEntryPresent: boolean;
  readonly bootstrapTokenPresent: boolean;
  readonly authGateStatus: InitialServerAuthGateStatus;
  readonly settingsHydrated: boolean;
  readonly allShellsBootstrapped: boolean;
  readonly primaryShellLive: boolean;
  readonly welcomeReceived: boolean;
  readonly bootstrapStatus: "pending" | "complete" | null;
  readonly catalogReady: boolean;
  readonly serverConfigPresent: boolean;
  readonly workspaceEvidenceLive: boolean;
  readonly workspaceProvenanceAuthoritative: boolean;
  readonly gateDecision: "pending" | "app" | "wizard";
  readonly gateTimedOut: boolean;
}

export interface FirstRunDiagnostic {
  readonly desktopBridge: "present" | "absent";
  readonly primaryBootstrapEntry: "present" | "absent";
  readonly bootstrapToken: "present" | "absent";
  readonly authGate: InitialServerAuthGateStatus;
  readonly settings: "ready" | "pending";
  readonly allShells: "ready" | "pending";
  readonly primaryShell: "live" | "not-live";
  readonly serverWelcome: "received" | "not-received";
  readonly bootstrap: "complete" | "pending" | "unknown" | "not-received";
  readonly catalog: "ready" | "pending";
  readonly serverConfig: "present" | "absent";
  readonly workspaceEvidence: "live" | "not-live";
  readonly workspaceProvenance: "authoritative" | "pending";
  readonly gate: "pending" | "timed-out" | "app" | "wizard";
}

/** Maps startup state to labels only; this object cannot carry tokens or error text. */
export function createFirstRunDiagnostic(input: FirstRunDiagnosticInput): FirstRunDiagnostic {
  return {
    desktopBridge: input.desktopBridgePresent ? "present" : "absent",
    primaryBootstrapEntry: input.primaryBootstrapEntryPresent ? "present" : "absent",
    bootstrapToken: input.bootstrapTokenPresent ? "present" : "absent",
    authGate: input.authGateStatus,
    settings: input.settingsHydrated ? "ready" : "pending",
    allShells: input.allShellsBootstrapped ? "ready" : "pending",
    primaryShell: input.primaryShellLive ? "live" : "not-live",
    serverWelcome: input.welcomeReceived ? "received" : "not-received",
    bootstrap: !input.welcomeReceived ? "not-received" : (input.bootstrapStatus ?? "unknown"),
    catalog: input.catalogReady ? "ready" : "pending",
    serverConfig: input.serverConfigPresent ? "present" : "absent",
    workspaceEvidence: input.workspaceEvidenceLive ? "live" : "not-live",
    workspaceProvenance: input.workspaceProvenanceAuthoritative ? "authoritative" : "pending",
    gate: input.gateTimedOut ? "timed-out" : input.gateDecision,
  };
}
