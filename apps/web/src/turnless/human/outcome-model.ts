import type {
  HumanOutcome,
  OutcomePorts,
  OutcomeReadState,
  OutcomeSnapshot,
} from "./outcome-ports";

const scopeKey = (value: { environmentId: string; projectId: string }) =>
  JSON.stringify([value.environmentId, value.projectId]);
const text = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;
const date = (value: unknown): value is string => {
  if (!text(value)) return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(
    value,
  );
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const month = Number(match[2]);
  const day = Number(match[3]);
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= new Date(Date.UTC(Number(match[1]), month, 0)).getUTCDate()
  );
};
export function safeEvidenceUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
    );
  } catch {
    return false;
  }
}
export function validateOutcomeSnapshot(snapshot: OutcomeSnapshot): boolean {
  try {
    if (
      !date(snapshot.capturedAt) ||
      !["current", "stale"].includes(snapshot.freshness) ||
      !Array.isArray(snapshot.projects) ||
      !Array.isArray(snapshot.outcomes) ||
      !date(snapshot.coverage.from) ||
      !date(snapshot.coverage.to) ||
      Date.parse(snapshot.coverage.from) >= Date.parse(snapshot.coverage.to) ||
      typeof snapshot.coverage.complete !== "boolean"
    )
      return false;
    const projects = new Set<string>();
    for (const project of snapshot.projects) {
      if (
        !text(project.environmentId) ||
        !text(project.projectId) ||
        !text(project.name) ||
        projects.has(scopeKey(project))
      )
        return false;
      projects.add(scopeKey(project));
    }
    const identities = new Set<string>();
    for (const outcome of snapshot.outcomes) {
      const key = JSON.stringify([outcome.environmentId, outcome.projectId, outcome.id]);
      if (
        !projects.has(scopeKey(outcome)) ||
        identities.has(key) ||
        !text(outcome.id) ||
        !text(outcome.title) ||
        // A task can finish without a recorded result; that's shown, never an error.
        (outcome.result !== null && typeof outcome.result !== "string") ||
        !text(outcome.owner) ||
        !["done", "failed", "cancelled"].includes(outcome.state) ||
        !date(outcome.completedAt) ||
        Date.parse(outcome.completedAt) < Date.parse(snapshot.coverage.from) ||
        Date.parse(outcome.completedAt) >= Date.parse(snapshot.coverage.to) ||
        Date.parse(outcome.completedAt) > Date.parse(snapshot.capturedAt) ||
        !Array.isArray(outcome.evidence) ||
        new Set(
          outcome.evidence.map((entry: HumanOutcome["evidence"][number]) =>
            JSON.stringify([entry.url, entry.label]),
          ),
        ).size !== outcome.evidence.length ||
        outcome.evidence.some(
          (entry: HumanOutcome["evidence"][number]) =>
            !text(entry.label) || !text(entry.url) || !safeEvidenceUrl(entry.url),
        )
      )
        return false;
      if (
        outcome.verification !== null &&
        (!text(outcome.verification.by) ||
          !text(outcome.verification.summary) ||
          !date(outcome.verification.at) ||
          Date.parse(outcome.verification.at) > Date.parse(snapshot.capturedAt))
      )
        return false;
      identities.add(key);
    }
    return true;
  } catch {
    return false;
  }
}
export async function readOutcomeState(
  ports: OutcomePorts,
  signal: AbortSignal,
  previous?: OutcomeSnapshot,
): Promise<OutcomeReadState> {
  try {
    const snapshot = await ports.read(signal);
    if (!validateOutcomeSnapshot(snapshot)) throw new Error("Invalid outcome update");
    return { status: "ready", snapshot };
  } catch {
    return {
      status: "unavailable",
      reason: "Couldn’t read outcomes. Try Refresh to reconnect.",
      ...(previous ? { previous } : {}),
    };
  }
}
/** Stable ISO local-date key; Intl validates the explicit viewer timezone. */
export function outcomeDay(timestamp: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(timestamp);
  const part = (type: string) => parts.find((entry) => entry.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}
/** Search actual local boundaries, including 23/25-hour daylight-saving days. */
export function outcomeDayBounds(now: number, timeZone: string): { from: number; to: number } {
  const key = outcomeDay(now, timeZone);
  const boundary = (after: boolean) => {
    let low = now - 36 * 60 * 60 * 1000;
    let high = now + 36 * 60 * 60 * 1000;
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      const day = outcomeDay(middle, timeZone);
      if (after ? day <= key : day < key) low = middle;
      else high = middle;
    }
    return high;
  };
  return { from: boundary(false), to: boundary(true) };
}
export interface OutcomeDigest {
  readonly day: string;
  readonly complete: boolean;
  readonly finished: number;
  readonly failed: number;
  readonly cancelled: number;
  readonly verified: number;
}
export function outcomeDigest(
  snapshot: OutcomeSnapshot,
  now: number,
  timeZone: string,
): OutcomeDigest {
  const { from, to } = outcomeDayBounds(now, timeZone);
  const outcomes = snapshot.outcomes.filter(
    (entry) => Date.parse(entry.completedAt) >= from && Date.parse(entry.completedAt) < to,
  );
  // The authoritative snapshot only describes results through its capture time.
  const through = Math.min(to, now, Date.parse(snapshot.capturedAt));
  return {
    day: outcomeDay(now, timeZone),
    complete:
      snapshot.coverage.complete &&
      Date.parse(snapshot.coverage.from) <= from &&
      Date.parse(snapshot.coverage.to) >= through &&
      through >= from,
    finished: outcomes.filter((entry) => entry.state === "done").length,
    failed: outcomes.filter((entry) => entry.state === "failed").length,
    cancelled: outcomes.filter((entry) => entry.state === "cancelled").length,
    // Verified means finished work someone checked; a checked failure is still a failure.
    verified: outcomes.filter((entry) => entry.state === "done" && entry.verification !== null)
      .length,
  };
}
export function sortedOutcomes(outcomes: ReadonlyArray<HumanOutcome>): HumanOutcome[] {
  return [...outcomes].sort(
    (a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt) || a.id.localeCompare(b.id),
  );
}

export interface OutcomeDayGroup {
  readonly day: string;
  readonly projects: ReadonlyArray<{
    readonly scope: { readonly environmentId: string; readonly projectId: string };
    readonly outcomes: ReadonlyArray<HumanOutcome>;
  }>;
}
/** Reverse chronological days, with each project's results kept together. */
export function groupedOutcomes(
  outcomes: ReadonlyArray<HumanOutcome>,
  timeZone: string,
): OutcomeDayGroup[] {
  const days = new Map<
    string,
    Map<string, { scope: { environmentId: string; projectId: string }; outcomes: HumanOutcome[] }>
  >();
  for (const outcome of sortedOutcomes(outcomes)) {
    const day = outcomeDay(Date.parse(outcome.completedAt), timeZone);
    let projects = days.get(day);
    if (!projects) {
      projects = new Map();
      days.set(day, projects);
    }
    const key = scopeKey(outcome);
    let project = projects.get(key);
    if (!project) {
      project = {
        scope: { environmentId: outcome.environmentId, projectId: outcome.projectId },
        outcomes: [],
      };
      projects.set(key, project);
    }
    project.outcomes.push(outcome);
  }
  return [...days].map(([day, projects]) => ({ day, projects: [...projects.values()] }));
}
