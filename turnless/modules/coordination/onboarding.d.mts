// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { RosterMember, Seat } from "./roster.mjs";

export const SEAT_KINDS: readonly ["owner", "service", "worker"];
export const SEAT_LIMITS: {
  readonly title: number;
  readonly outcome: number;
  readonly reportsTo: number;
  readonly context: number;
  readonly body: number;
};
export function validateSeat(
  seat: Seat | undefined | null,
  role: string | null,
  brief?: { readonly title: string; readonly body: string } | null,
  briefFinal?: boolean,
): void;
export function composeSeatBrief(input: {
  seat: Seat;
  title: string;
  agentId: string;
  reportsTo: string | null;
  members: readonly RosterMember[];
  hirerId?: string;
  brief?: { readonly title: string; readonly body: string } | null;
  /** Company basics; when set they open the brief as "How we work here". */
  company?: string | null;
}): { title: string; body: string };
export const ONBOARDING_TITLE: "Onboarding";
export const ONBOARDING_ASK: string;
export const ONBOARDING_LOOKBACK_DAYS: number;
/** The first task a seat gets whenever it becomes active. */
export function composeOnboarding(input: {
  company: string;
  title: string;
  kind: string | null;
  outcome: string | null;
  reportsTo: string | null;
  decisions: ReadonlyArray<{ id: string; text: string; decidedBy: string; decidedAt: string }>;
  since: string;
  sinceNote: string;
}): { title: string; body: string };
