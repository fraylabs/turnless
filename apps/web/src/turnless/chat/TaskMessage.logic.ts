/**
 * Turnless wakes an agent with a structured message (see the coordination
 * formatter `formatTaskWake`): a header line, the brief, then protocol lines the
 * agent needs but the human doesn't. The chat shows the brief and keeps the rest
 * under Details. The agent always receives the full original text.
 */
export interface TurnlessTaskMessage {
  readonly kind: "assignment" | "resume" | "question";
  readonly taskId: string;
  readonly version: number;
  readonly title: string | null;
  /** What a person reads: the brief, answers, results and next step. */
  readonly body: string;
  /** Instructions for the agent's own tools (task.dispose / task.answer). */
  readonly details: ReadonlyArray<string>;
}

const HEADER = /^Turnless (assignment|resume|question) · (\S+) v(\d+)(?: · (.+))?$/;
// Only instructions for the agent's own tools fold away. Anything describing scope or
// limits (including the access summary) stays visible: a person may need it.
const PROTOCOL = [
  /^End with task\.dispose\(/,
  /^Reply with task\.answer\(/,
  /^When your turn ends, this work is finished\./,
];

export function parseTurnlessTaskMessage(text: string): TurnlessTaskMessage | null {
  const paragraphs = text.trim().split(/\n{2,}/);
  const header = HEADER.exec(paragraphs[0] ?? "");
  if (!header) return null;
  const rest = paragraphs.slice(1);
  const details = rest.filter((part) => PROTOCOL.some((pattern) => pattern.test(part)));
  const body = rest.filter((part) => !details.includes(part)).join("\n\n");
  return {
    kind: header[1] as TurnlessTaskMessage["kind"],
    taskId: header[2]!,
    version: Number(header[3]),
    title: header[4]?.trim() || null,
    body,
    details,
  };
}

export const taskMessageLabel = (kind: TurnlessTaskMessage["kind"]): string =>
  kind === "assignment" ? "New task" : kind === "resume" ? "Task continues" : "Question to answer";

export interface TurnlessDelivery {
  readonly kind: "assignment" | "resume" | "question" | "messages" | "note";
  readonly title: string | null;
  /** The option the person picked, when this resume carries a one-tap choice. */
  readonly chose?: string;
}

const DELIVERY_HEADER = /^Turnless (assignment|resume|question) · \S+ v\d+(?: · (.+))?$/m;
const MESSAGES_HEADER = /^Turnless messages$/m;
// Task IDs may contain colons (scheduled runs, project boards).
const LEGACY_DELIVERY_ID = /^task:.+:\d+$/;
// Headers from before the "Turnless <kind> · <id> v<N>" form.
const OLD_ASSIGNMENT_HEADER = /^Turnless assignment \S+, version \d+\./m;
const OLD_QUESTION_HEADER = /^Turnless blocking question for existing task\b/m;

/**
 * Deliveries are messages the server created for an agent (their IDs start with
 * "turnless-delivery:", or before Oct 3 were the task event "task:<taskId>:<version>");
 * the person never wrote them, so the chat shows a system line. A person's own
 * messages have random IDs, so neither form can catch them. Anything else is the person's own words, however it begins. The text is
 * read only to label the line.
 */
export function parseTurnlessDelivery(messageId: string, text: string): TurnlessDelivery | null {
  if (!messageId.startsWith("turnless-delivery:") && !LEGACY_DELIVERY_ID.test(messageId))
    return null;
  const header = DELIVERY_HEADER.exec(text);
  const chose = /^(?:Answer: )?Start this: (.+)$/m.exec(text)?.[1]?.trim();
  if (header)
    return {
      kind: header[1] as TurnlessDelivery["kind"],
      title: header[2]?.trim() || null,
      ...(header[1] === "resume" && chose ? { chose } : {}),
    };
  if (MESSAGES_HEADER.test(text)) return { kind: "messages", title: null };
  if (OLD_ASSIGNMENT_HEADER.test(text)) return { kind: "assignment", title: null };
  if (OLD_QUESTION_HEADER.test(text)) return { kind: "question", title: null };
  return { kind: "note", title: null };
}

export function deliverySentence(delivery: TurnlessDelivery, agent: string): string {
  if (delivery.chose) return "You chose";
  switch (delivery.kind) {
    case "assignment":
      return `Turnless gave ${agent} a task`;
    case "resume":
      return `Turnless asked ${agent} to continue`;
    case "question":
      return `Turnless passed ${agent} a question to answer`;
    case "messages":
      return `Turnless passed ${agent} new messages`;
    case "note":
      return `Turnless updated ${agent}’s instructions`;
  }
}

/** Home folders shown as "~" in what a person reads: the path, not whose Mac it is. */
export function tildeHome(text: string): string {
  return text.replace(
    /(^|[\s"'`(=:[])(?:\/Users|\/home)\/[^/\s"'`)\]]+(?=\/|$|[\s"'`)\]])/gm,
    "$1~",
  );
}
