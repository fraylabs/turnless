// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
import type { RosterPrincipal, Seat } from "./roster.mjs";

export interface AgentSelection {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: readonly { readonly id: string; readonly value: string | boolean }[];
}
export interface AgentCreateInput {
  readonly key: string;
  readonly title: string;
  readonly projectId: string;
  readonly modelSelection: AgentSelection;
  readonly role: string | null;
  readonly reportsTo: string | null;
  readonly brief?: { readonly title: string; readonly body: string } | null;
  /** When present, Turnless composes the welcome brief and records the seat. */
  readonly seat?: Seat;
  /** Archived automatically once its brief task is done. Requires a brief or a seat. */
  readonly ephemeral?: true;
  /** With a seat: send `brief` exactly as given and store it, instead of composing a welcome. */
  readonly briefFinal?: true;
}
export interface AgentBriefContext {
  /** Company basics; a composed seat welcome opens with them. */
  readonly company?: string;
}
export interface AgentArchiveInput {
  readonly successor?: string;
  readonly key: string;
  readonly threadId: string;
  /** Omitted: the archive takes the member at its current roster version. */
  readonly expectedVersion?: number;
}
/** The native ID of the roster member named by ID, thread title or alias. */
export function resolveArchiveMember(
  store: BoardStore,
  principal: RosterPrincipal,
  name: string,
  options?: { readonly activeOnly?: boolean },
): string;
export interface AgentView {
  readonly id: string;
  readonly title: string;
  readonly projectId: string;
  readonly modelSelection: {
    instanceId: string;
    model: string;
    options: { id: string; value: string | boolean }[];
  };
  readonly role: string | null;
  readonly reportsTo: string | null;
  readonly lifecycle: "active" | "archived";
  readonly version: number;
  readonly aliases: string[];
  readonly seat?: { readonly kind: Seat["kind"]; readonly outcome: string };
}
export interface AgentOperation {
  readonly kind: "create" | "archive" | "unarchive";
  readonly key: string;
  readonly digest: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly commandId: string;
  readonly runtimeMode: string | null;
  readonly createdAt: string;
  readonly stage:
    | "recorded"
    | "created"
    | "ready"
    | "briefed"
    | "brief-refused"
    | "roster-archived"
    | "archived"
    | "unarchived";
  readonly sequence: number | null;
  readonly briefTaskId: string | null;
  readonly result: unknown;
}
export function agentOperationIds(
  kind: "create" | "archive" | "unarchive",
  actor: string,
  key: string,
): {
  threadId: string;
  commandId: string;
  briefId: string;
  briefKey: string;
  onboardingId: string;
  onboardingKey: string;
  rosterKey: string;
};
export function sameSelection(left: unknown, right: unknown): boolean;
export function peekAgentCreate(
  store: BoardStore,
  principal: RosterPrincipal,
  input: AgentCreateInput,
): AgentOperation | null;
export function previewAgentCreate(
  store: BoardStore,
  principal: RosterPrincipal,
  input: AgentCreateInput,
  context?: AgentBriefContext,
): { preview: true; brief: { title: string; body: string } | null };
export function recordAgentCreate(
  store: BoardStore,
  principal: RosterPrincipal,
  input: AgentCreateInput,
): AgentOperation;
export function advanceAgentOperation(
  store: BoardStore,
  principal: RosterPrincipal,
  key: string,
  stage: AgentOperation["stage"],
  patch?: { sequence?: number; briefTaskId?: string; result?: unknown },
): AgentOperation;
export function completeAgentRoster(
  store: BoardStore,
  principal: RosterPrincipal,
  input: AgentCreateInput,
  operation: AgentOperation,
  context?: AgentBriefContext,
): {
  operation: AgentOperation;
  agent: AgentView;
  /** The brief to queue: the stored seat welcome or the hand-written brief. */
  brief: { title: string; body: string } | null;
};
export function recordAgentBrief(
  store: BoardStore,
  principal: RosterPrincipal,
  input: AgentCreateInput,
  agent: AgentView,
  taskId: string,
): AgentOperation;
export function queuedAgentBrief(
  store: BoardStore,
  principal: RosterPrincipal,
  input: AgentCreateInput,
): string | null;
export function recordAgentBriefRefused(
  store: BoardStore,
  principal: RosterPrincipal,
  input: AgentCreateInput,
  agent: AgentView,
  reason: string,
): AgentOperation;
export function assertBriefDeliverable(store: BoardStore, input: AgentCreateInput): void;
export function assertArchivable(
  store: BoardStore,
  thread: unknown,
  archiveIdleState?: RosterPrincipal["archiveIdleState"],
): void;
export function recordAgentArchive(
  store: BoardStore,
  principal: RosterPrincipal,
  input: AgentArchiveInput,
): AgentOperation;
export function archiveAgentRoster(
  store: BoardStore,
  principal: RosterPrincipal,
  input: AgentArchiveInput,
  operation: AgentOperation,
): AgentOperation;
export function prepareAgentArchiveDispatch(
  store: BoardStore,
  principal: RosterPrincipal,
  input: AgentArchiveInput,
  operation: AgentOperation,
): { archived: boolean };
export function finishAgentArchive(
  store: BoardStore,
  principal: RosterPrincipal,
  input: AgentArchiveInput,
  operation: AgentOperation,
): AgentOperation;

export type AgentUnarchiveInput = Omit<AgentArchiveInput, "successor">;
export function recordAgentUnarchive(
  store: BoardStore,
  principal: RosterPrincipal,
  input: AgentUnarchiveInput,
): AgentOperation;
export function prepareAgentUnarchiveDispatch(
  store: BoardStore,
  principal: RosterPrincipal,
  input: AgentUnarchiveInput,
  operation: AgentOperation,
): { archived: boolean; archivedAt: string | null };
export function finishAgentUnarchive(
  store: BoardStore,
  principal: RosterPrincipal,
  input: AgentUnarchiveInput,
  operation: AgentOperation,
): AgentOperation;
/** The Onboarding task ID if this keyed create or unarchive already queued one. */
export function queuedOnboarding(
  store: BoardStore,
  principal: RosterPrincipal,
  key: string,
): string | null;
/** The Onboarding task for the seat this keyed create or unarchive made active. */
export function agentOnboarding(
  store: BoardStore,
  principal: RosterPrincipal,
  input: { key: string; company?: string; archivedAt?: string | null },
): {
  id: string;
  key: string;
  title: string;
  body: string;
  owner: string;
  managerId: string | null;
  queued: boolean;
};
