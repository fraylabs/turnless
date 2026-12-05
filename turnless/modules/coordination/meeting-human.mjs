// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// These functions are for the authenticated desktop/phone human boundary only.
import { executeCommand } from "./commands.mjs";
import { recordMeetingDecision, meetingTranscript, listMeetings } from "./meetings.mjs";

const human = (projectId) => ({ actor: "human:desktop", projectId });
const mutation = (value) => {
  if (typeof value !== "string" || !value || value.length > 200) throw Error("Invalid mutation ID");
  return value;
};
const requireProject = (store, projectId, meeting) => {
  const room = store.db.prepare("SELECT project_id FROM turnless_meetings WHERE id=?").get(meeting);
  if (!room || room.project_id !== projectId) throw Error("Meeting is outside this project");
};

export function humanMeetingStart(store, projectId, input, context) {
  return executeCommand(
    store,
    {
      ...human(projectId),
      rosterThreads: context.rosterThreads,
      attachedProjectIds: context.attachedProjectIds,
      ...(context.companyRoot ? { companyRoot: context.companyRoot } : {}),
      ...(context.meetingLink ? { meetingLink: context.meetingLink } : {}),
    },
    {
      command: "meeting.start",
      key: mutation(input.mutationId),
      title: input.title,
      members: input.members,
    },
  );
}

export function humanMeetingSay(store, projectId, input) {
  requireProject(store, projectId, input.meeting);
  return executeCommand(store, human(projectId), {
    command: "meeting.say",
    key: mutation(input.mutationId),
    meeting: input.meeting,
    body: input.body,
    ...(input.replyTo ? { replyTo: input.replyTo } : {}),
  });
}
export function humanMeetingClose(store, projectId, meeting) {
  requireProject(store, projectId, meeting);
  return executeCommand(store, human(projectId), { command: "meeting.close", meeting });
}
export function humanMeetingDecision(store, projectId, meeting, line) {
  requireProject(store, projectId, meeting);
  return recordMeetingDecision(store, human(projectId), meeting, line);
}
/** Every meeting the user is in on this Board, across its projects; each has project_id. */
export function humanMeetingRooms(store) {
  if (
    !store.db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turnless_meetings'")
      .get()
  )
    return [];
  return listMeetings(store, { actor: "human:desktop" });
}
export function humanMeetingTranscript(store, projectId, meeting) {
  requireProject(store, projectId, meeting);
  return meetingTranscript(store, human(projectId), meeting);
}

/** Metadata only: the notifier never needs the text of a meeting line. */
export function humanMeetingMentions(store, projectId) {
  if (
    !store.db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turnless_meetings'")
      .get()
  )
    return [];
  const rows = store.db
    .prepare(`SELECT l.message_id,l.meeting_id,room.title,member.display_name,r.body,human.aliases
    FROM turnless_meeting_lines l JOIN turnless_meetings room ON room.id=l.meeting_id
    JOIN turnless_meeting_members member ON member.meeting_id=l.meeting_id AND member.actor=l.author
    JOIN turnless_meeting_members human ON human.meeting_id=l.meeting_id AND human.actor='human:desktop'
    JOIN messages m ON m.id=l.message_id JOIN revisions r ON r.message_id=m.id AND r.revision=m.revision
    WHERE room.project_id=? AND l.author<>'human:desktop' ORDER BY l.sequence DESC LIMIT 500`)
    .all(projectId);
  return rows
    .filter((row) => {
      const aliases = new Set([
        "human",
        ...JSON.parse(row.aliases).map((alias) => alias.toLowerCase()),
      ]);
      return [...row.body.matchAll(/(?:^|[^\p{L}\p{N}_@])@([\p{L}\p{N}_-]+)/gu)].some((match) =>
        aliases.has(match[1].toLowerCase()),
      );
    })
    .map((row) => ({
      id: row.message_id,
      meetingId: row.meeting_id,
      projectId,
      title: row.title,
      author: row.display_name,
    }));
}
