import type { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import { agentRunWorkflow, currentAgentRun, runHolds } from "./agentRunSeats.ts";

export interface McpProviderSessionConfig {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  readonly toolListHash?: string;
  readonly previewEnabled?: boolean;
  readonly endpoint: string;
  readonly authorizationHeader: string;
  /** Per-thread local ActAs Vault capability for child processes and the host-side computer-use adapter; never an MCP tool result. */
  readonly actasVault?: { readonly url: string; readonly token: string };
  /** For an agent.run thread: the character it acts as (its vault capability is that seat's). */
  readonly seatThreadId?: ThreadId;
  /** Epoch milliseconds when the host issued this credential. */
  readonly issuedAt?: number;
}

/**
 * The vault capability a provider process gets. An agent run that holds a list of
 * vault paths gets none: the broker can't tell the run from its character, so the
 * run reaches the vault only through the server's routes, which check its list.
 */
export const actasVaultProcessEnvironment = (
  config: McpProviderSessionConfig | undefined,
): Record<string, string> =>
  config?.actasVault && runHolds(config.threadId)?.vaultPaths === undefined
    ? { TURNLESS_ACTAS_VAULT_URL: config.actasVault.url, TURNLESS_ACTAS_VAULT_TOKEN: config.actasVault.token }
    : {};

const sessionsByThread = new Map<ThreadId, McpProviderSessionConfig>();
/**
 * Each thread's fill-only vault capability, for the server's card fill alone. Kept
 * apart from the session config so it never reaches a child process, disk or a trace.
 */
const vaultFillByThread = new Map<ThreadId, { readonly url: string; readonly token: string }>();

export function setActAsVaultFill(
  threadId: ThreadId,
  fill: { readonly url: string; readonly token: string } | undefined,
): void {
  if (fill) vaultFillByThread.set(threadId, fill);
  else vaultFillByThread.delete(threadId);
}

/**
 * A live agent.run session acting as this seat, when the seat has none of its own.
 * A workflow run's session is never lent: its capability is the workflow's, not the seat's.
 */
const runSessionFor = (seat: ThreadId): McpProviderSessionConfig | undefined => {
  for (const config of sessionsByThread.values())
    if (config.seatThreadId === seat && agentRunWorkflow(config.threadId) === undefined) return config;
  return undefined;
};

/**
 * The workflow run the current call is made for. A workflow run uses only its own
 * capability (the workflow's access); it never falls back to its character's.
 */
const scopedWorkflowRun = (): ThreadId | undefined => {
  const run = currentAgentRun();
  return run !== undefined && agentRunWorkflow(run) !== undefined ? (run as ThreadId) : undefined;
};

export function readActAsVaultFill(
  threadId: ThreadId,
): { readonly url: string; readonly token: string } | undefined {
  const workflowRun = scopedWorkflowRun();
  if (workflowRun !== undefined) return vaultFillByThread.get(workflowRun);
  const own = vaultFillByThread.get(threadId);
  if (own) return own;
  const run = runSessionFor(threadId);
  return run ? vaultFillByThread.get(run.threadId) : undefined;
}

/**
 * A seat's ActAs vault capability: its own session's, or an agent.run session
 * acting as it (minted for the seat, so it is the same access). Inside a workflow
 * run's call, that run's own capability alone.
 */
export function readSeatActAsVault(
  seat: ThreadId,
): { readonly url: string; readonly token: string } | undefined {
  const workflowRun = scopedWorkflowRun();
  if (workflowRun !== undefined) return sessionsByThread.get(workflowRun)?.actasVault;
  return sessionsByThread.get(seat)?.actasVault ?? runSessionFor(seat)?.actasVault;
}
// Kept apart from the config: proof of a loaded tool is cached per config
// object, and a served tool list must not invalidate it.
const toolListServedAt = new Map<string, number>();
const secretShellBySession = new Map<string, { readonly restriction: string | null }>();

/** Record the restrictions actually supplied by the provider for this MCP session. */
export function setSecretShellRestriction(
  session: McpProviderSessionConfig | undefined,
  restriction: string | null,
): void {
  if (
    session &&
    sessionsByThread.get(session.threadId)?.providerSessionId === session.providerSessionId
  )
    secretShellBySession.set(session.providerSessionId, { restriction });
}

export function secretShellRestriction(
  threadId: ThreadId,
  providerSessionId: string,
): string | null {
  if (sessionsByThread.get(threadId)?.providerSessionId === providerSessionId) {
    const proof = secretShellBySession.get(providerSessionId);
    if (proof) return proof.restriction;
  }
  return "This seat’s sandbox state cannot be verified. Secret hand-over is refused.";
}

export function setMcpProviderSession(config: McpProviderSessionConfig): void {
  const previous = sessionsByThread.get(config.threadId);
  if (previous && previous.providerSessionId !== config.providerSessionId) {
    toolListServedAt.delete(previous.providerSessionId);
    secretShellBySession.delete(previous.providerSessionId);
  }
  sessionsByThread.set(config.threadId, config);
}

export function readMcpProviderSession(threadId: ThreadId): McpProviderSessionConfig | undefined {
  return sessionsByThread.get(threadId);
}

export function clearMcpProviderSession(threadId: ThreadId): void {
  const previous = sessionsByThread.get(threadId);
  if (previous) {
    toolListServedAt.delete(previous.providerSessionId);
    secretShellBySession.delete(previous.providerSessionId);
  }
  sessionsByThread.delete(threadId);
  vaultFillByThread.delete(threadId);
}

export function clearAllMcpProviderSessions(): void {
  sessionsByThread.clear();
  vaultFillByThread.clear();
  toolListServedAt.clear();
  secretShellBySession.clear();
}

/** A real tools/list response acknowledges the schema used by this provider,
 * and shows its client reached the server. */
export function acknowledgeMcpToolList(
  providerSessionId: string,
  toolListHash: string,
  servedAt: number,
): void {
  for (const [threadId, config] of sessionsByThread) {
    if (config.providerSessionId !== providerSessionId) continue;
    toolListServedAt.set(providerSessionId, servedAt);
    if (config.toolListHash !== toolListHash) {
      sessionsByThread.set(threadId, { ...config, toolListHash });
    }
  }
}

/** Epoch milliseconds of the latest tools/list served to this credential. */
export function readMcpToolListServedAt(providerSessionId: string): number | undefined {
  return toolListServedAt.get(providerSessionId);
}
