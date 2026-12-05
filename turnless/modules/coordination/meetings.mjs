// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Durable meeting records. The adapters resolve active Board and linked members
// before calling these functions; callers never supply the acting identity.
import { createHash } from "node:crypto";
import { actorTitle } from "./actor-title.mjs";
import { meetingWakeMembers } from "./meeting-wake.mjs";
import { queueDigest, queueMessage } from "./messages.mjs";
import { decisionFromMeetingLine } from "./records.mjs";

export function installMeetingSchema(store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS turnless_meetings (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL,
      started_by TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('open','closed')),
      started_at TEXT NOT NULL, closed_at TEXT, closed_by TEXT);
    CREATE TABLE IF NOT EXISTS turnless_meeting_members (
      meeting_id TEXT NOT NULL REFERENCES turnless_meetings(id), actor TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('seat','human','link')),
      project_id TEXT NOT NULL, display_name TEXT NOT NULL, aliases TEXT NOT NULL,
      last_seen INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(meeting_id,actor));
    CREATE TABLE IF NOT EXISTS turnless_meeting_lines (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, meeting_id TEXT NOT NULL REFERENCES turnless_meetings(id),
      message_id TEXT NOT NULL UNIQUE REFERENCES messages(id), author TEXT NOT NULL,
      reply_to TEXT REFERENCES messages(id), created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS turnless_meeting_lines_room ON turnless_meeting_lines(meeting_id,sequence);
    CREATE TABLE IF NOT EXISTS turnless_meeting_delivery_reads (
      command_id TEXT NOT NULL, meeting_id TEXT NOT NULL, actor TEXT NOT NULL,
      sequence INTEGER NOT NULL, PRIMARY KEY(command_id,meeting_id,actor));
    CREATE TABLE IF NOT EXISTS turnless_meeting_link_outbox (
      meeting_id TEXT NOT NULL, message_id TEXT NOT NULL, actor TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','sent')), linked_message_id TEXT,
      payload TEXT, through_sequence INTEGER,
      PRIMARY KEY(meeting_id,message_id,actor));
    CREATE TABLE IF NOT EXISTS turnless_meeting_decisions (
      meeting_id TEXT NOT NULL, line_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
      decision_id TEXT NOT NULL, PRIMARY KEY(meeting_id,line_id));
  `);
}

function getMeeting(store, id) {
  const meeting = store.db.prepare("SELECT * FROM turnless_meetings WHERE id=?").get(id);
  if (!meeting) throw Error("Meeting not found");
  return meeting;
}

function requireMember(store, meeting, actor) {
  const member = store.db
    .prepare("SELECT * FROM turnless_meeting_members WHERE meeting_id=? AND actor=?")
    .get(meeting, actor);
  if (!member) throw Error("Meeting access refused: not a member");
  return member;
}

function linesAfter(store, id, sequence) {
  return store.db
    .prepare(`SELECT l.sequence,l.message_id,l.author,l.reply_to,l.created_at,r.body,m.metadata,member.display_name AS author_name
    FROM turnless_meeting_lines l JOIN messages m ON m.id=l.message_id
    JOIN revisions r ON r.message_id=m.id AND r.revision=m.revision
    JOIN turnless_meeting_members member ON member.meeting_id=l.meeting_id AND member.actor=l.author
    WHERE l.meeting_id=? AND l.sequence>? ORDER BY l.sequence`)
    .all(id, sequence);
}

const meetingInstructions =
  "This is a group chat with the user and the other members. Reply when you're @mentioned or asked, or when you have something new: a fact, a disagreement, a risk. No echoes, no 'agreed', no taking turns. Keep lines short. One point per line, at most about three sentences. If you have nothing new, end your turn without posting. To get another agent's answer, @mention them.";

const formatMeetingLines = (lines) =>
  lines
    .map(
      (line) =>
        `${JSON.stringify(line.author_name)} · line ${line.message_id}\n${line.body
          .split("\n")
          .map((text) => `> ${text}`)
          .join("\n")}`,
    )
    .join("\n");

// Bound the rendered context itself, including per-line quoting and identifiers.
// Omitted earlier lines remain available through meeting.read.
function boundedMeetingLines(lines) {
  const limit = 20000;
  const selected = [];
  let remaining = limit;
  for (let i = lines.length - 1; i >= 0; i--) {
    const rendered = formatMeetingLines([lines[i]]);
    if (rendered.length + 1 > remaining) {
      if (selected.length === 0)
        return {
          text: rendered.slice(0, limit - 100) + "\n[Line truncated; use meeting.read]",
          through: undefined,
          omitted: true,
        };
      break;
    }
    selected.unshift(lines[i]);
    remaining -= rendered.length + 1;
  }
  return {
    text: formatMeetingLines(selected),
    through: selected.at(-1)?.sequence,
    omitted: selected.length < lines.length,
  };
}

function queueMeetingCopies(store, room, line, body, replyAuthor, quiet = false) {
  const members = store.db
    .prepare("SELECT * FROM turnless_meeting_members WHERE meeting_id=?")
    .all(room.id)
    .map((m) => ({ ...m, aliases: JSON.parse(m.aliases) }));
  const wakes = new Set(
    (quiet ? [] : meetingWakeMembers({ members, author: line.author, body, replyAuthor })).map(
      (m) => m.actor,
    ),
  );
  for (const member of members) {
    if (member.actor === line.author || member.kind === "human") continue;
    if (member.kind === "link") {
      if (wakes.has(member.actor))
        store.db
          .prepare(
            "INSERT INTO turnless_meeting_link_outbox(meeting_id,message_id,actor,state) VALUES(?,?,?,'queued')",
          )
          .run(room.id, line.message_id, member.actor);
      continue;
    }
    const copyId = `turnless-meeting-copy:${createHash("sha256")
      .update(JSON.stringify([room.id, line.message_id, member.actor]))
      .digest("hex")}`;
    const copy = {
      id: copyId,
      title: room.title,
      body,
      parentId: line.message_id,
      author: line.author,
      recipient: member.actor,
      projectId: member.project_id,
      senderProjectId: room.project_id,
      metadata: { meeting: room.id, meetingLine: line.message_id },
    };
    if (wakes.has(member.actor)) queueMessage(store, copy);
    else queueDigest(store, copy);
  }
}

// Called at delivery time, so a woken member sees the whole room up to that
// moment. The cursor advances only after delivery is accepted.
export function meetingDeliveryContext(store, commandId, actor, meeting) {
  const room = getMeeting(store, meeting);
  const member = requireMember(store, meeting, actor);
  const lines = linesAfter(store, meeting, member.last_seen);
  const context = boundedMeetingLines(lines);
  if (commandId !== null && context.through !== undefined)
    store.db
      .prepare(`INSERT INTO turnless_meeting_delivery_reads VALUES(?,?,?,?)
    ON CONFLICT(command_id,meeting_id,actor) DO UPDATE SET sequence=max(sequence,excluded.sequence)`)
      .run(commandId, meeting, actor, context.through);
  const names = store.db
    .prepare("SELECT display_name FROM turnless_meeting_members WHERE meeting_id=? ORDER BY rowid")
    .all(meeting)
    .map((m) => m.display_name)
    .join(", ");
  return `Meeting: ${JSON.stringify(room.title)}\nMeeting ID: ${room.id}\nMembers: ${JSON.stringify(names)}\n${meetingInstructions}\nUse meeting.say with this meeting ID to reply.\n\n${context.omitted ? "Earlier lines: meeting.read\n" : ""}${context.text}`;
}

export function settleMeetingDelivery(store, commandId) {
  const reads = store.db
    .prepare("SELECT * FROM turnless_meeting_delivery_reads WHERE command_id=?")
    .all(commandId);
  for (const read of reads)
    store.db
      .prepare(
        "UPDATE turnless_meeting_members SET last_seen=max(last_seen,?) WHERE meeting_id=? AND actor=?",
      )
      .run(read.sequence, read.meeting_id, read.actor);
  store.db.prepare("DELETE FROM turnless_meeting_delivery_reads WHERE command_id=?").run(commandId);
}

// Persist the exact outbound text before crossing the link: if a send succeeds
// remotely but its acknowledgement is lost, the retry uses identical content.
export function prepareMeetingLink(store, meeting, messageId, actor) {
  return store.tx(() => {
    const pending = store.db
      .prepare(
        "SELECT * FROM turnless_meeting_link_outbox WHERE meeting_id=? AND message_id=? AND actor=?",
      )
      .get(meeting, messageId, actor);
    if (!pending || pending.state !== "queued") return null;
    const room = getMeeting(store, meeting);
    const member = requireMember(store, meeting, actor);
    if (member.kind !== "link") throw Error("Meeting link member required");
    if (pending.payload !== null)
      return { title: room.title, body: pending.payload, through: pending.through_sequence };
    const lines = linesAfter(store, meeting, member.last_seen);
    if (!lines.length) {
      store.db
        .prepare(
          "UPDATE turnless_meeting_link_outbox SET state='sent' WHERE meeting_id=? AND message_id=? AND actor=?",
        )
        .run(meeting, messageId, actor);
      return null;
    }
    const context = boundedMeetingLines(lines);
    const body = `Meeting: ${JSON.stringify(room.title)}\n${meetingInstructions}\n\n${context.omitted ? "Earlier lines: meeting.read\n" : ""}${context.text}`;
    const through = context.through ?? member.last_seen;
    store.db
      .prepare(
        "UPDATE turnless_meeting_link_outbox SET payload=?,through_sequence=? WHERE meeting_id=? AND message_id=? AND actor=?",
      )
      .run(body, through, meeting, messageId, actor);
    return { title: room.title, body, through };
  });
}

export function finishMeetingLink(store, meeting, messageId, actor, linkedMessageId) {
  return store.tx(() => {
    const pending = store.db
      .prepare(
        "SELECT * FROM turnless_meeting_link_outbox WHERE meeting_id=? AND message_id=? AND actor=?",
      )
      .get(meeting, messageId, actor);
    if (!pending || pending.payload === null) throw Error("Meeting link was not prepared");
    if (pending.state === "sent" && pending.linked_message_id !== linkedMessageId)
      throw Error("Meeting link receipt conflicts");
    store.db
      .prepare(
        "UPDATE turnless_meeting_link_outbox SET state='sent',linked_message_id=? WHERE meeting_id=? AND message_id=? AND actor=?",
      )
      .run(linkedMessageId, meeting, messageId, actor);
    store.db
      .prepare(
        "UPDATE turnless_meeting_members SET last_seen=max(last_seen,?) WHERE meeting_id=? AND actor=?",
      )
      .run(pending.through_sequence, meeting, actor);
  });
}

export function bindMeetingLink(store, meeting, messageId, actor, linkedMessageId) {
  const row = store.db
    .prepare(
      "SELECT * FROM turnless_meeting_link_outbox WHERE meeting_id=? AND message_id=? AND actor=?",
    )
    .get(meeting, messageId, actor);
  if (!row || row.payload === null) throw Error("Meeting link was not prepared");
  if (row.linked_message_id && row.linked_message_id !== linkedMessageId)
    throw Error("Meeting link receipt conflicts");
  store.db
    .prepare(
      "UPDATE turnless_meeting_link_outbox SET linked_message_id=? WHERE meeting_id=? AND message_id=? AND actor=?",
    )
    .run(linkedMessageId, meeting, messageId, actor);
}

// `members` is a trusted list of resolved members, including the user and the starter.
export function createMeeting(store, principal, { id, title, members }) {
  if (
    typeof id !== "string" ||
    !id.trim() ||
    typeof title !== "string" ||
    !title.trim() ||
    title.length > 200
  )
    throw Error("Meeting needs an ID and title");
  if (!Array.isArray(members) || members.length < 2 || members.length > 50)
    throw Error("Meeting needs the user and at least one other member");
  if (
    new Set(members.map((m) => m.actor)).size !== members.length ||
    !members.some((m) => m.actor === "human:desktop" && m.kind === "human") ||
    !members.some((m) => m.actor === principal.actor)
  )
    throw Error("Meeting members must include the user and the starter once");
  if (
    members.some(
      (m) =>
        !m.actor ||
        !m.projectId ||
        !m.name ||
        !["seat", "human", "link"].includes(m.kind) ||
        !Array.isArray(m.aliases),
    )
  )
    throw Error("Invalid resolved meeting member");
  return store.tx(() => {
    const existing = store.db.prepare("SELECT * FROM turnless_meetings WHERE id=?").get(id);
    if (existing) {
      const saved = store.db
        .prepare(
          "SELECT actor,kind,project_id,display_name,aliases FROM turnless_meeting_members WHERE meeting_id=? ORDER BY actor",
        )
        .all(id);
      // Display settings can change between retries. Keep the identity and
      // aliases captured when this meeting was created.
      const normalizeHuman = (member) =>
        member.kind === "human"
          ? { ...member, display_name: "Human", aliases: '["Human"]' }
          : member;
      const requested = members
        .map((m) => ({
          actor: m.actor,
          kind: m.kind,
          project_id: m.projectId,
          display_name: m.name,
          aliases: JSON.stringify(m.aliases),
        }))
        .sort((a, b) => (a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : 0));
      if (
        existing.title !== title.trim() ||
        existing.project_id !== principal.projectId ||
        existing.started_by !== principal.actor ||
        JSON.stringify(saved.map(normalizeHuman)) !== JSON.stringify(requested.map(normalizeHuman))
      )
        throw Error("Meeting ID conflicts with an earlier meeting");
      return existing;
    }
    const now = store.now();
    store.db
      .prepare("INSERT INTO turnless_meetings VALUES(?,?,?,?,'open',?,NULL,NULL)")
      .run(id, principal.projectId, title.trim(), principal.actor, now);
    const add = store.db.prepare("INSERT INTO turnless_meeting_members VALUES(?,?,?,?,?,?,0)");
    for (const m of members)
      add.run(id, m.actor, m.kind, m.projectId, m.name, JSON.stringify(m.aliases));
    const starter = members.find((m) => m.actor === principal.actor);
    const rootId = `turnless-meeting-start:${id}`;
    const human = members.find((m) => m.actor === "human:desktop");
    store.register([{ id: human.actor, title: human.name }]);
    store.post({
      id: rootId,
      title: title.trim(),
      body: `${starter.name} started the meeting`,
      author: principal.actor,
      recipients: [principal.actor],
      metadata: { meeting: id, system: "started" },
    });
    store.db.prepare("DELETE FROM jobs WHERE message_id=?").run(rootId);
    store.db
      .prepare("INSERT INTO turnless_coordination_messages VALUES(?,1,?,0)")
      .run(rootId, principal.projectId);
    store.db
      .prepare(
        "INSERT INTO turnless_meeting_lines(meeting_id,message_id,author,reply_to,created_at) VALUES(?,?,?,NULL,?)",
      )
      .run(id, rootId, principal.actor, now);
    const line = store.db
      .prepare("SELECT * FROM turnless_meeting_lines WHERE message_id=?")
      .get(rootId);
    queueMeetingCopies(
      store,
      getMeeting(store, id),
      line,
      `${starter.name} started the meeting`,
      undefined,
      true,
    );
    return getMeeting(store, id);
  });
}

// `messageId` is a stable mutation ID derived at the authenticated boundary.
export function appendMeetingLine(store, principal, { meeting, messageId, body, replyTo = null }) {
  if (
    typeof messageId !== "string" ||
    !messageId.trim() ||
    typeof body !== "string" ||
    !body.trim() ||
    body.length > 16000
  )
    throw Error("Meeting line needs an ID and body");
  return store.tx(() => {
    const room = getMeeting(store, meeting);
    requireMember(store, meeting, principal.actor);
    const previous = store.db
      .prepare("SELECT * FROM turnless_meeting_lines WHERE message_id=?")
      .get(messageId);
    if (previous) {
      const message = store.get(messageId);
      if (
        previous.meeting_id !== meeting ||
        previous.author !== principal.actor ||
        previous.reply_to !== replyTo ||
        message.body !== body
      )
        throw Error("Meeting line ID conflicts with an earlier line");
      return previous;
    }
    if (room.state !== "open") throw Error("Meeting is closed");
    if (
      replyTo &&
      !store.db
        .prepare("SELECT 1 FROM turnless_meeting_lines WHERE meeting_id=? AND message_id=?")
        .get(meeting, replyTo)
    )
      throw Error("Reply target is not in this meeting");
    const root = store.db
      .prepare(
        "SELECT message_id FROM turnless_meeting_lines WHERE meeting_id=? ORDER BY sequence LIMIT 1",
      )
      .get(meeting)?.message_id;
    if (principal.actor === "human:desktop")
      store.register([{ id: "human:desktop", title: actorTitle(store, "human:desktop") }]);
    store.post({
      id: messageId,
      title: room.title,
      body,
      author: principal.actor,
      ...(root ? { parentId: root } : {}),
      recipients: [principal.actor],
      metadata: { meeting },
    });
    store.db.prepare("DELETE FROM jobs WHERE message_id=?").run(messageId);
    store.db
      .prepare("INSERT INTO turnless_coordination_messages VALUES(?,1,?,0)")
      .run(messageId, room.project_id);
    store.db
      .prepare(
        "INSERT INTO turnless_meeting_lines(meeting_id,message_id,author,reply_to,created_at) VALUES(?,?,?,?,?)",
      )
      .run(meeting, messageId, principal.actor, replyTo, store.now());
    const line = store.db
      .prepare("SELECT * FROM turnless_meeting_lines WHERE message_id=?")
      .get(messageId);
    const replyAuthor = replyTo
      ? store.db
          .prepare("SELECT author FROM turnless_meeting_lines WHERE meeting_id=? AND message_id=?")
          .get(meeting, replyTo)?.author
      : undefined;
    queueMeetingCopies(store, room, line, body, replyAuthor);
    return line;
  });
}

export function readMeeting(store, principal, meeting) {
  return store.tx(() => {
    const room = getMeeting(store, meeting);
    const member = requireMember(store, meeting, principal.actor);
    const lines = linesAfter(store, meeting, member.last_seen);
    if (lines.length)
      store.db
        .prepare("UPDATE turnless_meeting_members SET last_seen=? WHERE meeting_id=? AND actor=?")
        .run(lines.at(-1).sequence, meeting, principal.actor);
    return { meeting: room, lines };
  });
}

/** Human list and transcript views use the same per-member cursor as agent reads. */
export function listMeetings(store, principal) {
  const rooms = store.db
    .prepare(`SELECT r.*,m.last_seen FROM turnless_meetings r
    JOIN turnless_meeting_members m ON m.meeting_id=r.id AND m.actor=?`)
    .all(principal.actor);
  return rooms
    .map((room) => {
      const lines = linesAfter(store, room.id, 0);
      const last = lines.at(-1) ?? null;
      const unread =
        room.state === "open" &&
        lines.some((l) => l.sequence > room.last_seen && l.author !== principal.actor);
      const decisions = store.db
        .prepare("SELECT count(*) AS n FROM turnless_meeting_decisions WHERE meeting_id=?")
        .get(room.id).n;
      return { ...room, last, unread, decisionCount: decisions };
    })
    .sort((a, b) =>
      a.state !== b.state
        ? a.state === "open"
          ? -1
          : 1
        : b.state === "closed"
          ? String(b.closed_at).localeCompare(String(a.closed_at))
          : (b.last?.sequence ?? 0) - (a.last?.sequence ?? 0),
    );
}

export function meetingTranscript(store, principal, meeting) {
  return store.tx(() => {
    const room = getMeeting(store, meeting);
    requireMember(store, meeting, principal.actor);
    const members = store.db
      .prepare(
        "SELECT actor,kind,display_name FROM turnless_meeting_members WHERE meeting_id=? ORDER BY rowid",
      )
      .all(meeting);
    const lines = linesAfter(store, meeting, 0);
    if (lines.length)
      store.db
        .prepare(
          "UPDATE turnless_meeting_members SET last_seen=max(last_seen,?) WHERE meeting_id=? AND actor=?",
        )
        .run(lines.at(-1).sequence, meeting, principal.actor);
    const decisions = store.db
      .prepare("SELECT line_id,decision_id FROM turnless_meeting_decisions WHERE meeting_id=?")
      .all(meeting);
    return { meeting: room, members, lines, decisions };
  });
}

export function closeMeeting(store, principal, meeting) {
  return store.tx(() => {
    const room = getMeeting(store, meeting);
    const member = requireMember(store, meeting, principal.actor);
    if (principal.actor !== "human:desktop" && principal.actor !== room.started_by)
      throw Error("Only the user or the starter can close a meeting");
    if (room.state === "open") {
      const now = store.now();
      const messageId = `turnless-meeting-close:${meeting}`;
      const root = store.db
        .prepare(
          "SELECT message_id FROM turnless_meeting_lines WHERE meeting_id=? ORDER BY sequence LIMIT 1",
        )
        .get(meeting)?.message_id;
      const body = `${member.display_name} closed the meeting`;
      if (principal.actor === "human:desktop")
        store.register([{ id: "human:desktop", title: actorTitle(store, "human:desktop") }]);
      store.post({
        id: messageId,
        title: room.title,
        body,
        author: principal.actor,
        ...(root ? { parentId: root } : {}),
        recipients: [principal.actor],
        metadata: { meeting, system: "closed" },
      });
      store.db.prepare("DELETE FROM jobs WHERE message_id=?").run(messageId);
      store.db
        .prepare("INSERT INTO turnless_coordination_messages VALUES(?,1,?,0)")
        .run(messageId, room.project_id);
      store.db
        .prepare(
          "INSERT INTO turnless_meeting_lines(meeting_id,message_id,author,reply_to,created_at) VALUES(?,?,?,NULL,?)",
        )
        .run(meeting, messageId, principal.actor, now);
      const line = store.db
        .prepare("SELECT * FROM turnless_meeting_lines WHERE message_id=?")
        .get(messageId);
      queueMeetingCopies(store, room, line, body, undefined, true);
      store.db
        .prepare("UPDATE turnless_meetings SET state='closed',closed_at=?,closed_by=? WHERE id=?")
        .run(now, principal.actor, meeting);
    }
    return getMeeting(store, meeting);
  });
}

export function recordMeetingDecision(store, principal, meeting, lineId) {
  return store.tx(() => {
    const room = getMeeting(store, meeting);
    requireMember(store, meeting, principal.actor);
    if (principal.actor !== "human:desktop")
      throw Error("Only the user can record a meeting decision");
    if (room.state !== "open") throw Error("Meeting is closed");
    const line = store.db
      .prepare("SELECT * FROM turnless_meeting_lines WHERE meeting_id=? AND message_id=?")
      .get(meeting, lineId);
    if (!line) throw Error("Decision line is not in this meeting");
    const message = store.get(lineId);
    if (message.metadata?.system) throw Error("System lines cannot be recorded as decisions");
    const prior = store.db
      .prepare(
        "SELECT decision_id FROM turnless_meeting_decisions WHERE meeting_id=? AND line_id=?",
      )
      .get(meeting, lineId);
    if (prior) return prior.decision_id;
    const author =
      store.db
        .prepare("SELECT display_name FROM turnless_meeting_members WHERE meeting_id=? AND actor=?")
        .get(meeting, line.author)?.display_name ?? line.author;
    const decisionId = decisionFromMeetingLine(store, {
      meeting,
      line: lineId,
      author,
      text: message.body,
      projectId: room.project_id,
    });
    store.db
      .prepare("INSERT INTO turnless_meeting_decisions VALUES(?,?,?)")
      .run(meeting, lineId, decisionId);
    const id = `turnless-meeting-decision:${lineId}`;
    const root = store.db
      .prepare(
        "SELECT message_id FROM turnless_meeting_lines WHERE meeting_id=? ORDER BY sequence LIMIT 1",
      )
      .get(meeting)?.message_id;
    const body = `Decision ${decisionId} recorded`;
    store.register([{ id: "human:desktop", title: actorTitle(store, "human:desktop") }]);
    store.post({
      id,
      title: room.title,
      body,
      author: principal.actor,
      ...(root ? { parentId: root } : {}),
      recipients: [principal.actor],
      metadata: { meeting, system: "decision", decisionId, lineId },
    });
    store.db.prepare("DELETE FROM jobs WHERE message_id=?").run(id);
    store.db
      .prepare("INSERT INTO turnless_coordination_messages VALUES(?,1,?,0)")
      .run(id, room.project_id);
    store.db
      .prepare(
        "INSERT INTO turnless_meeting_lines(meeting_id,message_id,author,reply_to,created_at) VALUES(?,?,?,?,?)",
      )
      .run(meeting, id, principal.actor, lineId, store.now());
    const systemLine = store.db
      .prepare("SELECT * FROM turnless_meeting_lines WHERE message_id=?")
      .get(id);
    queueMeetingCopies(store, room, systemLine, body, undefined, true);
    return decisionId;
  });
}
