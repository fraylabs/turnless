// Copyright (c) 2026 BRAIN TRUST PRIVATE LIMITED (Fray)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardStore } from "@turnless/board-engine";
import { installCoordinationSource } from "../modules/coordination/source-schema.mjs";
import { bindTaskMembers, installTaskSchema } from "../modules/coordination/tasks.mjs";
import { installRosterSchema } from "../modules/coordination/roster.mjs";
import { executeCommand } from "../modules/coordination/commands.mjs";
import { seedCompanySeatSettings } from "../modules/company-seat-settings.mjs";
import {
  installMeetingSchema,
  createMeeting,
  appendMeetingLine,
  readMeeting,
  closeMeeting,
  recordMeetingDecision,
  listMeetings,
  meetingTranscript,
  prepareMeetingLink,
  finishMeetingLink,
} from "../modules/coordination/meetings.mjs";
import {
  beginMessageDelivery,
  settleMessageDelivery,
  bounceMessage,
} from "../modules/coordination/delivery.mjs";
import { relayMeetingLink } from "../modules/coordination/meeting-link.mjs";
import { sendLinkedMessage } from "../modules/coordination/messages.mjs";
import {
  humanMeetingStart,
  humanMeetingSay,
  humanMeetingDecision,
  humanMeetingTranscript,
  humanMeetingMentions,
} from "../modules/coordination/meeting-human.mjs";
import { searchBoard } from "../modules/coordination/records.mjs";

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "turnless-meeting-")));
  const store = new BoardStore({ path: join(dir, "board.sqlite") });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.register(
    ["human:desktop", "starter", "member", "outsider"].map((id) => ({ id, title: id })),
  );
  installCoordinationSource(store);
  installTaskSchema(store);
  installMeetingSchema(store);
  const members = [
    {
      actor: "human:desktop",
      kind: "human",
      projectId: "p",
      name: "Fixture Lead",
      aliases: ["fixture-lead"],
    },
    { actor: "starter", kind: "seat", projectId: "p", name: "Starter", aliases: ["starter"] },
    { actor: "member", kind: "seat", projectId: "p", name: "Member", aliases: ["member"] },
  ];
  return {
    store,
    dir,
    members,
    starter: { actor: "starter", projectId: "p" },
    member: { actor: "member", projectId: "p" },
    human: { actor: "human:desktop", projectId: "p" },
    outsider: { actor: "outsider", projectId: "p" },
  };
}

test("meetings and lines are idempotent, cursors are per member, and reads require membership", (t) => {
  const { store, members, starter, member, outsider } = fixture(t);
  const input = { id: "meeting-1", title: "Test", members };
  createMeeting(store, starter, input);
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM turnless_message_deliveries").get().n,
    0,
  );
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM turnless_message_digest").get().n, 1);
  assert.equal(createMeeting(store, starter, input).id, "meeting-1");
  assert.throws(() => createMeeting(store, starter, { ...input, title: "Other" }), /conflicts/);
  const line = { meeting: input.id, messageId: "line-1", body: "Hello" };
  appendMeetingLine(store, starter, line);
  assert.equal(appendMeetingLine(store, starter, line).message_id, "line-1");
  assert.throws(() => appendMeetingLine(store, starter, { ...line, body: "Other" }), /conflicts/);
  assert.deepEqual(
    readMeeting(store, member, input.id).lines.map((l) => l.body),
    ["Starter started the meeting", "Hello"],
  );
  assert.deepEqual(readMeeting(store, member, input.id).lines, []);
  assert.deepEqual(
    readMeeting(store, starter, input.id).lines.map((l) => l.body),
    ["Starter started the meeting", "Hello"],
  );
  assert.throws(() => readMeeting(store, outsider, input.id), /not a member/);
  assert.throws(
    () =>
      appendMeetingLine(store, member, {
        meeting: input.id,
        messageId: "line-2",
        body: "Hello",
        replyTo: "foreign",
      }),
    /not in this meeting/,
  );
});

test("only the user or the starter can close; closed meetings reject new lines", (t) => {
  const { store, members, starter, member, human } = fixture(t);
  createMeeting(store, starter, { id: "meeting-2", title: "Test", members });
  assert.throws(() => closeMeeting(store, member, "meeting-2"), /Only the user/);
  assert.equal(closeMeeting(store, human, "meeting-2").state, "closed");
  assert.equal(closeMeeting(store, human, "meeting-2").state, "closed");
  assert.deepEqual(
    readMeeting(store, member, "meeting-2").lines.map((l) => l.body),
    ["Starter started the meeting", "Fixture Lead closed the meeting"],
  );
  assert.equal(
    store.db.prepare("SELECT count(*) AS n FROM turnless_message_deliveries").get().n,
    0,
  );
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM turnless_message_digest").get().n, 3);
  assert.throws(
    () =>
      appendMeetingLine(store, member, { meeting: "meeting-2", messageId: "late", body: "Late" }),
    /closed/,
  );
});

test("a wake includes earlier unseen lines and advances only through the delivered context", (t) => {
  const { store, members, starter, member } = fixture(t);
  createMeeting(store, starter, { id: "meeting-3", title: "Risk", members });
  appendMeetingLine(store, member, {
    meeting: "meeting-3",
    messageId: "quiet",
    body: "A first fact\nA second line",
  });
  appendMeetingLine(store, member, {
    meeting: "meeting-3",
    messageId: "wake",
    body: "@starter please answer",
  });
  appendMeetingLine(store, member, { meeting: "meeting-3", messageId: "wake-again", body: "@starter another point" });
  const delivery = beginMessageDelivery(store, "p", "starter", "delivery-1");
  assert.ok(delivery);
  const prompt = delivery.text;
  assert.match(prompt, /> A first fact\n> A second line/);
  assert.match(prompt, /@starter please answer/);
  assert.match(prompt, /One point per line/);
  assert.match(prompt, /Reply to meeting lines with meeting.say/);
  assert.doesNotMatch(prompt, /Reply with message and parentId/);
  appendMeetingLine(store, member, {
    meeting: "meeting-3",
    messageId: "later",
    body: "A later fact",
  });
  settleMessageDelivery(store, delivery.commandId);
  assert.deepEqual(
    readMeeting(store, starter, "meeting-3").lines.map((l) => l.body),
    ["A later fact"],
  );
});

test("meeting copies cannot be replied to as direct messages or bounce to their authors", (t) => {
  const { store, members, starter, member } = fixture(t);
  createMeeting(store, starter, { id: "no-direct", title: "Test", members });
  appendMeetingLine(store, member, {
    meeting: "no-direct",
    messageId: "line-direct",
    body: "@starter please reply",
  });
  const copy = store.db
    .prepare("SELECT message_id FROM turnless_message_deliveries WHERE recipient=?")
    .get("starter").message_id;
  for (const parentId of ["line-direct", copy])
    assert.throws(
      () => executeCommand(store, starter, { command: "message", parentId, body: "reply" }),
      /use meeting.say/,
    );
  bounceMessage(store, copy, "failed");
  assert.equal(
    store.db.prepare("SELECT 1 FROM messages WHERE id=?").get(`turnless-message-bounce:${copy}`),
    undefined,
  );
});

test("long meeting delivery is bounded and points to the complete transcript", (t) => {
  const { store, members, starter, member } = fixture(t);
  createMeeting(store, starter, { id: "long-room", title: "Test", members });
  for (let i = 0; i < 10; i++)
    appendMeetingLine(store, member, {
      meeting: "long-room",
      messageId: `long-${i}`,
      body: `${i} ${"x".repeat(5000)}`,
    });
  appendMeetingLine(store, member, {
    meeting: "long-room",
    messageId: "long-wake",
    body: "@starter please respond",
  });
  const delivery = beginMessageDelivery(store, "p", "starter", "long-delivery");
  const prompt = delivery.text;
  assert.ok(prompt.length < 22000);
  assert.match(prompt, /Earlier lines: meeting.read/);
  assert.match(prompt, /long-wake/);
  assert.doesNotMatch(prompt, /long-0/);
  settleMessageDelivery(store, delivery.commandId);
});

test("Board search shows a meeting line once rather than its delivery copies", (t) => {
  const { store, members, starter } = fixture(t);
  createMeeting(store, starter, { id: "meeting-search", title: "Search", members });
  appendMeetingLine(store, starter, {
    meeting: "meeting-search",
    messageId: "search-line",
    body: "A distinctive meeting fact",
  });
  assert.deepEqual(
    searchBoard(store, { query: "distinctive meeting fact" }).results.map((r) => r.id),
    ["search-line"],
  );
  assert.deepEqual(
    executeCommand(store, starter, {
      command: "list",
      search: "distinctive meeting fact",
    }).messages.map((r) => r.id),
    ["search-line"],
  );
});

test("phone mentions include only explicit Fixture Lead mentions, without line text", (t) => {
  const { store, members, starter, human } = fixture(t);
  createMeeting(store, starter, { id: "meeting-push", title: "Planning", members });
  appendMeetingLine(store, starter, {
    meeting: "meeting-push",
    messageId: "mention",
    body: "@fixture-lead please look",
  });
  appendMeetingLine(store, starter, {
    meeting: "meeting-push",
    messageId: "not-mention",
    body: "Email x@fixture.invalid or @fixture-lead-extra",
  });
  appendMeetingLine(store, human, {
    meeting: "meeting-push",
    messageId: "self",
    body: "@fixture-lead",
  });
  assert.deepEqual(humanMeetingMentions(store, "p"), [
    {
      id: "mention",
      meetingId: "meeting-push",
      projectId: "p",
      title: "Planning",
      author: "Starter",
    },
  ]);
  assert.deepEqual(humanMeetingMentions(store, "q"), []);
});

test("commands resolve active roster members and refuse outsiders and spoofed members", (t) => {
  const { store, dir } = fixture(t);
  installRosterSchema(store);
  bindTaskMembers(store, "p", [
    { actor: "starter", nativeThreadId: "thread-starter" },
    { actor: "member", nativeThreadId: "thread-member" },
  ]);
  const add = store.db.prepare("INSERT INTO turnless_agent_roster VALUES('p',?,?,?,'active',1)");
  add.run("thread-starter", "owner", null);
  add.run("thread-member", "worker", "thread-starter");
  const rosterThreads = [
    { id: "thread-starter", projectId: "p", title: "Starter" },
    { id: "thread-member", projectId: "p", title: "Member" },
  ];
  const principal = {
    actor: "starter",
    projectId: "p",
    nativeThreadId: "thread-starter",
    rosterThreads,
    attachedProjectIds: new Set(["p"]),
  };
  const input = {
    command: "meeting.start",
    key: "test",
    title: "Risk",
    members: ["thread-member"],
    body: "A fact",
  };
  const room = executeCommand(store, principal, input);
  assert.equal(executeCommand(store, principal, input).id, room.id);
  assert.throws(
    () => executeCommand(store, principal, { ...input, key: "other", members: ["outsider"] }),
    /unknown member/,
  );
  assert.throws(
    () =>
      executeCommand(
        store,
        { ...principal, actor: "outsider" },
        { command: "meeting.read", meeting: room.id },
      ),
    /not a member/,
  );
  seedCompanySeatSettings(dir, {
    lead: "lead-seat",
    recovery: "recovery-seat",
    vault: "vault-seat",
    meetingProfile: { displayName: "Fixture Lead", aliases: ["fixture-lead"] },
  });
  const configured = executeCommand(
    store,
    { ...principal, companyRoot: dir },
    {
      ...input,
      key: "configured",
      body: "@fixture-lead, please review",
    },
  );
  const fromDesktop = humanMeetingStart(
    store,
    "p",
    {
      mutationId: "desktop-start",
      title: "Desktop meeting",
      members: ["thread-starter"],
    },
    { rosterThreads, attachedProjectIds: new Set(["p"]), companyRoot: dir },
  );
  executeCommand(store, principal, {
    command: "meeting.say",
    meeting: fromDesktop.id,
    body: "@fixture-lead, please review",
  });
  const mentions = humanMeetingMentions(store, "p");
  assert.deepEqual(
    mentions.map(({ meetingId }) => meetingId),
    [fromDesktop.id, configured.id],
  );
  for (const { id } of [configured, fromDesktop]) {
    const transcript = humanMeetingTranscript(store, "p", id);
    assert.equal(
      transcript.members.find((member) => member.actor === "human:desktop").display_name,
      "Fixture Lead",
    );
  }

  const line = executeCommand(store, principal, {
    command: "meeting.say",
    meeting: room.id,
    body: "@thread-member please respond",
  });
  assert.ok(line.message_id);
});

test("only the user records a line verbatim, once, with the author and meeting as context", (t) => {
  const { store, members, starter, member, human } = fixture(t);
  createMeeting(store, starter, { id: "meeting-4", title: "Decision", members });
  appendMeetingLine(store, member, {
    meeting: "meeting-4",
    messageId: "decision-line",
    body: "First line\nSecond line",
  });
  assert.throws(
    () => recordMeetingDecision(store, starter, "meeting-4", "decision-line"),
    /Only the user/,
  );
  assert.throws(
    () => recordMeetingDecision(store, human, "meeting-4", "turnless-meeting-start:meeting-4"),
    /System lines/,
  );
  const id = recordMeetingDecision(store, human, "meeting-4", "decision-line");
  assert.equal(recordMeetingDecision(store, human, "meeting-4", "decision-line"), id);
  const d = store.db
    .prepare("SELECT text,question,source,decided_by FROM turnless_decisions WHERE id=?")
    .get(id);
  assert.deepEqual(
    { ...d },
    {
      text: "First line\nSecond line",
      question: "Meeting line by Member",
      source: "meeting-4:decision-line",
      decided_by: "user",
    },
  );
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM turnless_meeting_decisions").get().n, 1);
});

test("link catch-up is bounded and already-covered outbox rows do not wake again", (t) => {
  const { store, members, starter } = fixture(t);
  const actor = "turnless-link:cos";
  createMeeting(store, starter, {
    id: "bounded-link",
    title: "Planning",
    members: [...members, { actor, kind: "link", projectId: "p", name: "CoS", aliases: ["cos"] }],
  });
  for (let i = 0; i < 8; i++)
    appendMeetingLine(store, starter, {
      meeting: "bounded-link",
      messageId: `quiet-${i}`,
      body: `${i} ${"x".repeat(5000)}`,
    });
  appendMeetingLine(store, starter, {
    meeting: "bounded-link",
    messageId: "wake-1",
    body: "@cos first",
  });
  appendMeetingLine(store, starter, {
    meeting: "bounded-link",
    messageId: "wake-2",
    body: "@cos second",
  });
  const pending = prepareMeetingLink(store, "bounded-link", "wake-1", actor);
  assert.ok(pending.body.length < 22000);
  assert.match(pending.body, /Earlier lines: meeting.read/);
  assert.match(pending.body, /@cos second/);
  assert.doesNotMatch(pending.body, /quiet-0/);
  finishMeetingLink(store, "bounded-link", "wake-1", actor, "remote-message");
  assert.equal(prepareMeetingLink(store, "bounded-link", "wake-2", actor), null);
  assert.equal(
    store.db
      .prepare("SELECT state FROM turnless_meeting_link_outbox WHERE meeting_id=? AND message_id=?")
      .get("bounded-link", "wake-2").state,
    "sent",
  );
});

test("a linked reply becomes one meeting line and is never relayed back", (t) => {
  const { store: local, members, starter } = fixture(t);
  const dir = mkdtempSync(join(tmpdir(), "meeting-peer-"));
  const remote = new BoardStore({ path: join(dir, "peer.sqlite") });
  t.after(() => {
    remote.close();
    rmSync(dir, { recursive: true, force: true });
  });
  remote.register([{ id: "cos", title: "CoS" }]);
  installCoordinationSource(remote);
  installTaskSchema(remote);
  const linkMember = {
    actor: "turnless-link:cos",
    kind: "link",
    projectId: "p",
    name: "CoS",
    aliases: ["cos"],
  };
  createMeeting(local, starter, {
    id: "meeting-link",
    title: "Plan",
    members: [...members, linkMember],
  });
  appendMeetingLine(local, starter, {
    meeting: "meeting-link",
    messageId: "ask-cos",
    body: "@cos your view?",
  });
  const link = {
    link: "operator+cos",
    to: "cos",
    sender: {
      actor: "starter",
      standIn: "turnless-link:operator",
      projectId: "p",
      title: "Operator",
    },
    recipient: { actor: "cos", standIn: "turnless-link:cos", projectId: "q", title: "CoS" },
  };
  const sent = relayMeetingLink(
    local,
    remote,
    link,
    "meeting-link",
    "ask-cos",
    "turnless-link:cos",
  );
  assert.ok(sent.id);
  assert.equal(
    relayMeetingLink(local, remote, link, "meeting-link", "ask-cos", "turnless-link:cos"),
    null,
  );
  const reverse = {
    link: link.link,
    to: "operator",
    sender: link.recipient,
    recipient: link.sender,
  };
  const reply = sendLinkedMessage(remote, local, reverse, {
    parentId: sent.id,
    body: "@starter a new risk",
    urgency: "normal",
  });
  const line = local.db
    .prepare("SELECT meeting_id,author FROM turnless_meeting_lines WHERE message_id=?")
    .get(reply.id);
  assert.equal(line.meeting_id, "meeting-link");
  assert.equal(line.author, "turnless-link:cos");
  assert.equal(
    local.db.prepare("SELECT count(*) AS n FROM turnless_meeting_link_outbox").get().n,
    1,
  );
  assert.equal(
    local.db
      .prepare("SELECT count(*) AS n FROM turnless_message_deliveries WHERE message_id=?")
      .get(reply.id).n,
    0,
  );
  sendLinkedMessage(remote, local, reverse, {
    parentId: sent.id,
    body: "@starter a new risk",
    urgency: "normal",
  });
  assert.equal(
    local.db
      .prepare("SELECT count(*) AS n FROM turnless_meeting_lines WHERE message_id=?")
      .get(reply.id).n,
    1,
  );
});

test("meeting list marks only other people's unread lines and opening the transcript clears them", (t) => {
  const { store, members, starter, member, human } = fixture(t);
  createMeeting(store, starter, { id: "view", title: "View", members });
  assert.equal(listMeetings(store, human)[0].unread, true);
  assert.equal(meetingTranscript(store, human, "view").lines.length, 1);
  assert.equal(listMeetings(store, human)[0].unread, false);
  appendMeetingLine(store, human, { meeting: "view", messageId: "human-line", body: "My line" });
  assert.equal(listMeetings(store, human)[0].unread, false);
  appendMeetingLine(store, member, { meeting: "view", messageId: "member-line", body: "New" });
  assert.equal(listMeetings(store, human)[0].unread, true);
  meetingTranscript(store, human, "view");
  assert.equal(listMeetings(store, human)[0].unread, false);
});

test("trusted human actions use Fixture Lead's identity, reject other project IDs and deduplicate retries", (t) => {
  const { store, members, starter } = fixture(t);
  createMeeting(store, starter, { id: "human-room", title: "Human", members });
  const line = { meeting: "human-room", mutationId: "mut-1", body: "Fixture Lead speaks" };
  const first = humanMeetingSay(store, "p", line);
  assert.equal(humanMeetingSay(store, "p", line).message_id, first.message_id);
  assert.equal(first.author, "human:desktop");
  assert.throws(() => humanMeetingSay(store, "q", line), /outside this project/);
  assert.throws(() => humanMeetingTranscript(store, "q", "human-room"), /outside this project/);
  assert.throws(
    () => humanMeetingDecision(store, "q", "human-room", first.message_id),
    /outside this project/,
  );
});
