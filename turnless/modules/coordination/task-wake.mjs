// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { formatAgentAccess } from "./access-context.mjs";

/** What an answered To-do's owner does next (createTodo). */
export const TODO_NEXT_ACTION = "Act on the user's answer, then dispose this task.";
// Continuations carry the new evidence directly. Stable scope stays in the
// existing conversation/task; first assignments still carry the complete brief.
export function formatTaskWake({
  event,
  message,
  question,
  task,
  answer,
  answerBy,
  children = [],
  access,
  finishes = false,
}) {
  const ref = `${event.task_id} v${event.version}`;
  if (event.reason === "question") {
    return (
      `Turnless question · ${ref} · ${message.title}\n\n${question.text}\n\n` +
      (access ? `${formatAgentAccess(access)}\n\n` : "") +
      (question.blocked
        ? `Retry: task.answer(id=${event.task_id}, expectedVersion=${event.version}, questionId=${question.id}, answer, key). Reassign: task.reassign(id=${event.task_id}, expectedVersion=${event.version}, owner, key). Cancel: task.cancel(id=${event.task_id}, expectedVersion=${event.version}, reason, key). If you can't resolve it, end your turn and it goes to the user.`
        : `Reply with task.answer(id=${event.task_id}, expectedVersion=${event.version}, questionId=${question.id}, answer, key). No new authority.`)
    );
  }
  const first = event.reason === "assigned";
  const title = first && message.body.includes(message.title) ? "" : ` · ${message.title}`;
  const lines = [`Turnless ${first ? "assignment" : "resume"} · ${ref}${title}`];
  if (first) lines.push(message.body);
  if (access) lines.push(formatAgentAccess(access));
  if (event.reason === "answered" && answer)
    lines.push(
      `${answerBy?.for === "human" && answerBy.title ? `Answer from ${answerBy.title}` : "Answer"}: ${answer}`,
    );
  for (const child of children) lines.push(`Result from ${child.id}: ${child.result}`);
  if (finishes && task.next_action === TODO_NEXT_ACTION) lines.push("Act on the user's answer.");
  else if (
    task.next_action &&
    !(
      event.reason === "answered" &&
      task.next_action === "Verify the blocking answer, then continue the existing assignment."
    )
  )
    lines.push(task.next_action);
  if (finishes) {
    lines.push(
      "When your turn ends, this work is finished. Anything that needs more work or someone else goes on an issue (issue.open or issue.comment).",
    );
    return lines.join("\n\n");
  }
  lines.push(
    `End with task.dispose(id=${event.task_id}): outcome done + result; working + then; or waiting + waitingOn (one of person, job, tasks or outside) + then, what you do when it wakes. Optional summary: one plain sentence, no IDs or jargon. Preserve scope; reconcile uncertain operations before retrying.`,
  );
  return lines.join("\n\n");
}
