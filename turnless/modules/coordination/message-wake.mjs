// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Render queued Board messages for a turn, including issue and meeting context.
import { ISSUE_WAKE_PREFIX, issueWakeSnapshot } from "./issues.mjs";
import { meetingDeliveryContext } from "./meetings.mjs";
import { workflowBrief, workflowHold } from "./workflow-steps.mjs";

// Leave space below the provider's input limit for turn framing.
export const DELIVERY_INPUT_ROOM = 110_000;
const ISSUE_EXCERPT_CHARS = 600;
const MISSED_TITLE_CHARS = 160;

const oneLine = (text) => text.replace(/\s+/g, " ").trim();
const excerpt = (text, chars) => (text.length <= chars ? text : text.slice(0, chars - 1) + "…");
const quote = (text) => text.replace(/^/gm, "> ");

export function fitWakeText(text, room, suffix, measure = (value) => value.length) {
  if (measure(text) <= room) return text;
  if (measure(suffix) > room) return "";
  let lo = 0;
  let hi = Math.min(text.length, room - suffix.length);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(text.slice(0, mid) + suffix) <= room) lo = mid;
    else hi = mid - 1;
  }
  // A slice can end between the two halves of a surrogate pair.
  return (
    text
      .slice(0, lo)
      .replace(/[\uD800-\uDBFF]$/, "")
      .trimEnd() + suffix
  );
}

const issueNumber = (row) =>
  row.message_id.startsWith(ISSUE_WAKE_PREFIX) && typeof row.metadata.issue === "number"
    ? row.metadata.issue
    : null;
const meetingId = (row) => (row.metadata.meetingLine ? row.metadata.meeting : null);

export function groupMessageWakes(rows) {
  const groups = new Map();
  for (const row of rows) {
    row.metadata = JSON.parse(row.metadata ?? "{}");
    const issue = issueNumber(row);
    const meeting = meetingId(row);
    const key =
      issue !== null
        ? `issue:${issue}`
        : meeting
          ? `meeting:${meeting}`
          : `message:${row.message_id}`;
    if (!groups.has(key)) groups.set(key, { rows: [], issue, meeting, urgent: false });
    const group = groups.get(key);
    group.rows.push(row);
    group.urgent ||= row.urgent === 1;
  }
  return [...groups.values()];
}

function issueWake(store, group) {
  const { issue, rows } = group;
  const newest = rows.at(-1);
  const legacy = rows.some(
    (row) => row.metadata.wakeInstruction === undefined && !row.metadata.wakeComment,
  );
  const { item, comment, legacyComments } = issueWakeSnapshot(
    store,
    issue,
    newest.recipient,
    legacy,
  );
  const sender = newest.sender_title ?? newest.author;
  const isComment = (row) => row.metadata.wakeComment || legacyComments.has(row.message_id);
  const instructions = new Set();
  for (const row of rows) {
    if (isComment(row)) continue;
    // The old app saved action instructions before the issue context.
    const instruction =
      row.metadata.wakeInstruction ?? row.body.split(`\n\nIssue #${issue}: `, 1)[0];
    if (instruction) instructions.add(instruction);
  }
  const urgentComments = rows.filter((row) => row.urgent !== 0 && isComment(row));
  const loneComment = rows.length === 1 && isComment(newest);
  const newestUrgent = urgentComments.at(-1) === newest;
  const preview =
    loneComment || newestUrgent ? "" : excerpt(oneLine(comment?.body ?? ""), ISSUE_EXCERPT_CHARS);
  const writer = loneComment || newestUrgent ? sender : (comment?.actor_name ?? sender);
  const header =
    `Issue #${issue}: ${oneLine(item?.title ?? newest.title)} · ${writer}${item?.state === "closed" ? " · closed" : ""}` +
    (preview ? ` · ${preview}` : "") +
    ` · issue.read ${issue} for the rest`;
  const quotedComments = loneComment
    ? [quote(newest.body)]
    : urgentComments.map(
        (row) => `Urgent comment from ${row.sender_title ?? row.author}\n${quote(row.body)}`,
      );
  return { text: [header, ...quotedComments, ...instructions].join("\n"), urgentComments };
}

export function renderMessageWake(store, group) {
  const row = group.rows.at(-1);
  if (group.meeting) {
    return {
      text: meetingDeliveryContext(store, null, row.recipient, group.meeting),
      suffix: `\n[More in meeting.read ${group.meeting}]`,
    };
  }
  const n = row.metadata.issue;
  const workflow =
    typeof n === "number"
      ? (workflowHold(store.db, n, row.recipient)?.message ?? workflowBrief(store.db, n))
      : "";
  const prefix = workflow ? workflow + "\n\n" : "";
  if (group.issue !== null) {
    const { text, urgentComments } = issueWake(store, group);
    return { text: prefix + text, suffix: `\n[More in issue.read ${n}]`, urgentComments };
  }
  return {
    text:
      prefix +
      `From ${row.sender_title ?? row.author} (${row.sender_id}) · message ${row.message_id}\n${row.title}\n${quote(row.body)}`,
    suffix: `\n[Message shortened. Read the full message with read {id: ${JSON.stringify(row.message_id)}}.]`,
  };
}

export const MESSAGE_WAKE_HEADING = "Turnless messages\n\n";

export function messageWakeFooter({ onlyMeetings, hasIssue, messageOnly, midTurn, issuesOnly }) {
  const urgent = midTurn
    ? "This arrived while you were working because it's urgent: follow it from now on, then carry on with your work. "
    : "";
  if (issuesOnly)
    // An issues-only Board refuses messages between its seats, task.dispose and meetings.
    return (
      "\n\n" +
      (messageOnly ? "This turn's work finishes when it ends. " : "") +
      urgent +
      (hasIssue ? "Answer issues with issue.comment. " : "") +
      "Anything that needs more work or someone else goes on an issue (issue.open or issue.comment)." +
      "\n\n"
    );
  return (
    "\n\n" +
    (messageOnly ? "This is a short message-only turn. No task.dispose is needed. " : "") +
    urgent +
    (onlyMeetings
      ? "Reply to meeting lines with meeting.say."
      : "Reply with message and parentId only if a reply is useful. If a message asks you for work, send the result to its sender with message and parentId when it is done; your thread alone is not seen.") +
    (hasIssue ? " Answer issues with issue.comment, not message." : "") +
    "\n\n"
  );
}

export function missedWakeLine({ issue, title, message_id }) {
  const name = excerpt(oneLine(title), MISSED_TITLE_CHARS);
  return issue !== null
    ? `- ${name} · issue.read ${issue}`
    : `- ${name} · read {id: ${JSON.stringify(message_id)}}`;
}
