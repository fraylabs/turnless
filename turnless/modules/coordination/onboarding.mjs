// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// The welcome a new agent gets from its seat: who it is, the outcome it owns,
// who it reports to, who else is here and where to learn how to coordinate.
// Context, not rules; owners keep what matters in their own notes.

import { workspaceDirName } from "../workspace-dir.mjs";

export const SEAT_KINDS = ["owner", "service", "worker"];
export const SEAT_LIMITS = { title: 200, outcome: 2000, reportsTo: 500, context: 4000, body: 8000 };
const BRIEF_TITLE_MAX = 200;
const BRIEF_BODY_MAX = 16_000;
const TEAM_SHOWN = 40;

const text = (value, max) =>
  typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= max;
const clip = (value, max = 80) => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/**
 * Refuses a malformed seat before anything is created. With `briefFinal` the
 * brief is sent as given instead of being appended to a composed welcome.
 */
export function validateSeat(seat, role, brief, briefFinal = false) {
  if (seat === undefined || seat === null) return;
  if (typeof seat !== "object" || Array.isArray(seat)) throw Error("Agent seat must be an object");
  const allowed = new Set(["title", "kind", "outcome", "reportsTo", "context"]);
  if (Object.keys(seat).some((key) => !allowed.has(key)))
    throw Error("Agent seat accepts only title, kind, outcome, reportsTo and context");
  // A title is accepted from older callers and ignored: the thread title is the name.
  if (seat.title !== undefined && !text(seat.title, SEAT_LIMITS.title))
    throw Error("Agent seat title must be text if given; the agent's name is its title");
  if (!SEAT_KINDS.includes(seat.kind))
    throw Error("Agent seat kind must be owner, service or worker");
  if (!text(seat.outcome, SEAT_LIMITS.outcome))
    throw Error(`Agent seat outcome required (at most ${SEAT_LIMITS.outcome} characters)`);
  if (seat.reportsTo !== undefined && !text(seat.reportsTo, SEAT_LIMITS.reportsTo))
    throw Error(`Agent seat reportsTo must be text (at most ${SEAT_LIMITS.reportsTo} characters)`);
  if (seat.context !== undefined && !text(seat.context, SEAT_LIMITS.context))
    throw Error(`Agent seat context must be text (at most ${SEAT_LIMITS.context} characters)`);
  if (role !== null && role !== seat.kind)
    throw Error("Agent seat: the roster role is the seat kind; send role null or the same kind");
  if (brief && !briefFinal && brief.body.length > SEAT_LIMITS.body)
    throw Error(
      `Agent seat: a hand-written brief body is added to the welcome and may be at most ${SEAT_LIMITS.body} characters`,
    );
}

const KIND_LINE = {
  owner: "an owner: this outcome is yours, and so are the decisions about how to reach it",
  service: "a service: you do your specialty for the owners who need it",
  worker: "a worker: a focused piece of work for the owner who briefed you",
};

function reportingLine(seat, reportsTo, members, hirer) {
  if (seat.reportsTo) return `You report to ${seat.reportsTo}.`;
  if (reportsTo === "owner") return "You report to the owner, the person who runs this workspace.";
  const manager = reportsTo && members.find((m) => m.id === reportsTo);
  if (manager) return `You report to ${manager.title} (ID ${manager.id}).`;
  return hirer ? `${hirer.title} (ID ${hirer.id}) added you to the team.` : null;
}

function memberLine(member) {
  // A member with daily usage but no seat has a seat object without kind or outcome.
  const seat = member.seat?.kind ? member.seat : null;
  const what = seat
    ? `${seat.kind}, ${clip(seat.outcome)}`
    : member.role
      ? clip(member.role)
      : "no role set";
  return `- ${clip(member.title)}: ${what}. ID ${member.id}`;
}

/**
 * The brief for a new agent hired into `seat`. `members` is the current roster
 * (with seats); the new agent itself and archived members are left out.
 * `company` is the company basics; when set it opens the brief as "How we work here".
 */
export function composeSeatBrief({
  seat,
  title,
  agentId,
  reportsTo,
  members,
  hirerId,
  brief,
  company,
}) {
  const current = members.filter((m) => m.id !== agentId && m.lifecycle !== "archived");
  const hirer = current.find((m) => m.id === hirerId);
  const head = [
    `Welcome to the team. You're ${title}. You're ${KIND_LINE[seat.kind]}.`,
    `Your outcome: ${seat.outcome}`,
    reportingLine(seat, reportsTo, current, hirer),
    company?.trim() ? `How we work here:\n${company.trim()}` : null,
    seat.context ? `Some context from whoever hired you:\n${seat.context}` : null,
  ].filter(Boolean);
  const dir = workspaceDirName();
  const tail = [
    'To coordinate, use the turnless tool. Call it once with {"request":{"command":"help"}} to see how tasks, messages and the team work.',
    `Where your work lives: write only inside your project's workspace (repos and ${dir}/work). For temporary files use your scratch folder, ${dir}/tmp/<your thread ID>, which is also $TMPDIR; never /tmp or your home folder. Writes elsewhere are refused; if you truly need another folder, ask whoever hired you, or a company administrator.`,
    seat.kind === "owner"
      ? "Keep durable notes with notes.write about what matters for your outcome. Turnless shows them to you at the start of every task, so they outlast this conversation."
      : null,
    brief?.body ?? null,
  ].filter(Boolean);
  const compose = (shown) => {
    const lines = current.slice(0, shown).map(memberLine);
    if (current.length > shown)
      lines.push(`- and ${current.length - shown} more; see roster.list for everyone.`);
    const team = current.length
      ? `Who's on the team right now:\n${lines.join("\n")}`
      : "You're the first one here; roster.list will show teammates as they join.";
    return [...head, team, ...tail].join("\n\n").trim();
  };
  let shown = Math.min(current.length, TEAM_SHOWN);
  let body = compose(shown);
  while (body.length > BRIEF_BODY_MAX && shown > 0) body = compose(--shown);
  if (body.length > BRIEF_BODY_MAX) throw Error("Agent brief composed from the seat is too long");
  const heading = brief?.title ?? `Welcome, ${title}`;
  return { title: clip(heading, BRIEF_TITLE_MAX), body };
}

export const ONBOARDING_TITLE = "Onboarding";
export const ONBOARDING_ASK = "Dispose this with one line: your next move under these rules.";
// A seat that was never active, or whose last active time is not on record, reads this far back.
export const ONBOARDING_LOOKBACK_DAYS = 14;

/**
 * The first task a seat gets whenever it becomes active: the company basics in
 * full, its own seat, every current decision since `since`, and one ask.
 * `sinceNote` says where `since` came from. Oldest decisions are left out first
 * if the body would be too long; decision.list shows them all.
 */
export function composeOnboarding({
  company,
  title,
  kind,
  outcome,
  reportsTo,
  decisions,
  since,
  sinceNote,
}) {
  const seat = [
    `You're ${title}.`,
    kind ? `Kind: ${kind}.` : "Kind: not set.",
    `Outcome: ${outcome ?? "not set"}`,
    `You report to ${reportsTo ?? "no one on record"}.`,
  ].join("\n");
  const compose = (shown) => {
    const kept = decisions.slice(decisions.length - shown);
    const lines = kept.map(
      (d) => `- ${d.id} ${String(d.decidedAt).slice(0, 10)} ${d.decidedBy}: ${d.text}`,
    );
    if (shown < decisions.length)
      lines.unshift(
        `- ${decisions.length - shown} earlier ones are left out here; see decision.list.`,
      );
    const head = `Current decisions since ${since.slice(0, 10)} (${sinceNote}):`;
    return [
      company?.trim()
        ? `Company basics:\n\n${company.trim()}`
        : "Company basics: none written yet.",
      `Your seat:\n${seat}`,
      decisions.length ? `${head}\n${lines.join("\n")}` : `${head}\nnone.`,
      ONBOARDING_ASK,
    ].join("\n\n");
  };
  let shown = decisions.length;
  let body = compose(shown);
  while (body.length > BRIEF_BODY_MAX && shown > 0) body = compose(--shown);
  if (body.length > BRIEF_BODY_MAX)
    throw Error("Onboarding: the company basics are too long for one task");
  return { title: ONBOARDING_TITLE, body };
}
