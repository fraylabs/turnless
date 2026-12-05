// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
// Messages to the whole team or everyone: one Board record from a roster
// administrator, plus one ordinary per-recipient copy that follows the message's
// urgency like any other message (now, normal or fyi). A new or compacted
// conversation lists the week's ones in "Where you are".
import { createHash } from "node:crypto";
import { messageRecipient, messageUrgency, queueDigest, queueMessage } from "./messages.mjs";
import { isRosterAdministrator, readRoster } from "./roster.mjs";

export const ANNOUNCEMENT_PREFIX = "turnless-announcement:";
/** Per-recipient deliveries; `list` hides them so the Board shows each announcement once. */
export const ANNOUNCEMENT_COPY_PREFIX = "turnless-announcement-copy:";

/** The older announce command: urgent is now, otherwise normal; includeWorkers is everyone. */
export function announce(store, principal, input) {
  if (typeof input.key !== "string" || !input.key.trim())
    throw Error("Announcement refused: key is required");
  return broadcast(store, principal, {
    key: input.key,
    title: input.title,
    body: input.body,
    to: input.includeWorkers === true ? "everyone" : "team",
    urgency: input.urgent === true ? "now" : "normal",
  });
}

/** message to 'team' (owners and services) or 'everyone' (workers too). */
export function broadcast(store, principal, input) {
  if (!isRosterAdministrator(principal))
    throw Error("Only company administrators can message the team or everyone");
  if (typeof input.body !== "string" || !input.body.trim())
    throw Error("Message refused: body is required");
  if (input.parentId !== undefined)
    throw Error("Message refused: a reply goes to the seat that wrote the message, not the team");
  const urgency = messageUrgency(input);
  const audience = input.to;
  const key =
    input.key ??
    input.id?.replace(/^turnless-announcement:/, "") ??
    createHash("sha256")
      .update(JSON.stringify([principal.actor, audience, input.body]))
      .digest("hex")
      .slice(0, 32);
  if (typeof key !== "string" || !key.trim()) throw Error("Message refused: key is required");
  const title =
    input.title ?? (input.body.split(/\r?\n/, 1)[0].trim().slice(0, 80) || "Announcement");
  const id = `${ANNOUNCEMENT_PREFIX}${key}`;
  const metadata = { audience, urgency };
  return store.tx(() => {
    if (store.db.prepare("SELECT 1 FROM messages WHERE id=?").get(id)) {
      const existing = store.get(id);
      if (existing.author !== principal.actor || existing.body !== input.body)
        throw Error("Stable key conflicts with an earlier announcement");
      const copies = store.db
        .prepare("SELECT count(*) AS n FROM messages WHERE parent_id=?")
        .get(id).n;
      return { id, recipients: copies, to: audience, urgency };
    }
    const members = readRoster(
      store,
      principal.projectId,
      principal.rosterThreads ?? [],
      principal.attachedProjectIds,
    ).members.filter(
      (member) =>
        member.lifecycle === "active" &&
        member.id !== principal.nativeThreadId &&
        (audience === "everyone" || member.role !== "worker"),
    );
    const recipients = [];
    for (const member of members) {
      try {
        recipients.push(messageRecipient(store, principal, member.id));
      } catch {
        // A member whose thread is gone simply misses it; the Board record remains.
      }
    }
    store.post({
      id,
      title,
      body: input.body,
      author: principal.actor,
      recipients: recipients.map((r) => r.actor),
      metadata,
    });
    store.db.prepare("DELETE FROM jobs WHERE message_id=?").run(id);
    store.db
      .prepare("INSERT INTO turnless_coordination_messages VALUES(?,1,?,0)")
      .run(id, principal.projectId);
    const to = audience === "everyone" ? "everyone" : "the whole team";
    for (const recipient of recipients) {
      const copy = {
        id: `${ANNOUNCEMENT_COPY_PREFIX}${key}:${recipient.actor}`,
        title: `Announcement: ${title}`,
        body: `${input.body}\n\n(Message to ${to}; no reply needed.)`,
        parentId: id,
        author: principal.actor,
        recipient: recipient.actor,
        projectId: recipient.projectId,
        senderProjectId: principal.projectId,
        metadata,
      };
      if (urgency === "fyi") queueDigest(store, copy);
      // A team or everyone message never wakes a task waiting on this sender.
      else queueMessage(store, { ...copy, urgent: urgency === "now" });
    }
    return { id, recipients: recipients.length, to: audience, urgency };
  });
}

/** The latest announcements, newest first, for seat briefs. */
export function recentAnnouncements(store, limit = 3) {
  return store.db
    .prepare(
      `SELECT m.id FROM messages m WHERE m.id LIKE '${ANNOUNCEMENT_PREFIX}%'
      ORDER BY m.rowid DESC LIMIT ?`,
    )
    .all(limit)
    .map((row) => store.get(row.id))
    .map((m) => ({ id: m.id, title: m.title, body: m.body, date: m.date }));
}

/** Company basics followed by the latest announcements, as a seat brief opens. */
export function withAnnouncements(basics, announcements) {
  if (!announcements.length) return basics;
  const recent = announcements
    .map((a) => `- ${String(a.date).slice(0, 10)}: ${a.body.trim().slice(0, 600)}`)
    .join("\n");
  return `${basics.trim()}\n\nRecent announcements:\n${recent}`.trim();
}
