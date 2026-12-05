// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
export interface RosterThread {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly modelSelection?: { readonly model: string };
  readonly archivedAt?: string | null;
  readonly deletedAt?: string | null;
}
export interface RosterMember {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly model: string | null;
  readonly role: string | null;
  readonly reportsTo: string | null;
  readonly lifecycle: "active" | "archived";
  readonly aliases: string[];
  readonly version: number;
  /** The member's list group, set with roster.put; absent when ungrouped. */
  readonly group?: string;
  /** Kind and outcome for members hired into a seat; daily usage alone for some without one. */
  readonly seat?: {
    readonly kind?: SeatKind;
    readonly outcome?: string;
    readonly dailyUsage?: unknown;
  };
}
export type SeatKind = "owner" | "service" | "worker";
export interface Seat {
  /** Ignored: the thread title is the name. Accepted from older callers. */
  readonly title?: string;
  readonly kind: SeatKind;
  readonly outcome: string;
  readonly reportsTo?: string;
  readonly context?: string;
}
export function installSeatSchema(store: BoardStore): void;
export function putSeat(
  store: BoardStore,
  projectId: string,
  nativeId: string,
  seat: Seat,
  brief: { title: string; body: string } | null,
): { seat: Seat; brief: { title: string; body: string } | null } | null;
export function readSeat(
  store: BoardStore,
  projectId: string,
  nativeId: string,
): { seat: Seat; brief: { title: string; body: string } | null } | null;
export function memberAliases(store: BoardStore, projectId: string, nativeId: string): string[];
/** Reads the members and their seat assignments for one Board project. */
export function readRoster(
  store: BoardStore,
  projectId: string,
  threads: readonly RosterThread[],
  attachedProjectIds?: Iterable<string>,
  includeArchived?: boolean,
): { schemaVersion: 1; projectId: string; attachedProjectIds: string[]; members: RosterMember[] };
export function resolveRosterId(
  store: BoardStore,
  projectId: string,
  id: string,
  threads: readonly RosterThread[],
  attachedProjectIds?: Iterable<string>,
): string;
export interface RosterPrincipal {
  readonly projectId: string;
  readonly nativeThreadId: string;
  readonly rosterThreads: readonly RosterThread[];
  readonly attachedProjectIds?: Iterable<string>;
  /** Deployment-configured administrator native IDs; absent means none. */
  readonly rosterAdministrators?: readonly string[] | ReadonlySet<string>;
  /** Trusted host admission rule; never supplied by a tool request. */
  readonly archiveIdleState?: (thread: RosterThread) => "idle" | "busy" | "unknown" | "archived";
}
export function isRosterAdministrator(principal: Partial<RosterPrincipal>): boolean;
export function requireRosterAdministrator(
  store: BoardStore,
  principal: RosterPrincipal,
): Set<string>;
export const OWNER_ROLE: "owner";
export const WORKER_ROLE: "worker";
export function isRosterOwner(store: BoardStore, principal: RosterPrincipal): boolean;
export function isWorkerRole(role: unknown): boolean;
export function requireHiringAuthority(
  store: BoardStore,
  principal: RosterPrincipal,
): { projects: Set<string>; administrator: boolean };
export function installRosterSchema(store: BoardStore): void;
export function installGroupSchema(store: BoardStore): void;
export function canonical(value: unknown): unknown;
export function installed(store: BoardStore, table: string): boolean;
export function putRoster(
  store: BoardStore,
  principal: RosterPrincipal,
  input: {
    key: string;
    id: string;
    expectedVersion: number;
    role: string | null;
    reportsTo: string | null;
    lifecycle: "active" | "archived";
    aliases: readonly string[];
    seat?: { title?: string; outcome?: string };
    /** The list group; null clears it, absent keeps it. */
    group?: string | null;
  },
  projects?: Set<string>,
): unknown;

/** Add a chat to the team or remove it. */
export function setHumanTeamMembership(
  store: BoardStore,
  threads: readonly RosterThread[],
  input: { mutationId: string; threadId: string; onTeam: boolean; role?: string | null },
): { changed: boolean };

export function migrateAgentOperations(store: BoardStore): void;
