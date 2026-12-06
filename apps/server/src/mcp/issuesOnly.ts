/**
 * A Board whose company/issues.json says `"issuesOnly": true` runs its work as
 * issues alone: seats no longer message each other, hand out tasks, hold
 * meetings or keep outcomes there, and a delivered turn that ends normally
 * finishes its work without task.dispose. Messages to a seat on another
 * Board (the link between companies) still go through.
 */
export const ISSUES_ONLY_POINTER =
  "Work here runs as issues: open one with issue.open, or comment on one with issue.comment.";

const REFUSED = new Set([
  "announce",
  "digest",
  "list",
  "task.assign",
  "task.get",
  "task.dispose",
  "task.reassign",
  "task.cancel",
  "inbox",
]);

/** Whether an issues-only Board refuses this command outright (`message` is decided by its recipient). */
export function issuesOnlyRefuses(command: string): boolean {
  return REFUSED.has(command) || command.startsWith("meeting.") || command.startsWith("outcome.");
}

export function issuesOnlyRefusal(command: string): string {
  return command === "message"
    ? `Messages on this Board only go to seats on another Board. ${ISSUES_ONLY_POINTER}`
    : `${command} is not used on this Board. ${ISSUES_ONLY_POINTER}`;
}

const WORK_SECTION = /## work: [^\n]*\n[\s\S]*?(?=\n## )/;
const MEETINGS_SECTION = /## meetings: [^\n]*\n[\s\S]*?(?=\n## )/;

/** The help for an issues-only Board: work runs as issues, and meetings are gone. */
export function guideForIssuesOnly(guide: string): string {
  const firstSection = guide.indexOf("\n## ");
  const intro = `${guide.slice(0, firstSection).trimEnd()}\n\n${ISSUES_ONLY_POINTER} A delivered turn's work finishes when the turn ends.\n`;
  return `${intro}${guide.slice(firstSection)}`
    .replace(
      WORK_SECTION,
      `## work: Your record and the Board

Work on this Board runs as issues (help group \`issues\`): open one with
\`issue.open\`, or comment on one with \`issue.comment\`. Seats don't message
each other or hand out tasks here; a message only goes to a seat on another Board.

A delivered turn's work finishes when the turn ends; there is nothing to close.
Anything that needs more work or someone else goes on an issue.

\`read\` (\`id\`) shows one message or task from your history.
Roster administrators can use \`heartbeat.scan\` for one read-only snapshot: open
human questions and To-dos, active seats' running/queued/activity facts, tasks
unchanged for three hours and agent questions unanswered for an hour.

Results a person reads and every to-do are short, result first.
`,
    )
    .replace(MEETINGS_SECTION, "");
}
