// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { TurnlessMemoryDecision, TurnlessMemorySearchResult } from "@t3tools/contracts";

/**
 * The company's rules are today's decisions (the "You decided" records), under a new name. Same
 * records and the same wording of who decided; the newest first, replaced ones behind a switch.
 */
export function decisionByline(decision: TurnlessMemoryDecision): string {
  if (decision.byHuman) return decision.viaName ? `${decision.viaName}, for you` : "You decided";
  return `${decision.decidedBy} decided`;
}

export function visibleDecisions(
  decisions: ReadonlyArray<TurnlessMemoryDecision>,
  showReplaced: boolean,
  filter: string,
): TurnlessMemoryDecision[] {
  const needle = filter.trim().toLowerCase();
  // A plain sort on a fresh array: the phone's Hermes lacks the ES2023 copy methods.
  return [...decisions]
    .filter((decision) => showReplaced || !decision.supersededBy)
    .filter(
      (decision) =>
        needle === "" ||
        decision.text.toLowerCase().includes(needle) ||
        (decision.question ?? "").toLowerCase().includes(needle),
    )
    .sort((a, b) => b.decidedAt.localeCompare(a.decidedAt) || a.id.localeCompare(b.id));
}

export const SEARCH_KIND_LABEL: Record<TurnlessMemorySearchResult["kind"], string> = {
  task: "Task",
  message: "Message",
  decision: "Decision",
};

/** One result's heading and the line under it (the server's snippet around the match). */
export function searchResultLines(result: TurnlessMemorySearchResult): {
  readonly title: string;
  readonly detail: string;
} {
  const text = result.title?.trim() || result.snippet?.trim() || result.text.trim();
  return {
    title: text.length > 120 ? `${text.slice(0, 117)}…` : text,
    detail: result.snippet && result.title ? result.snippet.trim() : "",
  };
}
