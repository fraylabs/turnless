// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import type { BoardStore } from "@turnless/board-engine";
import { maskSecrets } from "./maskSecrets.ts";

/**
 * The Inbox's one-tap answers are sent as fixed phrases, never as the (masked)
 * text a person saw. Here they become the exact answer the agent reads, built
 * from the question's stored recommendation.
 */
export const FIXED_ANSWERS = {
  approve: "Approved as recommended.",
  startThis: "Start this.",
} as const;

export function expandFixedAnswer(answer: string, recommendation: string | null): string {
  if (!recommendation) return answer;
  if (answer === FIXED_ANSWERS.approve) return `Approved as recommended: ${recommendation}`;
  if (answer === FIXED_ANSWERS.startThis) return `Start this: ${recommendation}`;
  // Older clients (the phone) send the phrase with the masked text they showed;
  // when it is exactly the masked recommendation, the agent gets the real one.
  for (const prefix of ["Approved as recommended: ", "Start this: "])
    if (answer.startsWith(prefix) && answer.slice(prefix.length) === maskSecrets(recommendation))
      return `${prefix}${recommendation}`;
  return answer;
}

/** The waiting question's recommendation as stored on the Board, or null. */
export function storedRecommendation(store: BoardStore, taskId: string): string | null {
  const row = store.db.prepare("SELECT question FROM turnless_tasks WHERE id=?").get(taskId) as
    | { question: string | null }
    | undefined;
  if (!row?.question) return null;
  try {
    const question = JSON.parse(row.question) as { recommendation?: unknown };
    return typeof question.recommendation === "string" && question.recommendation.trim()
      ? question.recommendation
      : null;
  } catch {
    return null;
  }
}

/** First run's welcome task, which the team lead works on first. */
export const FIRST_WELCOME_TASK_ID = "turnless-first-welcome";
/** The welcome's "What should we do first?" To-do. */
export const FIRST_NEXT_TASK_ID = "turnless-first-next";

/**
 * "2", "#2" or "option 2" picks the second numbered line of the ask; null when the
 * answer isn't a bare choice number or the ask has no such line.
 */
export function numberedChoice(answer: string, ask: string | null): string | null {
  const n = /^(?:option\s*|#\s*)?(\d+)[.)]?$/i.exec(answer.trim())?.[1];
  if (!n || !ask) return null;
  const line = ask
    .split("\n")
    .map((text) => /^\s*(\d+)[.)]\s+(.+)$/.exec(text))
    .find((match) => match?.[1] === n)?.[2];
  return line?.trim() ?? null;
}

/**
 * Once answered, the welcome's first pick is titled with the work chosen, so the
 * Inbox, Work and Outcomes name what is being done rather than the question.
 */
export function chosenTitle(answer: string | null, ask: string | null = null): string | null {
  const choice = answer === null ? null : numberedChoice(answer, ask);
  if (answer !== null && choice === null && /^(?:option\s*|#\s*)?\d+[.)]?$/i.test(answer.trim()))
    return null;
  const line = (choice ?? answer ?? "")
    .replace(/^Start this:\s*/, "")
    .replace(/^Approved as recommended:\s*/, "")
    .split("\n")[0]!
    .replace(/^\d+[.)]\s*/, "")
    .trim();
  if (!line || line === FIXED_ANSWERS.startThis || line === FIXED_ANSWERS.approve) return null;
  const title = line.replace(/\.$/, "");
  return title.length > 80 ? `${title.slice(0, 79).trimEnd()}…` : title;
}

/** The welcome To-do's question, as FirstRun.ts titles it. */
export const FIRST_NEXT_TITLE = "What should we do first?";

/**
 * The answered first pick's title on this Board, or null before it is answered.
 * Only the first answer chooses; a later reply to a follow-up doesn't retitle it.
 */
export function firstPickTitle(store: BoardStore): string | null {
  // Most Boards have no first pick; skip the history scan for them.
  if (!store.db.prepare("SELECT 1 FROM turnless_tasks WHERE id=?").get(FIRST_NEXT_TASK_ID))
    return null;
  const row = store.db
    .prepare(
      `SELECT payload FROM history WHERE kind='task-answer' AND message_id=?
      ORDER BY rowid LIMIT 1`,
    )
    .get(FIRST_NEXT_TASK_ID) as { payload: string } | undefined;
  if (!row) return null;
  try {
    return chosenTitle(
      (JSON.parse(row.payload) as { answer?: string }).answer ?? null,
      firstAsk(store),
    );
  } catch {
    return null;
  }
}

/** The first To-do's ask, as first posted. */
function firstAsk(store: BoardStore): string | null {
  const row = store.db
    .prepare(
      `SELECT payload FROM history WHERE kind='task-todo' AND message_id=? ORDER BY rowid LIMIT 1`,
    )
    .get(FIRST_NEXT_TASK_ID) as { payload: string } | undefined;
  if (!row) return null;
  try {
    const text = (JSON.parse(row.payload) as { question?: { text?: unknown } }).question?.text;
    return typeof text === "string" ? text : null;
  } catch {
    return null;
  }
}
