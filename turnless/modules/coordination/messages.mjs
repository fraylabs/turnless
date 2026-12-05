// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { createHash } from "node:crypto";
import { readRoster } from "./roster.mjs";
import { releaseReadyMessageWaits } from "./tasks.mjs";
import { appendMeetingLine } from "./meetings.mjs";

function archivedMember(to) {
  return Object.assign(Error(`Message refused: member '${to}' is archived`), { archived: true });
}

/** True when the Board member bound to this actor is archived (roster or recipient row). */
export function isArchivedActor(store, principal, actor, projectId) {
  if (store.db.prepare("SELECT archived FROM recipients WHERE id=?").get(actor)?.archived) return true;
  const native = store.db
    .prepare("SELECT native_thread_id FROM turnless_task_members WHERE project_id=? AND actor=?")
    .get(projectId, actor)?.native_thread_id;
  if (!native) return false;
  // Same rule as the delivery bounce: a bound thread that is missing from the thread
  // list, archived or deleted is gone. The live list hands over active threads only,
  // so an archived seat is usually absent, and messageRecipient alone calls that unknown.
  if (principal.rosterThreads) {
    const thread = principal.rosterThreads.find((t) => t.id === native);
    if (!thread || thread.archivedAt || thread.deletedAt) return true;
  }
  try {
    messageRecipient(store, principal, native);
    return false;
  } catch (cause) {
    return cause.archived === true;
  }
}

export function messageRecipient(store, principal, to) {
  if (typeof to !== "string" || !to.trim()) throw Error("Message recipient 'to' is required");
  const bindings = store.db.prepare("SELECT * FROM turnless_task_members").all();
  const threads =
    principal.rosterThreads ??
    bindings.map((m) => ({
      id: m.native_thread_id,
      projectId: m.project_id,
      title:
        store.db.prepare("SELECT title FROM recipients WHERE id=?").get(m.actor)?.title ?? m.actor,
    }));
  const roster = readRoster(
    store,
    principal.projectId,
    threads,
    new Set(threads.map((t) => t.projectId)),
    true,
  );
  const matches = roster.members.filter((m) => m.id === to || m.aliases.includes(to));
  if (!matches.length) {
    const thread = threads.find((t) => t.id === to && !t.deletedAt);
    if (
      thread &&
      !new Set(principal.attachedProjectIds ?? [principal.projectId]).has(thread.projectId)
    )
      throw Error(`Message refused: member '${to}' is on another Board`);
    if (thread)
      throw Error(
        `Message refused: '${to}' is a thread but not a Board member; a roster administrator can add it with roster.put`,
      );
    throw Error(`Message refused: unknown member '${to}'`);
  }
  if (matches.length !== 1) throw Error(`Message refused: member '${to}' is ambiguous`);
  const member = matches[0];
  if (member.lifecycle === "archived") throw archivedMember(to);
  if (!new Set(principal.attachedProjectIds ?? [principal.projectId]).has(member.projectId))
    throw Error(`Message refused: member '${to}' is on another Board`);
  const actor =
    bindings.find((m) => m.project_id === member.projectId && m.native_thread_id === member.id)
      ?.actor ??
    principal.memberBindings?.find((m) => m.nativeThreadId === member.id)?.actor ??
    member.id;
  if (store.db.prepare("SELECT archived FROM recipients WHERE id=?").get(actor)?.archived)
    throw archivedMember(to);
  return { ...member, actor };
}

/** Who a message goes to: one seat, several seats, or a whole audience (admins only). */
export const AUDIENCES = ["team", "everyone"];
/**
 * How it arrives. now: into a running turn as well (stop-doing-that); normal: wakes an
 * idle seat, otherwise rides with its next turn; fyi: waits in the digest.
 */
export const URGENCIES = ["now", "normal", "fyi"];

/** The urgency a message asks for, from `urgency` or the older `notify` flag. */
export function messageUrgency(input) {
  if (input.urgency !== undefined) {
    if (input.notify !== undefined)
      throw Error("Message refused: give urgency only; notify is the older form of it");
    if (!URGENCIES.includes(input.urgency))
      throw Error("Message refused: urgency must be now, normal or fyi");
    return input.urgency;
  }
  if (input.notify !== undefined && typeof input.notify !== "boolean")
    throw Error("Message refused: notify must be true or false");
  return input.notify === false ? "fyi" : "normal";
}

/** Audience and urgency badges for a Board message; null for tasks and other posts. */
export function messageBadges(store, message) {
  if (message.kind !== "message") return null;
  const { audience, urgency } = message.metadata ?? {};
  if (AUDIENCES.includes(audience) || audience === "seat" || audience === "seats")
    if (URGENCIES.includes(urgency)) return { audience, urgency };
  // Sent before messages carried their badges: work them out from how they were queued.
  const copies = store.db
    .prepare("SELECT id FROM messages WHERE parent_id=? AND id LIKE 'turnless-announcement-copy:%'")
    .all(message.id)
    .map((row) => row.id);
  const ids = message.id.startsWith("turnless-announcement:") ? copies : [message.id];
  const table = (name) =>
    store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const placeholders = ids.map(() => "?").join(",") || "NULL";
  const quiet =
    table("turnless_message_digest") &&
    store.db
      .prepare(`SELECT 1 FROM turnless_message_digest WHERE message_id IN (${placeholders})`)
      .get(...ids);
  const urgent =
    table("turnless_message_deliveries") &&
    store.db
      .prepare(
        `SELECT 1 FROM turnless_message_deliveries WHERE message_id IN (${placeholders}) AND urgent!=0`,
      )
      .get(...ids);
  return {
    audience: message.id.startsWith("turnless-announcement:") ? "team" : "seat",
    urgency: quiet ? "fyi" : urgent ? "now" : "normal",
  };
}

export function sendMessage(store, principal, input) {
  const urgency = messageUrgency(input);
  if (!Array.isArray(input.to)) return sendOne(store, principal, input, urgency, "seat");
  if (!input.to.length || input.to.length > 50)
    throw Error("Message refused: 'to' needs between 1 and 50 seats");
  if (input.to.some((to) => AUDIENCES.includes(to)))
    throw Error("Message refused: 'team' and 'everyone' go on their own in 'to', not in a list");
  if (new Set(input.to).size !== input.to.length)
    throw Error("Message refused: a seat is listed twice in 'to'");
  if (input.id !== undefined && input.to.length > 1)
    throw Error("Message refused: id is for one recipient; leave it out for several seats");
  return store.tx(() => {
    const sent = input.to.map((to) =>
      sendOne(store, principal, { ...input, to }, urgency, input.to.length > 1 ? "seats" : "seat"),
    );
    return {
      ids: sent.map((m) => m.id),
      to: sent.map((m) => m.to),
      delivery: sent[0].delivery,
      urgency,
    };
  });
}

function sendOne(store, principal, input, urgency, audience) {
  return store.tx(() => {
    if (!principal?.projectId || store.resolveRecipient(principal.actor) !== principal.actor)
      throw Error("Exact verified actor required");
    if (typeof input.body !== "string" || !input.body.trim())
      throw Error("Message refused: body is required");
    let to = input.to;
    if (input.parentId) {
      const target = store.db.prepare("SELECT metadata FROM messages WHERE id=?").get(input.parentId);
      if (target && JSON.parse(target.metadata ?? "{}").meeting) throw Error("Message refused: use meeting.say for meeting lines");
      const parent = store.db
        .prepare(`SELECT m.author FROM messages m
        JOIN turnless_coordination_messages p ON p.message_id=m.id AND p.revision=m.revision
        WHERE m.id=?`)
        .get(input.parentId);
      if (!parent) throw Error("Message refused: reply target is not on this Board");
      if (to === undefined && parent.author === principal.actor)
        throw Error(
          "Message refused: that message is yours; give 'to' to say who the reply is for",
        );
      if (to === undefined) to = parent.author;
    }
    const recipient = messageRecipient(store, principal, to);
    // A reply's thread is part of its identity: the same short answer under two
    // different messages is two replies, not a conflicting retry.
    const id =
      input.id ??
      `turnless-message:${createHash("sha256")
        .update(
          JSON.stringify(
            input.parentId
              ? [principal.actor, recipient.id, input.body, input.parentId]
              : [principal.actor, recipient.id, input.body],
          ),
        )
        .digest("hex")}`;
    const title = input.title ?? (input.body.split(/\r?\n/, 1)[0].trim().slice(0, 80) || "Message");
    const quiet = urgency === "fyi";
    if (quiet) installDigestSchema(store);
    const existing = quiet
      ? store.db
          .prepare(
            `SELECT recipient,project_id,sender_project_id FROM turnless_message_digest
            WHERE message_id=?`,
          )
          .get(id)
      : store.db.prepare("SELECT * FROM turnless_message_deliveries WHERE message_id=?").get(id);
    if (store.db.prepare("SELECT 1 FROM messages WHERE id=?").get(id)) {
      const m = store.get(id);
      if (
        !existing ||
        m.author !== principal.actor ||
        m.title !== title ||
        m.body !== input.body ||
        m.parentId !== (input.parentId ?? null) ||
        existing.recipient !== recipient.actor ||
        existing.sender_project_id !== principal.projectId ||
        existing.project_id !== recipient.projectId
      )
        throw Error("Stable ID conflicts with existing message");
    } else if (quiet) {
      queueDigest(store, {
        id,
        title,
        body: input.body,
        parentId: input.parentId,
        author: principal.actor,
        recipient: recipient.actor,
        projectId: recipient.projectId,
        senderProjectId: principal.projectId,
        metadata: { audience, urgency },
      });
    } else {
      queueMessage(store, {
        id,
        title,
        body: input.body,
        parentId: input.parentId,
        author: principal.actor,
        recipient: recipient.actor,
        projectId: recipient.projectId,
        senderProjectId: principal.projectId,
        urgent: urgency === "now",
        metadata: { audience, urgency },
      });
      releaseReadyMessageWaits(
        store,
        recipient.projectId,
        principal.actor,
        recipient.actor,
        id,
        input.parentId,
      );
    }
    return { id, to: recipient.id, delivery: quiet ? "digest" : "queued", urgency };
  });
}

// Only the trusted desktop IPC boundary calls this: a reply the person writes in the
// phone or Mac app, posted as the human. The message ID comes from the mutation ID, so a
// retried reply lands once; sendMessage refuses a reused ID with different content.
export function replyAsHuman(store, projectId, input) {
  const allowed = new Set(["mutationId", "parentId", "body"]);
  if (!input || Object.keys(input).some((key) => !allowed.has(key)))
    throw Error("Unsupported reply field");
  if (typeof input.mutationId !== "string" || !input.mutationId || input.mutationId.length > 200)
    throw Error("Invalid reply mutation ID");
  if (typeof input.parentId !== "string" || !input.parentId) throw Error("Reply needs a message");
  if (typeof input.body !== "string" || input.body.length > 16_000) throw Error("Invalid reply");
  return sendMessage(
    store,
    { actor: "human:desktop", projectId, kind: "human" },
    {
      id: `turnless-message:human-reply:${input.mutationId}`,
      parentId: input.parentId,
      body: input.body,
      urgency: "normal",
    },
  );
}

// The native loop owns these fresh messages; no legacy Board job may wake them.
export function queueMessage(
  store,
  {
    id,
    title,
    body,
    parentId,
    author,
    recipient,
    projectId,
    senderProjectId,
    urgent = false,
    metadata,
  },
) {
  store.post({ id, title, body, parentId, author, recipients: [recipient], metadata });
  store.db.prepare("DELETE FROM jobs WHERE message_id=?").run(id);
  store.db
    .prepare("INSERT INTO turnless_coordination_messages VALUES(?,1,?,0)")
    .run(id, senderProjectId);
  store.db
    .prepare(`INSERT INTO turnless_message_deliveries
    (message_id,recipient,project_id,sender_project_id,state,created_at,updated_at,urgent)
    VALUES(?,?,?,?,'queued',?,?,?)`)
    .run(id, recipient, projectId, senderProjectId, store.now(), store.now(), Number(urgent));
}

/** An fyi message: no delivery; it waits in the recipient's digest until they read it. */
export function queueDigest(
  store,
  { id, title, body, parentId, author, recipient, projectId, senderProjectId, metadata },
) {
  installDigestSchema(store);
  store.post({ id, title, body, parentId, author, recipients: [recipient], metadata });
  store.db.prepare("DELETE FROM jobs WHERE message_id=?").run(id);
  store.db
    .prepare("INSERT INTO turnless_coordination_messages VALUES(?,1,?,0)")
    .run(id, senderProjectId);
  store.db
    .prepare("INSERT INTO turnless_message_digest VALUES(?,?,?,?,?)")
    .run(id, recipient, projectId, senderProjectId, store.now());
}

function installDigestSchema(store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS turnless_message_digest (
      message_id TEXT PRIMARY KEY REFERENCES messages(id), recipient TEXT NOT NULL,
      project_id TEXT NOT NULL, sender_project_id TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS turnless_message_digest_recipient
      ON turnless_message_digest(recipient,created_at);
    CREATE TABLE IF NOT EXISTS turnless_digest_reads (
      recipient TEXT PRIMARY KEY, read_at TEXT NOT NULL);`);
}

/**
 * fyi messages to the caller, grouped by author. Without `since`,
 * returns those not yet read through a digest, then marks them read.
 */
export function readDigest(store, principal, input = {}) {
  if (input.since !== undefined && Number.isNaN(Date.parse(input.since)))
    throw Error("Digest 'since' must be an ISO date-time");
  const limit = input.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw Error("Limit must be 1–200");
  return store.tx(() => {
    installDigestSchema(store);
    const since =
      input.since !== undefined
        ? new Date(input.since).toISOString()
        : (store.db
            .prepare("SELECT read_at FROM turnless_digest_reads WHERE recipient=?")
            .get(principal.actor)?.read_at ?? "");
    const rows = store.db
      .prepare(
        `SELECT message_id,created_at FROM turnless_message_digest
        WHERE recipient=? AND created_at>? ORDER BY created_at LIMIT ?`,
      )
      .all(principal.actor, since, limit + 1);
    const shown = rows.slice(0, limit);
    const groups = new Map();
    for (const row of shown) {
      const m = store.get(row.message_id);
      const author =
        store.db
          .prepare("SELECT native_thread_id FROM turnless_task_members WHERE actor=?")
          .get(m.author)?.native_thread_id ?? m.author;
      const name =
        store.db.prepare("SELECT title FROM recipients WHERE id=?").get(m.author)?.title ?? author;
      if (!groups.has(author)) groups.set(author, { from: author, name, updates: [] });
      groups.get(author).updates.push({
        id: m.id,
        date: row.created_at,
        title: m.title,
        body: m.body,
        ...(m.parentId ? { parentId: m.parentId } : {}),
      });
    }
    if (input.since === undefined && shown.length)
      store.db
        .prepare(
          `INSERT INTO turnless_digest_reads VALUES(?,?)
          ON CONFLICT(recipient) DO UPDATE SET read_at=excluded.read_at`,
        )
        .run(principal.actor, shown.at(-1).created_at);
    return { groups: [...groups.values()], more: rows.length > limit };
  });
}

/** One ID per sender, recipient, input key and reply target, so a retried link send lands on the same message. */
export function linkedMessageId(senderStandIn, recipientStandIn, key, parentId) {
  return `turnless-message:link:${createHash("sha256")
    .update(JSON.stringify([senderStandIn, recipientStandIn, key, parentId]))
    .digest("hex")}`;
}

/**
 * A message across the one configured link between two seats on separate Boards. The
 * recipient's Board gets it queued like any message (same wake, queue and input cap);
 * the sender's Board keeps its own copy under the same id, so replies thread by
 * parentId on both sides. Only the sender's title and body cross.
 */
export function sendLinkedMessage(local, remote, { link, to, sender, recipient }, input) {
  const urgency = messageUrgency(input);
  if (urgency === "fyi")
    throw Error(`Message refused: messages to '${to}' wake the recipient; use normal or now`);
  if (typeof input.body !== "string" || !input.body.trim())
    throw Error("Message refused: body is required");
  if (
    input.parentId &&
    !(isLinkedMessage(local, input.parentId, link) && isLinkedMessage(remote, input.parentId, link))
  )
    throw Error(`Message refused: the reply target isn't a message between you and '${to}'`);
  const id = linkedMessageId(
    sender.standIn,
    recipient.standIn,
    input.id ?? input.body,
    input.parentId ?? null,
  );
  const title = input.title ?? (input.body.split(/\r?\n/, 1)[0].trim().slice(0, 80) || "Message");
  const metadata = { audience: "seat", urgency, link };
  const same = (store, author) => {
    if (!store.db.prepare("SELECT 1 FROM messages WHERE id=?").get(id)) return false;
    const m = store.get(id);
    if (
      m.author !== author ||
      m.title !== title ||
      m.body !== input.body ||
      m.parentId !== (input.parentId ?? null)
    )
      throw Error("Stable ID conflicts with existing message");
    return true;
  };
  remote.tx(() => {
    remote.register([{ id: sender.standIn, title: sender.title }]);
    // A reply to a relayed meeting line belongs in the room, not in the
    // local link seat's direct messages. The stand-in cannot wake itself.
    const meetingReply = input.parentId && remote.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turnless_meeting_link_outbox'").get()
      ? remote.db.prepare("SELECT meeting_id,message_id FROM turnless_meeting_link_outbox WHERE linked_message_id=? AND actor=?").get(input.parentId,sender.standIn)
      : undefined;
    if (meetingReply) {
      appendMeetingLine(remote,{actor:sender.standIn,projectId:recipient.projectId},{meeting:meetingReply.meeting_id,messageId:id,body:input.body,replyTo:meetingReply.message_id});
      return;
    }
    if (same(remote, sender.standIn)) return;
    queueMessage(remote, {
      id,
      title,
      body: input.body,
      parentId: input.parentId,
      author: sender.standIn,
      recipient: recipient.actor,
      projectId: recipient.projectId,
      // Only the text crosses: the recipient's Board keeps none of the sender Board's ids.
      senderProjectId: recipient.projectId,
      urgent: urgency === "now",
      metadata,
    });
    releaseReadyMessageWaits(
      remote,
      recipient.projectId,
      sender.standIn,
      recipient.actor,
      id,
      input.parentId,
    );
  });
  local.tx(() => {
    local.register([{ id: recipient.standIn, title: recipient.title }]);
    if (same(local, sender.actor)) return;
    local.post({
      id,
      title,
      body: input.body,
      parentId: input.parentId,
      author: sender.actor,
      recipients: [recipient.standIn],
      metadata,
    });
    local.db
      .prepare("INSERT INTO turnless_coordination_messages VALUES(?,1,?,0)")
      .run(id, sender.projectId);
  });
  return { id, to, delivery: "queued", urgency };
}

/** Whether a message on this Board came across the named link. */
export function isLinkedMessage(store, id, link) {
  const row = store.db.prepare("SELECT metadata FROM messages WHERE id=?").get(id);
  return row !== undefined && JSON.parse(row.metadata ?? "{}").link === link;
}

/**
 * Bounces of linked messages on this Board, not yet sent back across. A linked message's
 * sender is on another Board, so its bounce is relayed there (relayLinkBounce) instead.
 */
export function linkBounces(store) {
  const has = (name) =>
    store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(name) !== undefined;
  if (!has("turnless_message_deliveries")) return [];
  return store.db
    .prepare(`SELECT d.message_id AS id FROM turnless_message_deliveries d JOIN messages m ON m.id=d.message_id
    WHERE d.state='bounced' AND json_extract(m.metadata,'$.link') IS NOT NULL${
      has("turnless_link_bounces_relayed")
        ? " AND d.message_id NOT IN (SELECT message_id FROM turnless_link_bounces_relayed)"
        : ""
    }`)
    .all()
    .map((row) => row.id);
}

const isTurnLengthRefusal = (cause) => /length of at most|input (?:is )?too long/i.test(cause);
const turnLengthReason = "the turn was too long for the agent to accept";

export function messageBounceBody(title, recipient, cause) {
  const detail = isTurnLengthRefusal(cause)
    ? turnLengthReason
    : String(cause ?? "").trim().replace(/[.\s]+$/, "");
  return `Your message '${title}' to ${recipient} couldn't be delivered: ${detail || "the agent didn't receive it"}.`;
}

// Linked Boards only exchange the reason category. Provider diagnostics belong
// to the recipient's own Board.
export function linkBounceCause(store, id) {
  const cause = store.db.prepare("SELECT cause FROM turnless_message_deliveries WHERE message_id=?")
    .get(id)?.cause ?? "";
  if (isTurnLengthRefusal(cause)) return turnLengthReason;
  if (/gone or archived/i.test(cause)) return "the recipient's chat was removed or archived";
  if (/tool.*(?:unavailable|not available)/i.test(cause)) return "the agent's Turnless tool was unavailable";
  if (/provider|session|start/i.test(cause)) return "the agent couldn't start a turn to receive it";
  return "the agent didn't receive it after Turnless retried";
}

/**
 * Tell the sender, on its own Board, that its linked message bounced. The sender's copy
 * on that Board names it. Returns false when this Board holds no such copy.
 */
export function relayLinkBounce(store, id, cause) {
  const has = (name) =>
    store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(name) !== undefined;
  if (!has("turnless_coordination_messages")) return false;
  const copy = store.db
    .prepare(`SELECT m.author,m.metadata,c.project_id FROM messages m
    JOIN turnless_coordination_messages c ON c.message_id=m.id WHERE m.id=?`)
    .get(id);
  if (!copy || JSON.parse(copy.metadata ?? "{}").link === undefined) return false;
  // The recipient's copy was queued for delivery; the sender's copy never is.
  if (
    has("turnless_message_deliveries") &&
    store.db.prepare("SELECT 1 FROM turnless_message_deliveries WHERE message_id=?").get(id)
  )
    return false;
  const bounceId = `turnless-message-bounce:${id}`;
  if (store.db.prepare("SELECT 1 FROM messages WHERE id=?").get(bounceId)) return true;
  const sender = store.db.prepare("SELECT archived FROM recipients WHERE id=?").get(copy.author);
  if (!sender || sender.archived) return true; // Nobody left to tell.
  const m = store.get(id);
  const to = store.db
    .prepare(
      "SELECT r.title FROM message_recipients x JOIN recipients r ON r.id=x.recipient_id WHERE x.message_id=?",
    )
    .get(id);
  store.tx(() => {
    store.register([{ id: "turnless:messages", title: "Turnless" }]);
    queueMessage(store, {
      id: bounceId,
      title: `Message couldn't be delivered: ${m.title}`,
      body: messageBounceBody(m.title, to?.title ?? "the linked seat", cause),
      author: "turnless:messages",
      recipient: copy.author,
      projectId: copy.project_id,
      senderProjectId: copy.project_id,
    });
  });
  return true;
}

export function markLinkBounceRelayed(store, id) {
  store.db.exec(
    "CREATE TABLE IF NOT EXISTS turnless_link_bounces_relayed (message_id TEXT PRIMARY KEY)",
  );
  store.db.prepare("INSERT OR IGNORE INTO turnless_link_bounces_relayed VALUES(?)").run(id);
}
